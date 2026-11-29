import { z } from "zod";
/* Local geo bounds — defined here (not imported from index.js) to avoid an
 * ESM circular-evaluation TDZ: index.ts re-exports this module, so anything
 * imported from index.js would evaluate before index.ts's own consts. */
const LatSchema = z.number().min(-90).max(90);
const LngSchema = z.number().min(-180).max(180);

/**
 * Phase 2 operations schemas: advanced hazards, danger zones, official
 * alerts, rescue teams + missions, shelter operations, relief inventory,
 * and offline map packs.
 */

/* ---------------- advanced hazards ---------------- */

export const HazardKindV2Schema = z.enum([
  "flooded_road",
  "fire",
  "building_collapse",
  "blocked_road",
  "fallen_tree",
  "landslide",
  "damaged_bridge",
  "electrical",
  "flood",
  "rubble",
  "other",
]);
export type HazardKindV2 = z.infer<typeof HazardKindV2Schema>;

export const HazardVerificationSchema = z.enum([
  "reported",
  "corroborated",
  "responder_verified",
  "cleared",
  "expired",
]);
export type HazardVerification = z.infer<typeof HazardVerificationSchema>;

/** Hazard geometry: a point, an affected road segment, or an area polygon. */
export const HazardGeometrySchema = z.discriminatedUnion("shape", [
  z.object({
    shape: z.literal("point"),
    lat: LatSchema,
    lng: LngSchema,
    radiusM: z.number().min(5).max(2000).default(50),
  }),
  z.object({
    shape: z.literal("segment"),
    from: z.object({ lat: LatSchema, lng: LngSchema }),
    to: z.object({ lat: LatSchema, lng: LngSchema }),
    widthM: z.number().min(2).max(200).default(20),
  }),
  z.object({
    shape: z.literal("polygon"),
    // ≤16 vertices, cached bbox enforced server-side
    points: z
      .array(z.object({ lat: LatSchema, lng: LngSchema }))
      .min(3)
      .max(16),
  }),
]);
export type HazardGeometry = z.infer<typeof HazardGeometrySchema>;

export const HazardObservationSchema = z.object({
  hazardId: z.string().min(1).max(64),
  kind: HazardKindV2Schema,
  geometry: HazardGeometrySchema,
  severity: z.enum(["critical", "high", "medium", "low"]),
  observedAt: z.number().int().nonnegative(),
  note: z.string().max(2000).default(""),
  evidenceCount: z.number().int().min(0).max(9).default(0),
  incidentId: z.string().max(64).nullable().default(null),
});
export type HazardObservation = z.infer<typeof HazardObservationSchema>;

export const DANGER_ZONE_KINDS = [
  "official_danger",
  "restricted_area",
  "evacuation_boundary",
] as const;

export const DangerZoneSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(DANGER_ZONE_KINDS),
  name: z.string().min(1).max(120),
  incidentId: z.string().max(64).nullable(),
  points: z
    .array(z.object({ lat: LatSchema, lng: LngSchema }))
    .min(3)
    .max(64),
  authority: z.string().max(120).default(""),
  note: z.string().max(500).default(""),
  createdAt: z.number().int().nonnegative(),
  active: z.boolean().default(true),
});
export type DangerZone = z.infer<typeof DangerZoneSchema>;

/**
 * Transparent confidence: evidence (0..25) + independent observers
 * (0..35, distinct signing keys — self-issued identities never stack)
 * + freshness (0..25, decays over 6 h) + responder verification (0..15).
 */
export const HAZARD_CONFIDENCE_WEIGHTS = {
  evidence: 25,
  independent: 35,
  freshness: 25,
  responder: 15,
} as const;

export function hazardConfidence(params: {
  evidenceCount: number;
  distinctAuthors: number;
  responderVerified: boolean;
  observedAtMs: number;
  nowMs: number;
}): {
  score: number;
  parts: { evidence: number; independent: number; freshness: number; responder: number };
} {
  const W = HAZARD_CONFIDENCE_WEIGHTS;
  const evidence = Math.min(W.evidence, params.evidenceCount * 8);
  const independent = Math.min(W.independent, Math.max(0, params.distinctAuthors - 1) * 12);
  const ageH = Math.max(0, (params.nowMs - params.observedAtMs) / 3_600_000);
  const freshness = Math.round(W.freshness * Math.max(0, 1 - ageH / 6));
  const responder = params.responderVerified ? W.responder : 0;
  const parts = { evidence, independent, freshness, responder };
  return { score: evidence + independent + freshness + responder, parts };
}

/* ---------------- official alerts ---------------- */

export const ALERT_KINDS = [
  "flood_warning",
  "earthquake_info",
  "evacuation_instruction",
  "fire_warning",
  "severe_weather",
  "dangerous_road",
  "shelter_closure",
  "all_clear",
] as const;

export const OfficialAlertSchema = z.object({
  alertId: z.string().min(1).max(64),
  kind: z.enum(ALERT_KINDS),
  title: z.string().min(1).max(160),
  instructions: z.string().max(2000).default(""),
  severity: z.enum(["extreme", "severe", "moderate", "minor"]),
  urgency: z.enum(["immediate", "expected", "future"]),
  certainty: z.enum(["observed", "likely", "possible"]),
  /** Geographic target: centre + radius (simple, documented model). */
  target: z.object({ lat: LatSchema, lng: LngSchema, radiusM: z.number().min(50).max(500_000) }),
  authority: z.string().max(160),
  incidentId: z.string().max(64).nullable().default(null),
  language: z.string().max(16).default("en"),
  /** Draft → review → approved → published → (updated|cancelled|expired). */
  status: z.enum(["draft", "review", "approved", "published", "cancelled", "expired"]),
  version: z.number().int().min(1),
  publishedAt: z.number().int().nonnegative().nullable(),
  expiresAt: z.number().int().nonnegative().nullable(),
  /** Portal Ed25519 signature over the canonical alert minus sig (published alerts only). */
  sig: z.string().max(200).nullable().default(null),
});
export type OfficialAlert = z.infer<typeof OfficialAlertSchema>;

export const AlertInputSchema = OfficialAlertSchema.omit({
  status: true,
  version: true,
  publishedAt: true,
  sig: true,
  expiresAt: true,
}).extend({
  alertId: z.string().max(64).optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
});

/* ---------------- rescue teams + missions ---------------- */

export const TEAM_CAPABILITIES = [
  "medical",
  "evacuation",
  "transport",
  "search_rescue",
  "logistics",
  "shelter_assistance",
] as const;
export type TeamCapability = (typeof TEAM_CAPABILITIES)[number];

export const RescueTeamSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  capabilities: z.array(z.enum(TEAM_CAPABILITIES)).min(1).max(6),
  leaderUserId: z.string().max(64).nullable(),
  memberCount: z.number().int().min(1).max(200),
  onDuty: z.boolean().default(false),
  activeMissionId: z.string().max(64).nullable(),
  stagingLat: LatSchema.nullable(),
  stagingLng: LngSchema.nullable(),
  incidentId: z.string().max(64).nullable(),
  createdAt: z.number().int().nonnegative(),
});

export const MISSION_STATUSES = [
  "unassigned",
  "assigned",
  "accepted",
  "en_route",
  "arrived",
  "assistance_in_progress",
  "completed",
  "blocked",
  "reassigned",
  "cancelled",
  "unsuccessful",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/** Statuses that hold the team (one active mission per team at a time). */
export const ACTIVE_MISSION_STATUSES: MissionStatus[] = [
  "assigned",
  "accepted",
  "en_route",
  "arrived",
  "assistance_in_progress",
];

export const RescueMissionSchema = z.object({
  id: z.string().min(1).max(64),
  incidentId: z.string().max(64).nullable(),
  sosId: z.string().max(64).nullable(),
  title: z.string().min(1).max(160),
  kind: z.enum(TEAM_CAPABILITIES),
  priority: z.enum(["p0", "p1", "p2"]),
  status: z.enum(MISSION_STATUSES),
  teamId: z.string().max(64).nullable(),
  targetLat: LatSchema,
  targetLng: LngSchema,
  note: z.string().max(2000).default(""),
  createdBy: z.string().max(64).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  outcomeNote: z.string().max(500).default(""),
});
export type RescueMission = z.infer<typeof RescueMissionSchema>;

/* ---------------- shelter operations ---------------- */

export const ShelterServicesSchema = z.object({
  medical: z.boolean().default(false),
  sanitation: z.boolean().default(false),
  accessible: z.boolean().default(false),
  food: z.boolean().default(false),
  water: z.boolean().default(false),
  power: z.boolean().default(false),
});
export type ShelterServices = z.infer<typeof ShelterServicesSchema>;

export const ShelterEventSchema = z.object({
  id: z.string().min(1).max(64),
  shelterId: z.string().min(1).max(64),
  /** check_in | check_out | occupancy_adjust | status_change */
  kind: z.enum(["check_in", "check_out", "occupancy_adjust", "status_change"]),
  delta: z.number().int().min(-5000).max(5000).default(0),
  occupancyAfter: z.number().int().min(0),
  note: z.string().max(200).default(""),
  actor: z.string().max(64),
  ts: z.number().int().nonnegative(),
  /** Offline-originated events replay after reconnection. */
  offline: z.boolean().default(false),
});
export type ShelterEvent = z.infer<typeof ShelterEventSchema>;

/* ---------------- relief inventory ---------------- */

export const RELIEF_CATEGORIES = [
  "food",
  "water",
  "medicine",
  "clothing",
  "blankets",
  "hygiene",
  "other",
] as const;

export const ReliefTransactionSchema = z.object({
  id: z.string().min(1).max(64),
  itemId: z.string().min(1).max(64),
  /** stock_in | consume | transfer_out | transfer_in | reserve | release | damage */
  kind: z.enum([
    "stock_in",
    "consume",
    "transfer_out",
    "transfer_in",
    "reserve",
    "release",
    "damage",
    "expire",
  ]),
  quantity: z.number().int().min(1).max(1_000_000),
  actor: z.string().max(64),
  counterparty: z.string().max(120).default(""),
  requestId: z.string().max(64).nullable().default(null),
  expiresAt: z.number().int().nonnegative().nullable().default(null),
  note: z.string().max(300).default(""),
  ts: z.number().int().nonnegative(),
});
export type ReliefTransaction = z.infer<typeof ReliefTransactionSchema>;

export const ReliefRequestSchema = z.object({
  id: z.string().min(1).max(64),
  category: z.enum(RELIEF_CATEGORIES),
  quantity: z.number().int().min(1).max(1_000_000),
  urgency: z.enum(["p0", "p1", "p2"]),
  affectedPopulation: z.number().int().min(0).max(1_000_000).default(0),
  deliveryLat: LatSchema,
  deliveryLng: LngSchema,
  deliveryNote: z.string().max(300).default(""),
  incidentId: z.string().max(64).nullable().default(null),
  requestedBy: z.string().max(64),
  /** open → allocated → preparing → dispatched → delivered → (cancelled) */
  status: z.enum(["open", "allocated", "preparing", "dispatched", "delivered", "cancelled"]),
  itemId: z.string().max(64).nullable().default(null),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

/* ---------------- offline map packs ---------------- */

export const MapPackMetaSchema = z.object({
  packId: z.string().min(1).max(64),
  version: z.number().int().min(1),
  name: z.string().min(1).max(120),
  /** bbox [minLng, minLat, maxLng, maxLat] */
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  /** sha256 of the archive bytes (integrity verification). */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().min(1),
  roadNodes: z.number().int().nonnegative(),
  roadEdges: z.number().int().nonnegative(),
  license: z.string().max(200),
  generatedAt: z.number().int().nonnegative(),
  /** "synthetic" demo data or "osm" real data — never mix them silently. */
  provenance: z.enum(["synthetic", "osm"]),
});
export type MapPackMeta = z.infer<typeof MapPackMetaSchema>;
