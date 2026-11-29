/* global Buffer, console, URL */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Demo map-pack generator — SYNTHETIC demonstration data over the LPU /
 * Phagwara area. Deliberately NOT OSM-derived: it is reproducible offline,
 * licence-free and clearly labelled `provenance: "synthetic"`.
 *
 * Real region packs: export OSM data for the target bbox (e.g. via
 * overpass-turbo or osmium), convert to the same graph/GeoJSON shape, then
 * run this script with `--input real.json`. Real packs carry
 * provenance "osm" and must display the ODbL attribution
 * ("© OpenStreetMap contributors").
 *
 * Pack format (beacon-map-pack v1):
 *   { meta, style, layers: {roads, water, amenities}, graph, search }
 * PMTiles: for raster/vector tile archives built with protomaps or
 * tilemaker, see docs/OFFLINE_MAPS.md — the client reads .pmtiles through
 * the pmtiles MapLibre protocol with the same manager.
 */

const CENTRE = { lat: 31.2537, lng: 75.7033 }; // LPU campus, Phagwara
const BBOX = [75.68, 31.23, 75.73, 31.28]; // [minLng, minLat, maxLng, maxLat]

let seed = 42;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

// --- synthetic road network: grid + ring + spokes around the campus ---
const nodes = [];
const edges = [];
const nodeIndex = new Map();

function addNode(lat, lng) {
  const key = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  if (nodeIndex.has(key)) return nodeIndex.get(key);
  const id = nodes.length;
  nodes.push({ id, lat, lng });
  nodeIndex.set(key, id);
  return id;
}

function addEdge(a, b, cls, name) {
  if (a === b) return;
  edges.push({ a, b, class: cls, name });
}

// arterial grid: 8 x 8 blocks over the bbox
const GRID = 8;
const latStep = (BBOX[3] - BBOX[1]) / GRID;
const lngStep = (BBOX[2] - BBOX[0]) / GRID;
const gridIds = [];
for (let i = 0; i <= GRID; i++) {
  gridIds.push([]);
  for (let j = 0; j <= GRID; j++) {
    const jitter = (v) => (v * 0.35 - 0.175) * Math.min(latStep, lngStep);
    const id = addNode(
      BBOX[1] + i * latStep + jitter(rand()),
      BBOX[0] + j * lngStep + jitter(rand()),
    );
    gridIds[i].push(id);
  }
}
for (let i = 0; i <= GRID; i++) {
  for (let j = 0; j <= GRID; j++) {
    if (j < GRID) {
      const major = j % 3 === 0;
      addEdge(
        gridIds[i][j],
        gridIds[i][j + 1],
        major ? "primary" : "residential",
        major ? "Grand Trunk Road" : `Block ${i}-${j} street`,
      );
    }
    if (i < GRID) {
      const major = i % 4 === 2;
      addEdge(
        gridIds[i][j],
        gridIds[i + 1][j],
        major ? "secondary" : "residential",
        major ? "LPU campus road" : `Sector ${j} lane`,
      );
    }
  }
}
// ring road (diagonal secondary loop)
for (let k = 0; k < GRID; k++) {
  addEdge(gridIds[2][k], gridIds[2][k + 1], "secondary", "Ring Road");
  addEdge(gridIds[6][k], gridIds[6][k + 1], "secondary", "Ring Road");
}
// a few footpaths and one stairway (accessibility test points)
for (let k = 0; k < 6; k++) {
  addEdge(gridIds[3][k], gridIds[4][k], "path", "Campus footpath");
}
addEdge(gridIds[1][1], gridIds[2][1], "steps", "Temple steps");

// --- water + amenity geometry ---
const water = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Phagwara canal" },
      geometry: {
        type: "LineString",
        coordinates: Array.from({ length: 12 }, (_, i) => [
          BBOX[0] + i * lngStep * 1.1,
          BBOX[1] + 0.015 + Math.sin(i) * 0.002,
        ]),
      },
    },
  ],
};

function point(lat, lng, kind, name) {
  return {
    type: "Feature",
    properties: { kind, name },
    geometry: { type: "Point", coordinates: [lng, lat] },
  };
}

const hospitalLat = CENTRE.lat + 0.012;
const hospitalLng = CENTRE.lng + 0.014;
const evacA = { lat: CENTRE.lat - 0.008, lng: CENTRE.lng - 0.01 };
const evacB = { lat: CENTRE.lat + 0.02, lng: CENTRE.lng - 0.012 };
const relief = { lat: CENTRE.lat - 0.014, lng: CENTRE.lng + 0.016 };

const amenities = {
  type: "FeatureCollection",
  features: [
    point(hospitalLat, hospitalLng, "hospital", "Phagwara Civil Hospital (demo)"),
    point(evacA.lat, evacA.lng, "evacuation_point", "Evacuation point A (demo)"),
    point(evacB.lat, evacB.lng, "evacuation_point", "Evacuation point B (demo)"),
    point(relief.lat, relief.lng, "relief_centre", "Relief centre (demo)"),
    point(CENTRE.lat + 0.004, CENTRE.lng - 0.006, "shelter", "Campus shelter (demo)"),
  ],
};

// --- routing graph ---
const graph = { nodes, edges };

// --- local search index ---
const search = amenities.features.map((f) => ({
  name: f.properties.name,
  kind: f.properties.kind,
  lat: f.geometry.coordinates[1],
  lng: f.geometry.coordinates[0],
}));

// --- offline style: zero external assets (no sprites/glyphs needed — no symbol layers) ---
const style = {
  version: 8,
  name: "Beacon demo offline",
  sources: {
    beacon: { type: "geojson", data: { type: "FeatureCollection", features: [] } }, // replaced by layers at load
  },
  layers: [
    { id: "bg", type: "background", paint: { "background-color": "#20242c" } },
    {
      id: "water",
      type: "line",
      source: "water",
      paint: { "line-color": "#2563eb", "line-width": 3 },
    },
    {
      id: "road-minor",
      type: "line",
      source: "roads",
      filter: ["==", ["get", "class"], "residential"],
      paint: {
        "line-color": "#3d434f",
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1, 16, 4],
      },
    },
    {
      id: "road-major",
      type: "line",
      source: "roads",
      filter: ["in", ["get", "class"], ["literal", ["primary", "secondary", "motorway"]]],
      paint: {
        "line-color": "#5b6474",
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2, 16, 7],
      },
    },
    {
      id: "road-path",
      type: "line",
      source: "roads",
      filter: ["in", ["get", "class"], ["literal", ["path", "steps"]]],
      paint: { "line-color": "#4a5568", "line-width": 1, "line-dasharray": [2, 2] },
    },
    {
      id: "amenity-dot",
      type: "circle",
      source: "amenities",
      paint: {
        "circle-radius": 6,
        "circle-color": [
          "match",
          ["get", "kind"],
          "hospital",
          "#ef4444",
          "evacuation_point",
          "#34d399",
          "relief_centre",
          "#f59e0b",
          "#60a5fa",
        ],
      },
    },
  ],
  glyphless: true, // marker: no symbol layers → no glyph service required offline
};

const graphNodes = graph.nodes.length;
const pack = {
  meta: {
    packId: "phagwara-demo",
    version: 1,
    name: "Phagwara / LPU demo (SYNTHETIC)",
    bbox: BBOX,
    roadNodes: graphNodes,
    roadEdges: edges.length,
    license: "Synthetic demo data generated by Beacon — not real-world cartography",
    generatedAt: Date.now(),
    provenance: "synthetic",
  },
  style,
  layers: { roads: roadsFC(), water, amenities },
  graph,
  search,
};

function roadsFC() {
  return {
    type: "FeatureCollection",
    features: edges.map((e) => ({
      type: "Feature",
      properties: { class: e.class, name: e.name ?? "" },
      geometry: {
        type: "LineString",
        coordinates: [nodes[e.a], nodes[e.b]].map((n) => [n.lng, n.lat]),
      },
    })),
  };
}

const bytes = Buffer.from(JSON.stringify(pack));
const sha = crypto.createHash("sha256").update(bytes).digest("hex");
const outDir = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "../public/packs",
);
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, "phagwara-demo-v1.bmap");
fs.writeFileSync(file, bytes);
console.log(
  JSON.stringify({
    file,
    sizeBytes: bytes.length,
    sha256: sha,
    roadNodes: graphNodes,
    roadEdges: edges.length,
    provenance: "synthetic",
  }),
);
