import { normalizeGraph, type RoadGraphInput } from "./routing/graph";
import type { RoutingHazard } from "./routing/penalties";
import type { RouteProfile } from "./routing/graph";

/**
 * Main-thread client for the routing Web Worker.
 */

export type RouteEngineResult = {
  ok: boolean;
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
  algorithm: string;
  limitations: string;
  error?: string;
};

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("./routing/worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<{ seq: number } & Record<string, unknown>>) => {
      const { seq: id, ...rest } = e.data;
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        (entry.resolve as (v: unknown) => void)(rest);
      }
    };
    worker.onerror = (e) => {
      for (const [, entry] of pending)
        entry.reject(new Error(e.message || "routing worker failed"));
      pending.clear();
    };
  }
  return worker;
}

function post<T>(message: Record<string, unknown>): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as never, reject });
    getWorker().postMessage({ ...message, seq: id });
  });
}

export async function prepareRouting(
  graphInput: RoadGraphInput,
  hazards: RoutingHazard[],
  nowMs = Date.now(),
): Promise<void> {
  const graph = normalizeGraph(graphInput);
  await post({ cmd: "prepare", graph, hazards, nowMs });
}

export async function routeToWorkerMessage(
  graph: RoadGraphInput,
  hazards: RoutingHazard[],
  query: {
    from: { lat: number; lng: number };
    to: { lat: number; lng: number };
    profile: RouteProfile;
    accessiblePreferred: boolean;
  },
): Promise<RouteEngineResult> {
  await prepareRouting(graph, hazards);
  const res = await post<{ result: RouteEngineResult }>({ cmd: "route", query });
  return res.result;
}

export async function routeAlternatives(
  graph: RoadGraphInput,
  hazards: RoutingHazard[],
  query: {
    from: { lat: number; lng: number };
    to: { lat: number; lng: number };
    profile: RouteProfile;
    accessiblePreferred: boolean;
  },
  count = 2,
): Promise<RouteEngineResult[]> {
  await prepareRouting(graph, hazards);
  const res = await post<{ results: RouteEngineResult[] }>({ cmd: "alternatives", query, count });
  return res.results;
}

export async function recommendShelterViaWorker(
  graph: RoadGraphInput,
  from: { lat: number; lng: number },
  shelters: Array<{
    id: string;
    name: string;
    lat: number;
    lng: number;
    available: number;
    operationalStatus: string;
  }>,
): Promise<{ id: string; name: string; distanceM: number; available: number } | null> {
  await prepareRouting(graph, []);
  const res = await post<{
    recommendation: { id: string; name: string; distanceM: number; available: number } | null;
  }>({
    cmd: "shelter",
    from,
    shelters,
  });
  return res.recommendation;
}
