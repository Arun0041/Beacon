import { describe, expect, it } from "vitest";
import { dbscan, haversine, type Pt } from "../dbscan.js";

const pt = (id: string, lat: number, lng: number, severity = "high"): Pt => ({
  id,
  lat,
  lng,
  severity,
});

describe("haversine", () => {
  it("matches a known great-circle distance", () => {
    // ~111 km per degree of latitude
    const d = haversine(31, 75, 32, 75);
    expect(d).toBeGreaterThan(110_000);
    expect(d).toBeLessThan(112_000);
  });

  it("is zero for identical points", () => {
    expect(haversine(31.25, 75.7, 31.25, 75.7)).toBe(0);
  });
});

describe("dbscan", () => {
  it("returns no clusters for empty input", () => {
    expect(dbscan([], 150, 3)).toEqual([]);
  });

  it("marks a lonely point as noise (below minPts)", () => {
    const clusters = dbscan([pt("a", 31.2537, 75.7033)], 150, 3);
    expect(clusters).toEqual([]);
  });

  it("forms one cluster from tightly grouped points", () => {
    const pts = [
      pt("a", 31.2537, 75.7033),
      pt("b", 31.2538, 75.7034), // ~13 m away
      pt("c", 31.2536, 75.7032),
      pt("d", 31.2539, 75.7035),
    ];
    const clusters = dbscan(pts, 150, 3);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].size).toBe(4);
    expect(clusters[0].severities["high"]).toBe(4);
  });

  it("separates two distinct hotspots", () => {
    const pts = [
      pt("a1", 31.2537, 75.7033),
      pt("a2", 31.2538, 75.7034),
      pt("a3", 31.2536, 75.7032),
      pt("b1", 31.27, 75.72), // >2 km away
      pt("b2", 31.2701, 75.7201),
      pt("b3", 31.2699, 75.7199),
    ];
    const clusters = dbscan(pts, 150, 3);
    expect(clusters).toHaveLength(2);
    expect(clusters.map((c) => c.size).sort((x, y) => y - x)).toEqual([3, 3]);
  });

  it("keeps the radius floor for ultra-tight clusters (rendering sanity)", () => {
    const pts = [pt("a", 31.2537, 75.7033), pt("b", 31.2537, 75.7033), pt("c", 31.2537, 75.7033)];
    const clusters = dbscan(pts, 150, 3);
    expect(clusters[0].radius).toBeGreaterThanOrEqual(60);
  });

  it("counts a border point in the cluster without expanding it", () => {
    // Two core points ~140 m apart, one borderline point 150 m from one of them.
    const pts = [
      pt("core1", 31.2537, 75.7033),
      pt("core2", 31.2547, 75.7033), // ~111 m north
      pt("border", 31.2554, 75.7033), // ~78 m from core2, ~189 m from core1
    ];
    const clusters = dbscan(pts, 150, 3);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].size).toBe(3);
  });
});
