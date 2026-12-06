import { z } from "zod";
/* Local geo bounds — same circular-TDV avoidance as operations.ts. */
const LatSchema = z.number().min(-90).max(90);
const LngSchema = z.number().min(-180).max(180);

/**
 * Phase 3 community schemas: chat channel registry, E2E private messaging,
 * family groups, missing persons, medical field assistance, volunteers,
 * disaster recovery, analytics metrics, and AI structured outputs.
 */

/* ---------------- chat channel registry ---------------- */

/** Channel id grammar: public channels are signed events; private messages
 * are sealed to each recipient's citizen encryption key. */
export const CHAT_PUBLIC_CHANNELS = ["general", "rescue", "announcements"] as const;

export function chatChannelId(a: string, b?: string, c?: string): string {
  if (!b) return a; // public channel
  if (a === "incident" || a === "team" || a === "family") return `${a}:${b}`;
  if (a === "dm" && c) {
    const [x, y] = [b, c].sort();
    return `dm:${x}~${y}`;
  }
  return a;
}

/** Parse a channel id into its kind + scope (null = public channel). */
export function parseChatChannel(
  ch: string,
):
  | { kind: "public"; channel: string }
  | { kind: "incident" | "team" | "family" | "dm"; scopeId: string }
  | null {
  if (!ch.includes(":")) {
    return CHAT_PUBLIC_CHANNELS.includes(ch as never) ? { kind: "public", channel: ch } : null;
  }
  const [kind, rest] = [ch.slice(0, ch.indexOf(":")), ch.slice(ch.indexOf(":") + 1)];
  if (kind === "incident" || kind === "team" || kind === "family") {
    return rest ? { kind, scopeId: rest } : null;
  }
  if (kind === "dm" && rest.includes("~")) {
    return { kind: "dm", scopeId: rest };
  }
  return null;
}

export const CHAT_KINDS = ["chat", "report", "system"] as const;

export const ChatMessagePayloadSchema = z.object({
  ch: z.string().min(1).max(160),
  /** Public messages carry text; sealed private messages leave it empty —
   * plaintext never crosses the wire for private channels. */
  text: z.string().max(2000).default(""),
  /** Optional display callsign of the sender so offline/online peers see names without presence. */
  senderName: z.string().max(80).optional(),
  /** Private messages: sealed envelopes per recipient; plaintext absent. */
  sealed: z
    .array(
      z.object({
        recipientDeviceId: z.string().max(64),
        keyId: z.string().max(32),
        ephemeralPublicKey: z.string().max(100),
        nonce: z.string().max(64),
        ciphertext: z.string().max(8000),
      }),
    )
    .max(12)
    .optional(),
  kind: z.enum(CHAT_KINDS).default("chat"),
});

/* ---------------- citizen key directory ---------------- */

export const CitizenKeySchema = z.object({
  deviceId: z.string().min(1).max(64),
  encryptionPublicKey: z.string().min(43).max(100),
  registeredAt: z.number().int().nonnegative(),
});

/* ---------------- family groups ---------------- */

export const FamilySafetyStatusSchema = z.enum([
  "safe",
  "requesting_assistance",
  "unknown",
  "awaiting_update",
]);
export type FamilySafetyStatus = z.infer<typeof FamilySafetyStatusSchema>;

export const FamilyGroupSchema = z.object({
  groupId: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  createdBy: z.string().max(64),
  createdAt: z.number().int().nonnegative(),
  meetingPoint: z.string().max(200).default(""),
  meetingLat: LatSchema.nullable().default(null),
  meetingLng: LngSchema.nullable().default(null),
});

export const FamilyMemberSchema = z.object({
  groupId: z.string().max(64),
  deviceId: z.string().max(64),
  displayName: z.string().max(80),
  encryptionPublicKey: z.string().min(43).max(100),
  joinedAt: z.number().int().nonnegative(),
  /** Revoked members cannot read future group content. */
  revoked: z.boolean().default(false),
  /** Voluntary location sharing for this member; revocable at any time. */
  shareLocation: z.boolean().default(false),
  role: z.enum(["creator", "member"]),
});

export const FamilyStatusSchema = z.object({
  deviceId: z.string().max(64),
  displayName: z.string().max(80),
  status: FamilySafetyStatusSchema,
  /** Last voluntary location share (null when never shared or revoked). */
  lastLocation: z
    .object({ lat: LatSchema, lng: LngSchema, ts: z.number().int().nonnegative() })
    .nullable(),
  /** Intended shelter name, as declared by the member. */
  intendedShelter: z.string().max(120).nullable(),
  locationFresh: z.boolean(),
  /** ms since the newest evidence; consumers must not treat staleness as safety. */
  evidenceAgeMs: z.number().int().nonnegative(),
});

export const FamilyInviteSchema = z.object({
  groupId: z.string().max(64),
  token: z.string().min(8).max(64),
  createdBy: z.string().max(64),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  usedBy: z.string().max(64).nullable().default(null),
});

/* ---------------- missing persons ---------------- */

export const MISSING_CASE_STATES = [
  "reported",
  "under_review",
  "verified",
  "potential_match",
  "contacted",
  "reunited",
  "closed",
  "withdrawn",
] as const;

export const MissingCaseSchema = z.object({
  caseId: z.string().min(1).max(64),
  personName: z.string().min(1).max(120),
  approximateAge: z.number().int().min(0).max(120).nullable(),
  description: z.string().max(2000).default(""),
  assistanceRequirements: z.string().max(500).default(""),
  lastSeenLat: LatSchema.nullable(),
  lastSeenLng: LngSchema.nullable(),
  lastSeenTime: z.number().int().nonnegative().nullable(),
  photoDataB64: z.string().max(200_000).nullable().default(null),
  /** children / vulnerable individuals get restricted visibility */
  vulnerable: z.boolean().default(false),
  reporterDeviceId: z.string().max(64),
  reportedByUserId: z.string().max(64).nullable().default(null),
  incidentId: z.string().max(64).nullable().default(null),
  state: z.enum(MISSING_CASE_STATES),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CaseSightingSchema = z.object({
  sightingId: z.string().max(64),
  caseId: z.string().max(64),
  lat: LatSchema,
  lng: LngSchema,
  seenAt: z.number().int().nonnegative(),
  description: z.string().max(1000).default(""),
  reportedBy: z.string().max(64),
  reviewed: z.boolean().default(false),
  reviewedBy: z.string().max(64).nullable().default(null),
  ts: z.number().int().nonnegative(),
});

/** Transparent match factors — every suggestion shows its reasoning; a human
 * confirms any match. Name similarity uses normalized Levenshtein. */
export const MatchCandidateSchema = z.object({
  caseId: z.string().max(64),
  otherCaseId: z.string().max(64),
  nameSimilarity: z.number().min(0).max(1),
  ageGap: z.number().int().nullable(),
  distanceM: z.number().nullable(),
  timeGapHours: z.number().nullable(),
  score: z.number().min(0).max(100),
  factors: z.record(z.number()),
});

export function nameSimilarity(a: string, b: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z\u00c0-\u024f]/g, "");
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // Levenshtein
  const dp = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  const dist = dp[y.length];
  return Math.max(0, 1 - dist / Math.max(x.length, y.length));
}

export function matchScore(params: {
  nameA: string;
  nameB: string;
  ageA: number | null;
  ageB: number | null;
  latA: number | null;
  lngA: number | null;
  latB: number | null;
  lngB: number | null;
  timeA: number | null;
  timeB: number | null;
}): { score: number; factors: Record<string, number> } {
  const nameSim = nameSimilarity(params.nameA, params.nameB);
  const nameScore = nameSim * 40;
  let ageGap: number | null = null;
  let ageScore = 0;
  if (params.ageA !== null && params.ageB !== null) {
    ageGap = Math.abs(params.ageA - params.ageB);
    ageScore = ageGap <= 2 ? 20 : ageGap <= 5 ? 12 : ageGap <= 10 ? 5 : 0;
  }
  let distanceM: number | null = null;
  let geoScore = 0;
  if (
    params.latA !== null &&
    params.latB !== null &&
    params.lngA !== null &&
    params.lngB !== null
  ) {
    distanceM = Math.hypot(
      (params.latA - params.latB) * 111_320,
      (params.lngA - params.lngB) * 111_320 * Math.cos((params.latA * Math.PI) / 180),
    );
    geoScore = distanceM <= 1000 ? 20 : distanceM <= 5000 ? 12 : distanceM <= 25_000 ? 5 : 0;
  }
  let timeGapHours: number | null = null;
  let timeScore = 0;
  if (params.timeA !== null && params.timeB !== null) {
    timeGapHours = Math.abs(params.timeA - params.timeB) / 3_600_000;
    timeScore = timeGapHours <= 6 ? 20 : timeGapHours <= 24 ? 12 : timeGapHours <= 72 ? 5 : 0;
  }
  const factors = {
    name: Math.round(nameScore),
    age: ageScore,
    proximity: Math.round(geoScore),
    time: timeScore,
  };
  return { score: nameScore + ageScore + geoScore + timeScore, factors };
}

/* ---------------- medical field assistance ---------------- */

export const MEDICAL_ASSISTANCE_KINDS = [
  "first_aid",
  "referral",
  "transport_arranged",
  "transfer_handover",
] as const;

export const MedicalFieldReportSchema = z.object({
  reportId: z.string().max(64),
  sosId: z.string().max(64).nullable(),
  patientRef: z.string().max(64).nullable().default(null),
  kind: z.enum(MEDICAL_ASSISTANCE_KINDS),
  notes: z.string().max(2000).default(""),
  referralTarget: z.string().max(160).nullable().default(null),
  transferStatus: z.enum(["stable", "monitoring", "urgent", "critical"]).nullable().default(null),
  responderUserId: z.string().max(64),
  ts: z.number().int().nonnegative(),
});

/* ---------------- volunteers ---------------- */

export const VOLUNTEER_TASK_KINDS = [
  "shelter_assistance",
  "food_distribution",
  "resource_transport",
  "translation",
  "community_checkins",
  "information_verification",
  "administrative_support",
] as const;

export const VOLUNTEER_QUALIFICATIONS = [
  "medical",
  "search_rescue",
  "heavy_vehicle",
  "none",
] as const;

export const VolunteerSchema = z.object({
  volunteerId: z.string().max(64),
  deviceId: z.string().max(64),
  displayName: z.string().max(80),
  skills: z.array(z.string().max(60)).max(10).default([]),
  languages: z.array(z.string().max(16)).max(8).default([]),
  region: z.string().max(80).default(""),
  qualifications: z.enum(VOLUNTEER_QUALIFICATIONS).default("none"),
  verified: z.boolean().default(false),
  available: z.boolean().default(true),
  registeredAt: z.number().int().nonnegative(),
});

export const VolunteerTaskSchema = z.object({
  taskId: z.string().max(64),
  kind: z.enum(VOLUNTEER_TASK_KINDS),
  title: z.string().min(1).max(160),
  description: z.string().max(1000).default(""),
  region: z.string().max(80).default(""),
  incidentId: z.string().max(64).nullable().default(null),
  /** tasks with requiredQualification != none only accept qualified volunteers */
  requiredQualification: z.enum(VOLUNTEER_QUALIFICATIONS).default("none"),
  hazardous: z.boolean().default(false),
  /** hazardous tasks are restricted-area work: verified volunteers only */
  assignedVolunteerId: z.string().max(64).nullable().default(null),
  status: z.enum(["open", "assigned", "in_progress", "completed", "cancelled"]),
  createdBy: z.string().max(64),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

/* ---------------- disaster recovery ---------------- */

export const RecoveryAssessmentSchema = z.object({
  assessmentId: z.string().max(64),
  incidentId: z.string().max(64).nullable(),
  locationLat: LatSchema,
  locationLng: LngSchema,
  category: z.enum(["building", "infrastructure", "lifeline", "agriculture", "other"]),
  damageLevel: z.enum(["none", "minor", "major", "destroyed"]),
  /** reported (community) vs verified (authorized assessor) */
  verified: z.boolean().default(false),
  assessedBy: z.string().max(64),
  notes: z.string().max(2000).default(""),
  ts: z.number().int().nonnegative(),
});

export const RecoveryNeedSchema = z.object({
  needId: z.string().max(64),
  incidentId: z.string().max(64).nullable(),
  category: z.enum(["shelter", "food", "water", "medical", "transport", "power", "other"]),
  description: z.string().max(1000),
  householdRef: z.string().max(64).nullable().default(null),
  status: z.enum(["open", "assigned", "addressed", "closed"]),
  priority: z.enum(["p0", "p1", "p2"]).default("p1"),
  reportedBy: z.string().max(64),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const RecoveryMilestoneSchema = z.object({
  milestoneId: z.string().max(64),
  incidentId: z.string().max(64).nullable(),
  title: z.string().max(160),
  detail: z.string().max(1000).default(""),
  done: z.boolean().default(false),
  dueAt: z.number().int().nonnegative().nullable().default(null),
  completedAt: z.number().int().nonnegative().nullable().default(null),
  createdBy: z.string().max(64),
  createdAt: z.number().int().nonnegative(),
});

/* ---------------- analytics ---------------- */

export const ANALYTICS_METRICS = [
  "emergency_volume",
  "critical_incidents",
  "acknowledgement_rate",
  "missions_assigned",
  "mission_completion_rate",
  "time_to_acknowledge_ms",
  "time_to_arrival_ms",
  "time_to_resolution_ms",
  "shelter_occupancy",
  "resource_shortages",
  "volunteer_utilization",
  "network_delivery_rate",
  "sync_delay_ms",
  "recovery_progress",
] as const;

/** Every metric records which timestamp semantics it uses: occurrence time
 * (device) or server receipt time — they are never mixed silently. */
export const MetricSeriesSchema = z.object({
  metric: z.string().max(64),
  timeBase: z.enum(["occurrence", "server_receipt"]),
  buckets: z.array(z.object({ label: z.string().max(32), value: z.number() })).max(400),
  definition: z.string().max(400),
});

/* ---------------- AI structured outputs ---------------- */

export const ReportSummaryOutputSchema = z.object({
  summary: z.string().max(1200),
  keyPoints: z.array(z.string().max(200)).max(8),
  uncertainty: z.string().max(300).default(""),
});
export type ReportSummaryOutput = z.infer<typeof ReportSummaryOutputSchema>;

export const ExtractionOutputSchema = z.object({
  category: z.enum([
    "medical_emergency",
    "trapped",
    "building_collapse",
    "flood",
    "fire",
    "earthquake",
    "landslide",
    "accident",
    "other",
  ]),
  severity: z.enum(["critical", "high", "medium", "low"]),
  affectedCount: z.number().int().min(0).max(9999).nullable(),
  locationHint: z.string().max(200).default(""),
  accessibility: z.array(z.string().max(40)).max(6).default([]),
  confidence: z.enum(["high", "medium", "low"]),
  uncertainty: z.string().max(300).default(""),
});
export type ExtractionOutput = z.infer<typeof ExtractionOutputSchema>;

export const TranslationOutputSchema = z.object({
  translated: z.string().max(4000),
  detectedLanguage: z.string().max(16),
});
export type TranslationOutput = z.infer<typeof TranslationOutputSchema>;

export const DuplicateSuggestionOutputSchema = z.object({
  suggestions: z
    .array(
      z.object({
        reportIdA: z.string().max(64),
        reportIdB: z.string().max(64),
        reason: z.string().max(200),
        confidence: z.enum(["high", "medium", "low"]),
      }),
    )
    .max(10),
});
export type DuplicateSuggestionOutput = z.infer<typeof DuplicateSuggestionOutputSchema>;

export const BriefingOutputSchema = z.object({
  headline: z.string().max(300),
  situation: z.string().max(1500),
  priorities: z.array(z.string().max(200)).max(8),
  gaps: z.array(z.string().max(200)).max(8),
  uncertainty: z.string().max(300).default(""),
});
export type BriefingOutput = z.infer<typeof BriefingOutputSchema>;

export const HandoverOutputSchema = z.object({
  summary: z.string().max(1500),
  openMissions: z.array(z.string().max(200)).max(12),
  watchItems: z.array(z.string().max(200)).max(8),
  uncertainty: z.string().max(300).default(""),
});
export type HandoverOutput = z.infer<typeof HandoverOutputSchema>;

export const ResourceEstimateOutputSchema = z.object({
  estimates: z
    .array(
      z.object({
        category: z.string().max(40),
        quantity: z.number().int().min(0),
        unit: z.string().max(24),
        basis: z.string().max(200),
        uncertainty: z.enum(["high", "medium", "low"]),
      }),
    )
    .max(12),
  note: z.string().max(300).default(""),
});
export type ResourceEstimateOutput = z.infer<typeof ResourceEstimateOutputSchema>;
