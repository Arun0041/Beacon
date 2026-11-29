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
