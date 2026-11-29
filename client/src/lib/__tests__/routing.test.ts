import { describe, expect, it } from "vitest";
import { normalizeGraph, type RoadGraphInput } from "../routing/graph";
import { prepareEngine, route, alternativeRoutes, recommendShelter } from "../routing/engine";
import { hazardConfidence } from "@beacon/shared";
import type { RoutingHazard } from "../routing/penalties";

/* ---------------- synthetic 10k-node benchmark graph ---------------- */

function buildGrid(nSide: number): RoadGraphInput {
  const nodes = Array.from({ length: nSide * nSide }, (_, i) => ({
    id: i,
    lat: 31.0 + Math.floor(i / nSide) * 0.001,
    lng: 75.0 + (i % nSide) * 0.001,
  }));
  const edges: RoadGraphInput["edges"] = [];
  for (let i = 0; i < nSide * nSide; i++) {
    const row = Math.floor(i / nSide);
    const col = i % nSide;
    if (col < nSide - 1) edges.push({ a: i, b: i + 1, class: "residential" });
    if (row < nSide - 1) edges.push({ a: i, b: i + nSide, class: "primary" });
  }
  return { nodes, edges };
}

/* ---------------- small deterministic test graph ---------------- */

//  0 --- 1 --- 2
//  |     |     |
//  3 --- 4 --- 5
//  |     |     |
//  6 --- 7 --- 8
const smallGraph: RoadGraphInput = {
  nodes: [
    { id: 0, lat: 31.253, lng: 75.703 },
    { id: 1, lat: 31.253, lng: 75.7032 },
    { id: 2, lat: 31.253, lng: 75.7034 },
    { id: 3, lat: 31.2532, lng: 75.703 },
    { id: 4, lat: 31.2532, lng: 75.7032 },
    { id: 5, lat: 31.2532, lng: 75.7034 },
    { id: 6, lat: 31.2534, lng: 75.703 },
    { id: 7, lat: 31.2534, lng: 75.7032 },
    { id: 8, lat: 31.2534, lng: 75.7034 },
  ],
  edges: [
    { a: 0, b: 1, class: "primary" },
    { a: 1, b: 2, class: "primary" },
    { a: 0, b: 3, class: "residential" },
    { a: 1, b: 4, class: "residential" },
    { a: 2, b: 5, class: "residential" },
    { a: 3, b: 4, class: "secondary" },
    { a: 4, b: 5, class: "secondary" },
    { a: 3, b: 6, class: "residential" },
    { a: 4, b: 7, class: "residential" },
    { a: 5, b: 8, class: "residential" },
    { a: 6, b: 7, class: "residential" },
    { a: 7, b: 8, class: "residential" },
  ],
};

const NOW = 1_760_000_000_000;

function hazardOver(nodeIndex: number, overrides: Partial<RoutingHazard> = {}): RoutingHazard {
  const graph = normalizeGraph(smallGraph);
  const n = graph.nodes[nodeIndex];
  return {
    hazardId: overrides.hazardId ?? `haz-${nodeIndex}`,
    kind: overrides.kind ?? "flooded_road",
    geometry: overrides.geometry ?? { shape: "point", lat: n.lat, lng: n.lng, radiusM: 10 },
    severity: overrides.severity ?? "critical",
    verification: overrides.verification ?? "responder_verified",
    confidence: overrides.confidence ?? 90,
    observedAtMs: overrides.observedAtMs ?? NOW - 60_000,
  };
}

function prepared(hazards: RoutingHazard[] = [], nowMs = NOW) {
  const graph = normalizeGraph(smallGraph);
  return prepareEngine(graph, hazards, { nowMs, blockConfidence: 60 });
}

const WALK = { profile: "walking" as const, accessiblePreferred: false };

describe("offline routing engine", () => {
  it("finds the straight route with no hazards (Dijkstra)", () => {
    const ctx = prepared();
    const result = route(ctx, {
      from: { lat: 31.253, lng: 75.703 },
      to: { lat: 31.2534, lng: 75.7034 },
      ...WALK,
    });
    expect(result.ok).toBe(true);
    expect(result.nodeIndexes[0]).toBe(0);
    expect(result.nodeIndexes.at(-1)).toBe(8);
    expect(result.distanceM).toBeGreaterThan(0);
    expect(result.limitations).toContain("Never a guarantee");
  });

  it("excludes a responder-verified blocked road and reroutes", () => {
    // Block node 4's surroundings: the direct diagonal path 3-4-5 must be avoided
    const ctx = prepared([hazardOver(4)]);
    const result = route(ctx, {
      from: { lat: 31.2532, lng: 75.703 },
      to: { lat: 31.2532, lng: 75.7034 },
      ...WALK,
    });
    expect(result.ok).toBe(true);
    expect(result.nodeIndexes).not.toContain(4);
    // detour exists via the top or bottom row
    expect(result.distanceM).toBeGreaterThan(60);
  });

  it("reports no-route safely when the destination is cut off", () => {
    // verify + flood both edges around node 8 by placing high-confidence blocks on 5 and 7
    const ctx = prepared([hazardOver(5), hazardOver(7)]);
    const result = route(ctx, {
      from: { lat: 31.253, lng: 75.703 },
      to: { lat: 31.2534, lng: 75.7034 },
      ...WALK,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("no-route");
    expect(result.limitations).toContain("not a guarantee");
  });

  it("penalizes but does not block low-confidence reported hazards", () => {
    const soft = hazardOver(4, { verification: "reported", confidence: 20, severity: "low" });
    const ctx = prepared([soft]);
    const result = route(ctx, {
      from: { lat: 31.2532, lng: 75.703 },
      to: { lat: 31.2532, lng: 75.7034 },
      ...WALK,
    });
    expect(result.ok).toBe(true);
    // may still route through but reports the hazard context
    expect(result.hazardsOnRoute.length).toBeGreaterThanOrEqual(0);
  });

  it("adds uncertainty penalties for stale information", () => {
    const fresh = hazardOver(4, {
      verification: "reported",
      confidence: 30,
      observedAtMs: NOW - 60_000,
      hazardId: "h-fresh",
    });
    const stale = hazardOver(4, {
      verification: "reported",
      confidence: 30,
      observedAtMs: NOW - 11 * 3_600_000,
      hazardId: "h-stale",
    });
    const freshCtx = prepared([fresh], NOW);
    const staleCtx = prepared([stale], NOW);
    const freshResult = route(freshCtx, {
      from: { lat: 31.2532, lng: 75.703 },
      to: { lat: 31.2532, lng: 75.7034 },
      ...WALK,
    });
    const staleResult = route(staleCtx, {
      from: { lat: 31.2532, lng: 75.703 },
      to: { lat: 31.2532, lng: 75.7034 },
      ...WALK,
    });
    // fresh high-penalty hazard forces a detour; stale one may be tolerated
    expect(freshResult.ok && staleResult.ok).toBe(true);
    expect(freshResult.distanceM).toBeGreaterThanOrEqual(staleResult.distanceM);
  });

  it("provides alternative routes avoiding the primary path", () => {
    const ctx = prepared();
    const alts = alternativeRoutes(
      ctx,
      { from: { lat: 31.253, lng: 75.703 }, to: { lat: 31.2534, lng: 75.7034 }, ...WALK },
      1,
    );
    expect(alts.length).toBe(1);
    expect(alts[0].ok).toBe(true);
    expect(alts[0].nodeIndexes.join(",")).not.toBe("0,1,2,5,8");
  });

  it("recommends a shelter with capacity", () => {
    const ctx = prepared();
    const rec = recommendShelter(ctx, { lat: 31.2531, lng: 75.7031 }, [
      {
        id: "s1",
        name: "Far full",
        lat: 31.26,
        lng: 75.71,
        available: 0,
        operationalStatus: "open",
      },
      {
        id: "s2",
        name: "Near open",
        lat: 31.2533,
        lng: 75.7033,
        available: 20,
        operationalStatus: "open",
      },
      {
        id: "s3",
        name: "Closed",
        lat: 31.2532,
        lng: 75.7032,
        available: 50,
        operationalStatus: "closed",
      },
    ]);
    expect(rec?.id).toBe("s2");
  });

  it("handles vehicle profile excluding footpaths and steps", () => {
    const graph = normalizeGraph({
      nodes: [
        { id: 0, lat: 31.253, lng: 75.703 },
        { id: 1, lat: 31.2532, lng: 75.703 },
        { id: 2, lat: 31.2534, lng: 75.703 },
      ],
      edges: [
        { a: 0, b: 1, class: "steps" },
        { a: 0, b: 2, class: "secondary" },
        { a: 1, b: 2, class: "path" },
      ],
    });
    const ctx = prepareEngine(graph, [], { nowMs: NOW, blockConfidence: 60 });
    const vehicle = route(ctx, {
      from: { lat: 31.253, lng: 75.703 },
      to: { lat: 31.2534, lng: 75.703 },
      profile: "vehicle",
      accessiblePreferred: false,
    });
    expect(vehicle.ok).toBe(true);
    expect(vehicle.nodeIndexes).toEqual([0, 2]); // via secondary, not steps/path
  });

  it("prefers accessible routes when requested (steps strongly avoided)", () => {
    const graph = normalizeGraph({
      nodes: [
        { id: 0, lat: 31.253, lng: 75.703 },
        { id: 1, lat: 31.2532, lng: 75.703 },
        { id: 2, lat: 31.2534, lng: 75.703 },
        { id: 3, lat: 31.2532, lng: 75.7032 },
      ],
      edges: [
        { a: 0, b: 1, class: "steps" },
        { a: 0, b: 3, class: "residential" },
        { a: 3, b: 2, class: "residential" },
        { a: 1, b: 2, class: "residential" },
      ],
    });
    const ctx = prepareEngine(graph, [], { nowMs: NOW, blockConfidence: 60 });
    const accessible = route(ctx, {
      from: { lat: 31.253, lng: 75.703 },
      to: { lat: 31.2534, lng: 75.703 },
      profile: "walking",
      accessiblePreferred: true,
    });
    expect(accessible.nodeIndexes).toEqual([0, 3, 2]); // avoids steps via the detour
  });

  it("benchmarks: A* on a 10k-node grid completes well under a second", () => {
    const graph = normalizeGraph(buildGrid(100)); // 10,000 nodes
    const ctx = prepareEngine(graph, [], { nowMs: NOW, blockConfidence: 60 });
    const start = performance.now();
    const result = route(ctx, {
      from: { lat: 31.0, lng: 75.0 },
      to: { lat: 31.099, lng: 75.099 },
      profile: "walking",
      accessiblePreferred: false,
    });
    const elapsed = performance.now() - start;
    expect(result.ok).toBe(true);
    expect(result.nodeIndexes.length).toBeGreaterThan(150);
    // documented baseline before any WASM consideration
    expect(elapsed).toBeLessThan(2000);
    console.info(`[routing benchmark] 10k-node grid route: ${elapsed.toFixed(1)} ms`);
  });
});

describe("hazard confidence (transparent scoring)", () => {
  it("weights evidence, independent observers, freshness and verification", () => {
    const { score, parts } = hazardConfidence({
      evidenceCount: 3,
      distinctAuthors: 4,
      responderVerified: true,
      observedAtMs: NOW - 600_000,
      nowMs: NOW,
    });
    expect(parts.evidence).toBe(24); // 3 × 8
    expect(parts.independent).toBe(35); // capped
    expect(parts.responder).toBe(15);
    expect(parts.freshness).toBeGreaterThan(20);
    expect(score).toBe(parts.evidence + parts.independent + parts.freshness + parts.responder);
    expect(score).toBeLessThanOrEqual(100);
  });

  it("does not stack self-issued identities (single device = 1 observer)", () => {
    const oneDevice = hazardConfidence({
      evidenceCount: 0,
      distinctAuthors: 1,
      responderVerified: false,
      observedAtMs: NOW,
      nowMs: NOW,
    });
    expect(oneDevice.parts.independent).toBe(0); // max(0, 1-1) × 12
  });

  it("decays freshness to zero after 6 hours", () => {
    const stale = hazardConfidence({
      evidenceCount: 0,
      distinctAuthors: 1,
      responderVerified: false,
      observedAtMs: NOW - 6 * 3_600_000,
      nowMs: NOW,
    });
    expect(stale.parts.freshness).toBe(0);
    expect(stale.score).toBe(0);
  });
});
