import { describe, expect, it, vi } from "vitest";

// outbox imports the zustand store, which reads localStorage at module init
vi.hoisted(() => {
  const storage = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };
});
import { MAX_ATTEMPTS, partitionRetry, type PendingEvent } from "../outbox";
import type { EventEnvelope } from "@beacon/shared";

function envelope(eventId: string): EventEnvelope {
  return {
    v: 1,
    eventId,
    entityId: "entity-1",
    type: "chat.message",
    incidentId: null,
    author: { deviceId: "device-1", signingPublicKey: "k".repeat(43) },
    payload: {},
    ts: 0,
    seq: 0,
    prevEventId: null,
    sig: "s".repeat(64),
  };
}

function item(eventId: string, attempts: number, failed?: boolean): PendingEvent {
  return {
    event: envelope(eventId),
    state: "shared_with_peers",
    queuedAt: 0,
    attempts,
    ...(failed !== undefined ? { failed } : {}),
  };
}

describe("outbox retry ceiling", () => {
  it("attempts below the ceiling stay pushable", () => {
    const { pushable, failed } = partitionRetry([item("a", 0), item("b", MAX_ATTEMPTS - 1)]);
    expect(pushable.map((p) => p.event.eventId)).toEqual(["a", "b"]);
    expect(failed).toEqual([]);
  });

  it("items at or past the attempt ceiling are parked as failed, never deleted", () => {
    const stuck = item("stuck", MAX_ATTEMPTS);
    const old = item("old", MAX_ATTEMPTS + 5);
    const { pushable, failed } = partitionRetry([stuck, old]);
    expect(pushable).toEqual([]);
    expect(failed.map((p) => p.event.eventId)).toEqual(["stuck", "old"]);
    // still intact for later inspection/replay — no data loss
    expect(stuck.event.eventId).toBe("stuck");
  });

  it("the failed flag parks an item regardless of the attempt count", () => {
    const { pushable, failed } = partitionRetry([item("flagged", 1, true)]);
    expect(pushable).toEqual([]);
    expect(failed.map((p) => p.event.eventId)).toEqual(["flagged"]);
  });

  it("partitions a mixed batch while preserving push order", () => {
    const batch = [
      item("fresh-1", 0),
      item("stuck", MAX_ATTEMPTS),
      item("fresh-2", 2),
      item("flagged", 0, true),
    ];
    const { pushable, failed } = partitionRetry(batch);
    expect(pushable.map((p) => p.event.eventId)).toEqual(["fresh-1", "fresh-2"]);
    expect(failed.map((p) => p.event.eventId)).toEqual(["stuck", "flagged"]);
  });
});
