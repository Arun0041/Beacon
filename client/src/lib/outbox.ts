import { openDB, type IDBPDatabase } from "idb";
import type { DeliveryState, EventEnvelope } from "@beacon/shared";
import { useNet } from "./store";

/**
 * Persistent outgoing queue: events awaiting server acknowledgement live in
 * IndexedDB and survive reloads/crashes. Bounded batches, duplicate
 * suppression and exponential backoff with jitter keep a partitioned
 * neighbourhood from hammering a recovering portal.
 */

const DB_NAME = "beacon-outbox";
const STORE = "pending";
const META = "meta"; // out-of-line keys: cursor + misc state
const CURSOR_KEY = "server-cursor";
const MAX_BATCH = 100;

let dbPromise: Promise<IDBPDatabase> | null = null;
function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 2, {
      upgrade(d, _old, _new, tx) {
        if (!d.objectStoreNames.contains(STORE)) {
          d.createObjectStore(STORE, { keyPath: "event.eventId" });
        }
        if (!d.objectStoreNames.contains(META)) {
          d.createObjectStore(META);
          void tx; // schema-only upgrade
        }
      },
    });
  }
  return dbPromise;
}

/** Push-attempt ceiling: an item that failed this many attempts is parked as
 * failed — it stays queued (never deleted, no data loss) and the push loop
 * skips it until conditions change. */
export const MAX_ATTEMPTS = 8;

export type PendingEvent = {
  event: EventEnvelope;
  /** Delivery evidence accumulated offline. */
  state: DeliveryState;
  queuedAt: number;
  attempts: number;
  /** True once attempts hit MAX_ATTEMPTS — surfaced in the UI as failed. */
  failed?: boolean;
};

export async function enqueue(event: EventEnvelope): Promise<void> {
  const d = await db();
  const existing = (await d.get(STORE, event.eventId)) as PendingEvent | undefined;
  if (existing) return; // duplicate suppression
  await d.put(STORE, {
    event,
    state: "shared_with_peers",
    queuedAt: Date.now(),
    attempts: 0,
  } satisfies PendingEvent);
  await updateDepth();
}

export async function pendingBatch(limit = MAX_BATCH): Promise<PendingEvent[]> {
  const d = await db();
  const all = (await d.getAll(STORE)) as PendingEvent[];
  return all.sort((a, b) => a.event.ts - b.event.ts || a.event.seq - b.event.seq).slice(0, limit);
}

export async function pendingCount(): Promise<number> {
  const d = await db();
  return d.count(STORE);
}

export async function markReceived(eventIds: string[]): Promise<void> {
  const d = await db();
  for (const id of eventIds) await d.delete(STORE, id);
  await updateDepth();
}

export async function markFailed(eventIds: string[]): Promise<void> {
  const d = await db();
  for (const id of eventIds) {
    const item = (await d.get(STORE, id)) as PendingEvent | undefined;
    if (!item) continue;
    item.attempts = MAX_ATTEMPTS;
    item.failed = true;
    await d.put(STORE, item);
  }
  await updateDepth();
}

export async function markAttempted(batch: PendingEvent[]): Promise<void> {
  const d = await db();
  for (const item of batch) {
    item.attempts += 1;
    if (item.attempts >= MAX_ATTEMPTS) item.failed = true;
    await d.put(STORE, item);
  }
  await updateDepth();
}

export async function peekFailed(attempts: number): Promise<PendingEvent[]> {
  const d = await db();
  const all = (await d.getAll(STORE)) as PendingEvent[];
  return all.filter((p) => p.attempts >= attempts || p.failed === true);
}

/** Split a fetched batch into what the push loop should attempt now and what
 * is parked as failed (past the retry ceiling). Pure — unit-tested. */
export function partitionRetry(pending: PendingEvent[]): {
  pushable: PendingEvent[];
  failed: PendingEvent[];
} {
  const pushable: PendingEvent[] = [];
  const failed: PendingEvent[] = [];
  for (const p of pending) {
    if (p.failed || p.attempts >= MAX_ATTEMPTS) failed.push(p);
    else pushable.push(p);
  }
  return { pushable, failed };
}

/* ---------------- backoff + cursor ---------------- */

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 30_000;
let consecutiveFailures = 0;
let nextAttemptAt = 0;

export function recordSyncFailure(): void {
  consecutiveFailures += 1;
  const base = Math.min(BACKOFF_BASE_MS * 2 ** consecutiveFailures, BACKOFF_CAP_MS);
  const jitter = base * (0.8 + Math.random() * 0.4);
  nextAttemptAt = Date.now() + jitter;
}

export function recordSyncSuccess(): void {
  consecutiveFailures = 0;
  nextAttemptAt = 0;
}

export function shouldDeferSync(): boolean {
  return Date.now() < nextAttemptAt;
}

export function backoffMs(): number {
  return Math.max(0, nextAttemptAt - Date.now());
}

/** Server event-log cursor for incremental pulls. */
export async function getCursor(): Promise<number> {
  const d = await db();
  return ((await d.get(META, CURSOR_KEY)) as number | undefined) ?? 0;
}

export async function setCursor(cursor: number): Promise<void> {
  const d = await db();
  await d.put(META, cursor, CURSOR_KEY);
}

async function updateDepth(): Promise<void> {
  useNet.setState({
    outboxPending: await pendingCount(),
    outboxFailed: (await peekFailed(MAX_ATTEMPTS)).length,
  });
}
