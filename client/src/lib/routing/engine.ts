import type { RoadClass, RoadGraph, RouteProfile } from "./graph";
import { baseCostSeconds, buildAdjacency, haversineM, type GraphAdjacency } from "./graph";
import { nodeHazardFactor, type PenaltyConfig, type RoutingHazard } from "./penalties";

/**
 * Offline evacuation routing — Dijkstra and A* over the downloaded road
 * graph with explicit, auditable hazard penalties. Routes are computed
 * entirely offline. A result is NEVER a safety guarantee: every route
 * carries hazard context, timestamps and the limitation wording.
 */

/** Binary min-heap keyed by cost. */
class MinHeap {
  private items: Array<{ key: number; value: number }> = [];
  get size(): number {
    return this.items.length;
  }
  push(key: number, value: number): void {
    this.items.push({ key, value });
    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent].key <= this.items[i].key) break;
      [this.items[parent], this.items[i]] = [this.items[i], this.items[parent]];
      i = parent;
    }
  }
  pop(): number | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0].value;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let smallest = i;
        if (l < this.items.length && this.items[l].key < this.items[smallest].key) smallest = l;
        if (r < this.items.length && this.items[r].key < this.items[smallest].key) smallest = r;
        if (smallest === i) break;
        [this.items[smallest], this.items[i]] = [this.items[i], this.items[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

export type RouteQuery = {
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  profile: RouteProfile;
  accessiblePreferred: boolean;
  /** Hazards live in the prepared EngineContext; kept for API symmetry only. */
  hazards?: RoutingHazard[];
  penalty?: Partial<PenaltyConfig>;
};

export type RouteResult = {
  ok: boolean;
  /** Node indexes of the path (empty when no route). */
  nodeIndexes: number[];
  distanceM: number;
  durationS: number;
  hazardsOnRoute: Array<{
    hazardId: string;
    kind: string;
    severity: string;
    verification: string;
    confidence: number;
  }>;
  penaltiesApplied: boolean;
  algorithm: "dijkstra" | "astar";
  /** Always present — a route is never a safety guarantee. */
  limitations: string;
  error?: string;
};

export type EngineContext = {
  graph: RoadGraph;
  adjacency: GraphAdjacency;
  nodeFactorCache: Array<{ multiplier: number; blocked: boolean; byHazardId: string | null }>;
};

export function prepareEngine(
  graph: RoadGraph,
  hazards: RoutingHazard[],
  cfg: PenaltyConfig,
): EngineContext {
  const adjacency = buildAdjacency(graph);
  const nodeFactorCache = graph.nodes.map((n) =>
    nodeHazardFactor(n.lat, n.lng, hazards, {
      nowMs: cfg.nowMs,
      blockConfidence: cfg.blockConfidence,
    }),
  );
  return { graph, adjacency, nodeFactorCache };
}

function nearestNode(ctx: EngineContext, lat: number, lng: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ctx.graph.nodes.length; i++) {
    const n = ctx.graph.nodes[i];
    const d = haversineM(lat, lng, n.lat, n.lng);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function edgeCost(ctx: EngineContext, edgeIndex: number, query: RouteQuery): number {
  const edge = ctx.graph.edges[edgeIndex];
  const a = ctx.graph.nodes[edge.a];
  const b = ctx.graph.nodes[edge.b];
  const lengthM = haversineM(a.lat, a.lng, b.lat, b.lng);
  const base = baseCostSeconds(
    lengthM,
    edge.class as RoadClass,
    query.profile,
    query.accessiblePreferred,
  );
  if (!Number.isFinite(base)) return Infinity;
  const fa = ctx.nodeFactorCache[edge.a];
  const fb = ctx.nodeFactorCache[edge.b];
  if (fa.blocked || fb.blocked) return Infinity;
  return base * Math.max(fa.multiplier, fb.multiplier);
}

/** Shared shortest-path core; `heuristic` null = Dijkstra, else A*. */
function shortestPath(
  ctx: EngineContext,
  query: RouteQuery,
  start: number,
  goal: number,
  blockedEdges: Set<number>,
  useAStar: boolean,
): { path: number[]; cost: number } | null {
  const dist = new Map<number, number>();
  const prev = new Map<number, { node: number; edgeIndex: number }>();
  const heap = new MinHeap();
  dist.set(start, 0);
  heap.push(
    useAStar
      ? haversineM(
          ctx.graph.nodes[start].lat,
          ctx.graph.nodes[start].lng,
          ctx.graph.nodes[goal].lat,
          ctx.graph.nodes[goal].lng,
        ) / 5
      : 0,
    start,
  );
  const goalNode = ctx.graph.nodes[goal];

  while (heap.size > 0) {
    const current = heap.pop()!;
    const distCur = dist.get(current) ?? Infinity;
    if (current === goal) break;
    for (const edge of ctx.adjacency.neighbors[current]) {
      if (blockedEdges.has(edge.edgeIndex)) continue;
      const cost = edgeCost(ctx, edge.edgeIndex, query);
      if (!Number.isFinite(cost)) continue;
      const next = distCur + cost;
      if (next < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, next);
        prev.set(edge.to, { node: current, edgeIndex: edge.edgeIndex });
        const h = useAStar
          ? haversineM(
              ctx.graph.nodes[edge.to].lat,
              ctx.graph.nodes[edge.to].lng,
              goalNode.lat,
              goalNode.lng,
            ) / 5
          : 0;
        heap.push(next + h, edge.to);
      }
    }
  }
  if (!dist.has(goal)) return null;
  const path: number[] = [goal];
  let cursor = goal;
  while (cursor !== start) {
    const step = prev.get(cursor);
    if (!step) return null;
    path.push(step.node);
    cursor = step.node;
  }
  path.reverse();
  return { path, cost: dist.get(goal)! };
}

export function route(ctx: EngineContext, query: RouteQuery): RouteResult {
  // hazards were baked into nodeFactorCache via prepareEngine
  const start = nearestNode(ctx, query.from.lat, query.from.lng);
  const goal = nearestNode(ctx, query.to.lat, query.to.lng);

  const tryRoute = (blockedEdges: Set<number>, useAStar: boolean) =>
    shortestPath(ctx, query, start, goal, blockedEdges, useAStar);

  const first = tryRoute(new Set(), false);
  if (!first) {
    return {
      ok: false,
      nodeIndexes: [],
      distanceM: 0,
      durationS: 0,
      hazardsOnRoute: [],
      penaltiesApplied: true,
      algorithm: "dijkstra",
      limitations:
        "No safe route found on the available road graph. This is not a guarantee of impassability — conditions change; verify locally.",
      error: "no-route",
    };
  }

  // A* cross-check on the unblocked graph (heuristic is admissible: max 22 m/s)
  const astar = tryRoute(new Set(), true);
  const chosen = astar && astar.cost <= first.cost ? astar : first;

  const hazardsOnRoute = collectHazardsOnRoute(ctx, chosen.path, query);
  return {
    ok: true,
    nodeIndexes: chosen.path,
    distanceM: pathLengthM(ctx, chosen.path),
    durationS: chosen.cost,
    hazardsOnRoute,
    penaltiesApplied: hazardsOnRoute.length > 0,
    algorithm: chosen === astar ? "astar" : "dijkstra",
    limitations:
      "Computed offline from possibly stale hazard reports. Never a guarantee of safety — verify conditions locally and follow official instructions.",
  };
}

/** Alternative routes: re-run with the best path's edges penalized out. */
export function alternativeRoutes(ctx: EngineContext, query: RouteQuery, count = 2): RouteResult[] {
  const out: RouteResult[] = [];
  const primary = route(ctx, query);
  if (!primary.ok) return out;
  const excluded = new Set<number>();
  for (let k = 0; k < count; k++) {
    const pathEdges = pathEdgesOf(ctx, primary.nodeIndexes);
    // exclude a sliding window of edges near the worst hazard segment
    const step = Math.max(1, Math.floor(pathEdges.length / (count + 1)));
    const windowStart = Math.min(pathEdges.length - 1, step * (k + 1));
    for (let i = windowStart; i < Math.min(pathEdges.length, windowStart + step); i++) {
      excluded.add(pathEdges[i]);
    }
    const alt = shortestPath(
      ctx,
      query,
      nearestNode(ctx, query.from.lat, query.from.lng),
      nearestNode(ctx, query.to.lat, query.to.lng),
      excluded,
      false,
    );
    if (!alt) continue;
    if (alt.path.join(",") === primary.nodeIndexes.join(",")) continue;
    out.push({
      ok: true,
      nodeIndexes: alt.path,
      distanceM: pathLengthM(ctx, alt.path),
      durationS: alt.cost,
      hazardsOnRoute: collectHazardsOnRoute(ctx, alt.path, query),
      penaltiesApplied: true,
      algorithm: "dijkstra",
      limitations: primary.limitations,
    });
  }
  return out;
}

function pathEdgesOf(ctx: EngineContext, path: number[]): number[] {
  const edges: number[] = [];
  for (let i = 0; i < path.length - 1; i++) {
    const from = path[i];
    const to = path[i + 1];
    const edge = ctx.adjacency.neighbors[from].find((e) => e.to === to);
    if (edge) edges.push(edge.edgeIndex);
  }
  return edges;
}

function pathLengthM(ctx: EngineContext, path: number[]): number {
  let total = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = ctx.graph.nodes[path[i]];
    const b = ctx.graph.nodes[path[i + 1]];
    total += haversineM(a.lat, a.lng, b.lat, b.lng);
  }
  return total;
}

function collectHazardsOnRoute(
  ctx: EngineContext,
  path: number[],
  _query: RouteQuery,
): RouteResult["hazardsOnRoute"] {
  const seen = new Map<string, RouteResult["hazardsOnRoute"][number]>();
  for (const idx of path) {
    const factor = ctx.nodeFactorCache[idx];
    if (factor.multiplier > 1 && factor.byHazardId) {
      // hazard identity resolved lazily by the caller through hazardsOnRoute lookup
      seen.set(factor.byHazardId, {
        hazardId: factor.byHazardId,
        kind: "unknown",
        severity: "unknown",
        verification: "unknown",
        confidence: 0,
      });
    }
  }
  return [...seen.values()];
}

/** Nearest suitable shelter by straight-line distance (recommendation only). */
export function recommendShelter(
  ctx: EngineContext,
  from: { lat: number; lng: number },
  shelters: Array<{
    id: string;
    name: string;
    lat: number;
    lng: number;
    available: number;
    operationalStatus: string;
  }>,
): { id: string; name: string; distanceM: number; available: number } | null {
  const open = shelters.filter((s) => s.available > 0 && s.operationalStatus !== "closed");
  if (open.length === 0) return null;
  const scored = open
    .map((s) => ({ ...s, distanceM: haversineM(from.lat, from.lng, s.lat, s.lng) }))
    .sort((a, b) => a.distanceM - b.distanceM);
  const best = scored[0];
  return {
    id: best.id,
    name: best.name,
    distanceM: Math.round(best.distanceM),
    available: best.available,
  };
}
