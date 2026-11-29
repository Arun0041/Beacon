import { Router } from "express";
import { z } from "zod";
import { INCIDENT_LIFECYCLE, IncidentInputSchema, IncidentStatusSchema } from "@beacon/shared";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";

/**
 * Disaster incidents: first-class containers for reports, hazards, shelters
 * and alerts. Lifecycle is forward-only; access is region-scoped when the
 * responder's account (and therefore token) carries a region.
 */

export const incidents = Router();

type IncidentRow = {
  id: string;
  name: string;
  type: string;
  severity: string;
  region: string;
  boundary: { lat: number; lng: number; radiusM: number };
  authority: string;
  status: string;
  created_at: Date;
  updated_at: Date;
};

function toIncident(row: IncidentRow) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    severity: row.severity,
    region: row.region,
    boundary: row.boundary,
    authority: row.authority,
    status: row.status,
    createdAt: new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

incidents.get(
  "/",
  requirePermission("incident.read"),
  asyncHandler(async (req, res) => {
    const region = req.responderRegion ?? "";
    const params: unknown[] = [];
    const where: string[] = [];
    if (region) {
      params.push(region);
      where.push(`region = $${params.length}`);
    }
    const r = await pool.query(
      `SELECT * FROM incidents ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY created_at DESC LIMIT 200`,
      params,
    );
    res.json((r.rows as IncidentRow[]).map(toIncident));
  }),
);

incidents.post(
  "/",
  requirePermission("incident.write"),
  asyncHandler(async (req, res) => {
    const parsed = IncidentInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid incident" });
    const input = parsed.data;
    const id = input.id ?? `inc-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO incidents (id, name, type, severity, region, boundary, authority, status, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8, to_timestamp($9/1000.0), to_timestamp($9/1000.0))
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        input.name,
        input.type,
        input.severity,
        input.region,
        JSON.stringify(input.boundary),
        input.authority,
        req.responderId ?? null,
        now,
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "incident.created",
      target: id,
      meta: { name: input.name, region: input.region },
      requestId: reqId(req),
    });
    const row = await pool.query(`SELECT * FROM incidents WHERE id=$1`, [id]);
    res.status(201).json(toIncident(row.rows[0] as IncidentRow));
  }),
);

const statusPatch = z.object({ status: IncidentStatusSchema });

incidents.patch(
  "/:id/status",
  requirePermission("incident.write"),
  asyncHandler(async (req, res) => {
    const parsed = statusPatch.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid status" });
    const current = await pool.query(`SELECT status, region FROM incidents WHERE id=$1`, [
      req.params.id,
    ]);
    const row = current.rows[0] as { status: string; region: string } | undefined;
    if (!row) return res.status(404).json({ error: "not found" });
    // Region scope: a region-bound commander cannot touch other regions.
    if (req.responderRegion && row.region !== req.responderRegion) {
      return res.status(403).json({ error: "incident outside your region" });
    }
    const fromIdx = INCIDENT_LIFECYCLE.indexOf(row.status as never);
    const toIdx = INCIDENT_LIFECYCLE.indexOf(parsed.data.status);
    if (toIdx < 0) return res.status(400).json({ error: "invalid status" });
    // Strict single-step progression: draft → active → response → recovery →
    // closed → archived. Skipping stages (or any backward move) is refused.
    if (toIdx !== fromIdx + 1) {
      return res.status(409).json({ error: "lifecycle must advance one step at a time" });
    }
    await pool.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [
      parsed.data.status,
      req.params.id,
    ]);
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "incident.status",
      target: req.params.id,
      meta: { from: row.status, to: parsed.data.status },
      requestId: reqId(req),
    });
    const updated = await pool.query(`SELECT * FROM incidents WHERE id=$1`, [req.params.id]);
    res.json(toIncident(updated.rows[0] as IncidentRow));
  }),
);

const associateSchema = z.object({ eventIds: z.array(z.string().max(64)).min(1).max(500) });

incidents.post(
  "/:id/associate",
  requirePermission("incident.associate"),
  asyncHandler(async (req, res) => {
    const parsed = associateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid eventIds" });
    const incident = await pool.query(`SELECT id, region FROM incidents WHERE id=$1`, [
      req.params.id,
    ]);
    const inc = incident.rows[0] as { id: string; region: string } | undefined;
    if (!inc) return res.status(404).json({ error: "not found" });
    if (req.responderRegion && inc.region !== req.responderRegion) {
      return res.status(403).json({ error: "incident outside your region" });
    }
    // Commander intent overrides any location-based auto-association.
    // Identifiers may be event ids or the more human entity/report ids.
    const r = await pool.query(
      `UPDATE event_log SET incident_id=$1
       WHERE event_id = ANY($2::text[]) OR entity_id = ANY($2::text[])`,
      [req.params.id, parsed.data.eventIds],
    );
    // keep the query projections in step
    await pool.query(
      `UPDATE sos_reports SET incident_id=$1
       WHERE event_id = ANY($2::text[]) OR id = ANY($2::text[])`,
      [req.params.id, parsed.data.eventIds],
    );
    await pool.query(
      `UPDATE hazard_reports SET incident_id=$1
       WHERE event_id = ANY($2::text[]) OR id = ANY($2::text[])`,
      [req.params.id, parsed.data.eventIds],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "incident.associate",
      target: req.params.id,
      meta: { attached: r.rowCount ?? 0 },
      requestId: reqId(req),
    });
    res.json({ ok: true, attached: r.rowCount ?? 0 });
  }),
);
