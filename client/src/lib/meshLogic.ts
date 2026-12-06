import type { DeliveryState } from "@beacon/shared";

/**
 * Pure decision logic for the adaptive partial mesh and sync gateway
 * election — extracted so unit tests can cover the policies without a
 * browser (no IndexedDB / WebRTC in the test environment).
 */

export const MESH_MAX_PEERS = 6;
export const MESH_TARGET_PEERS = 4;

/** Gateway score: proven sync history, low backlog, healthier battery. */
export function gatewayScore(syncSuccess: number, backlog: number, battery: number | null): number {
  return syncSuccess * 3 + Math.max(0, 100 - backlog) / 10 + (battery ?? 50) / 20;
}

/**
 * Gateway election — never mandatory for emergencies. Push when the local
 * device is the best-known gateway, or immediately when any queued event is
 * P0-critical (direct emergency-upload fallback).
 */
export function shouldPushNow(
  myScore: number,
  bestPeerScore: number,
  hasCriticalPending: boolean,
): boolean {
  if (hasCriticalPending) return true;
  return myScore >= bestPeerScore;
}

/**
 * Dial planner for adaptive partial meshing: under the connection cap,
 * never re-dial connected or in-flight peers, and only initiate from the
 * lexicographically smaller id (deterministic negotiation).
 */
export function planDials(params: {
  candidates: Array<{ id: string }>;
  connected: Set<string>;
  dialing: Set<string>;
  myId: string;
  maxPeers?: number;
}): string[] {
  const maxPeers = params.maxPeers ?? MESH_MAX_PEERS;
  const room = maxPeers - params.connected.size;
  if (room <= 0) return [];
  return params.candidates
    .filter((p) => !params.connected.has(p.id) && !params.dialing.has(p.id))
    .filter((p) => params.myId < p.id)
    .slice(0, room)
    .map((p) => p.id);
}

/** Split an oversized JSON payload into ≤maxChars chunks with a batch header. */
export function chunkJson(
  json: string,
  maxChars: number,
): Array<{ b: string; i: number; n: number; d: string }> {
  if (json.length <= maxChars) {
    return [{ b: "", i: 0, n: 1, d: json }];
  }
  const b = Math.random().toString(36).slice(2, 10);
  const n = Math.ceil(json.length / maxChars);
  return Array.from({ length: n }, (_, i) => ({
    b,
    i,
    n,
    d: json.slice(i * maxChars, (i + 1) * maxChars),
  }));
}

export const DELIVERY_ORDER: DeliveryState[] = [
  "saved_locally",
  "shared_with_peers",
  "received_by_server",
  "acknowledged_by_responder",
];

/** Delivery states only ever move forward (evidence-based). */
export function raiseState(current: DeliveryState | undefined, next: DeliveryState): DeliveryState {
  if (!current) return next;
  return DELIVERY_ORDER.indexOf(next) > DELIVERY_ORDER.indexOf(current) ? next : current;
}

/* ---------------- serverless WebRTC QR/code pairing ---------------- */

export type OfflineSignalBundle = {
  v: 1;
  id: string;
  name: string;
  sdp: { type: "offer" | "answer"; sdp: string };
};

const PAIR_PREFIX = "BCN1:";

function toB64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64Url(code: string): string {
  const norm = code.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Encode a serverless WebRTC offer/answer + gathered ICE candidates into a compact code. */
export function encodePairingCode(bundle: OfflineSignalBundle): string {
  return `${PAIR_PREFIX}${toB64Url(JSON.stringify(bundle))}`;
}

/** Decode and validate a serverless WebRTC offer/answer code. */
export function decodePairingCode(raw: string): OfflineSignalBundle | null {
  const trimmed = raw.trim();
  const body = trimmed.startsWith(PAIR_PREFIX) ? trimmed.slice(PAIR_PREFIX.length) : trimmed;
  try {
    const parsed = JSON.parse(fromB64Url(body)) as Partial<OfflineSignalBundle>;
    if (
      parsed?.v !== 1 ||
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.sdp?.sdp !== "string" ||
      (parsed.sdp?.type !== "offer" && parsed.sdp?.type !== "answer")
    ) {
      return null;
    }
    return {
      v: 1,
      id: parsed.id.slice(0, 128),
      name: typeof parsed.name === "string" ? parsed.name.slice(0, 80) : "peer",
      sdp: { type: parsed.sdp.type, sdp: parsed.sdp.sdp },
    };
  } catch {
    return null;
  }
}

/* ---------------- zero-Wi-Fi signed event QR / NFC transfer ---------------- */

const EVENT_PREFIX = "BCE1:";

/** Encode a signed event (chat, location check-in, hazard, SOS) into a compact
 * QR/NFC transfer string (`BCE1:...`). */
export function encodeEventTransfer(event: Record<string, unknown>): string {
  return `${EVENT_PREFIX}${toB64Url(JSON.stringify(event))}`;
}

/** Decode a `BCE1:` signed event transfer string (caller still runs signature verification). */
export function decodeEventTransfer(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(EVENT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(fromB64Url(trimmed.slice(EVENT_PREFIX.length))) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
