import { Router } from "express";
import { z } from "zod";
import { matchScore, MISSING_CASE_STATES } from "@beacon/shared";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { can } from "@beacon/shared";
import { verifySignedClaim } from "../deviceAuth.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";

/**
 * Missing-person cases. Server-only tables — cases never enter the public
 * mesh collections or event_log. Vulnerable cases (children etc.) hide
 * descriptive detail from non-reviewers. Matching produces transparent
 * suggestions only; a human confirms every potential match.
 */

export const missing = Router();

type CaseRow = Record<string, unknown>;

function toCase(row: CaseRow, includeDetails: boolean) {
  return {
    caseId: row.case_id as string,
    personName: row.person_name as string,
    approximateAge: row.approximate_age === null ? null : Number(row.approximate_age),
    description: includeDetails ? (row.description as string) : "",
    assistanceRequirements: includeDetails ? (row.assistance_requirements as string) : "",
    lastSeen:
      row.last_seen_lat !== null && row.last_seen_lng !== null
        ? {
            lat: Number(row.last_seen_lat),
            lng: Number(row.last_seen_lng),
            time: row.last_seen_time ? Number(row.last_seen_time) : null,
          }
        : null,
    hasPhoto: !!row.photo_data_b64,
    vulnerable: Boolean(row.vulnerable),
    reporterDeviceId: row.reporter_device as string,
    incidentId: (row.incident_id as string | null) ?? null,
    state: row.state as string,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const caseSchema = z.object({
  personName: z.string().min(1).max(120),
  approximateAge: z.number().int().min(0).max(120).nullable().default(null),
  description: z.string().max(2000).default(""),
  assistanceRequirements: z.string().max(500).default(""),
  lastSeenLat: z.number().min(-90).max(90).nullable().default(null),
  lastSeenLng: z.number().min(-180).max(180).nullable().default(null),
  lastSeenTime: z.number().int().nonnegative().nullable().default(null),
  photoDataB64: z.string().max(200_000).nullable().default(null),
  vulnerable: z.boolean().default(false),
  incidentId: z.string().max(64).nullable().default(null),
  reporterDeviceId: z.string().min(1).max(64),
});

missing.post(
  "/cases",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = caseSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid case" });
    const c = body.data;
    const caseId = `mp-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO missing_cases
         (case_id, person_name, approximate_age, description, assistance_requirements, last_seen_lat, last_seen_lng, last_seen_time, photo_data_b64, vulnerable, reporter_device, incident_id, state, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'reported',$13,$13)`,
      [
        caseId,
        c.personName,
        c.approximateAge,
        c.description,
        c.assistanceRequirements,
        c.lastSeenLat,
        c.lastSeenLng,
        c.lastSeenTime,
        c.photoDataB64,
        c.vulnerable,
        c.reporterDeviceId,
        c.incidentId,
        now,
      ],
    );
    void audit({
      actorType: "device",
      actorId: c.reporterDeviceId,
      action: "missing.reported",
      target: caseId,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, caseId });
  }),
);

missing.get(
  "/cases",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const state = z.enum(MISSING_CASE_STATES).optional().parse(req.query.state);
    const r = await pool.query(
      `SELECT * FROM missing_cases ${state ? "WHERE state=$1" : ""} ORDER BY updated_at DESC LIMIT 200`,
      state ? [state] : [],
    );
    const reviewer = req.responderRole ? can(req.responderRole, "missing.review") : false;
    res.json((r.rows as CaseRow[]).map((row) => toCase(row, reviewer || !row.vulnerable)));
  }),
);

missing.get(
  "/cases/:id",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const r = await pool.query(`SELECT * FROM missing_cases WHERE case_id=$1`, [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    const row = r.rows[0] as CaseRow;
    const reviewer = req.responderRole ? can(req.responderRole, "missing.review") : false;
    const result = toCase(row, reviewer || !row.vulnerable) as Record<string, unknown>;
    // photo bytes: reviewers, or the REPORTER proving control of the
    // reporting device key (the old ?deviceId= query param was spoofable)
    if (row.photo_data_b64 && !reviewer) {
      try {
        const device = verifySignedClaim(req, { caseId: req.params.id });
        if (device.deviceId !== row.reporter_device) {
          return res
            .status(403)
            .json({ error: "photo access requires the reporter device or missing.review" });
        }
      } catch (e) {
        return res
          .status((e as { statusCode?: number }).statusCode ?? 401)
          .json({ error: (e as Error).message });
      }
    }
    if (row.photo_data_b64) {
      result.photoDataB64 = row.photo_data_b64;
    }
    res.json(result);
  }),
);

missing.patch(
  "/cases/:id/state",
  requirePermission("missing.review"),
  asyncHandler(async (req, res) => {
    const body = z.object({ state: z.enum(MISSING_CASE_STATES) }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid state" });
    const r = await pool.query(
      `UPDATE missing_cases SET state=$1, updated_at=$2 WHERE case_id=$3 RETURNING case_id, state`,
      [body.data.state, Date.now(), req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "missing.state",
      target: req.params.id,
      meta: { state: body.data.state },
      requestId: reqId(req),
    });
    res.json({ ok: true, state: body.data.state });
  }),
);

const sightingSchema = z.object({
  caseId: z.string().max(64),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  seenAt: z.number().int().nonnegative(),
  description: z.string().max(1000).default(""),
  reportedBy: z.string().min(1).max(64),
});

missing.post(
  "/sightings",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = sightingSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid sighting" });
    const s = body.data;
    const exists = await pool.query(`SELECT 1 FROM missing_cases WHERE case_id=$1`, [s.caseId]);
    if (!exists.rowCount) return res.status(404).json({ error: "case not found" });
    const sightingId = `sight-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO case_sightings (sighting_id, case_id, lat, lng, seen_at, description, reported_by, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [sightingId, s.caseId, s.lat, s.lng, s.seenAt, s.description, s.reportedBy, Date.now()],
    );
    void audit({
      actorType: "device",
      actorId: s.reportedBy,
      action: "missing.sighting",
      target: s.caseId,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, sightingId });
  }),
);

missing.get(
  "/cases/:id/sightings",
  requirePermission("missing.review"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT sighting_id, lat, lng, seen_at, description, reported_by, reviewed, reviewed_by, ts
       FROM case_sightings WHERE case_id=$1 ORDER BY seen_at DESC LIMIT 100`,
      [req.params.id],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        sightingId: row.sighting_id,
        lat: Number(row.lat),
        lng: Number(row.lng),
        seenAt: Number(row.seen_at),
        description: row.description,
        reportedBy: row.reported_by,
        reviewed: Boolean(row.reviewed),
        reviewedBy: (row.reviewed_by as string | null) ?? null,
        ts: Number(row.ts),
      })),
    );
  }),
);

missing.post(
  "/sightings/:sightingId/review",
  requirePermission("missing.review"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `UPDATE case_sightings SET reviewed=true, reviewed_by=$1 WHERE sighting_id=$2 RETURNING case_id`,
      [req.responderId ?? "system", req.params.sightingId],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "missing.sighting.reviewed",
      target: req.params.sightingId,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

/** Potential-match suggestions: transparent factors, human confirmation required. */
missing.get(
  "/cases/:id/matches",
  requirePermission("missing.review"),
  asyncHandler(async (req, res) => {
    const cur = await pool.query(`SELECT * FROM missing_cases WHERE case_id=$1`, [req.params.id]);
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const c = cur.rows[0] as Record<string, unknown>;
    const others = await pool.query(
      `SELECT * FROM missing_cases WHERE state IN ('reported','under_review','verified') AND case_id <> $1 LIMIT 200`,
      [req.params.id],
    );
    const suggestions = (others.rows as CaseRow[])
      .map((o) => {
        const { score, factors } = matchScore({
          nameA: String(c.person_name),
          nameB: String(o.person_name),
          ageA: c.approximate_age === null ? null : Number(c.approximate_age),
          ageB: o.approximate_age === null ? null : Number(o.approximate_age),
          latA: c.last_seen_lat === null ? null : Number(c.last_seen_lat),
          lngA: c.last_seen_lng === null ? null : Number(c.last_seen_lng),
          latB: o.last_seen_lat === null ? null : Number(o.last_seen_lat),
          lngB: o.last_seen_lng === null ? null : Number(o.last_seen_lng),
          timeA: c.last_seen_time === null ? null : Number(c.last_seen_time),
          timeB: o.last_seen_time === null ? null : Number(o.last_seen_time),
        });
        return { caseId: req.params.id, otherCaseId: o.case_id as string, score, factors };
      })
      .filter((m) => m.score >= 60)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10);
    res.json({
      suggestions,
      note: "Suggestions only — a human reviewer confirms matches. No biometric or facial recognition is used.",
    });
  }),
);
