import { z } from "zod";

export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);
import { SosStatusV2Schema } from "./events.js";

/** Operational state machine (v2) — the canonical status enum. */
export const SosStatusSchema = SosStatusV2Schema;
export const RequestKindSchema = z.enum(["emergency", "help"]);
export const HazardKindSchema = z.enum(["flood", "fire", "rubble", "other"]);
export const ChannelSchema = z.string().min(1).max(160);

export const IceCardSchema = z.object({
  blood: z.string().max(16).default("—"),
  allergies: z.string().max(500).default(""),
  conditions: z.string().max(500).default(""),
  contact: z.string().max(80).default(""),
  phone: z.string().max(40).default(""),
});

/* Bounds shared by every geo record: peers send untrusted payloads. */
export const LatSchema = z.number().min(-90).max(90);
export const LngSchema = z.number().min(-180).max(180);

export const SosRecordSchema = z.object({
  id: z.string().min(1).max(128),
  kind: RequestKindSchema,
  lat: LatSchema,
  lng: LngSchema,
  severity: SeveritySchema,
  tags: z.array(z.string().max(64)).max(10),
  note: z.string().max(2000).default(""),
  origin: z.string().max(128),
  status: SosStatusSchema,
  ts: z.number().int().nonnegative(),
  ice: IceCardSchema.nullable().optional(),
  /* phase 1 projection fields (server-provided, optional for clients) */
  verified: z.boolean().optional(),
  legacy: z.boolean().optional(),
  eventId: z.string().max(64).optional(),
  incidentId: z.string().max(64).nullable().optional(),
  category: z.string().max(32).optional(),
  affectedCount: z.number().int().min(0).max(9999).optional(),
  gpsAccuracy: z.number().min(0).max(100_000).optional(),
  revision: z.number().int().nonnegative().optional(),
  cancelled: z.boolean().optional(),
});

export const HazardRecordSchema = z.object({
  id: z.string().min(1).max(128),
  kind: HazardKindSchema,
  lat: LatSchema,
  lng: LngSchema,
  note: z.string().max(2000).default(""),
  origin: z.string().max(128),
  ts: z.number().int().nonnegative(),
});

export const CheckinRecordSchema = z.object({
  deviceId: z.string().min(1).max(128),
  name: z.string().max(80),
  lat: LatSchema,
  lng: LngSchema,
  ts: z.number().int().nonnegative(),
});

export const ShelterRecordSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  capacity: z.number().int().nonnegative(),
  lat: LatSchema,
  lng: LngSchema,
  contact: z.string().max(120).default(""),
});

/** Responder-created shelter; the server generates `id` when omitted. */
export const ShelterInputSchema = ShelterRecordSchema.omit({ id: true }).extend({
  id: z.string().min(1).max(128).optional(),
});

/**
 * Mule-sync envelope. Arrays are intentionally loose (`z.unknown()`) so one
 * mangled record from an untrusted peer never fails the whole sync — the
 * server validates items one by one and skips what it cannot trust.
 */
export const SyncEnvelopeSchema = z.object({
  deviceId: z.string().min(1).max(128),
  sos: z.array(z.unknown()).max(500).default([]),
  hazards: z.array(z.unknown()).max(500).default([]),
  checkins: z.array(z.unknown()).max(500).default([]),
  removed: z.array(z.unknown()).max(500).default([]),
});

export const ChatMessageSchema = z.object({
  id: z.string(),
  ch: ChannelSchema,
  from: z.string(),
  senderName: z.string().max(80).optional(),
  text: z.string(),
  ts: z.number(),
});

export const PeerInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
});

export type Severity = z.infer<typeof SeveritySchema>;
export type SosStatus = z.infer<typeof SosStatusSchema>;
export type RequestKind = z.infer<typeof RequestKindSchema>;
export type HazardKind = z.infer<typeof HazardKindSchema>;
export type Channel = z.infer<typeof ChannelSchema>;
export type IceCard = z.infer<typeof IceCardSchema>;
export type SosRecord = z.infer<typeof SosRecordSchema>;
export type HazardRecord = z.infer<typeof HazardRecordSchema>;
export type CheckinRecord = z.infer<typeof CheckinRecordSchema>;
export type ShelterRecord = z.infer<typeof ShelterRecordSchema>;
export type ShelterInput = z.infer<typeof ShelterInputSchema>;
export type SyncEnvelope = z.infer<typeof SyncEnvelopeSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type PeerInfo = z.infer<typeof PeerInfoSchema>;

export * from "./events.js";
export * from "./permissions.js";
export * from "./operations.js";
export * from "./native.js";
export * from "./community.js";

/*
 * Canonical JSON lives ONLY in @beacon/crypto (RFC 8785 via `canonicalize`)
 * because it feeds report signing, where cross-device determinism matters.
 * A locale-dependent duplicate that used to live here was removed — using it
 * for signatures would produce signatures that verify differently per device
 * locale. Hybrid-logical-clock timestamps (for LWW registers) are future work
 * and will be added with the phase that needs them.
 */
