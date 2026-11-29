import { z } from "zod";

/**
 * Phase 4 schemas: QR emergency transfer, power modes, portal-to-portal sync.
 */

/* ---------------- QR emergency transfer ---------------- */

export const QR_PROTOCOL_VERSION = 2;

/** A compact signed emergency payload that fits a QR code (~≤2 KB). Photos
 * and medical cards are deliberately excluded — they exceed QR capacity. */
export const QrEmergencyPayloadSchema = z.object({
  qrVersion: z.literal(QR_PROTOCOL_VERSION),
  payloadId: z.string().min(8).max(64),
  deviceId: z.string().min(1).max(64),
  signingPublicKey: z.string().min(43).max(100),
  event: z.object({
    type: z.literal("sos.created"),
    entityId: z.string().min(1).max(64),
    payload: z.object({
      kind: z.enum(["emergency", "help"]),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      severity: z.enum(["critical", "high", "medium", "low"]),
      category: z.string().max(32).default("other"),
      note: z.string().max(600).default(""),
      affectedCount: z.number().int().min(0).max(9999).optional(),
      manualLocation: z.boolean().default(false),
    }),
    ts: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    prevEventId: z.string().max(64).nullable(),
  }),
  /** Ed25519 over the canonical event minus sig (same rule as mesh events). */
  sig: z.string().min(64).max(200),
  issuedAt: z.number().int().nonnegative(),
  /** QR expires: imported payloads older than this are refused (replay cut). */
  expiresAt: z.number().int().nonnegative(),
});
export type QrEmergencyPayload = z.infer<typeof QrEmergencyPayloadSchema>;

export function qrMaxAgeMs(): number {
  return 72 * 3_600_000; // 72 hours
}

/* ---------------- power modes ---------------- */

export const POWER_MODES = ["normal", "low_power", "emergency"] as const;
export type PowerMode = (typeof POWER_MODES)[number];

/** Interval overrides per mode (ms). Emergency mode restores full cadence
 * regardless of battery, because critical traffic outranks battery savings. */
export const POWER_PROFILE: Record<
  PowerMode,
  { syncMs: number; healMs: number; chatPollMs: number }
> = {
  normal: { syncMs: 15_000, healMs: 15_000, chatPollMs: 30_000 },
  low_power: { syncMs: 45_000, healMs: 45_000, chatPollMs: 90_000 },
  emergency: { syncMs: 8_000, healMs: 10_000, chatPollMs: 15_000 },
};

export function resolvePowerMode(manual: PowerMode | "auto", batteryPct: number | null): PowerMode {
  if (manual !== "auto") return manual;
  if (batteryPct === null) return "normal";
  if (batteryPct <= 20) return "low_power";
  return "normal";
}

/* ---------------- portal-to-portal sync ---------------- */

export const PORTAL_SYNC_PROTOCOL = 1;

export const PortalRegistrationSchema = z.object({
  portalId: z.string().min(1).max(64),
  signingPublicKey: z.string().min(43).max(100),
  region: z.string().max(80).default(""),
  endpoint: z.string().max(300).default(""),
  trusted: z.boolean().default(false),
  registeredAt: z.number().int().nonnegative(),
  lastSyncAt: z.number().int().nonnegative().nullable().default(null),
});

export const PortalSyncPushSchema = z.object({
  protocol: z.literal(1),
  portalId: z.string().min(1).max(64),
  /** Portal-signed authentication over the batch digest. */
  authSig: z.string().min(64).max(200),
  authTs: z.number().int().nonnegative(),
  events: z.array(z.unknown()).max(500).default([]),
  cursor: z.number().int().nonnegative().default(0),
});
export type PortalSyncPush = z.infer<typeof PortalSyncPushSchema>;

export const PortalSyncResultSchema = z.object({
  ok: z.literal(true),
  protocol: z.literal(1),
  applied: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  rejected: z
    .array(z.object({ eventId: z.string(), reason: z.string().max(120) }))
    .max(500)
    .default([]),
  cursor: z.number().int().nonnegative(),
});

/** Authority rules: a portal may only originate authority events for
 * incidents it owns (recorded at incident creation via portal_id). */
export const PORTAL_AUTHORITY_KINDS: Record<string, string[]> = {
  // kind of authoritative record → which portal may write it
  "status.changed": ["owning", "any-trusted"], // owning portal or the responder's home portal
  "shelter.created": ["owning", "any-trusted"],
  "alert.published": ["owning"], // alerts are region/incident-scoped authority
};
