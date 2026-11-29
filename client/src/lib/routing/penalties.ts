import type { HazardGeometry, HazardVerification } from "@beacon/shared";
import { haversineM } from "./graph";

/**
 * Hazard-aware edge cost model. Every penalty is explicit and auditable —
 * the route result reports which penalties applied. Confirmed impassable
 * roads (responder-verified blocked_road / damaged_bridge) are excluded
 * entirely; everything else is a weighted avoidance.
 */

export type RoutingHazard = {
  hazardId: string;
  kind: string;
  geometry: HazardGeometry;
  severity: "critical" | "high" | "medium" | "low";
  verification: HazardVerification;
  confidence: number; // 0..100
  observedAtMs: number;
};

export type PenaltyConfig = {
  nowMs: number;
  /** Confirmation threshold above which a blocked road is fully excluded. */
  blockConfidence: number;
};

const BASE_MULTIPLIER: Record<HazardVerification, number> = {
  reported: 1.5,
  corroborated: 2.5,
  responder_verified: 5,
  cleared: 1, // verified clear — no penalty
  expired: 1.2, // stale, mild uncertainty
};

const SEVERITY_BOOST: Record<string, number> = {
  critical: 2,
  high: 1.5,
  medium: 1,
  low: 0.5,
};

/** Uncertainty: penalties decay as information goes stale (6 h half-ish). */
function freshnessFactor(observedAtMs: number, nowMs: number): number {
  const ageH = Math.max(0, (nowMs - observedAtMs) / 3_600_000);
  return Math.max(0.4, 1 - ageH / 12);
}

/** Point-to-segment distance in metres (approximate planar at local scale). */
function pointSegmentDistanceM(
  pLat: number,
  pLng: number,
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number,
): number {
  const dx = (bLng - aLng) * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180)) * 111_320;
  const dy = (bLat - aLat) * 111_320;
  const px = (pLng - aLng) * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180)) * 111_320;
  const py = (pLat - aLat) * 111_320;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px, py);
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
  return Math.hypot(px - t * dx, py - t * dy);
}

/** Distance in metres from a point to a hazard geometry. */
export function distanceToGeometry(lat: number, lng: number, geometry: HazardGeometry): number {
  if (geometry.shape === "point") {
    return Math.max(0, haversineM(lat, lng, geometry.lat, geometry.lng) - geometry.radiusM);
  }
  if (geometry.shape === "segment") {
    return Math.max(
      0,
      pointSegmentDistanceM(
        lat,
        lng,
        geometry.from.lat,
        geometry.from.lng,
        geometry.to.lat,
        geometry.to.lng,
      ) - geometry.widthM,
    );
  }
  // polygon: negative distance means inside
  let inside = false;
  const pts = geometry.points;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].lng;
    const yi = pts[i].lat;
    const xj = pts[j].lng;
    const yj = pts[j].lat;
    const intersect = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  if (inside) return -1;
  return Math.min(...pts.map((p) => haversineM(lat, lng, p.lat, p.lng)));
}

/** Hazard influence on a graph node: multiplier + whether fully blocked. */
export function nodeHazardFactor(
  lat: number,
  lng: number,
  hazards: RoutingHazard[],
  cfg: PenaltyConfig,
): { multiplier: number; blocked: boolean; byHazardId: string | null } {
  let multiplier = 1;
  let blocked = false;
  let byHazardId: string | null = null;
  for (const hazard of hazards) {
    const dist = distanceToGeometry(lat, lng, hazard.geometry);
    const effective = hazard.geometry.shape === "polygon" ? Math.min(dist, 0) : dist;
    if (effective > 60) continue; // beyond the hazard's influence buffer
    const confirmedImpassable =
      hazard.verification === "responder_verified" &&
      (hazard.kind === "blocked_road" ||
        hazard.kind === "damaged_bridge" ||
        hazard.kind === "flooded_road") &&
      hazard.confidence >= cfg.blockConfidence;
    if (confirmedImpassable && effective <= 0) {
      // inside the reported extent of a confirmed impassable obstacle
      return { multiplier: Infinity, blocked: true, byHazardId: hazard.hazardId };
    }
    const base = BASE_MULTIPLIER[hazard.verification] * (SEVERITY_BOOST[hazard.severity] ?? 1);
    const confidenceFactor = 0.5 + hazard.confidence / 100; // low confidence → soft penalty
    const fresh = freshnessFactor(hazard.observedAtMs, cfg.nowMs);
    const add = (base * confidenceFactor * fresh - 1) * 0.5;
    if (add > 0) {
      multiplier += add;
      if (multiplier >= 8) blocked = true; // extreme combined penalty ≈ impassable
      byHazardId = hazard.hazardId;
    }
  }
  return { multiplier, blocked, byHazardId };
}
