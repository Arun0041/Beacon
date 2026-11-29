import { describe, expect, it } from "vitest";
import { runOne, scenarioConfig } from "../experiment.js";

describe("mesh simulator", () => {
  it("is deterministic for a given seed (identical metrics on re-run)", () => {
    const a = runOne(scenarioConfig("plain", 25, "adaptive", 7, 120_000));
    const b = runOne(scenarioConfig("plain", 25, "adaptive", 7, 120_000));
    // wallMs measures real execution time — the only legitimately
    // non-reproducible field; all simulated state must match exactly.
    const { wallMs: _wa, ...restA } = a;
    const { wallMs: _wb, ...restB } = b;
    expect(restB).toEqual(restA);
  });

  it("different seeds produce different runs", () => {
    const a = runOne(scenarioConfig("plain", 25, "adaptive", 1, 120_000));
    const b = runOne(scenarioConfig("plain", 25, "adaptive", 2, 120_000));
    expect(a.sosLatencyAvgMs).not.toEqual(b.sosLatencyAvgMs);
  });

  it("delivers most SOS in a connected plain scenario", () => {
    const m = runOne(scenarioConfig("plain", 50, "adaptive", 3, 180_000));
    expect(m.sosDeliveryRate).toBeGreaterThan(0.5);
    expect(m.sosLatencyP50Ms).not.toBeNull();
    // duplicates are caught by the production dedup model
    expect(m.duplicatesDropped).toBeGreaterThan(0);
  });

  it("full mesh has near-universal coverage but far more overhead than adaptive", () => {
    const full = runOne(scenarioConfig("plain", 40, "full", 5, 180_000));
    const adaptive = runOne(scenarioConfig("plain", 40, "adaptive", 5, 180_000));
    expect(full.coverageAvg).toBeGreaterThanOrEqual(adaptive.coverageAvg);
    expect(full.overheadBytesPerEvent).toBeGreaterThan(adaptive.overheadBytesPerEvent);
  });

  it("models the production dial planner peer cap", () => {
    const m = runOne(scenarioConfig("plain", 100, "adaptive", 11, 120_000));
    // adaptive mesh caps connections per device; average concurrency must
    // stay well below the full-mesh ceiling of n*(n-1)/2
    expect(m.connectionsTimeAvg).toBeLessThan(400);
  });

  it("gateway failover scenario reports failover duration", () => {
    const m = runOne(scenarioConfig("failover", 50, "adaptive", 4, 120_000));
    expect(m.gatewayFailoverMs).not.toBeNull();
    expect(m.gatewayFailoverMs!).toBeLessThan(120_000);
  });
});
