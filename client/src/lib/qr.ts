import {
  QR_PROTOCOL_VERSION,
  qrMaxAgeMs,
  QrEmergencyPayloadSchema,
  type QrEmergencyPayload,
} from "@beacon/shared";
import { deviceIdFromKey, seedFromBase64 } from "@beacon/crypto";
import { createSignedEvent } from "./events";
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
  const event = await createSignedEvent({
    type: "sos.created",
    entityId: `qr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    payload: {
      kind: params.kind,
      lat: params.lat,
      lng: params.lng,
      severity: params.severity,
      category: params.category ?? "other",
      tags: [],
      note: params.note ?? "",
      manualLocation: params.manualLocation ?? false,
    },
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
        kind: params.kind,
        lat: params.lat,
        lng: params.lng,
        severity: params.severity,
        category: params.category ?? "other",
        note: (params.note ?? "").slice(0, 600),
        affectedCount: undefined,
        manualLocation: params.manualLocation ?? false,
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
  return { ok: true, payload: p };
}

/** Import a validated QR payload through the portal (server re-verifies). */
export async function importQrPayload(
  json: string,
): Promise<{ ok: boolean; reason?: string; duplicate?: boolean }> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
  const check = validateQrPayload(raw);
  if (!check.ok) return { ok: false, reason: check.reason };
  if (json.length > 2400) return { ok: false, reason: "payload exceeds QR capacity" };
  try {
    const res = await fetch("/api/sync/qr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: raw }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, reason: body?.error ?? `import failed (HTTP ${res.status})` };
    }
    const body = (await res.json()) as { ok: boolean; duplicate?: boolean };
    // store locally so the reporting device's mesh sees it too
    const { mesh } = await import("./net");
    const verified = check.payload as unknown as import("./events").StoredEvent;
    await mesh.applyServerEvents([verified]);
    useNet.setState((s) => ({
      delivery: { ...s.delivery, [check.payload.payloadId]: "received_by_server" },
    }));
    return { ok: true, duplicate: body.duplicate };
  } catch {
    return { ok: false, reason: "portal unreachable — payload kept for later retry" };
  }
}

/** BarcodeDetector support (Android Chrome / Edge): feature-detected. */
export function barcodeScannerSupported(): boolean {
  return typeof (globalThis as Record<string, unknown>).BarcodeDetector === "function";
}
