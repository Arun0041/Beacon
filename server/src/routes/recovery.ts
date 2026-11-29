import { Router } from "express";
import { can } from "@beacon/shared";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { bus } from "../events.js";

/**
 * Disaster recovery: damage assessments (reported vs verified), unresolved
 * community needs, milestones, incident closure reports.
 */

export const recovery = Router();

const assessmentSchema = z.object({
  incidentId: z.string().max(64).nullable().default(null),
  locationLat: z.number().min(-90).max(90),
  locationLng: z.number().min(-180).max(180),
  category: z.enum(["building", "infrastructure", "lifeline", "agriculture", "other"]),
  damageLevel: z.enum(["none", "minor", "major", "destroyed"]),
  notes: z.string().max(2000).default(""),
});

recovery.post(
  "/assessments",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = assessmentSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid assessment" });
    const a = body.data;
    const id = `ra-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    // community submissions are recorded as reported (verified=false);
    // authorized assessors (recovery.manage) file verified assessments.
    const verified = req.responderRole ? can(req.responderRole, "recovery.manage") : false;
    await pool.query(
      `INSERT INTO recovery_assessments (assessment_id, incident_id, location_lat, location_lng, category, damage_level, verified, assessed_by, notes, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        a.incidentId,
        a.locationLat,
        a.locationLng,
        a.category,
        a.damageLevel,
        verified,
        req.responderId ?? (a.notes.slice(0, 40) || "community"),
        a.notes,
        Date.now(),
      ],
    );
    bus.emit("event", {
      type: "recovery.assessment",
      id,
      category: a.category,
      damage: a.damageLevel,
    });
    res.status(201).json({ ok: true, assessmentId: id, verified });
  }),
);

recovery.patch(
  "/assessments/:id/verify",
  requirePermission("recovery.manage"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `UPDATE recovery_assessments SET verified=true WHERE assessment_id=$1 RETURNING assessment_id`,
      [req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "recovery.assessment.verified",
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

recovery.get(
  "/assessments",
  optionalAuth,
  asyncHandler(async (_req, res) => {
    const r = await pool.query(`SELECT * FROM recovery_assessments ORDER BY ts DESC LIMIT 300`);
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        assessmentId: row.assessment_id,
        incidentId: (row.incident_id as string | null) ?? null,
        locationLat: Number(row.location_lat),
        locationLng: Number(row.location_lng),
        category: row.category,
        damageLevel: row.damage_level,
        verified: Boolean(row.verified),
        assessedBy: row.assessed_by,
        notes: row.notes,
        ts: Number(row.ts),
      })),
    );
  }),
);

const needSchema = z.object({
  incidentId: z.string().max(64).nullable().default(null),
  category: z.enum(["shelter", "food", "water", "medical", "transport", "power", "other"]),
  description: z.string().min(1).max(1000),
  householdRef: z.string().max(64).nullable().default(null),
  priority: z.enum(["p0", "p1", "p2"]).default("p1"),
});

recovery.post(
  "/needs",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = needSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid need" });
    const n = body.data;
    const id = `rn-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO recovery_needs (need_id, incident_id, category, description, household_ref, status, priority, reported_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$8)`,
      [
        id,
        n.incidentId,
        n.category,
        n.description,
        n.householdRef,
        n.priority,
        req.responderId ?? "community",
        now,
      ],
    );
    res.status(201).json({ ok: true, needId: id });
  }),
);

recovery.get(
  "/needs",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const status = z
      .enum(["open", "assigned", "addressed", "closed"])
      .optional()
      .parse(req.query.status);
    const r = await pool.query(
      `SELECT * FROM recovery_needs ${status ? "WHERE status=$1" : ""} ORDER BY created_at DESC LIMIT 300`,
      status ? [status] : [],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        needId: row.need_id,
        incidentId: (row.incident_id as string | null) ?? null,
        category: row.category,
        description: row.description,
        householdRef: (row.household_ref as string | null) ?? null,
        status: row.status,
        priority: row.priority,
        reportedBy: row.reported_by,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      })),
    );
  }),
);

recovery.patch(
  "/needs/:id/status",
  requirePermission("recovery.manage"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({ status: z.enum(["open", "assigned", "addressed", "closed"]) })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid status" });
    const r = await pool.query(
      `UPDATE recovery_needs SET status=$1, updated_at=$2 WHERE need_id=$3 RETURNING need_id`,
      [body.data.status, Date.now(), req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "recovery.need.status",
      target: req.params.id,
      meta: { status: body.data.status },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

const milestoneSchema = z.object({
  incidentId: z.string().max(64).nullable().default(null),
  title: z.string().min(1).max(160),
  detail: z.string().max(1000).default(""),
  dueAt: z.number().int().nonnegative().nullable().default(null),
});

recovery.post(
  "/milestones",
  requirePermission("recovery.manage"),
  asyncHandler(async (req, res) => {
    const body = milestoneSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid milestone" });
    const m = body.data;
    const id = `rm-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO recovery_milestones (milestone_id, incident_id, title, detail, done, due_at, created_by, created_at)
       VALUES ($1,$2,$3,$4,false,$5,$6,$7)`,
      [id, m.incidentId, m.title, m.detail, m.dueAt, req.responderId ?? "system", Date.now()],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "recovery.milestone.created",
      target: id,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, milestoneId: id });
  }),
);

recovery.get(
  "/milestones",
  optionalAuth,
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT * FROM recovery_milestones ORDER BY created_at DESC LIMIT 200`,
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        milestoneId: row.milestone_id,
        incidentId: (row.incident_id as string | null) ?? null,
        title: row.title,
        detail: row.detail,
        done: Boolean(row.done),
        dueAt: row.due_at ? Number(row.due_at) : null,
        completedAt: row.completed_at ? Number(row.completed_at) : null,
        createdAt: Number(row.created_at),
      })),
    );
  }),
);

recovery.patch(
  "/milestones/:id/complete",
  requirePermission("recovery.manage"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `UPDATE recovery_milestones SET done=true, completed_at=$1 WHERE milestone_id=$2 RETURNING milestone_id`,
      [Date.now(), req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "recovery.milestone.completed",
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

/** Incident closure report: aggregates recovery state for one incident. */
recovery.get(
  "/closure/:incidentId",
  requirePermission("recovery.manage"),
  asyncHandler(async (req, res) => {
    const assessments = await pool.query(
      `SELECT count(*)::int AS n, SUM(CASE WHEN verified THEN 1 ELSE 0 END)::int AS verified FROM recovery_assessments WHERE incident_id=$1`,
      [req.params.incidentId],
    );
    const needs = await pool.query(
      `SELECT status, count(*)::int AS n FROM recovery_needs WHERE incident_id=$1 GROUP BY status`,
      [req.params.incidentId],
    );
    const milestones = await pool.query(
      `SELECT count(*)::int AS total, SUM(CASE WHEN done THEN 1 ELSE 0 END)::int AS done FROM recovery_milestones WHERE incident_id=$1`,
      [req.params.incidentId],
    );
    const a = assessments.rows[0] as { n: number; verified: number };
    const m = milestones.rows[0] as { total: number; done: number };
    res.json({
      incidentId: req.params.incidentId,
      assessments: { total: a.n, verified: a.verified },
      needs: (needs.rows as Array<{ status: string; n: number }>).map((r) => ({
        status: r.status,
        count: r.n,
      })),
      milestones: { total: m.total, done: m.done },
      readyForClosure: (needs.rows as Array<{ status: string; n: number }>).every(
        (r) => r.status === "closed" || r.status === "addressed",
      ),
    });
  }),
);
