import {
  prepareEngine,
  route,
  alternativeRoutes,
  recommendShelter,
  type EngineContext,
  type RouteQuery,
} from "./engine";
import type { RoadGraph, RouteProfile } from "./graph";
import type { RoutingHazard } from "./penalties";

/**
 * Routing worker: prepares the hazard-weighted graph once per pack, then
 * answers route queries off the main thread.
 */

let ctx: EngineContext | null = null;

type PrepareMsg = {
  cmd: "prepare";
  graph: RoadGraph;
  hazards: RoutingHazard[];
  nowMs: number;
  blockConfidence?: number;
};
type RouteMsg = { cmd: "route"; query: RouteQuery };
type AlternativesMsg = { cmd: "alternatives"; query: RouteQuery; count?: number };
type ShelterMsg = {
  cmd: "shelter";
  from: { lat: number; lng: number };
  shelters: Array<{
    id: string;
    name: string;
    lat: number;
    lng: number;
    available: number;
    operationalStatus: string;
  }>;
};
type WorkerMessage = PrepareMsg | RouteMsg | AlternativesMsg | ShelterMsg;

export type WorkerResponse =
  | { cmd: "prepared" }
  | { cmd: "route"; result: ReturnType<typeof route> }
  | { cmd: "alternatives"; results: ReturnType<typeof alternativeRoutes> }
  | { cmd: "shelter"; recommendation: ReturnType<typeof recommendShelter> };

self.onmessage = (e: MessageEvent<WorkerMessage & { seq?: number }>) => {
  const seqId = (e.data as { seq?: number }).seq ?? 0;
  const msg = e.data;
  if (msg.cmd === "prepare") {
    ctx = prepareEngine(msg.graph, msg.hazards, {
      nowMs: msg.nowMs,
      blockConfidence: msg.blockConfidence ?? 60,
    });
    (self as unknown as Worker).postMessage({ cmd: "prepared", seq: seqId });
    return;
  }
  if (!ctx) {
    (self as unknown as Worker).postMessage({
      cmd: "route",
      seq: seqId,
      result: {
        ok: false,
        nodeIndexes: [],
        distanceM: 0,
        durationS: 0,
        hazardsOnRoute: [],
        penaltiesApplied: false,
        algorithm: "dijkstra",
        limitations: "graph not prepared",
        error: "not-prepared",
      },
    });
    return;
  }
  if (msg.cmd === "route") {
    (self as unknown as Worker).postMessage({
      cmd: "route",
      seq: seqId,
      result: route(ctx, msg.query),
    });
  } else if (msg.cmd === "alternatives") {
    (self as unknown as Worker).postMessage({
      cmd: "alternatives",
      seq: seqId,
      results: alternativeRoutes(ctx, msg.query, msg.count ?? 2),
    });
  } else if (msg.cmd === "shelter") {
    (self as unknown as Worker).postMessage({
      cmd: "shelter",
      seq: seqId,
      recommendation: recommendShelter(ctx, msg.from, msg.shelters),
    });
  }
};

export type { RoadGraph, RouteProfile, RoutingHazard };
