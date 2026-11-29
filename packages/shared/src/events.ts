import { z } from "zod";
import { ChatMessagePayloadSchema } from "./community.js";

/**
 * Signed application events — the Phase 1 record format.
 *
 * Every citizen report is an immutable, versioned event: author identity,
 * event id, type, payload, timestamp, per-author sequence and an Ed25519
 * signature over the canonical serialization of the envelope (everything
 * except `sig`). Events are the ONLY trusted application records; raw Yjs
 * updates are a transport, never a source of truth.
 */

/* ---------------- operational + delivery states ---------------- */

/** Operational (rescue) state — owned by responders via server-signed events.
 * Legacy values stay valid and are mapped in the UI. */
export const SosStatusV2Schema = z.enum([
  "open",
  "acknowledged",
  "assigned",
  "en_route",
  "arrived",
  "resolved",
  "dispatched",
  "rescued",
]);
export type SosStatusV2 = z.infer<typeof SosStatusV2Schema>;

/** Delivery (network) state — strictly evidence-based, never optimistic. */
export const DeliveryStateSchema = z.enum([
  "saved_locally",
  "shared_with_peers",
  "received_by_server",
  "acknowledged_by_responder",
]);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;

/* ---------------- SOS category + structured fields ---------------- */

export const SosCategorySchema = z.enum([
  "medical_emergency",
  "trapped",
  "building_collapse",
  "flood",
  "fire",
  "earthquake",
  "landslide",
  "accident",
  "other",
]);
export type SosCategory = z.infer<typeof SosCategorySchema>;

export const AccessibilitySchema = z.enum([
  "wheelchair",
  "elderly",
  "children",
  "pregnant",
  "hearing",
  "vision",
  "other",
]);
export type Accessibility = z.infer<typeof AccessibilitySchema>;

/** Bandwidth-limited evidence: ≤2 attachments, each ≤200 KB base64. */
export const EvidenceAttachmentSchema = z.object({
  id: z.string().min(1).max(64),
  mime: z.enum(["image/jpeg", "image/png", "image/webp"]),
  dataB64: z.string().max(280_000),
});
export type EvidenceAttachment = z.infer<typeof EvidenceAttachmentSchema>;

/** A sealed (XChaCha20-Poly1305) envelope carrying the ICE medical card. */
export const SealedIceSchema = z.object({
  keyId: z.string().min(4).max(32),
  ephemeralPublicKey: z.string().min(20).max(100),
  nonce: z.string().min(16).max(64),
  ciphertext: z.string().min(16).max(200_000),
});
export type SealedIce = z.infer<typeof SealedIceSchema>;

/* ---------------- event payloads ---------------- */

const LatSchema = z.number().min(-90).max(90);
const LngSchema = z.number().min(-180).max(180);

export const SosCreatedPayloadSchema = z.object({
  kind: z.enum(["emergency", "help"]),
  lat: LatSchema,
  lng: LngSchema,
  severity: z.enum(["critical", "high", "medium", "low"]),
  category: SosCategorySchema.default("other"),
  tags: z.array(z.string().max(64)).max(10).default([]),
  note: z.string().max(2000).default(""),
  affectedCount: z.number().int().min(0).max(9999).optional(),
  gpsAccuracy: z.number().min(0).max(100_000).optional(),
  manualLocation: z.boolean().default(false),
  accessibility: z.array(AccessibilitySchema).max(6).default([]),
  preferredLanguage: z.string().max(16).default(""),
  evidence: z.array(EvidenceAttachmentSchema).max(2).default([]),
  /** Sealed ICE envelopes (≤3) — plaintext medical data never enters events. */
  iceSealed: z.array(SealedIceSchema).max(3).default([]),
});
export type SosCreatedPayload = z.infer<typeof SosCreatedPayloadSchema>;

export const SosAmendedPayloadSchema = z.object({
  revision: z.number().int().min(1).max(1000),
  severity: z.enum(["critical", "high", "medium", "low"]).optional(),
  category: SosCategorySchema.optional(),
  tags: z.array(z.string().max(64)).max(10).optional(),
  note: z.string().max(2000).optional(),
  lat: LatSchema.optional(),
  lng: LngSchema.optional(),
  affectedCount: z.number().int().min(0).max(9999).optional(),
  gpsAccuracy: z.number().min(0).max(100_000).optional(),
  manualLocation: z.boolean().optional(),
  accessibility: z.array(AccessibilitySchema).max(6).optional(),
  preferredLanguage: z.string().max(16).optional(),
  evidence: z.array(EvidenceAttachmentSchema).max(2).optional(),
});
export type SosAmendedPayload = z.infer<typeof SosAmendedPayloadSchema>;

export const SosCancelledPayloadSchema = z.object({
  reason: z.string().max(500).default(""),
});

export const HazardCreatedPayloadSchema = z.object({
  kind: z.enum(["flood", "fire", "rubble", "landslide", "other"]),
  lat: LatSchema,
  lng: LngSchema,
  note: z.string().max(2000).default(""),
});

export const CheckinCreatedPayloadSchema = z.object({
  lat: LatSchema,
  lng: LngSchema,
  name: z.string().max(80).default(""),
});

/** chat.message moves to community.ts in Phase 3 (channel registry + sealed
 * private messages). Re-exported here for the payload map. */

/** Responder operational action — must be signed by the SERVER identity. */
export const StatusChangedPayloadSchema = z.object({
  status: SosStatusV2Schema,
  byResponder: z.string().max(80).default(""),
});

export const ShelterCreatedPayloadSchema = z.object({
  shelter: z.object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(120),
    capacity: z.number().int().nonnegative(),
    lat: LatSchema,
    lng: LngSchema,
    contact: z.string().max(120).default(""),
  }),
});

/** Official alert broadcast — portal-signed; citizens verify + dedup by
 * (alertId, version). */
export const AlertPublishedPayloadSchema = z.object({
  alertEvent: z.literal(true),
  alert: z.record(z.unknown()),
});

export const EVENT_TYPES = [
  "sos.created",
  "sos.amended",
  "sos.cancelled",
  "hazard.created",
  "checkin.created",
  "chat.message",
  "status.changed",
  "shelter.created",
  "alert.published",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const EventPayloadSchemas = {
  "sos.created": SosCreatedPayloadSchema,
  "sos.amended": SosAmendedPayloadSchema,
  "sos.cancelled": SosCancelledPayloadSchema,
  "hazard.created": HazardCreatedPayloadSchema,
  "checkin.created": CheckinCreatedPayloadSchema,
  "chat.message": ChatMessagePayloadSchema,
  "status.changed": StatusChangedPayloadSchema,
  "shelter.created": ShelterCreatedPayloadSchema,
  "alert.published": AlertPublishedPayloadSchema,
} as const;

/** Types only the server identity may sign (citizen devices cannot mint them). */
export const SERVER_ONLY_EVENT_TYPES: readonly EventType[] = [
  "status.changed",
  "shelter.created",
  "alert.published",
];

/* ---------------- envelope ---------------- */

export const EventAuthorSchema = z.object({
  deviceId: z.string().min(1).max(64),
  signingPublicKey: z.string().min(43).max(100),
});
export type EventAuthor = z.infer<typeof EventAuthorSchema>;

export const EventEnvelopeSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(8).max(64),
  /** The report/message this event belongs to (stable across amendments). */
  entityId: z.string().min(1).max(64),
  type: z.enum(EVENT_TYPES),
  incidentId: z.string().max(64).nullable().default(null),
  author: EventAuthorSchema,
  payload: z.unknown(),
  ts: z.number().int().nonnegative(),
  /** Per-author monotonic sequence — replay/order protection. */
  seq: z.number().int().nonnegative(),
  /** Previous event in this entity's chain (amendments/cancellations). */
  prevEventId: z.string().max(64).nullable().default(null),
  /** Ed25519 over the canonical serialization of the envelope minus `sig`. */
  sig: z.string().min(64).max(200),
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export type ParsedEvent = EventEnvelope & { payload: unknown };

/**
 * Validate an envelope AND its type-specific payload. Returns null when
 * anything fails — callers treat null as "untrusted, quarantine/reject".
 */
export function parseEvent(raw: unknown): ParsedEvent | null {
  const envelope = EventEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return null;
  const payloadSchema = EventPayloadSchemas[envelope.data.type];
  if (!payloadSchema) return null;
  const payload = payloadSchema.safeParse(envelope.data.payload);
  if (!payload.success) return null;
  return { ...envelope.data, payload: payload.data };
}

/* ---------------- sync protocol v2 ---------------- */

export const SyncV2PushSchema = z.object({
  protocol: z.literal(2),
  deviceId: z.string().min(1).max(128),
  events: z.array(z.unknown()).max(200).default([]),
  removed: z.array(z.unknown()).max(100).default([]),
});
export type SyncV2Push = z.infer<typeof SyncV2PushSchema>;

export const SyncRejectionSchema = z.object({
  eventId: z.string(),
  reason: z.string().max(120),
});

export const ServerReceiptSchema = z.object({
  eventId: z.string().min(8).max(64),
  state: z.enum(["received", "acknowledged"]),
  ts: z.number().int().nonnegative(),
  /** Ed25519 signature by the portal identity — verifiable offline. */
  sig: z.string().min(64).max(200),
});
export type ServerReceipt = z.infer<typeof ServerReceiptSchema>;

export const SyncV2ResultSchema = z.object({
  ok: z.literal(true),
  protocol: z.literal(2),
  applied: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  rejected: z.array(SyncRejectionSchema).max(200).default([]),
  cursor: z.number().int().nonnegative(),
  receipts: z.array(ServerReceiptSchema).max(200).default([]),
});
export type SyncV2Result = z.infer<typeof SyncV2ResultSchema>;

/** Signed removal request: author proves the right to delete an entity. */
export const RemovalRequestSchema = z.object({
  eventId: z.string().min(8).max(64),
  entityId: z.string().min(1).max(64),
  deviceId: z.string().min(1).max(64),
  sig: z.string().min(64).max(200),
});
export type RemovalRequest = z.infer<typeof RemovalRequestSchema>;

/* ---------------- key distribution ---------------- */

export const ServerKeySchema = z.object({
  server: z.literal(true),
  keyId: z.string().min(4).max(32),
  signingPublicKey: z.string().min(43).max(100),
  alg: z.literal("Ed25519"),
});

export const ResponderKeySchema = z.object({
  keyId: z.string().min(4).max(32),
  responderUserId: z.string().min(1).max(64),
  encryptionPublicKey: z.string().min(43).max(100),
  createdAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
});

export const ResponderKeysResponseSchema = z.object({
  keys: z.array(ResponderKeySchema).max(100),
});

/* ---------------- incidents ---------------- */

export const IncidentStatusSchema = z.enum([
  "draft",
  "active",
  "response",
  "recovery",
  "closed",
  "archived",
]);
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

/** Lifecycle order — transitions may only move forward (or to archived). */
export const INCIDENT_LIFECYCLE: IncidentStatus[] = [
  "draft",
  "active",
  "response",
  "recovery",
  "closed",
  "archived",
];

export const IncidentSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  type: z.enum(["flood", "earthquake", "fire", "landslide", "cyclone", "other"]),
  severity: z.enum(["critical", "high", "medium", "low"]),
  region: z.string().max(80).default(""),
  /** Geographic scope — centre + radius metres (simple, documented model). */
  boundary: z.object({
    lat: LatSchema,
    lng: LngSchema,
    radiusM: z.number().min(50).max(500_000),
  }),
  authority: z.string().max(120).default(""),
  status: IncidentStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Incident = z.infer<typeof IncidentSchema>;

/** Creation payload: the server assigns id + draft status + timestamps. */
export const IncidentInputSchema = IncidentSchema.omit({
  id: true,
  status: true,
  createdAt: true,
  updatedAt: true,
}).extend({ id: z.string().min(1).max(64).optional() });
