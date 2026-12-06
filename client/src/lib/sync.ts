import { SERVER_ONLY_EVENT_TYPES, SyncV2PushSchema, type DeliveryState } from "@beacon/shared";
import type { StoredEvent } from "./events";
import { seedFromBase64, verifyEvent } from "@beacon/crypto";
import { api } from "./api";
import { mesh, noteSyncSuccess, registerSyncTrigger } from "./net";
import {
  gatewayScore as gatewayScorePolicy,
  shouldPushNow as shouldPushNowPolicy,
} from "./meshLogic";
import { getDeviceId, useNet } from "./store";
import { getServerKey, setServerKey } from "./events";
import {
  getCursor,
  markAttempted,
  markFailed,
  markReceived,
  partitionRetry,
  pendingBatch,
  recordSyncFailure,
  recordSyncSuccess,
  setCursor,
  shouldDeferSync,
} from "./outbox";

/**
 * Data-mule sync, protocol v2.
 *
 * Incremental: pushes only outbox events awaiting server receipts and pulls
 * only events past the stored cursor. Every accepted event gets a portal-
 * signed receipt which is verified locally before the delivery state may
 * claim "received by server" — unless the portal key is unavailable, in which
 * case acceptance is recorded at the honest lower bound and never claimed as
 * acknowledged. Bounded batches, backoff with jitter and duplicate
 * suppression at both ends keep recovery from a partition cheap.
 *
 * Gateway election: devices advertise sync history/backlog/battery over the
 * mesh; the best-scoring device pushes the neighbourhood's data (its Y.Doc
 * already holds every event it gossiped). Election is NEVER mandatory — any
 * device holding P0 (critical) events pushes directly regardless.
 */

const INTERVAL = 15000;
let busy = false;
let pendingTrigger = false;
let mySyncSuccess = 0;

export function triggerSync(): void {
  if (busy) {
    pendingTrigger = true;
    return;
  }
  void tick();
}

export function startSync() {
  registerSyncTrigger(triggerSync);
  void tick();
  setInterval(() => void tick(), INTERVAL);
}

async function tick(): Promise<void> {
  if (busy) {
    pendingTrigger = true;
    return;
  }
  busy = true;
  try {
    const health = await api.health();
    const protocol = (health as { protocol?: number }).protocol ?? 1;
    useNet.setState({ serverProtocol: protocol });

    if (protocol >= 2) {
      await refreshServerKey();
      await pullEvents();
      await pushOutbox();
    } else {
      // Legacy portal (pre-event server): push plain records, push-only.
      await legacySync();
    }
    useNet.setState({ serverOnline: true, lastSync: Date.now() });
  } catch (err) {
    // silent offline is normal, but the reason must be diagnosable
    console.warn("[sync] tick failed:", err instanceof Error ? err.message : err);
    recordSyncFailure();
    useNet.setState({ serverOnline: false });
  } finally {
    busy = false;
    if (pendingTrigger) {
      pendingTrigger = false;
      void tick();
    }
  }
}

async function refreshServerKey(): Promise<void> {
  try {
    const key = await api.serverKey();
    if (key?.signingPublicKey) setServerKey(key.signingPublicKey);
    // a failed fetch never overwrites a good cached key with null — the
    // cached key keeps receipt/event verification working through hiccups
  } catch {
    /* transient — keep whatever key we already hold */
  }
}

/* ---------------- incremental pull ---------------- */

async function pullEvents(): Promise<void> {
  let cursor = await getCursor();
  for (let page = 0; page < 10; page++) {
    const res = await api.pullEvents(cursor);
    const events = res.events as unknown as StoredEvent[];
    await mesh.applyServerEvents(events);
    // Evidence: events the portal already holds are server-received.
    for (const ev of events) {
      if (ev.author.deviceId === getDeviceId()) raiseDelivery(ev.eventId, "received_by_server");
    }
    // Without the portal key, server-signed events cannot be verified and are
    // quarantined by the mesh. Do NOT advance the cursor past them — they are
    // re-pulled next cycle once the key is available (duplicate suppression
    // makes re-application safe). Invalid signatures with the key present are
    // dropped as rejected above; that path may advance normally.
    if (!getServerKey() && events.some((ev) => SERVER_ONLY_EVENT_TYPES.includes(ev.type))) break;
    cursor = res.cursor;
    await setCursor(cursor);
    if (res.drained || events.length === 0) break;
  }
}

function raiseDelivery(eventId: string, state: DeliveryState): void {
  useNet.setState((s) => {
    const order: DeliveryState[] = [
      "saved_locally",
      "shared_with_peers",
      "received_by_server",
      "acknowledged_by_responder",
    ];
    const existing = s.delivery[eventId];
    if (existing && order.indexOf(existing) >= order.indexOf(state)) return s;
    return { delivery: { ...s.delivery, [eventId]: state } };
  });
}

/* ---------------- outbox push + receipts ---------------- */

async function pushOutbox(): Promise<void> {
  if (shouldDeferSync()) return;
  const pending = await pendingBatch();
  if (pending.length === 0) return;
  // Items past the retry ceiling stay queued as failed (never deleted — no
  // data loss) and are skipped here until conditions change.
  const { pushable } = partitionRetry(pending);
  if (pushable.length === 0) return;
  if (!shouldPushNow(pushable)) return;

  const removals = mesh.takeRemoved();
  const body = SyncV2PushSchema.parse({
    protocol: 2,
    deviceId: getDeviceId(),
    events: pushable.map((p) => p.event),
    removed: removals,
  });
  try {
    // Every push attempt counts, success or failure — this is what feeds the
    // failed-state ceiling.
    await markAttempted(pushable);
    const result = await api.syncV2(body);
    // Verify receipts against the cached portal key before claiming delivery.
    const pubKey = getServerKey();
    const acceptedIds: string[] = [];
    for (const receipt of result.receipts) {
      if (pubKey) {
        if (verifyEvent(receipt as unknown as Record<string, unknown>, seedFromBase64(pubKey))) {
          acceptedIds.push(receipt.eventId);
        }
      } else {
        // Key unavailable: the portal accepted the event over an
        // authenticated transport but the receipt cannot be verified
        // offline. Record the honest lower bound (received_by_server) —
        // never an acknowledged state that was not verified.
        acceptedIds.push(receipt.eventId);
      }
    }
    if (acceptedIds.length > 0) {
      await markReceived(acceptedIds);
      for (const id of acceptedIds) raiseDelivery(id, "received_by_server");
    }
    if (result.rejected?.length > 0) {
      const permanentReasons = [
        "bad signature",
        "malformed",
        "author identity mismatch",
        "sequence replay",
      ];
      const permIds = result.rejected
        .filter((r) => permanentReasons.some((p) => r.reason.includes(p)))
        .map((r) => r.eventId);
      if (permIds.length > 0) await markFailed(permIds);
    }
    mySyncSuccess += 1;
    noteSyncSuccess();
    recordSyncSuccess();
  } catch {
    recordSyncFailure();
  }
}

/**
 * Gateway election — non-mandatory by design. Push when: isolated from peers,
 * no peer has proven a better gateway score, or when any queued event is P0
 * (critical bypass) or real-time chat.
 */
function shouldPushNow(pending: Array<{ event: { type?: string } }>): boolean {
  const state = useNet.getState();
  if (state.meshHealth.peerCount === 0) return true;
  const hasCriticalOrChat = pending.some((p) => {
    const type = p.event.type;
    return (
      type === "sos.created" ||
      type === "sos.amended" ||
      type === "sos.cancelled" ||
      type === "chat.message"
    );
  });
  const myScore = gatewayScorePolicy(mySyncSuccess, state.outboxPending, state.battery);
  const bestPeer = Object.values(state.gatewayScores).reduce((max, v) => Math.max(max, v), -1);
  // Policy in meshLogic.ts: critical bypass + best-known-gateway election.
  return shouldPushNowPolicy(myScore, bestPeer, hasCriticalOrChat);
}

/* ---------------- legacy portal fallback ---------------- */

async function legacySync(): Promise<void> {
  const state = useNet.getState();
  const removed = mesh.takeRemoved().map((r) => r.entityId);
  await api.sync({
    deviceId: getDeviceId(),
    sos: state.sos.filter((s) => !s.verified),
    hazards: state.hazards.filter((h) => !(h as { verified?: boolean }).verified),
    checkins: state.checkins,
    removed,
  });
}
