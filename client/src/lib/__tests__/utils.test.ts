import { beforeAll, describe, expect, it, vi } from "vitest";
import { fmtAgo, fmtCoord, haversineM } from "../geo";
import { getICE, iceSummary, saveICE, type ICE } from "../ice";
import { uid } from "../uid";
import { dismiss, getToasts, subscribeToasts, toast } from "../toast";
import { SyncEnvelopeSchema } from "@beacon/shared";

/* geo/ice/uid run in a browser; in the node test environment we stub the
 * storage surface they use rather than pulling in jsdom. */
const storage = new Map<string, string>();
beforeAll(() => {
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
});

describe("geo", () => {
  it("formats coordinates to five decimals", () => {
    expect(fmtCoord(31.25371)).toBe("31.25371");
  });

  it("computes a known haversine distance (LPU campus ~1km apart)", () => {
    const a: [number, number] = [31.2537, 75.7033];
    const b: [number, number] = [31.2537, 75.715];
    const d = haversineM(a, b);
    // 0.0117° of longitude at 31.25°N ≈ 1.11 km
    expect(d).toBeGreaterThan(1000);
    expect(d).toBeLessThan(1250);
  });

  it("returns zero for identical points", () => {
    expect(haversineM([10, 10], [10, 10])).toBe(0);
  });

  it("formats relative age with sensible units", () => {
    expect(fmtAgo(Date.now() - 5_000)).toMatch(/5s ago/);
    expect(fmtAgo(Date.now() - 120_000)).toMatch(/2m ago/);
    expect(fmtAgo(Date.now() - 7_200_000)).toMatch(/2h ago/);
  });
});

describe("ice", () => {
  const card: ICE = {
    blood: "O-",
    allergies: "penicillin",
    conditions: "asthma",
    contact: "Mom",
    phone: "15550001",
  };

  it("round-trips a card through storage", () => {
    saveICE(card);
    expect(getICE()).toEqual(card);
  });

  it("summarizes only the populated fields", () => {
    expect(iceSummary(card)).toContain("Blood O-");
    expect(iceSummary(card)).toContain("Allergies: penicillin");
    expect(iceSummary({ ...card, allergies: "" })).not.toContain("Allergies");
    expect(iceSummary(null)).toBe("");
  });

  it("treats the placeholder dash as no blood type", () => {
    expect(iceSummary({ ...card, blood: "—" })).not.toContain("Blood");
  });
});

describe("uid", () => {
  it("produces UUID-shaped identifiers", () => {
    const id = uid();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(uid()).not.toBe(id);
  });
});

describe("toast store", () => {
  it("adds, exposes and dismisses toasts; listeners are notified", () => {
    const seen: number[] = [];
    const unsub = subscribeToasts(() => seen.push(getToasts().length));
    const id = toast("SOS broadcasting", undefined, "error");
    expect(getToasts().some((t) => t.id === id)).toBe(true);
    dismiss(id);
    expect(getToasts().some((t) => t.id === id)).toBe(false);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    unsub();
  });
});

describe("local sync envelope validation (client side of the contract)", () => {
  it("accepts a minimal payload with defaults", () => {
    const parsed = SyncEnvelopeSchema.parse({ deviceId: "dev-1" });
    expect(parsed.sos).toEqual([]);
  });

  it("rejects oversized arrays before spending bandwidth", () => {
    const big = { deviceId: "d", sos: Array.from({ length: 501 }, () => ({})) };
    expect(SyncEnvelopeSchema.safeParse(big).success).toBe(false);
  });
});
