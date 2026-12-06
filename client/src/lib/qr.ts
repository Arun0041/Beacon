import {
  QR_PROTOCOL_VERSION,
  qrMaxAgeMs,
  QrEmergencyPayloadSchema,
  type QrEmergencyPayload,
} from "@beacon/shared";
import { deviceIdFromKey, seedFromBase64 } from "@beacon/crypto";
import { createSignedEvent, verifyEventEnvelope, type StoredEvent } from "./events";
import { useNet } from "./store";

/**
 * QR emergency transfer: sign a compact SOS payload, render as QR (qrcode
 * package), import via BarcodeDetector (feature-detected) or file upload.
 * Photos and medical cards are excluded by design — QR size cap.
 */

export async function buildQrPayload(params: {
  kind: "emergency" | "help";
  lat: number;
  lng: number;
  severity: "critical" | "high" | "medium" | "low";
  note?: string;
  category?: string;
  manualLocation?: boolean;
}): Promise<{ payload: QrEmergencyPayload; json: string }> {
  const compactPayload = {
    kind: params.kind,
    lat: params.lat,
    lng: params.lng,
    severity: params.severity,
    category: params.category ?? "other",
    tags: [] as string[],
    note: (params.note ?? "").slice(0, 600),
    manualLocation: params.manualLocation ?? false,
    accessibility: [] as string[],
    preferredLanguage: "",
    evidence: [] as Array<{
      id: string;
      mime: "image/jpeg" | "image/png" | "image/webp";
      dataB64: string;
    }>,
    iceSealed: [] as Array<{
      keyId: string;
      ephemeralPublicKey: string;
      nonce: string;
      ciphertext: string;
    }>,
  };
  const event = await createSignedEvent({
    type: "sos.created",
    entityId: `qr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    payload: compactPayload,
  });
  const payload: QrEmergencyPayload = {
    qrVersion: QR_PROTOCOL_VERSION,
    payloadId: event.eventId,
    deviceId: event.author.deviceId,
    signingPublicKey: event.author.signingPublicKey,
    event: {
      type: "sos.created",
      entityId: event.entityId,
      payload: {
        kind: compactPayload.kind,
        lat: compactPayload.lat,
        lng: compactPayload.lng,
        severity: compactPayload.severity,
        category: compactPayload.category,
        note: compactPayload.note,
        affectedCount: undefined,
        manualLocation: compactPayload.manualLocation,
      },
      ts: event.ts,
      seq: event.seq,
      prevEventId: null,
    },
    sig: event.sig,
    issuedAt: Date.now(),
    expiresAt: Date.now() + qrMaxAgeMs(),
  };
  return { payload, json: JSON.stringify(payload) };
}

/** Reconstruct the canonical EventEnvelope from a validated QR transfer payload. */
export function qrToStoredEvent(p: QrEmergencyPayload): StoredEvent {
  return {
    v: 1,
    eventId: p.payloadId,
    entityId: p.event.entityId,
    type: p.event.type,
    incidentId: null,
    author: {
      deviceId: p.deviceId,
      signingPublicKey: p.signingPublicKey,
    },
    payload: {
      kind: p.event.payload.kind,
      lat: p.event.payload.lat,
      lng: p.event.payload.lng,
      severity: p.event.payload.severity,
      category: p.event.payload.category ?? "other",
      tags: [],
      note: p.event.payload.note ?? "",
      ...(p.event.payload.affectedCount !== undefined
        ? { affectedCount: p.event.payload.affectedCount }
        : {}),
      manualLocation: p.event.payload.manualLocation ?? false,
      accessibility: [],
      preferredLanguage: "",
      evidence: [],
      iceSealed: [],
    },
    ts: p.event.ts,
    seq: p.event.seq,
    prevEventId: p.event.prevEventId ?? null,
    sig: p.sig,
    verified: true,
  };
}

/** Validate an imported QR payload (schema + expiry + identity binding). */
export function validateQrPayload(
  raw: unknown,
): { ok: true; payload: QrEmergencyPayload } | { ok: false; reason: string } {
  const parsed = QrEmergencyPayloadSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "malformed QR payload" };
  const p = parsed.data;
  const now = Date.now();
  if (p.expiresAt < now) return { ok: false, reason: "QR payload expired" };
  if (now - p.issuedAt > qrMaxAgeMs()) return { ok: false, reason: "QR payload too old" };
  try {
    if (deviceIdFromKey(seedFromBase64(p.signingPublicKey)) !== p.deviceId) {
      return { ok: false, reason: "author identity mismatch" };
    }
  } catch {
    return { ok: false, reason: "unparseable author key" };
  }
  const eventCheck = verifyEventEnvelope(qrToStoredEvent(p));
  if (!eventCheck.ok) {
    return { ok: false, reason: eventCheck.reason };
  }
  return { ok: true, payload: p };
}

/**
 * Import a validated QR payload.
 *
 * Works both offline and online:
 *  - Always verifies the Ed25519 signature locally, stores it into the mesh
 *    Y.Doc, broadcasts to P2P peers, and queues it in the data-mule outbox.
 *  - If the portal is reachable, also forwards immediately to /api/sync/qr.
 */
export async function importQrPayload(
  json: string,
): Promise<{ ok: boolean; reason?: string; duplicate?: boolean; queuedOffline?: boolean }> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
  const check = validateQrPayload(raw);
  if (!check.ok) return { ok: false, reason: check.reason };
  if (json.length > 2400) return { ok: false, reason: "payload exceeds QR capacity" };

  const stored = qrToStoredEvent(check.payload);
  const { mesh } = await import("./net");
  await mesh.importRelayedEvent(stored);

  try {
    const res = await fetch("/api/sync/qr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: raw }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return {
        ok: true,
        queuedOffline: true,
        reason: body?.error ?? `saved offline; portal returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as { ok: boolean; duplicate?: boolean };
    useNet.setState((s) => ({
      delivery: { ...s.delivery, [check.payload.payloadId]: "received_by_server" },
    }));
    return { ok: true, duplicate: body.duplicate };
  } catch {
    return { ok: true, queuedOffline: true };
  }
}

/** BarcodeDetector support (Android Chrome / Edge): feature-detected. */
export function barcodeScannerSupported(): boolean {
  return typeof (globalThis as Record<string, unknown>).BarcodeDetector === "function";
}
