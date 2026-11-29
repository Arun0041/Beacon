export type Pt = { id: string; lat: number; lng: number; severity: string };

/** Great-circle distance in metres. */
export function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export type Cluster = {
  id: number;
  size: number;
  centroid: { lat: number; lng: number };
  radius: number;
  severities: Record<string, number>;
};

/**
 * DBSCAN over geographic points, distances in metres.
 * O(n^2) neighbourhood queries — fine for the volumes a single
 * incident area produces; swap for PostGIS when data grows.
 */
export type DbscanOptions = {
  /** Only cluster observations newer than this many ms (freshness filter). */
  timeWindowMs?: number;
  nowMs?: number;
  /** Cluster radius override; defaults to epsM. */
  epsOverrideM?: number;
};

/** Cluster evolution: compare two cluster sets and classify change. */
export type ClusterChange = "new" | "growing" | "shrinking" | "stable" | "gone";

export function clusterEvolution(
  before: Cluster[],
  after: Cluster[],
): Array<{ id: number; change: ClusterChange; sizeBefore: number; sizeAfter: number }> {
  const matched = new Set<number>();
  const out: Array<{ id: number; change: ClusterChange; sizeBefore: number; sizeAfter: number }> =
    after.map((a) => {
      let bestIdx = -1;
      let bestDist = Infinity;
      before.forEach((b, i) => {
        const d = Math.hypot(
          (a.centroid.lat - b.centroid.lat) * 111_320,
          (a.centroid.lng - b.centroid.lng) * 111_320 * Math.cos((a.centroid.lat * Math.PI) / 180),
        );
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      });
      if (bestIdx === -1 || bestDist > 500)
        return { id: a.id, change: "new" as const, sizeBefore: 0, sizeAfter: a.size };
      matched.add(bestIdx);
      const b = before[bestIdx];
      const delta = a.size - b.size;
      return {
        id: a.id,
        change:
          delta > 0
            ? ("growing" as const)
            : delta < 0
              ? ("shrinking" as const)
              : ("stable" as const),
        sizeBefore: b.size,
        sizeAfter: a.size,
      };
    });
  before.forEach((b, i) => {
    if (!matched.has(i))
      out.push({ id: b.id, change: "gone" as const, sizeBefore: b.size, sizeAfter: 0 });
  });
  return out;
}

/** Geographic sector summaries: grid buckets with severity totals. */
export function sectorSummary(
  points: Pt[],
  bbox: [number, number, number, number],
  gridN = 6,
): Array<{ sector: string; count: number; critical: number }> {
  const [minLng, minLat, maxLng, maxLat] = bbox;
  const dLng = (maxLng - minLng) / gridN || 1;
  const dLat = (maxLat - minLat) / gridN || 1;
  const cells = new Map<string, { count: number; critical: number }>();
  for (const p of points) {
    const gx = Math.min(gridN - 1, Math.max(0, Math.floor((p.lng - minLng) / dLng)));
    const gy = Math.min(gridN - 1, Math.max(0, Math.floor((p.lat - minLat) / dLat)));
    const key = `${String.fromCharCode(65 + gx)}${gy + 1}`;
    const cell = cells.get(key) ?? { count: 0, critical: 0 };
    cell.count += 1;
    if (p.severity === "critical") cell.critical += 1;
    cells.set(key, cell);
  }
  return [...cells.entries()]
    .map(([sector, v]) => ({ sector, ...v }))
    .sort((a, b) => b.count - a.count);
}

export type PtWithTime = Pt & { ts?: number };

export function dbscan(
  points: Pt[],
  epsM: number,
  minPts: number,
  options: DbscanOptions = {},
): Cluster[] {
  // freshness filter: stale observations fall outside the analysis window
  const effective = options.timeWindowMs
    ? points.filter(
        (p) =>
          (options.nowMs ?? Date.now()) - ((p as PtWithTime).ts ?? options.nowMs ?? Date.now()) <=
          options.timeWindowMs!,
      )
    : points;
  const pts = effective;
  const n = pts.length;
  const labels: number[] = new Array(n).fill(-2); // -2 unvisited, -1 noise
  let clusterId = 0;

  // Grid spatial hash: bucket points into cells of edge ≈ eps and only test
  // the 3×3 neighbouring cells. Turns the O(n²) neighbour scan into
  // O(n · neighbours-in-3x3-cells) with IDENTICAL membership results (the
  // cell edge ≥ eps guarantees no eps-neighbour can live outside the 3×3
  // block). Measured: 5000 points 19.3s → sub-second (see research/benchmarks).
  const latCell = epsM / 111_320; // metres per degree latitude
  // conservative longitude cell: use the dataset's most extreme latitude so
  // a cell edge is >= eps metres at every point in the dataset
  let maxAbsLat = 0;
  for (const p of pts) maxAbsLat = Math.max(maxAbsLat, Math.abs(p.lat));
  const lngCell =
    epsM / (111_320 * Math.max(0.01, Math.cos((Math.min(89, maxAbsLat) * Math.PI) / 180)));
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const key = `${Math.floor(pts[i].lat / latCell)}:${Math.floor(pts[i].lng / lngCell)}`;
    const b = buckets.get(key);
    if (b) b.push(i);
    else buckets.set(key, [i]);
  }
  const cellOf = (i: number): [number, number] => [
    Math.floor(pts[i].lat / latCell),
    Math.floor(pts[i].lng / lngCell),
  ];

  const neighbours = (i: number): number[] => {
    const out: number[] = [];
    const [cx, cy] = cellOf(i);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const b = buckets.get(`${cx + dx}:${cy + dy}`);
        if (!b) continue;
        for (const j of b) {
          if (j === i) continue;
          if (haversine(pts[i].lat, pts[i].lng, pts[j].lat, pts[j].lng) <= epsM) {
            out.push(j);
          }
        }
      }
    }
    return out;
  };

  const centroidOf = (idx: number[]) => {
    let lat = 0;
    let lng = 0;
    for (const i of idx) {
      lat += pts[i].lat;
      lng += pts[i].lng;
    }
    return { lat: lat / idx.length, lng: lng / idx.length };
  };

  for (let i = 0; i < n; i++) {
    if (labels[i] !== -2) continue;
    const nbrs = neighbours(i);
    if (nbrs.length + 1 < minPts) {
      labels[i] = -1;
      continue;
    }
    const cid = clusterId++;
    labels[i] = cid;
    const queue = [...nbrs];
    while (queue.length > 0) {
      const j = queue.shift()!;
      if (labels[j] === -1) labels[j] = cid; // noise -> border point
      if (labels[j] !== -2) continue;
      labels[j] = cid;
      const jNbrs = neighbours(j);
      if (jNbrs.length + 1 >= minPts) queue.push(...jNbrs);
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    if (labels[i] >= 0) {
      const g = groups.get(labels[i]) ?? [];
      g.push(i);
      groups.set(labels[i], g);
    }
  }

  const clusters: Cluster[] = [];
  for (const idx of groups.values()) {
    const centroid = centroidOf(idx);
    let radius = 0;
    const severities: Record<string, number> = {};
    for (const i of idx) {
      radius = Math.max(radius, haversine(centroid.lat, centroid.lng, pts[i].lat, pts[i].lng));
      severities[pts[i].severity] = (severities[pts[i].severity] ?? 0) + 1;
    }
    clusters.push({
      id: clusters.length,
      size: idx.length,
      centroid,
      radius: Math.max(radius, 60),
      severities,
    });
  }
  return clusters.sort((a, b) => b.size - a.size);
}
