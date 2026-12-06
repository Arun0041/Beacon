import {
  parseEvent,
  SERVER_ONLY_EVENT_TYPES,
  type ChatMessage,
  type CheckinRecord,
  type DeliveryState,
  type EventEnvelope,
  type EventType,
  type HazardRecord,
  type ShelterRecord,
  type SosRecord,
} from "@beacon/shared";
import {
  deviceIdFromKey,
  seedFromBase64,
  seedToBase64,
  signEvent,
  verifyEvent,
} from "@beacon/crypto";
import { ensureIdentity } from "./identity";
import { getDeviceId, useNet } from "./store";

/**
 * Signed event layer — creation, verification and derived views.
 *
 * Every citizen mutation produces an immutable signed event. Derived views
 * reconstruct report state from event chains (created → amendments →
 * cancelled, plus server-signed status events). Records that predate events
 * (legacy Yjs maps) are surfaced with explicit legacy/unverified status and
 * never silently trusted.
 */

export type StoredEvent = EventEnvelope & {
  /** True when the signature verified (computed lazily, cached). */
  verified: boolean;
  legacy?: boolean;
};

const verificationCache = new Map<string, boolean>();
let serverKeyB64: string | null = null;

/** Cache the portal identity key (GET /api/keys/server). */
export function setServerKey(keyB64: string | null): void {
  serverKeyB64 = keyB64;
  verificationCache.clear();
}

export function getServerKey(): string | null {
  return serverKeyB64;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Full verification: envelope/payload schema, portal-authority for
 * server-only types, identity binding, Ed25519 signature. Results are
 * cached per eventId (events are immutable).
 */
export function verifyEventEnvelope(raw: unknown): VerifyResult {
  const event = parseEvent(raw);
  if (!event) return { ok: false, reason: "malformed envelope or payload" };
  const cached = verificationCache.get(event.eventId);
  if (cached !== undefined)
    return cached ? { ok: true } : { ok: false, reason: "invalid signature" };
  let result: VerifyResult;
  try {
    const isServerOnly = SERVER_ONLY_EVENT_TYPES.includes(event.type);
    const keyBytes = seedFromBase64(event.author.signingPublicKey);
    if (isServerOnly) {
      result =
        serverKeyB64 && event.author.signingPublicKey === serverKeyB64
          ? verifyEvent(raw as Record<string, unknown>, keyBytes)
            ? { ok: true }
            : { ok: false, reason: "invalid portal signature" }
          : { ok: false, reason: "server-only type without portal key" };
    } else if (deviceIdFromKey(keyBytes) !== event.author.deviceId) {
      result = { ok: false, reason: "author identity mismatch" };
    } else {
      result = verifyEvent(raw as Record<string, unknown>, keyBytes)
        ? { ok: true }
        : { ok: false, reason: "invalid signature" };
    }
  } catch {
    result = { ok: false, reason: "verification error" };
  }
  verificationCache.set(event.eventId, result.ok);
  return result;
}

function seqStorageKey(deviceId: string): string {
  return `beacon.seq.${deviceId}`;
}

function readStoredSeq(deviceId: string): number {
  try {
    const raw = localStorage.getItem(seqStorageKey(deviceId));
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function advanceSeqFloor(deviceId: string, nextSeq: number): void {
  try {
    const prev = readStoredSeq(deviceId);
    if (nextSeq > prev) localStorage.setItem(seqStorageKey(deviceId), String(nextSeq));
  } catch {
    /* storage unavailable */
  }
}

export async function createSignedEvent(params: {
  type: EventType;
  entityId: string;
  payload: unknown;
  prevEventId?: string | null;
}): Promise<StoredEvent> {
  const identity = await ensureIdentity();
  // Strictly monotonic across page reloads and offline sessions so the
  // portal's replay guard never rejects new events after a refresh.
  const seqRow = Math.max(highestLocalSeq(), readStoredSeq(identity.deviceId)) + 1;
  advanceSeqFloor(identity.deviceId, seqRow);
  const envelope: Record<string, unknown> = {
    v: 1,
    eventId: `${Date.now().toString(36)}-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`,
    entityId: params.entityId,
    type: params.type,
    incidentId: null,
    author: {
      deviceId: identity.deviceId,
      signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
    },
    payload: params.payload,
    ts: Date.now(),
    seq: seqRow,
    prevEventId: params.prevEventId ?? null,
  };
  const sig = signEvent(envelope, identity.signingPrivateKey);
  return { ...(envelope as unknown as EventEnvelope), sig, verified: true };
}

function highestLocalSeq(): number {
  // The mesh doc owns event storage; the mesh module injects this counter.
  return highestSeqProvider?.() ?? 0;
}

let highestSeqProvider: (() => number) | null = null;
export function setSeqProvider(provider: () => number): void {
  highestSeqProvider = provider;
}

/* ---------------- derived views ---------------- */

export type DerivedViews = {
  sos: SosRecord[];
  hazards: HazardRecord[];
  messages: ChatMessage[];
  checkins: CheckinRecord[];
  shelters: ShelterRecord[];
};

type MutableSos = SosRecord & {
  verified: boolean;
  legacy?: boolean;
  cancelled: boolean;
  revision: number;
  category?: string;
  affectedCount?: number;
  gpsAccuracy?: number;
  manualLocation?: boolean;
  accessibility?: string[];
  preferredLanguage?: string;
  evidenceCount?: number;
  iceSealed?: unknown[];
  authorDevice: string;
  eventId: string;
};

/**
 * Rebuild the UI-facing record views from stored events + legacy maps.
 * Only signature-verified events contribute; legacy records are merged with
 * explicit legacy status. Cancelled reports drop out of active views.
 */
export function buildViews(
  events: EventEnvelope[],
  legacy: {
    sos: SosRecord[];
    hazards: HazardRecord[];
    messages: ChatMessage[];
    checkins: CheckinRecord[];
    shelters: ShelterRecord[];
  },
): DerivedViews {
  const sosById = new Map<string, MutableSos>();
  const hazardsById = new Map<string, HazardRecord & { verified: boolean; legacy?: boolean }>();
  const messages: ChatMessage[] = [];
  const checkins = new Map<string, CheckinRecord>();
  const shelters = new Map<string, ShelterRecord>();
  const ordered = [...events].sort((a, b) => a.seq - b.seq || a.ts - b.ts);

  for (const raw of ordered) {
    const check = verifyEventEnvelope(raw);
    // Quarantine: unverified events never contribute to views (they stay in
    // the doc for forensics but are invisible to the application).
    if (!check.ok) continue;
    const verified = check.ok;
    if (raw.type === "sos.created") {
      const p = raw.payload as Record<string, any>;
      const view: MutableSos = {
        id: raw.entityId,
        kind: p.kind,
        lat: p.lat,
        lng: p.lng,
        severity: p.severity,
        tags: p.tags ?? [],
        note: p.note ?? "",
        origin: raw.author.deviceId,
        status: "open",
        ts: raw.ts,
        ice: null, // sealed medical data never materialises in public views
        verified,
        cancelled: false,
        revision: 0,
        category: p.category,
        affectedCount: p.affectedCount,
        gpsAccuracy: p.gpsAccuracy,
        manualLocation: p.manualLocation,
        accessibility: p.accessibility ?? [],
        preferredLanguage: p.preferredLanguage ?? "",
        evidenceCount: (p.evidence ?? []).length,
        iceSealed: p.iceSealed ?? [],
        authorDevice: raw.author.deviceId,
        eventId: raw.eventId,
      };
      sosById.set(raw.entityId, view);
    } else if (raw.type === "sos.amended" && sosById.has(raw.entityId)) {
      const view = sosById.get(raw.entityId)!;
      const p = raw.payload as Record<string, any>;
      if (p.severity !== undefined) view.severity = p.severity;
      if (p.category !== undefined) view.category = p.category;
      if (p.tags !== undefined) view.tags = p.tags;
      if (p.note !== undefined) view.note = p.note;
      if (p.lat !== undefined) view.lat = p.lat;
      if (p.lng !== undefined) view.lng = p.lng;
      if (p.affectedCount !== undefined) view.affectedCount = p.affectedCount;
      if (p.gpsAccuracy !== undefined) view.gpsAccuracy = p.gpsAccuracy;
      if (p.manualLocation !== undefined) view.manualLocation = p.manualLocation;
      if (p.accessibility !== undefined) view.accessibility = p.accessibility;
      if (p.preferredLanguage !== undefined) view.preferredLanguage = p.preferredLanguage;
      if (p.evidence !== undefined) view.evidenceCount = p.evidence.length;
      view.revision = Math.max(view.revision, p.revision ?? 0);
    } else if (raw.type === "sos.cancelled" && sosById.has(raw.entityId)) {
      sosById.get(raw.entityId)!.cancelled = true;
    } else if (raw.type === "status.changed" && sosById.has(raw.entityId)) {
      // only verified portal events carry operational truth
      if (verified)
        sosById.get(raw.entityId)!.status = (raw.payload as { status: string })
          .status as SosRecord["status"];
    } else if (raw.type === "hazard.created") {
      const p = raw.payload as Record<string, any>;
      hazardsById.set(raw.entityId, {
        id: raw.entityId,
        kind: p.kind,
        lat: p.lat,
        lng: p.lng,
        note: p.note ?? "",
        origin: raw.author.deviceId,
        ts: raw.ts,
        verified,
      });
    } else if (raw.type === "checkin.created") {
      const p = raw.payload as Record<string, any>;
      checkins.set(raw.author.deviceId, {
        deviceId: raw.author.deviceId,
        name: p.name || raw.author.deviceId.slice(0, 8),
        lat: p.lat,
        lng: p.lng,
        ts: raw.ts,
      });
    } else if (raw.type === "chat.message") {
      const p = raw.payload as {
        ch: "general" | "rescue" | "announcements";
        text: string;
        senderName?: string;
      };
      messages.push({
        id: raw.entityId,
        ch: p.ch,
        from: raw.author.deviceId,
        ...(p.senderName ? { senderName: p.senderName } : {}),
        text: p.text,
        ts: raw.ts,
      });
    } else if (raw.type === "shelter.created") {
      const p = raw.payload as { shelter: ShelterRecord };
      shelters.set(p.shelter.id, p.shelter);
    }
  }

  // Legacy (pre-event) records: preserved, explicitly unverified.
  const legacySos = legacy.sos.map<SosRecord>((s) => ({
    ...s,
    verified: false,
    legacy: true,
  })) as SosRecord[];
  const knownLegacyIds = new Set(legacy.sos.map((s) => s.id));
  for (const [id, view] of sosById) {
    if (!knownLegacyIds.has(id)) continue;
    // a verified event chain supersedes its legacy counterpart
    if (view.verified) knownLegacyIds.delete(id);
  }
  const eventSos = [...sosById.values()]
    .filter((v) => !v.cancelled)
    .map((v) => ({ ...v }) as SosRecord);
  const mergedLegacySos = legacySos.filter((s) => knownLegacyIds.has(s.id));

  const eventHazards = [...hazardsById.values()].map((h) => ({ ...h }) as HazardRecord);
  const eventHazardIds = new Set(eventHazards.map((h) => h.id));
  const mergedLegacyHazards = legacy.hazards
    .filter((h) => !eventHazardIds.has(h.id))
    .map((h) => ({ ...h, verified: false, legacy: true }) as HazardRecord);

  return {
    sos: [...eventSos, ...mergedLegacySos],
    hazards: [...eventHazards, ...mergedLegacyHazards],
    messages: [...legacy.messages, ...messages],
    checkins: [...checkins.values()],
    shelters: [...shelters.values()],
  };
}

/* ---------------- delivery evidence ---------------- */

const DELIVERY_ORDER: DeliveryState[] = [
  "saved_locally",
  "shared_with_peers",
  "received_by_server",
  "acknowledged_by_responder",
];

export function raiseDelivery(eventIds: string[], state: DeliveryState): void {
  const current = useNet.getState().delivery;
  const next = { ...current };
  let changed = false;
  for (const id of eventIds) {
    const existing = current[id];
    if (!existing || DELIVERY_ORDER.indexOf(state) > DELIVERY_ORDER.indexOf(existing)) {
      next[id] = state;
      changed = true;
    }
  }
  if (changed) useNet.setState({ delivery: next });
}

export function deliveryFor(entityEventId: string | undefined): DeliveryState | null {
  if (!entityEventId) return null;
  return useNet.getState().delivery[entityEventId] ?? "saved_locally";
}

export function myDeviceId(): string {
  return getDeviceId();
}
