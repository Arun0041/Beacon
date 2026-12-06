import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { getDeviceId, mySos, saveMe, useNet, type Me, type NearbyDevice } from "./store";
import { uid } from "./uid";
import { getICE } from "./ice";
import { notifyInboundEvent } from "./notify";
import type {
  Channel,
  ChatMessage,
  CheckinRecord,
  DeliveryState,
  HazardRecord,
  PeerInfo,
  ShelterRecord,
  SosRecord,
} from "./types";
import {
  advanceSeqFloor,
  buildViews,
  createSignedEvent,
  raiseDelivery,
  setSeqProvider,
  verifyEventEnvelope,
  type StoredEvent,
} from "./events";
import { sealIceCard } from "./responderKeys";
import { enqueue } from "./outbox";
import type { MeshHealth, MeshTransport } from "./netTypes";
import {
  chunkJson,
  decodeEventTransfer,
  decodePairingCode,
  encodeEventTransfer,
  encodePairingCode,
  planDials,
} from "./meshLogic";
import { createNativeTransport, getNativePeerName, nativeBridgeAvailable } from "./native";
import { onBatteryChange } from "./power";
export { gatewayScore } from "./meshLogic";

let syncTrigger: (() => void) | null = null;
export function registerSyncTrigger(fn: () => void): void {
  syncTrigger = fn;
}

/**
 * Beacon mesh engine — adaptive partial mesh over signed events.
 *
 * One Y.Doc stores the immutable signed-event log (`events` map) plus the
 * legacy pre-event collections (read-only, surfaced as unverified). Peers
 * discover each other through the portal's signalling server, then exchange
 * frames over WebRTC DataChannels — the server never sees mesh payloads.
 *
 * Transport rules:
 *  - Adaptive partial mesh: max 6 connections, target 4; deterministic dial
 *    rule; failed peers are replaced from the candidate pool (topology healing).
 *  - Versioned frame envelope [ver=2][type][priority][ttl] with a bounded
 *    duplicate cache, chunked event batches and per-channel backpressure.
 *  - Priority queues P0..P5: critical SOS/alerts drain first; chat and
 *    background sync yield. Critical messages are never stuck behind chat.
 *  - Arbitrary Yjs updates are transport only — derived views include an
 *    event only after signature verification (cached per immutable eventId).
 */

/* ---------------- frame format ---------------- */

const FRAME_VERSION = 2;
export const FrameType = {
  Yjs: 1,
  Events: 2,
  EventAck: 3,
  Ping: 4,
  GatewayAdv: 5,
} as const;

export const PRIORITY = {
  P0_CRITICAL: 0, // SOS, official alerts
  P1_RESCUE_ACK: 1, // rescue acknowledgements
  P2_INCIDENT: 2, // hazards, mission updates, CRDT gossip
  P3_RELIEF: 3, // help requests, shelter info
  P4_CHAT: 4, // chat
  P5_BACKGROUND: 5, // sync, advertisements, pings
} as const;

const MAX_PEERS = 6;
const TARGET_PEERS = 4;
const TTL_MAX = 8;
const CHUNK_BYTES = 48_000;
const CHANNEL_BACKPRESSURE_BYTES = 512_000;
const DEDUP_CACHE_MAX = 4096;
const REASSEMBLY_MAX = 32;
const HEAL_INTERVAL_MS = 15_000;
const PING_INTERVAL_MS = 30_000;
const GW_ADV_INTERVAL_MS = 30_000;

type QueuedFrame = { frame: Uint8Array; prio: number; createdAt: number };

type PeerStats = { sentOk: number; sentFail: number; rttMs: number | null; lastSeen: number };

/* ---------------- gateway scoring (policy in meshLogic.ts) ---------------- */

import { gatewayScore } from "./meshLogic";

let syncSuccessCounter = 0;
export function noteSyncSuccess(): void {
  syncSuccessCounter += 1;
}

/* ---------------- mesh ---------------- */

class Mesh {
  doc = new Y.Doc();
  /** Immutable signed-event log — the application record store. */
  events: Y.Map<StoredEvent> = this.doc.getMap("events");
  /** Legacy pre-event collections, kept read-only for historical records. */
  legacySos: Y.Map<SosRecord> = this.doc.getMap("sos");
  legacyHazards: Y.Map<HazardRecord> = this.doc.getMap("hazards");
  legacyMessages: Y.Array<ChatMessage> = this.doc.getArray("messages");
  legacyCheckins: Y.Map<CheckinRecord> = this.doc.getMap("checkins");
  legacyShelters: Y.Map<ShelterRecord> = this.doc.getMap("shelters");

  private ws: WebSocket | null = null;
  private backoff = 1000;
  private reconnectTimer: number | null = null;
  private pcs = new Map<string, RTCPeerConnection>();
  private channels = new Map<string, RTCDataChannel>();
  private pendingCandidates = new Map<string, RTCIceCandidateInit[]>();
  private dialing = new Set<string>();
  private dialTimers = new Map<string, number>();
  private candidates: PeerInfo[] = [];
  private manualPeers = new Map<string, PeerInfo>();
  private offlinePending = new Map<string, { pc: RTCPeerConnection }>();
  private knownNames = new Map<string, string>();
  private gatewayUpdatedAt = new Map<string, number>();
  private peerStats = new Map<string, PeerStats>();
  private bc: BroadcastChannel | null = null;
  private bcTabId = `tab-${Math.random().toString(36).slice(2, 8)}`;
  private bcPeers = new Map<string, { id: string; name: string; ts: number }>();
  private hydrated = false;
  private knownEventIds = new Set<string>();
  /** Native nearby transport (Capacitor bridge) when present; WebRTC otherwise. */
  private nativeTransport: MeshTransport | null = null;
  /** Peers heard from over the native transport (bridge reports changes asynchronously). */
  private nativePeers = new Set<string>();

  private queues: QueuedFrame[][] = Array.from({ length: 6 }, () => []);
  private seen = new Set<string>();
  private seenFifo: string[] = [];
  private reassembly = new Map<
    string,
    { parts: (string | undefined)[]; received: number; total: number; at: number }
  >();
  private timersStarted = false;
  private healTimer: number | null = null;
  private pingTimer: number | null = null;
  private gwTimer: number | null = null;
  private drainTimer: number | null = null;
  private seqCounter = 0;
  private receivedCount = 0;
  private droppedCount = 0;
  private dupDropped = 0;

  constructor() {
    const persistence = new IndexeddbPersistence("lifeline-mesh", this.doc);
    persistence.on("synced", () => {
      for (const id of this.events.keys()) this.knownEventIds.add(id);
      this.hydrated = true;
      this.syncSeqFromEvents();
      this.rebuild();
    });
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        if (!this.hydrated) {
          for (const id of this.events.keys()) this.knownEventIds.add(id);
          this.hydrated = true;
        }
      }, 1500);
    }
    setSeqProvider(() => this.seqCounter);
    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.bc = new BroadcastChannel("beacon-mesh-v1");
        this.bc.onmessage = (e) => {
          const msg = e.data as {
            t?: string;
            u?: number[];
            ev?: StoredEvent;
            tabId?: string;
            id?: string;
            name?: string;
          } | null;
          if (!msg) return;
          if (msg.t === "yjs" && Array.isArray(msg.u)) {
            Y.applyUpdate(this.doc, new Uint8Array(msg.u), "remote-frame");
          } else if (msg.t === "event" && msg.ev && verifyEventEnvelope(msg.ev).ok) {
            if (!this.events.get(msg.ev.eventId)) {
              void this.storeEvent(msg.ev);
            }
          } else if (msg.t === "bc.hello" && msg.tabId && msg.tabId !== this.bcTabId) {
            const isNew = !this.bcPeers.has(msg.tabId);
            this.bcPeers.set(msg.tabId, {
              id: msg.id ?? msg.tabId,
              name: msg.name || "Local tab",
              ts: Date.now(),
            });
            if (isNew) {
              this.sendBcHello();
              this.bc?.postMessage({
                t: "yjs",
                u: Array.from(Y.encodeStateAsUpdate(this.doc)),
              });
            }
            this.rebuild();
          } else if (msg.t === "bc.bye" && msg.tabId) {
            if (this.bcPeers.delete(msg.tabId)) this.rebuild();
          }
        };
        this.sendBcHello();
        if (typeof window !== "undefined") {
          window.addEventListener("beforeunload", () => {
            this.bc?.postMessage({ t: "bc.bye", tabId: this.bcTabId });
          });
        }
      } catch {
        this.bc = null;
      }
    }
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      this.rebuild();
      // CRDT gossip (P2) to peers that did not produce this update.
      if (origin !== "remote-frame") {
        this.broadcastFrame(FrameType.Yjs, update, PRIORITY.P2_INCIDENT);
        this.bc?.postMessage({ t: "yjs", u: Array.from(update) });
      }
    });
    this.rebuild();
  }

  private sendBcHello() {
    this.bc?.postMessage({
      t: "bc.hello",
      tabId: this.bcTabId,
      id: getDeviceId(),
      name: myName() || getDeviceId().slice(0, 8),
    });
  }

  /* ----- derived views + legacy merge ----- */

  private syncSeqFromEvents() {
    const myId = getDeviceId();
    let maxMySeq = 0;
    for (const ev of this.events.values()) {
      if (ev.author.deviceId === myId && ev.seq > maxMySeq) maxMySeq = ev.seq;
    }
    if (maxMySeq > this.seqCounter) this.seqCounter = maxMySeq;
    if (maxMySeq > 0) advanceSeqFloor(myId, maxMySeq);
  }

  private mergePeersList(): PeerInfo[] {
    const byId = new Map<string, PeerInfo>();
    for (const p of this.candidates) byId.set(p.id, p);
    for (const [id, p] of this.manualPeers) {
      if (!byId.has(id)) byId.set(id, p);
    }
    for (const id of this.channels.keys()) {
      if (!byId.has(id)) {
        byId.set(id, { id, name: this.knownNames.get(id) ?? id.slice(0, 8) });
      }
    }
    return [...byId.values()];
  }

  private buildNearbyDevices(): NearbyDevice[] {
    const now = Date.now();
    for (const [tabId, tab] of this.bcPeers) {
      if (now - tab.ts > 25_000) this.bcPeers.delete(tabId);
    }
    const list: NearbyDevice[] = [];
    const seenIds = new Set<string>();
    const add = (dev: NearbyDevice) => {
      if (seenIds.has(dev.id)) return;
      seenIds.add(dev.id);
      list.push(dev);
    };

    for (const peerId of this.channels.keys()) {
      const stats = this.peerStats.get(peerId);
      const manual = this.manualPeers.get(peerId);
      const cand = this.candidates.find((c) => c.id === peerId);
      add({
        id: peerId,
        name: manual?.name || cand?.name || this.knownNames.get(peerId) || peerId.slice(0, 8),
        transport: manual ? "qr-p2p" : "webrtc",
        connected: true,
        rttMs: stats?.rttMs ?? null,
        lastSeen: stats?.lastSeen || null,
      });
    }
    for (const peerId of this.nativePeers) {
      const stats = this.peerStats.get(peerId);
      add({
        id: peerId,
        name: getNativePeerName(peerId) || this.knownNames.get(peerId) || peerId.slice(0, 8),
        transport: "native",
        connected: true,
        rttMs: stats?.rttMs ?? null,
        lastSeen: stats?.lastSeen || null,
      });
    }
    for (const [tabId, tab] of this.bcPeers) {
      add({
        id: tabId,
        name: `${tab.name} (this device)`,
        transport: "same-device",
        connected: true,
        rttMs: 0,
        lastSeen: tab.ts,
      });
    }
    for (const c of this.candidates) {
      add({
        id: c.id,
        name: c.name || this.knownNames.get(c.id) || c.id.slice(0, 8),
        transport: "lan-ws",
        connected: false,
        rttMs: null,
        lastSeen: null,
      });
    }
    return list;
  }

  private notifyInboundForEvent(ev: StoredEvent): void {
    const sender = displayName(
      ev.author.deviceId,
      (ev.payload as { senderName?: string; name?: string })?.senderName ||
        (ev.payload as { name?: string })?.name,
    );
    if (ev.type === "sos.created") {
      const p = ev.payload as { kind?: string; severity?: string; note?: string };
      const isEmerg = p.kind !== "help";
      notifyInboundEvent({
        kind: isEmerg ? "sos" : "help",
        title: isEmerg ? `SOS Emergency from ${sender}` : `Help request from ${sender}`,
        body: p.note || `${p.severity ?? "urgent"} alert received on the mesh`,
        tag: `sos-${ev.entityId}`,
        urgent: isEmerg || p.severity === "critical",
      });
    } else if (ev.type === "hazard.created") {
      const p = ev.payload as { kind?: string; note?: string };
      notifyInboundEvent({
        kind: "hazard",
        title: `Hazard reported (${p.kind ?? "area"})`,
        body: p.note || `Reported nearby by ${sender}`,
        tag: `haz-${ev.entityId}`,
      });
    } else if (ev.type === "checkin.created") {
      const p = ev.payload as { name?: string };
      notifyInboundEvent({
        kind: "checkin",
        title: `${p.name || sender} shared location / safe`,
        body: "Visible on your map & nearby activity feed.",
        tag: `chk-${ev.author.deviceId}`,
      });
    } else if (ev.type === "chat.message") {
      const p = ev.payload as { ch?: string; text?: string };
      if (p.text) {
        notifyInboundEvent({
          kind: "chat",
          title: `${sender} · #${p.ch ?? "general"}`,
          body: p.text.slice(0, 120),
          tag: `chat-${p.ch ?? "general"}`,
        });
      }
    }
  }

  private rebuild() {
    this.syncSeqFromEvents();
    const events = [...this.events.values()];
    const views = buildViews(events, {
      sos: [...this.legacySos.values()],
      hazards: [...this.legacyHazards.values()],
      messages: [...this.legacyMessages],
      checkins: [...this.legacyCheckins.values()],
      shelters: [...this.legacyShelters.values()],
    });
    for (const c of views.checkins) {
      if (c.name) this.knownNames.set(c.deviceId, c.name);
    }
    for (const m of views.messages) {
      if (m.senderName) this.knownNames.set(m.from, m.senderName);
    }
    let rejectedEvents = 0;
    const myId = getDeviceId();
    for (const ev of events) {
      const check = verifyEventEnvelope(ev);
      if (!check.ok) {
        rejectedEvents++;
        continue;
      }
      if (!this.knownEventIds.has(ev.eventId)) {
        this.knownEventIds.add(ev.eventId);
        if (this.hydrated && ev.author.deviceId !== myId) {
          this.notifyInboundForEvent(ev);
        }
      }
    }
    // Evidence: a portal-signed status event for one of MY entities upgrades
    // the delivery state (acknowledged only from verified evidence).
    for (const raw of events) {
      if (raw.type === "status.changed" && verifyEventEnvelope(raw).ok) {
        const entity = [...events].find((e) => e.entityId === raw.entityId);
        if (entity?.author.deviceId === myId) {
          const status = (raw.payload as { status: string }).status;
          const state: DeliveryState =
            status === "open" ? "received_by_server" : "acknowledged_by_responder";
          raiseDelivery([entity.eventId], state);
        }
      }
    }
    const nearbyDevices = this.buildNearbyDevices();
    useNet.setState({
      ...views,
      peers: this.mergePeersList(),
      nearbyDevices,
      meshHealth: this.health(rejectedEvents),
    });
  }

  private health(rejectedEvents: number): MeshHealth {
    const connected =
      (this.nativeTransport ? this.nativePeers.size : this.channels.size) + this.bcPeers.size;
    return {
      peerCount: connected,
      mode: connected === 0 ? "isolated" : connected === 1 ? "p2p" : "mesh",
      queues: this.queues.map((q) => q.length),
      sent: [...this.peerStats.values()].reduce((n, s) => n + s.sentOk, 0),
      received: this.receivedCount,
      dropped: this.droppedCount,
      duplicateDropped: this.dupDropped,
      rejectedEvents,
    };
  }

  /* ----- local mutations → signed events ----- */

  private lastEventFor(entityId: string): StoredEvent | null {
    let best: StoredEvent | null = null;
    for (const ev of this.events.values()) {
      if (ev.entityId === entityId && (!best || ev.seq > best.seq)) best = ev;
    }
    return best;
  }

  private async storeEvent(event: StoredEvent, opts: { outbox?: boolean } = {}): Promise<void> {
    if (event.author.deviceId === getDeviceId()) {
      this.seqCounter = Math.max(this.seqCounter, event.seq);
      advanceSeqFloor(event.author.deviceId, event.seq);
    }
    this.events.set(event.eventId, event);
    // Local mutations queue for portal delivery; relayed/server events do not.
    if (opts.outbox) {
      void enqueue(event);
      this.bc?.postMessage({ t: "event", ev: event });
      if (this.ws?.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ t: "relay", event }));
        } catch {
          /* socket closed */
        }
      }
      syncTrigger?.();
    }
    this.rebuild();
  }

  private async broadcastEvent(event: StoredEvent, prio: number): Promise<void> {
    this.enqueueJson(FrameType.Events, { events: [event] }, prio);
    this.drain();
  }

  async createSos(input: {
    kind: "emergency" | "help";
    lat: number;
    lng: number;
    severity: SosRecord["severity"];
    tags: string[];
    note: string;
    category?: string;
    affectedCount?: number;
    gpsAccuracy?: number;
    manualLocation?: boolean;
    accessibility?: string[];
    preferredLanguage?: string;
    evidence?: Array<{
      id: string;
      mime: "image/jpeg" | "image/png" | "image/webp";
      dataB64: string;
    }>;
  }): Promise<SosRecord> {
    // Sealed medical data — plaintext ICE never enters events or the mesh.
    const iceSealed = input.kind === "emergency" ? await sealIceCard(getICE()) : [];
    const event = await createSignedEvent({
      type: "sos.created",
      entityId: uid(),
      payload: {
        kind: input.kind,
        lat: input.lat,
        lng: input.lng,
        severity: input.severity,
        category: input.category ?? "other",
        tags: input.tags,
        note: input.note,
        affectedCount: input.affectedCount,
        gpsAccuracy: input.gpsAccuracy,
        manualLocation: input.manualLocation ?? false,
        accessibility: input.accessibility ?? [],
        preferredLanguage: input.preferredLanguage ?? "",
        evidence: input.evidence ?? [],
        iceSealed,
      },
    });
    await this.storeEvent(event, { outbox: true });
    mySos.set(event.entityId);
    // P0: critical SOS outranks everything on the wire.
    await this.broadcastEvent(event, PRIORITY.P0_CRITICAL);
    return (
      useNet.getState().sos.find((s) => s.id === event.entityId) ?? {
        id: event.entityId,
        kind: input.kind,
        lat: input.lat,
        lng: input.lng,
        severity: input.severity,
        tags: input.tags,
        note: input.note,
        origin: event.author.deviceId,
        status: "open",
        ts: event.ts,
      }
    );
  }

  async amendSos(
    entityId: string,
    patch: {
      severity?: SosRecord["severity"];
      category?: string;
      tags?: string[];
      note?: string;
      lat?: number;
      lng?: number;
      affectedCount?: number;
      gpsAccuracy?: number;
      manualLocation?: boolean;
      accessibility?: string[];
      preferredLanguage?: string;
      evidence?: Array<{
        id: string;
        mime: "image/jpeg" | "image/png" | "image/webp";
        dataB64: string;
      }>;
    },
  ): Promise<void> {
    const prev = this.lastEventFor(entityId);
    const existing = useNet.getState().sos.find((s) => s.id === entityId);
    const event = await createSignedEvent({
      type: "sos.amended",
      entityId,
      prevEventId: prev?.eventId ?? null,
      payload: {
        ...patch,
        revision: ((existing as unknown as { revision?: number } | undefined)?.revision ?? 0) + 1,
      },
    });
    await this.storeEvent(event, { outbox: true });
    await this.broadcastEvent(event, PRIORITY.P0_CRITICAL);
  }

  pendingRemovals: Array<{ eventId: string; entityId: string; deviceId: string; sig: string }> = [];

  /** Author-signed cancellation plus a signed removal request for the portal. */
  async cancelSos(entityId: string): Promise<void> {
    const prev = this.lastEventFor(entityId);
    if (!prev) return;
    const event = await createSignedEvent({
      type: "sos.cancelled",
      entityId,
      prevEventId: prev.eventId,
      payload: { reason: "" },
    });
    await this.storeEvent(event, { outbox: true });
    await this.broadcastEvent(event, PRIORITY.P0_CRITICAL);
    if (mySos.get() === entityId) mySos.clear();
    const { signEvent } = await import("@beacon/crypto");
    const { ensureIdentity } = await import("./identity");
    const identity = await ensureIdentity();
    const removal = {
      eventId: `${Date.now().toString(36)}-rm-${uid().slice(0, 8)}`,
      entityId,
      deviceId: identity.deviceId,
    };
    const sig = signEvent(
      removal as unknown as Record<string, unknown>,
      identity.signingPrivateKey,
    );
    this.pendingRemovals.push({ ...removal, sig });
  }

  async createHazard(
    kind: HazardRecord["kind"],
    lat: number,
    lng: number,
    note: string,
  ): Promise<void> {
    const event = await createSignedEvent({
      type: "hazard.created",
      entityId: uid(),
      payload: { kind, lat, lng, note },
    });
    await this.storeEvent(event, { outbox: true });
    // P2: hazards are incident data — above chat, below life-critical traffic.
    await this.broadcastEvent(event, PRIORITY.P2_INCIDENT);
  }

  async sendMessage(ch: Channel, text: string): Promise<ChatMessage> {
    const senderName = myName() || undefined;
    const event = await createSignedEvent({
      type: "chat.message",
      entityId: uid(),
      payload: { ch, text, ...(senderName ? { senderName } : {}) },
    });
    await this.storeEvent(event, { outbox: true });
    // P4: chat must never delay a rescue.
    await this.broadcastEvent(event, PRIORITY.P4_CHAT);
    return {
      id: event.entityId,
      ch,
      from: event.author.deviceId,
      ...(senderName ? { senderName } : {}),
      text,
      ts: event.ts,
    };
  }

  async createCheckin(lat: number, lng: number): Promise<void> {
    const me = useNet.getState().me;
    const event = await createSignedEvent({
      type: "checkin.created",
      entityId: getDeviceId(),
      payload: { lat, lng, name: me?.name || "anonymous" },
    });
    await this.storeEvent(event, { outbox: true });
    await this.broadcastEvent(event, PRIORITY.P3_RELIEF);
  }

  hasCheckedIn(): boolean {
    return useNet.getState().checkins.some((c) => c.deviceId === getDeviceId());
  }

  /* ----- server reconciliation (applied by sync v2) ----- */

  /** Import a third-party verified event (e.g. scanned QR SOS or BCE1 QR/NFC transfer),
   * store locally, broadcast across P2P mesh, and queue in outbox for data-mule delivery. */
  async importRelayedEvent(event: StoredEvent): Promise<boolean> {
    if (!verifyEventEnvelope(event).ok) return false;
    if (!this.events.get(event.eventId)) {
      await this.storeEvent(event, { outbox: true });
      const prio = event.type === "sos.created" ? PRIORITY.P0_CRITICAL : PRIORITY.P2_INCIDENT;
      await this.broadcastEvent(event, prio);
    }
    return true;
  }

  /** Export a local or stored signed event as a compact `BCE1:` QR/NFC code. */
  exportEventCode(entityId: string): string | null {
    const ev = this.lastEventFor(entityId);
    if (!ev) return null;
    return encodeEventTransfer(ev as unknown as Record<string, unknown>);
  }

  /** Decode, verify, and import a `BCE1:` QR/NFC transfer code. */
  async importEventCode(raw: string): Promise<{ ok: boolean; type?: string; reason?: string }> {
    const decoded = decodeEventTransfer(raw);
    if (!decoded) return { ok: false, reason: "Invalid BCE1 transfer code" };
    const check = verifyEventEnvelope(decoded);
    if (!check.ok) return { ok: false, reason: check.reason };
    const ev = decoded as unknown as StoredEvent;
    await this.importRelayedEvent(ev);
    return { ok: true, type: ev.type };
  }

  /** Store verified events pulled from the portal (cursor-based pull). */
  async applyServerEvents(events: StoredEvent[]): Promise<{ applied: number; rejected: number }> {
    let applied = 0;
    let rejected = 0;
    for (const raw of events) {
      if (!verifyEventEnvelope(raw).ok) {
        rejected++;
        continue;
      }
      // Official alerts ride portal-signed events; surface + dedup by (id, version).
      if (raw.type === "alert.published") {
        const payload = raw.payload as { alertEvent?: boolean; alert?: Record<string, unknown> };
        if (payload.alertEvent && payload.alert) {
          const alert = payload.alert as {
            alertId: string;
            version: number;
            kind: string;
            title: string;
            instructions: string;
            severity: string;
            urgency: string;
            authority: string;
            target: { lat: number; lng: number; radiusM: number };
            publishedAt: number | null;
            status: string;
          };
          let isNewAlert = false;
          useNet.setState((s) => {
            const existing = s.officialAlerts.find(
              (a) => a.alertId === alert.alertId && a.version >= alert.version,
            );
            if (existing) return s;
            isNewAlert = true;
            return { officialAlerts: [alert, ...s.officialAlerts].slice(0, 50) };
          });
          if (isNewAlert && alert.status === "published") {
            notifyInboundEvent({
              kind: "alert",
              title: `Official alert: ${alert.title}`,
              body: alert.instructions || alert.authority,
              tag: `alert-${alert.alertId}-v${alert.version}`,
              urgent: alert.severity === "extreme" || alert.severity === "severe",
            });
          }
        }
        applied++;
        continue;
      }
      if (!this.events.get(raw.eventId)) {
        await this.storeEvent(raw);
        applied++;
      }
    }
    return { applied, rejected };
  }

  takeRemoved(): Array<{ eventId: string; entityId: string; deviceId: string; sig: string }> {
    const out = this.pendingRemovals;
    this.pendingRemovals = [];
    return out;
  }

  /* ----- outbound priority queues + frame envelope ----- */

  private seenKey(frameType: number, payload: Uint8Array): string {
    const head = payload.length > 1 ? `${payload[0]},${payload[1]}` : `${payload[0] ?? ""}`;
    const tail = payload.length > 8 ? payload[payload.length - 1] : "";
    return `${frameType}:${payload.length}:${head}:${tail}`;
  }

  private markSeen(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.seenFifo.push(key);
    if (this.seenFifo.length > DEDUP_CACHE_MAX) {
      const oldest = this.seenFifo.shift()!;
      this.seen.delete(oldest);
    }
    return true;
  }

  private enqueueJson(frameType: number, body: unknown, prio: number): void {
    const json = JSON.stringify(body);
    if (json.length <= CHUNK_BYTES) {
      this.queues[prio].push({
        frame: this.frame(frameType, prio, new TextEncoder().encode(json)),
        prio,
        createdAt: Date.now(),
      });
      return;
    }
    // Chunked batches (evidence attachments can exceed one frame).
    for (const part of chunkJson(json, CHUNK_BYTES)) {
      this.queues[prio].push({
        frame: this.frame(frameType, prio, new TextEncoder().encode(JSON.stringify(part))),
        prio,
        createdAt: Date.now(),
      });
    }
  }

  private frame(frameType: number, prio: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(payload.length + 4);
    out[0] = FRAME_VERSION;
    out[1] = frameType;
    out[2] = prio;
    out[3] = TTL_MAX;
    out.set(payload, 4);
    return out;
  }

  /** Highest-priority-first drain with per-channel backpressure. */
  private drain(): void {
    const connectedCount = this.nativeTransport ? this.nativePeers.size : this.channels.size;
    for (let prio = 0; prio < this.queues.length; prio++) {
      const queue = this.queues[prio];
      while (queue.length > 0) {
        const item = queue[0];
        let sentTo = 0;
        if (this.nativeTransport) {
          for (const peerId of this.nativePeers) {
            if (this.nativeTransport.send(peerId, item.frame)) sentTo++;
          }
        } else {
          for (const [peerId] of this.channels) {
            const dc = this.channels.get(peerId);
            if (!dc || dc.readyState !== "open") continue;
            if (dc.bufferedAmount > CHANNEL_BACKPRESSURE_BYTES) continue;
            if (this.trySend(peerId, item.frame)) sentTo++;
          }
        }
        if (sentTo === 0 && connectedCount > 0) break; // backpressured — retry next tick
        queue.shift();
      }
    }
    useNet.setState((s) => ({
      meshHealth: { ...s.meshHealth, queues: this.queues.map((q) => q.length) },
    }));
  }

  private trySend(peerId: string, frame: Uint8Array): boolean {
    if (this.nativeTransport) return this.nativeTransport.send(peerId, frame);
    const dc = this.channels.get(peerId);
    if (!dc || dc.readyState !== "open") return false;
    try {
      dc.send(
        frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer,
      );
      const stats = this.statsFor(peerId);
      stats.sentOk += 1;
      stats.lastSeen = Date.now();
      return true;
    } catch {
      const stats = this.statsFor(peerId);
      stats.sentFail += 1;
      this.dropPeer(peerId);
      return false;
    }
  }

  private statsFor(peerId: string): PeerStats {
    let stats = this.peerStats.get(peerId);
    if (!stats) {
      stats = { sentOk: 0, sentFail: 0, rttMs: null, lastSeen: 0 };
      this.peerStats.set(peerId, stats);
    }
    return stats;
  }

  broadcastFrame(frameType: number, payload: Uint8Array, prio: number): void {
    this.queues[prio].push({
      frame: this.frame(frameType, prio, payload),
      prio,
      createdAt: Date.now(),
    });
    this.drain();
  }

  /* ----- inbound frames ----- */

  private async onFrame(peerId: string, frame: Uint8Array): Promise<void> {
    if (frame[0] !== FRAME_VERSION || frame.length < 5) {
      this.droppedCount++;
      return;
    }
    const frameType = frame[1];
    const prio = frame[2];
    const ttl = frame[3];
    const payload = frame.slice(4);
    if (!this.markSeen(this.seenKey(frameType, payload))) {
      this.dupDropped++;
      return;
    }
    this.receivedCount++;
    const stats = this.statsFor(peerId);
    stats.lastSeen = Date.now();

    if (frameType === FrameType.Yjs) {
      // Transport-level CRDT sync — never trusted as records; derived views
      // re-verify every event at rebuild time.
      Y.applyUpdate(this.doc, payload, "remote-frame");
      if (ttl > 1) this.relayOthers(peerId, frame, prio);
      return;
    }

    if (frameType === FrameType.Events) {
      const text = new TextDecoder().decode(payload);
      let parsed: { b?: string; i?: number; n?: number; d?: string; events?: StoredEvent[] };
      try {
        parsed = JSON.parse(text);
      } catch {
        this.droppedCount++;
        return;
      }
      let eventsJson: string | null = null;
      if (typeof parsed.b === "string" && typeof parsed.n === "number") {
        const slot = this.reassembly.get(parsed.b) ?? {
          parts: new Array(parsed.n).fill(undefined),
          received: 0,
          total: parsed.n,
          at: Date.now(),
        };
        slot.parts[parsed.i ?? 0] = parsed.d ?? "";
        slot.received++;
        if (slot.received >= slot.total) {
          this.reassembly.delete(parsed.b);
          eventsJson = slot.parts.join("");
        } else {
          this.reassembly.set(parsed.b, slot);
          if (this.reassembly.size > REASSEMBLY_MAX) {
            const oldest = [...this.reassembly.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            this.reassembly.delete(oldest[0]);
          }
          return;
        }
      } else {
        eventsJson = text;
      }
      let batch: { events?: StoredEvent[] };
      try {
        batch = JSON.parse(eventsJson);
      } catch {
        this.droppedCount++;
        return;
      }
      const accepted: string[] = [];
      for (const raw of batch.events ?? []) {
        if (!verifyEventEnvelope(raw).ok) {
          useNet.setState((s) => ({
            meshHealth: { ...s.meshHealth, rejectedEvents: s.meshHealth.rejectedEvents + 1 },
          }));
          continue;
        }
        if (!this.events.get(raw.eventId)) await this.storeEvent(raw);
        accepted.push(raw.eventId);
        raiseDelivery([raw.eventId], "shared_with_peers");
      }
      if (accepted.length > 0) {
        this.queues[PRIORITY.P5_BACKGROUND].push({
          frame: this.frame(
            FrameType.EventAck,
            PRIORITY.P5_BACKGROUND,
            new TextEncoder().encode(JSON.stringify({ ids: accepted })),
          ),
          prio: PRIORITY.P5_BACKGROUND,
          createdAt: Date.now(),
        });
        this.drain();
      }
      if (ttl > 1) this.relayOthers(peerId, frame, prio);
      return;
    }

    if (frameType === FrameType.EventAck) {
      try {
        const { ids } = JSON.parse(new TextDecoder().decode(payload)) as { ids: string[] };
        raiseDelivery(ids, "shared_with_peers");
      } catch {
        /* malformed ack */
      }
      return;
    }

    if (frameType === FrameType.Ping) {
      try {
        const { ts } = JSON.parse(new TextDecoder().decode(payload)) as { ts: number };
        this.statsFor(peerId).rttMs = Math.max(0, Date.now() - ts);
      } catch {
        /* malformed ping */
      }
      return;
    }

    if (frameType === FrameType.GatewayAdv) {
      try {
        const adv = JSON.parse(new TextDecoder().decode(payload)) as {
          deviceId: string;
          syncSuccess: number;
          backlog: number;
          battery: number | null;
        };
        this.gatewayUpdatedAt.set(adv.deviceId, Date.now());
        useNet.setState((s) => ({
          gatewayScores: {
            ...s.gatewayScores,
            [adv.deviceId]: gatewayScore(adv.syncSuccess, adv.backlog, adv.battery),
          },
        }));
      } catch {
        /* malformed advertisement */
      }
    }
  }

  private relayOthers(fromPeer: string, frame: Uint8Array, prio: number): void {
    const decremented = frame.slice();
    decremented[3] = frame[3] - 1;
    const peers: Iterable<string> = this.nativeTransport ? this.nativePeers : this.channels.keys();
    for (const peerId of peers) {
      if (peerId === fromPeer) continue;
      this.queues[prio].push({ frame: decremented, prio, createdAt: Date.now() });
    }
    this.drain();
  }

  /* ----- peer management: adaptive partial mesh ----- */

  private peerScore(peerId: string): number {
    const stats = this.peerStats.get(peerId);
    if (!stats) return 0;
    const total = stats.sentOk + stats.sentFail;
    const success = total === 0 ? 0.5 : stats.sentOk / total;
    const freshness = Math.max(0, 1 - (Date.now() - stats.lastSeen) / 60_000);
    const rtt = stats.rttMs === null ? 0 : Math.max(0, 1 - stats.rttMs / 1000);
    return success * 2 + freshness + rtt;
  }

  private syncPeers(peers: PeerInfo[]) {
    for (const p of peers) {
      if (p.name) this.knownNames.set(p.id, p.name);
    }
    this.candidates = peers;
    useNet.setState({ peers: this.mergePeersList() });
    const live = new Set(peers.map((p) => p.id));
    for (const id of [...this.pcs.keys()]) {
      // Never kill an already-open DataChannel or manually-paired offline peer
      // just because signalling presence blipped or reconnected.
      if (!live.has(id) && !this.channels.has(id) && !this.manualPeers.has(id)) {
        this.dropPeer(id);
      }
    }
    this.healTopology();
  }

  private pruneStaleGateways(): void {
    const now = Date.now();
    const stale: string[] = [];
    for (const [id, at] of this.gatewayUpdatedAt) {
      if (now - at > 60_000) stale.push(id);
    }
    if (stale.length === 0) return;
    for (const id of stale) this.gatewayUpdatedAt.delete(id);
    useNet.setState((s) => {
      const next = { ...s.gatewayScores };
      for (const id of stale) delete next[id];
      return { gatewayScores: next };
    });
  }

  /** Dial up to the cap, preferring the highest-scoring candidates. */
  private healTopology(): void {
    this.pruneStaleGateways();
    const byScore = [...this.candidates].sort(
      (a, b) => this.peerScore(b.id) - this.peerScore(a.id),
    );
    const plan = planDials({
      candidates: byScore,
      connected: new Set([...this.pcs.keys()]),
      dialing: this.dialing,
      myId: getDeviceId(),
      maxPeers: MAX_PEERS,
    });
    for (const peerId of plan) this.dial(peerId);
    void TARGET_PEERS; // target documented; cap-first healing approaches it naturally
  }

  private rtcConfig(forceOffline = false): RTCConfiguration {
    if (!forceOffline && typeof navigator !== "undefined" && navigator.onLine) {
      return {
        iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }],
      };
    }
    return { iceServers: [] };
  }

  private clearDialTimer(peerId: string): void {
    const t = this.dialTimers.get(peerId);
    if (t !== undefined) {
      window.clearTimeout(t);
      this.dialTimers.delete(peerId);
    }
  }

  private dial(peerId: string) {
    if (this.nativeTransport) return; // native nearby handles discovery/dialing itself
    if (this.pcs.has(peerId) || this.dialing.has(peerId)) return; // duplicate prevention
    this.dialing.add(peerId);
    this.clearDialTimer(peerId);
    this.dialTimers.set(
      peerId,
      window.setTimeout(() => {
        if (this.dialing.has(peerId) && !this.channels.has(peerId)) {
          this.dropPeer(peerId);
        }
      }, 12_000),
    );
    const pc = this.newPeer(peerId);
    const dc = pc.createDataChannel("mesh");
    this.wireChannel(peerId, dc);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.signal(peerId, { candidate: e.candidate.toJSON() });
    };
    pc.createOffer()
      .then((o) => pc.setLocalDescription(o))
      .then(() => this.signal(peerId, { sdp: pc.localDescription?.toJSON() }))
      .catch(() => {
        this.dropPeer(peerId);
      });
  }

  private newPeer(peerId: string, forceOffline = false): RTCPeerConnection {
    const pc = new RTCPeerConnection(this.rtcConfig(forceOffline));
    this.pcs.set(peerId, pc);
    pc.onconnectionstatechange = () => {
      if (["failed", "disconnected", "closed"].includes(pc.connectionState)) {
        this.dropPeer(peerId);
        // Failed-peer replacement: heal right away from the candidate pool.
        window.setTimeout(() => this.healTopology(), 500);
      }
    };
    return pc;
  }

  private async onSignal(from: string, data: any) {
    if (this.nativeTransport) return; // WebRTC signalling is dormant under the native transport
    try {
      let pc = this.pcs.get(from);
      if (data?.sdp) {
        if (!pc) {
          pc = this.newPeer(from);
          pc.ondatachannel = (e) => this.wireChannel(from, e.channel);
          pc.onicecandidate = (e) => {
            if (e.candidate) this.signal(from, { candidate: e.candidate.toJSON() });
          };
        } else if (data.sdp.type === "offer" && pc.signalingState !== "stable") {
          // Glare resolution: lexicographically larger deviceId acts as polite peer.
          if (getDeviceId() > from) {
            await pc.setLocalDescription({ type: "rollback" } as RTCSessionDescriptionInit);
          } else {
            return;
          }
        }
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.signal(from, { sdp: pc.localDescription?.toJSON() });
        }
        for (const c of this.pendingCandidates.get(from) ?? []) {
          await pc.addIceCandidate(c).catch(() => {});
        }
        this.pendingCandidates.delete(from);
      } else if (data?.candidate) {
        if (pc?.remoteDescription) {
          await pc.addIceCandidate(data.candidate).catch(() => {});
        } else {
          const q = this.pendingCandidates.get(from) ?? [];
          q.push(data.candidate);
          this.pendingCandidates.set(from, q);
        }
      }
    } catch {
      this.dropPeer(from);
    }
  }

  private dropPeer(peerId: string) {
    this.clearDialTimer(peerId);
    this.dialing.delete(peerId);
    this.channels.delete(peerId);
    this.manualPeers.delete(peerId);
    const pc = this.pcs.get(peerId);
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        /* already closed */
      }
    }
    this.pcs.delete(peerId);
    this.pendingCandidates.delete(peerId);
    this.rebuild();
  }

  private wireChannel(peerId: string, dc: RTCDataChannel) {
    dc.binaryType = "arraybuffer";
    dc.onopen = () => {
      this.clearDialTimer(peerId);
      this.dialing.delete(peerId);
      this.channels.set(peerId, dc);
      // Full-state bootstrap; derived views re-verify every event.
      this.broadcastFrame(FrameType.Yjs, Y.encodeStateAsUpdate(this.doc), PRIORITY.P2_INCIDENT);
      this.rebuild();
    };
    dc.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        void this.onFrame(peerId, new Uint8Array(e.data));
      } else if (ArrayBuffer.isView(e.data)) {
        void this.onFrame(
          peerId,
          new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength),
        );
      } else if (typeof Blob !== "undefined" && e.data instanceof Blob) {
        void e.data.arrayBuffer().then((buf) => this.onFrame(peerId, new Uint8Array(buf)));
      }
    };
    dc.onclose = () => {
      this.channels.delete(peerId);
      this.manualPeers.delete(peerId);
      this.rebuild();
    };
  }

  /* ----- serverless offline WebRTC pairing (QR / compact code, zero server) ----- */

  private waitForIce(pc: RTCPeerConnection, timeoutMs = 1200): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        pc.removeEventListener("icegatheringstatechange", onChange);
        resolve();
      };
      const onChange = () => {
        if (pc.iceGatheringState === "complete") finish();
      };
      pc.addEventListener("icegatheringstatechange", onChange);
      window.setTimeout(finish, timeoutMs);
    });
  }

  /** Host side: create an offline WebRTC offer bundle (SDP + LAN ICE candidates). */
  async createOfflineOffer(): Promise<{ sessionId: string; code: string }> {
    this.startTimers();
    const sessionId = uid();
    const pc = new RTCPeerConnection(this.rtcConfig(true));
    const dc = pc.createDataChannel("mesh");
    this.offlinePending.set(sessionId, { pc });
    // Store channel once peer completes answer; peerId updated upon accept.
    dc.binaryType = "arraybuffer";
    (pc as unknown as { _pendingDc?: RTCDataChannel })._pendingDc = dc;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.waitForIce(pc);
    const local = pc.localDescription;
    if (!local?.sdp) throw new Error("failed to create offline offer");
    const code = encodePairingCode({
      v: 1,
      id: getDeviceId(),
      name: myName() || getDeviceId().slice(0, 8),
      sdp: { type: "offer", sdp: local.sdp },
    });
    return { sessionId, code };
  }

  /** Joiner side: accept an offline offer code and produce an answer code. */
  async acceptOfflineOffer(
    offerCode: string,
  ): Promise<{ peerId: string; peerName: string; answerCode: string }> {
    this.startTimers();
    const bundle = decodePairingCode(offerCode);
    if (!bundle || bundle.sdp.type !== "offer") {
      throw new Error("Invalid offline invite code");
    }
    if (bundle.id === getDeviceId()) {
      throw new Error("Cannot pair a device with itself");
    }
    if (this.pcs.has(bundle.id)) this.dropPeer(bundle.id);
    const pc = this.newPeer(bundle.id, true);
    this.manualPeers.set(bundle.id, { id: bundle.id, name: bundle.name });
    this.knownNames.set(bundle.id, bundle.name);
    pc.ondatachannel = (e) => this.wireChannel(bundle.id, e.channel);
    await pc.setRemoteDescription(bundle.sdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await this.waitForIce(pc);
    const local = pc.localDescription;
    if (!local?.sdp) throw new Error("failed to create offline answer");
    const answerCode = encodePairingCode({
      v: 1,
      id: getDeviceId(),
      name: myName() || getDeviceId().slice(0, 8),
      sdp: { type: "answer", sdp: local.sdp },
    });
    this.rebuild();
    return { peerId: bundle.id, peerName: bundle.name, answerCode };
  }

  /** Host side: complete offline pairing with the joiner's answer code. */
  async completeOfflineAnswer(
    sessionId: string,
    answerCode: string,
  ): Promise<{ peerId: string; peerName: string }> {
    const pending = this.offlinePending.get(sessionId);
    if (!pending) throw new Error("No active pairing invite — generate a new invite first");
    const bundle = decodePairingCode(answerCode);
    if (!bundle || bundle.sdp.type !== "answer") {
      throw new Error("Invalid offline answer code");
    }
    this.offlinePending.delete(sessionId);
    if (this.pcs.has(bundle.id)) this.dropPeer(bundle.id);
    const pc = pending.pc;
    const dc = (pc as unknown as { _pendingDc?: RTCDataChannel })._pendingDc;
    this.pcs.set(bundle.id, pc);
    this.manualPeers.set(bundle.id, { id: bundle.id, name: bundle.name });
    this.knownNames.set(bundle.id, bundle.name);
    pc.onconnectionstatechange = () => {
      if (["failed", "disconnected", "closed"].includes(pc.connectionState)) {
        this.dropPeer(bundle.id);
      }
    };
    if (dc) this.wireChannel(bundle.id, dc);
    await pc.setRemoteDescription(bundle.sdp);
    this.rebuild();
    return { peerId: bundle.id, peerName: bundle.name };
  }

  cancelOfflineOffer(sessionId: string): void {
    const pending = this.offlinePending.get(sessionId);
    if (!pending) return;
    this.offlinePending.delete(sessionId);
    try {
      pending.pc.close();
    } catch {
      /* ignore */
    }
  }

  /* ----- timers: healing, pings, gateway advertisements ----- */

  private startTimers(): void {
    if (this.timersStarted) return;
    this.timersStarted = true;
    this.healTimer = window.setInterval(() => {
      this.healTopology();
      this.sendBcHello();
      if (this.ws?.readyState === WebSocket.OPEN) this.hello();
    }, HEAL_INTERVAL_MS);
    this.pingTimer = window.setInterval(() => {
      if (this.channels.size > 0) {
        this.enqueueJson(FrameType.Ping, { ts: Date.now() }, PRIORITY.P5_BACKGROUND);
        this.drain();
      }
    }, PING_INTERVAL_MS);
    this.gwTimer = window.setInterval(() => {
      const state = useNet.getState();
      this.enqueueJson(
        FrameType.GatewayAdv,
        {
          deviceId: getDeviceId(),
          syncSuccess: syncSuccessCounter,
          backlog: state.outboxPending,
          battery: state.battery,
        },
        PRIORITY.P5_BACKGROUND,
      );
      this.drain();
    }, GW_ADV_INTERVAL_MS);
    this.drainTimer = window.setInterval(() => this.drain(), 400);
  }

  /* ----- transport selection: native bridge when present, WebRTC otherwise ----- */

  /** Pick the peer transport once. The Capacitor native bridge (Wi-Fi Direct /
   * nearby discovery) takes over when `window.BeaconNative` is registered;
   * the plain PWA keeps the WebRTC path exactly as before. */
  private initTransport(): void {
    if (this.nativeTransport) return;
    if (nativeBridgeAvailable()) {
      const native = createNativeTransport(() => {
        this.nativeTransport = null;
        this.nativePeers.clear();
        console.warn("[mesh] native transport unavailable, falling back to WebRTC");
        this.rebuild();
      });
      if (native) {
        this.nativeTransport = native;
        native.onFrame((peerId, frame) => {
          this.nativePeers.add(peerId);
          void this.onFrame(peerId, frame);
        });
        native.onPeersChanged(() => this.onNativePeersChanged());
        native.start();
        console.info("[mesh] transport: native-nearby (BeaconNative bridge)");
        return;
      }
    }
    console.info("[mesh] transport: webrtc (portal signalling)");
  }

  /** Public trigger to initialize / retry the native Bluetooth + Wi-Fi Direct
   * Nearby transport after runtime permissions are granted. */
  enableNativeTransport(): void {
    this.initTransport();
  }

  /** Native peer set changed: bootstrap newcomers with full state and refresh health. */
  private onNativePeersChanged(): void {
    const live = this.nativeTransport?.connectedPeers() ?? [];
    this.nativePeers = new Set(live);
    if (live.length > 0) {
      this.broadcastFrame(FrameType.Yjs, Y.encodeStateAsUpdate(this.doc), PRIORITY.P2_INCIDENT);
    }
    this.rebuild();
  }

  /* ----- signalling ----- */

  hello() {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: "hello", id: getDeviceId(), name: myName() }));
    }
  }

  connect() {
    this.initTransport();
    this.startTimers();
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/mesh`;
    try {
      this.ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws.onopen = () => {
      this.backoff = 1000;
      useNet.setState({ conn: "online" });
      this.hello();
    };
    this.ws.onmessage = (e) => {
      let m: {
        t: string;
        peers?: PeerInfo[];
        from?: string;
        data?: unknown;
        event?: StoredEvent;
        error?: string;
      };
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.t === "peers" && m.peers) this.syncPeers(m.peers);
      else if (m.t === "signal" && m.from) void this.onSignal(m.from, m.data);
      else if (m.t === "relay" && m.event) {
        if (verifyEventEnvelope(m.event).ok && !this.events.get(m.event.eventId)) {
          void this.storeEvent(m.event);
        }
      } else if (m.t === "sync.wake") {
        syncTrigger?.();
      } else if (m.t === "error" && m.error === "id already in use") {
        // Stale socket from a fast page reload may still be timing out; retry hello shortly.
        window.setTimeout(() => this.hello(), 2500);
      }
    };
    this.ws.onclose = () => {
      this.candidates = [];
      this.dialing.clear();
      // Keep active P2P WebRTC DataChannels & manually-paired peers alive offline!
      useNet.setState({ conn: "offline", peers: this.mergePeersList() });
      this.scheduleReconnect();
    };
    this.ws.onerror = () => this.ws?.close();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 5000);
  }

  private signal(to: string, data: unknown) {
    this.ws?.send(JSON.stringify({ t: "signal", to, data }));
  }

  /* ----- presence extras ----- */

  async watchBattery() {
    const nav = navigator as Navigator & { getBattery?: () => Promise<any> };
    if (!nav.getBattery) return;
    try {
      const b = await nav.getBattery();
      const update = () => {
        useNet.setState({ battery: Math.round(b.level * 100) });
        onBatteryChange(); // re-derive the power mode from the new level
      };
      update();
      b.addEventListener("levelchange", update);
    } catch {
      /* unsupported */
    }
  }
}

/* ---------------- identity ---------------- */

function myName(): string {
  return useNet.getState().me?.name ?? "";
}

export const mesh = new Mesh();

export function announce(): void {
  mesh.hello();
}
void announce;

export function startNet() {
  mesh.connect();
  void mesh.watchBattery();
}

export function setIdentity(name: string): Me {
  const me = saveMe(name);
  announce();
  return me;
}

/** Chat display names: event authors are device ids; presence + event metadata supply callsigns. */
export function displayName(deviceId: string, senderName?: string): string {
  if (deviceId === getDeviceId()) return myName() || "you";
  if (senderName) return senderName;
  const peer = useNet.getState().peers.find((p) => p.id === deviceId);
  if (peer?.name) return peer.name;
  const checkin = useNet.getState().checkins.find((c) => c.deviceId === deviceId);
  if (checkin?.name) return checkin.name;
  return deviceId.slice(0, 8);
}
