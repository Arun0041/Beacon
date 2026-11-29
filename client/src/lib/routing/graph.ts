/**
 * Offline road-graph model — part of the beacon-map-pack archive.
 * Node ids are dense integers; edges reference node indexes.
 */

export type RoadClass = "motorway" | "primary" | "secondary" | "residential" | "path" | "steps";

export type RoadNode = { id: number; lat: number; lng: number };
export type RoadEdge = { a: number; b: number; class: RoadClass; name?: string };

export type RoadGraphInput = {
  nodes: RoadNode[];
  edges: Array<{ a: number; b: number; class: string; name?: string }>;
};

export type RoadGraph = {
  nodes: RoadNode[];
  edges: RoadEdge[];
};

/** metres between two [lat, lng] points (haversine, shared formula). */
export function haversineM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** Walking speed (m/s) by road class. */
const WALK_SPEED: Record<RoadClass, number> = {
  motorway: 0, // no pedestrian access
  primary: 1.25,
  secondary: 1.25,
  residential: 1.3,
  path: 1.1,
  steps: 0.7,
};

/** Vehicle speed (m/s) by road class. */
const VEHICLE_SPEED: Record<RoadClass, number> = {
  motorway: 22,
  primary: 14,
  secondary: 10,
  residential: 7,
  path: 0, // not drivable
  steps: 0,
};

export type RouteProfile = "walking" | "vehicle";

export function profileSpeed(cls: RoadClass, profile: RouteProfile): number {
  const table = profile === "walking" ? WALK_SPEED : VEHICLE_SPEED;
  return table[cls];
}

/** Base traversal cost in seconds; Infinity when the profile cannot pass. */
export function baseCostSeconds(
  edgeLengthM: number,
  cls: RoadClass,
  profile: RouteProfile,
  accessiblePreferred: boolean,
): number {
  const speed = profileSpeed(cls, profile);
  if (speed <= 0) return Infinity;
  let cost = edgeLengthM / speed;
  if (accessiblePreferred && cls === "steps") cost *= 6; // strong avoidance, not exclusion
  return cost;
}

export type GraphAdjacency = {
  neighbors: Array<Array<{ to: number; edgeIndex: number; lengthM: number }>>;
};

/** Normalize a loose pack graph (string classes) into the strict model. */
export function normalizeGraph(input: RoadGraphInput): RoadGraph {
  const classes: RoadClass[] = ["motorway", "primary", "secondary", "residential", "path", "steps"];
  return {
    nodes: input.nodes,
    edges: input.edges.map((e) => ({
      a: e.a,
      b: e.b,
      class: (classes.includes(e.class as RoadClass) ? e.class : "residential") as RoadClass,
      name: e.name,
    })),
  };
}

/** Build an adjacency list once; reused across every route query. */
export function buildAdjacency(graph: RoadGraph): GraphAdjacency {
  const neighbors: GraphAdjacency["neighbors"] = graph.nodes.map(() => []);
  graph.edges.forEach((edge, edgeIndex) => {
    const a = graph.nodes[edge.a];
    const b = graph.nodes[edge.b];
    if (!a || !b) return;
    const lengthM = haversineM(a.lat, a.lng, b.lat, b.lng);
    neighbors[edge.a].push({ to: edge.b, edgeIndex, lengthM });
    neighbors[edge.b].push({ to: edge.a, edgeIndex, lengthM });
  });
  return { neighbors };
}
