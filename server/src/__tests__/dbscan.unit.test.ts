import { describe, expect, it } from "vitest";
import { clusterEvolution, dbscan, haversine, sectorSummary, type Pt } from "../dbscan.js";

function pt(id: string, lat: number, lng: number, severity = "high"): Pt {
  return { id, lat, lng, severity };
}

describe("DBSCAN clustering", () => {
  it("groups nearby reports and keeps distant ones separate", () => {
    const pts = [
      pt("a1", 31.2537, 75.7033),
      pt("a2", 31.254, 75.7036), // ~40 m from a1
      pt("a3", 31.2542, 75.704), // chain-adjacent
      pt("b1", 31.63, 76.21), // ~55 km away — separate cluster/noise
    ];
    const clusters = dbscan(pts, 150, 2);
    const big = clusters.find((c) => c.size >= 3);
    expect(big).toBeDefined();
    // distant point is not absorbed into the dense cluster
    const allMembers = clusters.reduce((acc, c) => acc + c.size, 0);
    expect(allMembers).toBe(3);
  });

  it("never produces negative or NaN geometry", () => {
    const clusters = dbscan([pt("x", 0, 0), pt("y", 0.0001, 0.0001), pt("z", -90, 180)], 100, 2);
    for (const c of clusters) {
      expect(Number.isFinite(c.centroid.lat)).toBe(true);
      expect(Number.isFinite(c.centroid.lng)).toBe(true);
      expect(c.radius).toBeGreaterThanOrEqual(0);
    }
  });

  it("is deterministic for identical inputs", () => {
    const pts = Array.from({ length: 40 }, (_, i) =>
      pt(`p${i}`, 31.25 + (i % 5) * 0.001, 75.7 + Math.floor(i / 5) * 0.001),
    );
    const a = dbscan(pts, 200, 3);
    const b = dbscan(pts, 200, 3);
    expect(b).toEqual(a);
  });

  it("respects the freshness time window when provided", () => {
    const now = Date.now();
    const pts = [
      { id: "fresh1", lat: 31.25, lng: 75.7, severity: "high", ts: now - 1000 },
      { id: "fresh2", lat: 31.2501, lng: 75.7001, severity: "high", ts: now - 2000 },
      { id: "stale", lat: 31.2502, lng: 75.7002, severity: "high", ts: now - 999_999 },
    ];
    const clusters = dbscan(pts, 200, 2, { timeWindowMs: 60_000, nowMs: now });
    // the stale observation must not count toward cluster membership
    expect(clusters.reduce((acc, c) => acc + c.size, 0)).toBeLessThanOrEqual(2);
  });
});

describe("haversine", () => {
  it("matches known great-circle distances", () => {
    // ~111 km per degree of latitude
    const d = haversine(31, 75, 32, 75);
    expect(d).toBeGreaterThan(109_000);
    expect(d).toBeLessThan(113_000);
    expect(haversine(31.25, 75.7, 31.25, 75.7)).toBe(0);
  });
});

describe("sectorSummary + clusterEvolution", () => {
  it("buckets points into a grid and labels sectors deterministically", () => {
    const pts = [pt("a", 31.251, 75.701), pt("b", 31.2515, 75.7015), pt("c", 31.272, 75.729)];
    const sectors = sectorSummary(pts, [31.25, 75.7, 31.28, 75.73]);
    const total = sectors.reduce((acc, s) => acc + s.count, 0);
    expect(total).toBe(3);
  });

  it("tracks cluster growth between two windows", () => {
    // window 0: one dense pair; window 1: same pair plus a nearby joiner
    const before = dbscan([pt("a", 31.25, 75.7), pt("b", 31.2501, 75.7001)], 150, 2);
    const after = dbscan(
      [pt("a", 31.25, 75.7), pt("b", 31.2501, 75.7001), pt("c", 31.2502, 75.7002)],
      150,
      2,
    );
    const evolution = clusterEvolution(before, after);
    expect(evolution.length).toBe(after.length);
    // the matched cluster grew by one member
    expect(evolution.some((e) => e.change === "growing" && e.sizeAfter === e.sizeBefore + 1)).toBe(
      true,
    );
  });
});
