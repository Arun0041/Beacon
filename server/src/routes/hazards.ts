import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { HazardGeometrySchema, HazardKindV2Schema, hazardConfidence } from "@beacon/shared";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { deviceIdFromKey, seedFromBase64 } from "@beacon/crypto";
import { verifySignedBody, type VerifiedDevice } from "../deviceAuth.js";
import { bus } from "../events.js";

/**
 * Advanced hazards: observations with point/segment/polygon geometry, a
 * verification workflow (reported → corroborated → responder verified →
 * cleared/expired) and a transparent confidence score.
 *
 * Confidence counts INDEPENDENT observers — distinct signing keys via the
 * hazard_corroborations unique index, so self-issued device identities
 * never stack.
 */

export const hazards = Router();

type ObsRow = {
  id: string;
  kind: string;
  geometry: {
    shape: string;
    lat?: number;
    lng?: number;
    radiusM?: number;
    from?: { lat: number; lng: number };
    to?: { lat: number; lng: number };
    widthM?: number;
    points?: Array<{ lat: number; lng: number }>;
  };
  severity: string;
  observed_at: string | number;
  note: string;
  evidence_count: number;
  incident_id: string | null;
  first_author: string;
  created_at: string | number;
  verification: string;
  verified_by: string | null;
};

const createSchema = z.object({
  hazardId: z.string().max(64).optional(),
  kind: HazardKindV2Schema,
  geometry: HazardGeometrySchema,
  severity: z.enum(["critical", "high", "medium", "low"]),
  observedAt: z.number().int().nonnegative(),
  note: z.string().max(2000).default(""),
  evidenceCount: z.number().int().min(0).max(9).default(0),
  incidentId: z.string().max(64).nullable().default(null),
  /** Author identity for corroboration accounting (device key + fingerprint). */
  authorDeviceId: z.string().min(1).max(64),
});

/* ---- device identity binding (citizens have no bearer token) ---- */

function verifyDeviceSignature(req: Request): VerifiedDevice {
  return verifySignedBody(req);
}

const deviceSigned: RequestHandler = (req, res, next) => {
  try {
    (req as Request & { verifiedDevice?: { deviceId: string; authorKey: string } }).verifiedDevice =
      verifyDeviceSignature(req);
    next();
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode ?? 401;
    res.status(code).json({ error: (e as Error).message });
  }
};

hazards.post(
  "/",
  deviceSigned,
  asyncHandler(async (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid hazard observation" });
    const input = parsed.data;
    const verified = (req as Request & { verifiedDevice?: { deviceId: string; authorKey: string } })
      .verifiedDevice!;
    if (input.authorDeviceId !== verified.deviceId) {
      return res.status(403).json({ error: "authorDeviceId does not match signing key" });
    }
    const hazardId = input.hazardId ?? `haz-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();

    const existing = await pool.query(`SELECT 1 FROM hazard_observations WHERE id=$1`, [hazardId]);
    if ((existing.rowCount ?? 0) > 0) {
      // re-observation from the same device: idempotent, still counts once
      await pool.query(
        `INSERT INTO hazard_corroborations (hazard_id, author_device, author_key, ts)
         VALUES ($1,$2,$3,$4) ON CONFLICT (hazard_id, author_device) DO NOTHING`,
        [hazardId, verified.deviceId, verified.authorKey, now],
      );
      return res.json({ ok: true, hazardId, duplicate: true });
    }

    await pool.query(
      `INSERT INTO hazard_observations
         (id, kind, geometry, severity, observed_at, note, evidence_count, incident_id, first_author, created_at, verification)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'reported')`,
      [
        hazardId,
        input.kind,
        JSON.stringify(input.geometry),
        input.severity,
        input.observedAt,
        input.note,
        input.evidenceCount,
        input.incidentId,
        input.authorDeviceId,
        now,
      ],
    );
    await pool.query(
      `INSERT INTO hazard_corroborations (hazard_id, author_device, author_key, ts)
       VALUES ($1,$2,$3,$4) ON CONFLICT (hazard_id, author_device) DO NOTHING`,
      [hazardId, verified.deviceId, verified.authorKey, now],
    );
    const anchor =
      input.geometry.shape === "point"
        ? input.geometry
        : input.geometry.shape === "segment"
          ? input.geometry.from
          : input.geometry.points[0];
    bus.emit("event", {
      type: "hazard.new",
      id: hazardId,
      kind: input.kind,
      lat: anchor?.lat ?? null,
      lng: anchor?.lng ?? null,
      origin: verified.deviceId,
    });
    res.status(201).json({ ok: true, hazardId, verification: "reported" });
  }),
);

/** Corroborate: a DIFFERENT device confirms the same hazard. */
hazards.post(
  "/:id/corroborate",
  deviceSigned,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        authorDeviceId: z.string().min(1).max(64),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid corroboration" });
    const verified = (req as Request & { verifiedDevice?: { deviceId: string; authorKey: string } })
      .verifiedDevice!;
    const authorDeviceId = verified.deviceId;
    const authorKeyB64 = verified.authorKey;
    if (body.data.authorDeviceId !== authorDeviceId) {
      return res.status(403).json({ error: "authorDeviceId does not match signing key" });
    }
    const hazard = await pool.query(
      `SELECT id, verification FROM hazard_observations WHERE id=$1`,
      [req.params.id],
    );
    if (!hazard.rowCount) return res.status(404).json({ error: "not found" });
    const first = hazard.rows[0] as { id: string; verification: string };
    if (first.verification === "cleared" || first.verification === "expired") {
      return res.status(409).json({ error: "hazard already closed" });
    }
    const r = await pool.query(
      `INSERT INTO hazard_corroborations (hazard_id, author_device, author_key, ts)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (hazard_id, author_device) DO NOTHING
       RETURNING id`,
      [req.params.id, authorDeviceId, authorKeyB64, Date.now()],
    );
    const fresh = (r.rowCount ?? 0) > 0;
    // corroborated once at least one INDEPENDENT device confirms
    if (fresh && first.verification === "reported") {
      await pool.query(
        `UPDATE hazard_observations SET verification='corroborated' WHERE id=$1 AND verification='reported'`,
        [req.params.id],
      );
    }
    res.json({ ok: true, fresh });
  }),
);

hazards.get(
  "/",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const verification = z
      .enum(["reported", "corroborated", "responder_verified", "cleared", "expired", "active"])
      .optional()
      .parse(req.query.verification);
    const where: string[] = [];
    const params: unknown[] = [];
    if (verification && verification !== "active") {
      params.push(verification);
      where.push(`verification = $${params.length}`);
    } else if (verification === "active" || !verification) {
      where.push(`verification IN ('reported','corroborated','responder_verified')`);
    }
    const r = await pool.query(
      `SELECT o.*, COALESCE(c.observers, 1) AS distinct_authors
       FROM hazard_observations o
       LEFT JOIN (
         SELECT hazard_id, COUNT(DISTINCT author_device) AS observers
         FROM hazard_corroborations GROUP BY hazard_id
       ) c ON c.hazard_id = o.id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY observed_at DESC LIMIT 300`,
      params,
    );
    const now = Date.now();
    res.json(
      (r.rows as Array<ObsRow & { distinct_authors: string | number }>).map((row) => {
        const { score, parts } = hazardConfidence({
          evidenceCount: row.evidence_count,
          distinctAuthors: Number(row.distinct_authors) || 1,
          responderVerified: row.verification === "responder_verified",
          observedAtMs: Number(row.observed_at),
          nowMs: now,
        });
        return {
          id: row.id,
          kind: row.kind,
          geometry: row.geometry,
          severity: row.severity,
          observedAt: Number(row.observed_at),
          note: row.note,
          incidentId: row.incident_id,
          verification: row.verification,
          verifiedBy: row.verified_by,
          confidence: score,
          confidenceParts: parts,
          fresh: now - Number(row.observed_at) < 6 * 3_600_000,
          author: row.first_author,
        };
      }),
    );
  }),
);

const verifySchema = z.object({
  action: z.enum(["verify", "clear"]),
  note: z.string().max(500).default(""),
});

hazards.post(
  "/:id/verify",
  requirePermission("hazard.verify"),
  asyncHandler(async (req, res) => {
    const body = verifySchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid action" });
    const to = body.data.action === "verify" ? "responder_verified" : "cleared";
    // clear may also demote a previous responder verification, but ONLY on
    // this row — the AND/OR combination must stay parenthesised (an
    // unparenthesised OR would bulk-clear every verified hazard in the table).
    const fromClause =
      to === "cleared"
        ? "AND verification IN ('reported','corroborated','responder_verified')"
        : "AND verification IN ('reported','corroborated')";
    const r = await pool.query(
      `UPDATE hazard_observations
       SET verification=$1, verified_by=$2, verified_at=$3
       WHERE id=$4 ${fromClause}
       RETURNING id`,
      [to, req.responderId ?? "system", Date.now(), req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found or already closed" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "hazard.verify",
      target: req.params.id,
      meta: { to, note: body.data.note },
      requestId: reqId(req),
    });
    bus.emit("event", { type: "hazard.verified", id: req.params.id, to });
    res.json({ ok: true, verification: to });
  }),
);

/** Danger zones — official polygons (danger, restricted, evacuation boundary). */
const zoneSchema = z.object({
  kind: z.enum(["official_danger", "restricted_area", "evacuation_boundary"]),
  name: z.string().min(1).max(120),
  incidentId: z.string().max(64).nullable().default(null),
  points: z
    .array(z.object({ lat: z.number(), lng: z.number() }))
    .min(3)
    .max(64),
  authority: z.string().max(120).default(""),
  note: z.string().max(500).default(""),
});

hazards.post(
  "/zones",
  requirePermission("dangerzone.manage"),
  asyncHandler(async (req, res) => {
    const body = zoneSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid danger zone" });
    const id = `zone-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO danger_zones (id, kind, name, incident_id, points, authority, note, created_by, created_at, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)`,
      [
        id,
        body.data.kind,
        body.data.name,
        body.data.incidentId,
        JSON.stringify(body.data.points),
        body.data.authority,
        body.data.note,
        req.responderId ?? null,
        Date.now(),
      ],
    );
    bus.emit("event", { type: "dangerzone.new", id, kind: body.data.kind });
    res.status(201).json({ ok: true, id });
  }),
);

hazards.get(
  "/zones",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT * FROM danger_zones WHERE active=true ORDER BY created_at DESC LIMIT 100`,
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        incidentId: row.incident_id,
        points: row.points,
        authority: row.authority,
        note: row.note,
        createdAt: Number(row.created_at),
        active: row.active,
      })),
    );
  }),
);

/** Device-identity helper reused by the sync pipeline. */
export function fingerprintMatches(deviceId: string, keyB64: string): boolean {
  try {
    return deviceIdFromKey(seedFromBase64(keyB64)) === deviceId;
  } catch {
    return false;
  }
}
