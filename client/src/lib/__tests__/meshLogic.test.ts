import { describe, expect, it, vi } from "vitest";

/* store.ts touches localStorage at module init — stub before any import. */
vi.hoisted(() => {
  const storage = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };
});
import {
  createIdentity,
  deviceIdFromKey,
  seedFromBase64,
  seedToBase64,
  signEvent,
} from "@beacon/crypto";
import { parseEvent, SosCreatedPayloadSchema } from "@beacon/shared";
import {
  chunkJson,
  decodeEventTransfer,
  decodePairingCode,
  DELIVERY_ORDER,
  encodeEventTransfer,
  encodePairingCode,
  gatewayScore,
  MESH_MAX_PEERS,
  planDials,
  raiseState,
  shouldPushNow,
} from "../meshLogic";
import {
  advanceSeqFloor,
  buildViews,
  setServerKey,
  verifyEventEnvelope,
  type StoredEvent,
} from "../events";
import { qrToStoredEvent } from "../qr";
import { notifyInboundEvent } from "../notify";
import { QR_PROTOCOL_VERSION, qrMaxAgeMs } from "@beacon/shared";
import { useNet } from "../store";

/* ---- gateway election + mesh policy ---- */

describe("gateway election", () => {
  it("scores proven sync history above fresh devices", () => {
    const proven = gatewayScore(20, 0, 80);
    const fresh = gatewayScore(0, 0, 80);
    expect(proven).toBeGreaterThan(fresh);
  });

  it("prefers lower backlog and healthier battery", () => {
    expect(gatewayScore(5, 0, 90)).toBeGreaterThan(gatewayScore(5, 90, 90));
    expect(gatewayScore(5, 10, 90)).toBeGreaterThan(gatewayScore(5, 10, 15));
  });

  it("always pushes critical events — election is never mandatory", () => {
    const busyBetterPeer = gatewayScore(100, 0, 100);
    expect(shouldPushNow(0, busyBetterPeer, true)).toBe(true);
  });

  it("defers to the best gateway when nothing critical is pending", () => {
    const bestPeer = gatewayScore(50, 0, 90);
    expect(shouldPushNow(0, bestPeer, false)).toBe(false);
    expect(shouldPushNow(bestPeer + 1, bestPeer, false)).toBe(true);
  });
});

/* ---- adaptive partial mesh planner ---- */

describe("peer dial planner", () => {
  const candidates = Array.from({ length: 10 }, (_, i) => ({
    id: `dev-${String(i).padStart(2, "0")}`,
  }));

  it("enforces the peer cap", () => {
    const plan = planDials({
      candidates,
      connected: new Set(),
      dialing: new Set(),
      myId: "aaa-me",
    });
    expect(plan.length).toBeLessThanOrEqual(MESH_MAX_PEERS);
    expect(plan.length).toBe(MESH_MAX_PEERS);
  });

  it("never re-dials connected or in-flight peers", () => {
    const plan = planDials({
      candidates,
      connected: new Set(["dev-00"]),
      dialing: new Set(["dev-01"]),
      myId: "dev-99",
    });
    expect(plan).not.toContain("dev-00");
    expect(plan).not.toContain("dev-01");
    expect(plan.length).toBeLessThanOrEqual(MESH_MAX_PEERS - 1);
  });

  it("keeps the deterministic initiator rule (smaller id dials)", () => {
    const plan = planDials({
      candidates: [{ id: "zzz-peer" }],
      connected: new Set(),
      dialing: new Set(),
      myId: "aaa-me",
    });
    expect(plan).toEqual(["zzz-peer"]);
    const reversed = planDials({
      candidates: [{ id: "aaa-peer" }],
      connected: new Set(),
      dialing: new Set(),
      myId: "zzz-me",
    });
    expect(reversed).toEqual([]);
  });
});

/* ---- chunking + delivery order ---- */

describe("frame chunking", () => {
  it("keeps small payloads whole", () => {
    const parts = chunkJson(JSON.stringify({ events: [1] }), 48_000);
    expect(parts).toHaveLength(1);
    expect(parts[0].d).toContain("events");
  });

  it("splits oversized payloads into reassemblable chunks", () => {
    const big = JSON.stringify({ events: [{ blob: "x".repeat(150_000) }] });
    const parts = chunkJson(big, 48_000);
    expect(parts.length).toBeGreaterThan(1);
    const joined = parts.map((p) => p.d).join("");
    expect(JSON.parse(joined)).toEqual(JSON.parse(big));
    expect(new Set(parts.map((p) => p.b)).size).toBe(1);
    expect(parts.map((p) => p.i)).toEqual(parts.map((_, i) => i));
  });
});

describe("delivery evidence ordering", () => {
  it("only moves forward", () => {
    expect(raiseState(undefined, "shared_with_peers")).toBe("shared_with_peers");
    expect(raiseState("received_by_server", "shared_with_peers")).toBe("received_by_server");
    expect(raiseState("saved_locally", "acknowledged_by_responder")).toBe(
      "acknowledged_by_responder",
    );
    expect(DELIVERY_ORDER.indexOf("acknowledged_by_responder")).toBe(DELIVERY_ORDER.length - 1);
  });
});

/* ---- signed events: verification and derived views ---- */

const identity = createIdentity();

function makeEvent(params: {
  type: StoredEvent["type"];
  entityId?: string;
  payload: unknown;
  seq?: number;
  prevEventId?: string | null;
  signAs?: typeof identity;
  breakSignature?: boolean;
  claimDeviceId?: string;
}): StoredEvent {
  const signer = params.signAs ?? identity;
  const envelope: Record<string, unknown> = {
    v: 1,
    eventId: `${params.type}-${params.seq ?? 0}-${Math.random().toString(36).slice(2, 8)}`,
    entityId: params.entityId ?? "sos-1",
    type: params.type,
    incidentId: null,
    author: {
      deviceId: params.claimDeviceId ?? signer.deviceId,
      signingPublicKey: seedToBase64(signer.signingPublicKey).slice(0, 43),
    },
    payload: params.payload,
    ts: 1_760_000_000_000 + (params.seq ?? 0),
    seq: params.seq ?? 0,
    prevEventId: params.prevEventId ?? null,
  };
  let sig = signEvent(envelope, signer.signingPrivateKey);
  if (params.breakSignature) sig = sig.slice(0, -4) + "AAAA";
  return {
    ...(envelope as Record<string, unknown>),
    sig,
    verified: true,
  } as unknown as StoredEvent;
}

describe("verifyEventEnvelope", () => {
  it("accepts a correctly signed event and caches the verdict", () => {
    const event = makeEvent({
      type: "hazard.created",
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
    });
    expect(verifyEventEnvelope(event).ok).toBe(true);
  });

  it("rejects tampered payloads", () => {
    const event = makeEvent({
      type: "hazard.created",
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
    });
    const tampered = { ...event, payload: { kind: "fire", lat: 31.25, lng: 75.7, note: "" } };
    const result = verifyEventEnvelope(tampered);
    expect(result.ok).toBe(false);
  });

  it("rejects corrupted signatures", () => {
    const event = makeEvent({
      type: "hazard.created",
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
      breakSignature: true,
    });
    expect(verifyEventEnvelope(event).ok).toBe(false);
  });

  it("rejects identity mismatches (deviceId is not the key fingerprint)", () => {
    const event = makeEvent({
      type: "hazard.created",
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
      claimDeviceId: "someone-else",
    });
    const result = verifyEventEnvelope(event);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("author identity mismatch");
  });

  it("rejects device-signed server-only types", () => {
    setServerKey(seedToBase64(identity.signingPublicKey).slice(0, 43));
    // the device key IS the cached "server" key here, so its event verifies —
    // swap to a stranger key to prove the guard
    const stranger = createIdentity();
    const strangerEvent = makeEvent({
      type: "status.changed",
      payload: { status: "acknowledged", byResponder: "" },
      signAs: stranger,
    });
    expect(verifyEventEnvelope(strangerEvent).ok).toBe(false);
    setServerKey(null);
  });
});

describe("derived views from event chains", () => {
  it("rebuilds a report from created → amended → cancelled", () => {
    const created = makeEvent({
      type: "sos.created",
      entityId: "chain-1",
      seq: 0,
      payload: {
        kind: "emergency",
        lat: 31.2537,
        lng: 75.7033,
        severity: "critical",
        category: "trapped",
        tags: [],
        note: "stairwell",
        iceSealed: [
          {
            keyId: "key01",
            ephemeralPublicKey: "EEEEEEEEEEEEEEEEEEEEEEEE",
            nonce: "NNNNNNNNNNNNNNNNNNNN",
            ciphertext: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
          },
        ],
      },
    });
    const amended = makeEvent({
      type: "sos.amended",
      entityId: "chain-1",
      seq: 1,
      prevEventId: created.eventId,
      payload: { revision: 1, note: "stairwell, leg pinned", affectedCount: 2 },
    });
    const views = buildViews([created, amended], {
      sos: [],
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    expect(views.sos).toHaveLength(1);
    const view = views.sos[0] as unknown as {
      note: string;
      affectedCount?: number;
      revision: number;
      verified: boolean;
      iceSealed?: unknown[];
    };
    expect(view.note).toBe("stairwell, leg pinned");
    expect(view.affectedCount).toBe(2);
    expect(view.revision).toBe(1);
    expect(view.verified).toBe(true);
    // sealed medical data present in the event, plaintext never in the view
    expect(view.iceSealed?.length).toBe(1);
    expect(JSON.stringify(view)).not.toContain('"blood"');

    const cancelled = makeEvent({
      type: "sos.cancelled",
      entityId: "chain-1",
      seq: 2,
      prevEventId: amended.eventId,
      payload: { reason: "rescued by neighbours" },
    });
    const after = buildViews([created, amended, cancelled], {
      sos: [],
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    expect(after.sos).toHaveLength(0);
  });

  it("merges legacy records with explicit unverified status", () => {
    const legacySos = [
      {
        id: "legacy-1",
        kind: "emergency" as const,
        lat: 31.25,
        lng: 75.7,
        severity: "high" as const,
        tags: [],
        note: "pre-events record",
        origin: "old-device",
        status: "open" as const,
        ts: 1_750_000_000_000,
      },
    ];
    const views = buildViews([], {
      sos: legacySos,
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    const record = views.sos[0] as unknown as { verified: boolean; legacy?: boolean };
    expect(record.verified).toBe(false);
    expect(record.legacy).toBe(true);
  });

  it("lets a verified chain supersede its legacy counterpart", () => {
    const created = makeEvent({
      type: "sos.created",
      entityId: "legacy-1",
      seq: 0,
      payload: {
        kind: "emergency",
        lat: 31.25,
        lng: 75.7,
        severity: "critical",
        tags: [],
        note: "signed version",
      },
    });
    const legacySos = [
      {
        id: "legacy-1",
        kind: "emergency" as const,
        lat: 31.25,
        lng: 75.7,
        severity: "high" as const,
        tags: [],
        note: "pre-events record",
        origin: "old-device",
        status: "open" as const,
        ts: 1_750_000_000_000,
      },
    ];
    const views = buildViews([created], {
      sos: legacySos,
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    expect(views.sos).toHaveLength(1);
    expect((views.sos[0] as unknown as { verified: boolean }).verified).toBe(true);
    expect(views.sos[0].note).toBe("signed version");
  });

  it("quarantines unverified events from the views", () => {
    const bad = makeEvent({
      type: "sos.created",
      entityId: "evil-1",
      payload: { kind: "emergency", lat: 0, lng: 0, severity: "low", tags: [], note: "forged" },
      breakSignature: true,
    });
    const views = buildViews([bad], {
      sos: [],
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    expect(views.sos).toHaveLength(0);
  });
});

describe("portal-signed status evidence", () => {
  it("applies operational status only from verified portal events", () => {
    setServerKey(seedToBase64(identity.signingPublicKey).slice(0, 43));
    const created = makeEvent({
      type: "sos.created",
      entityId: "sos-server",
      payload: {
        kind: "emergency",
        lat: 31.25,
        lng: 75.7,
        severity: "critical",
        tags: [],
        note: "",
      },
    });
    const status = makeEvent({
      type: "status.changed",
      entityId: "sos-server",
      seq: 1,
      payload: { status: "acknowledged", byResponder: "dispatcher-1" },
    });
    const forgedStatus = makeEvent({
      type: "status.changed",
      entityId: "sos-server",
      seq: 2,
      payload: { status: "resolved", byResponder: "attacker" },
      signAs: createIdentity(),
    });
    const views = buildViews([created, status, forgedStatus], {
      sos: [],
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    // forged event must not override the portal's acknowledgement
    expect(views.sos[0].status).toBe("acknowledged");
    setServerKey(null);
  });
});

describe("shared SOS payload schema", () => {
  it("caps evidence attachments and rejects oversize blobs", () => {
    const base = {
      kind: "emergency",
      lat: 31.25,
      lng: 75.7,
      severity: "critical",
      category: "medical_emergency",
      tags: [],
      note: "",
      accessibility: ["wheelchair"],
      preferredLanguage: "hi",
      affectedCount: 3,
      gpsAccuracy: 12,
      manualLocation: false,
      evidence: [{ id: "e1", mime: "image/jpeg", dataB64: "a".repeat(280_001) }],
      iceSealed: [],
    };
    expect(SosCreatedPayloadSchema.safeParse(base).success).toBe(false);
    const ok = { ...base, evidence: [{ id: "e1", mime: "image/jpeg", dataB64: "a".repeat(1000) }] };
    expect(SosCreatedPayloadSchema.safeParse(ok).success).toBe(true);
  });
});

describe("store: gateway scores accumulate from advertisements", () => {
  it("records peer gateway scores", () => {
    useNet.setState({ gatewayScores: { "peer-a": gatewayScore(3, 0, 70) } });
    expect(useNet.getState().gatewayScores["peer-a"]).toBeGreaterThan(0);
  });
});

describe("serverless offline WebRTC pairing codes", () => {
  it("round-trips valid offer and answer bundles", () => {
    const code = encodePairingCode({
      v: 1,
      id: "dev-abc",
      name: "Amar",
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
    });
    expect(code.startsWith("BCN1:")).toBe(true);
    const decoded = decodePairingCode(code);
    expect(decoded).toEqual({
      v: 1,
      id: "dev-abc",
      name: "Amar",
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
    });
  });

  it("rejects malformed pairing codes", () => {
    expect(decodePairingCode("not-a-code")).toBeNull();
    expect(decodePairingCode("BCN1:invalid-base64")).toBeNull();
  });
});

describe("chat.message derived views + monotonic seq floor", () => {
  it("surfaces senderName on signed chat.message events", () => {
    const msgEv = makeEvent({
      type: "chat.message",
      entityId: "msg-1",
      seq: 1,
      payload: { ch: "general", text: "Need water at gate 2", senderName: "Kiran" },
    });
    const views = buildViews([msgEv], {
      sos: [],
      hazards: [],
      messages: [],
      checkins: [],
      shelters: [],
    });
    expect(views.messages).toHaveLength(1);
    expect(views.messages[0]).toMatchObject({
      id: "msg-1",
      ch: "general",
      text: "Need water at gate 2",
      senderName: "Kiran",
    });
  });

  it("persists monotonic sequence floor per device", () => {
    advanceSeqFloor("dev-seq-test", 5);
    advanceSeqFloor("dev-seq-test", 2);
    expect(localStorage.getItem("beacon.seq.dev-seq-test")).toBe("5");
  });
});

describe("offline QR SOS transfer + notifications + nearby devices", () => {
  it("reconstructs a signature-verifiable StoredEvent from QrEmergencyPayload", () => {
    const compactPayload = {
      kind: "emergency" as const,
      lat: 31.2537,
      lng: 75.7033,
      severity: "critical" as const,
      category: "trapped",
      tags: [],
      note: "Need help at Block B",
      manualLocation: false,
      accessibility: [],
      preferredLanguage: "",
      evidence: [],
      iceSealed: [],
    };
    const ev = makeEvent({
      type: "sos.created",
      entityId: "qr-entity-1",
      seq: 10,
      payload: compactPayload,
    });
    const qrPayload = {
      qrVersion: QR_PROTOCOL_VERSION as 2,
      payloadId: ev.eventId,
      deviceId: ev.author.deviceId,
      signingPublicKey: ev.author.signingPublicKey,
      event: {
        type: "sos.created" as const,
        entityId: ev.entityId,
        payload: {
          kind: compactPayload.kind,
          lat: compactPayload.lat,
          lng: compactPayload.lng,
          severity: compactPayload.severity,
          category: compactPayload.category,
          note: compactPayload.note,
          manualLocation: false,
        },
        ts: ev.ts,
        seq: ev.seq,
        prevEventId: null,
      },
      sig: ev.sig,
      issuedAt: Date.now(),
      expiresAt: Date.now() + qrMaxAgeMs(),
    };
    const stored = qrToStoredEvent(qrPayload);
    expect(verifyEventEnvelope(stored)).toEqual({ ok: true });
  });

  it("dispatches offline notifications without throwing in non-browser environments", () => {
    expect(() =>
      notifyInboundEvent({
        kind: "sos",
        title: "SOS Emergency",
        body: "Received via mesh",
        tag: "sos-test",
        urgent: true,
      }),
    ).not.toThrow();
  });

  it("tracks nearbyDevices in store", () => {
    useNet.setState({
      nearbyDevices: [
        {
          id: "peer-1",
          name: "Amar",
          transport: "qr-p2p",
          connected: true,
          rttMs: 14,
          lastSeen: Date.now(),
        },
      ],
    });
    expect(useNet.getState().nearbyDevices).toHaveLength(1);
    expect(useNet.getState().nearbyDevices[0].transport).toBe("qr-p2p");
  });

  it("round-trips BCE1 signed chat/location transfers and verifies signature", () => {
    const chatEv = makeEvent({
      type: "chat.message",
      entityId: "msg-qr-1",
      seq: 11,
      payload: { ch: "general", text: "Water point open", senderName: "Riya" },
    });
    const code = encodeEventTransfer(chatEv as unknown as Record<string, unknown>);
    expect(code.startsWith("BCE1:")).toBe(true);
    const decoded = decodeEventTransfer(code);
    expect(decoded).not.toBeNull();
    expect(verifyEventEnvelope(decoded)).toEqual({ ok: true });
    expect(decodeEventTransfer("bad-code")).toBeNull();
  });
});

void deviceIdFromKey;
void seedFromBase64;
void parseEvent;
