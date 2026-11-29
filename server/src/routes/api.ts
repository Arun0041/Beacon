import { Router } from "express";
import { can } from "@beacon/shared";
import { z } from "zod";
import { ShelterInputSchema, RequestKindSchema, SosStatusV2Schema } from "@beacon/shared";
import { pool } from "../db.js";
import { bus } from "../events.js";
import { dbscan, type Pt } from "../dbscan.js";
import { asyncHandler } from "../http.js";
import { log } from "../logger.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { reqId } from "../http.js";
import { serverIdentity, serverSignEvent } from "../identity.js";
import { randomUUID } from "node:crypto";

export const api = Router();

type SosRow = {
  id: string;
  kind: string;
  lat: number;
  lng: number;
  severity: string;
  tags: string[];
  note: string;
  origin_device: string;
  ice: string | null;
  status: string;
  created_at: Date;
  event_id: string | null;
  incident_id: string | null;
  category: string | null;
  affected_count: number | null;
  gps_accuracy: number | null;
  revision: number;
  cancelled_at: Date | null;
  verified: boolean;
};

function rowToSos(r: SosRow) {
  let ice: unknown = null;
  if (r.ice) {
    try {
      ice = JSON.parse(r.ice);
    } catch {
      ice = null;
    }
  }
  return {
    id: r.id,
    kind: r.kind === "help" ? "help" : "emergency",
    lat: Number(r.lat),
    lng: Number(r.lng),
    severity: r.severity,
    tags: r.tags ?? [],
    note: r.note,
    origin: r.origin_device,
    status: r.status,
    ts: new Date(r.created_at).getTime(),
    ice,
    // phase 1 additions
    verified: r.verified,
    legacy: !r.verified && r.event_id === null,
    eventId: r.event_id,
    incidentId: r.incident_id,
    category: r.category,
    affectedCount: r.affected_count,
    gpsAccuracy: r.gps_accuracy,
    revision: r.revision,
    cancelled: r.cancelled_at !== null,
  };
}

/* Liveness: process is up. No DB dependency — safe for any orchestrator. */
api.get("/health", (_req, res) => {
  res.json({ ok: true, protocol: 2, time: new Date().toISOString(), uptime: process.uptime() });
});

/* Readiness: the portal can actually serve traffic (DB reachable). */
api.get(
  "/ready",
  asyncHandler(async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ ok: true });
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      res.status(503).json({
        ok: false,
        error: "database unreachable",
        ...(detail ? { detail } : {}),
      });
    }
  }),
);

/* ---------------- Reads ---------------- */

const sosQuerySchema = z.object({
  status: SosStatusV2Schema.optional(),
  kind: RequestKindSchema.optional(),
  since: z.coerce.number().int().nonnegative().optional(),
  incident: z.string().max(64).optional(),
});

/* Public to every mesh device (the mule pull), but the ICE medical card is
 * purpose-restricted: only requests carrying a valid responder token see it. */
api.get(
  "/sos",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const query = sosQuerySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "invalid query" });
    const { status, kind, since, incident } = query.data;

    const params: unknown[] = [];
    const where: string[] = [];
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (kind) {
      params.push(kind);
      where.push(`kind = $${params.length}`);
    }
    if (since !== undefined) {
      params.push(new Date(since));
      where.push(`created_at >= $${params.length}`);
    }
    if (incident) {
      params.push(incident);
      where.push(`incident_id = $${params.length}`);
    }
    const sql = `SELECT * FROM sos_reports ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 500`;
    const r = await pool.query(sql, params);
    // Sealed medical payloads require the dedicated ice.open permission —
    // any responder role (including read-only viewer) is NOT sufficient.
    const includeIce = req.responderRole ? can(req.responderRole, "ice.open") : false;
    res.json(
      r.rows.map((row: SosRow) => {
        const record = rowToSos(row);
        return includeIce ? record : { ...record, ice: null };
      }),
    );
  }),
);

/** Portal-signed operational status event — the "acknowledged by responder"
 * evidence clients display; never derived from optimistic local state. */
async function emitServerStatusEvent(entityId: string, status: string, byResponder: string) {
  const portal = await serverIdentity();
  const seqRow = await pool.query(
    `SELECT COALESCE(MAX(seq), -1) AS max_seq FROM event_log WHERE author_device='portal'`,
  );
  const seq = Number((seqRow.rows[0] as { max_seq: string | number }).max_seq) + 1;
  const incRow = await pool.query(`SELECT incident_id FROM sos_reports WHERE id=$1`, [entityId]);
  const incidentId =
    (incRow.rows[0] as { incident_id: string | null } | undefined)?.incident_id ?? null;
  const envelope = {
    v: 1 as const,
    eventId: `st-${randomUUID()}`,
    entityId,
    type: "status.changed" as const,
    incidentId,
    author: { deviceId: "portal", signingPublicKey: portal.signingPublicKeyB64 },
    payload: { status, byResponder },
    ts: Date.now(),
    seq,
    prevEventId: null,
  };
  const sig = await serverSignEvent(envelope);
  await pool.query(
    `INSERT INTO event_log (event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy)
     VALUES ($1,$2,'status.changed',$3,'portal',$4,$5,$6,$7,$8,NULL,true,false)
     ON CONFLICT DO NOTHING`,
    [
      envelope.eventId,
      entityId,
      incidentId,
      portal.signingPublicKeyB64,
      JSON.stringify(envelope.payload),
      sig,
      envelope.ts,
      seq,
    ],
  );
}

api.patch(
  "/sos/:id/status",
  requirePermission("sos.triage"),
  asyncHandler(async (req, res) => {
    const body = z.object({ status: SosStatusV2Schema }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "bad status" });
    const r = await pool.query(
      `UPDATE sos_reports SET status=$1, updated_at=now() WHERE id=$2 RETURNING *`,
      [body.data.status, req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    // Evidence: every triage change produces a portal-signed status.changed
    // event, so citizen devices display "acknowledged" from a verifiable
    // receipt rather than an optimistic assumption.
    try {
      await emitServerStatusEvent(req.params.id, body.data.status, req.responderId ?? "");
    } catch (err) {
      log.warn("status event emission failed", {
        entityId: req.params.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    bus.emit("event", { type: "sos.status", id: req.params.id, status: body.data.status });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "sos.status",
      target: req.params.id,
      meta: { status: body.data.status, role: req.responderRole },
      requestId: reqId(req),
    });
    res.json(rowToSos(r.rows[0]));
  }),
);

api.get(
  "/hazards",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(`SELECT * FROM hazard_reports ORDER BY reported_at DESC LIMIT 500`);
    res.json(
      r.rows.map((h: any) => ({
        id: h.id,
        kind: h.kind,
        lat: Number(h.lat),
        lng: Number(h.lng),
        note: h.note,
        origin: h.origin_device,
        ts: new Date(h.reported_at).getTime(),
      })),
    );
  }),
);

/* Shelter registry — responder-managed, propagated to every phone via sync. */
api.get(
  "/shelters",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(`SELECT * FROM shelters ORDER BY created_at ASC LIMIT 200`);
    res.json(
      r.rows.map((s: any) => ({
        id: s.id,
        name: s.name,
        capacity: s.capacity,
        lat: Number(s.lat),
        lng: Number(s.lng),
        contact: s.contact,
      })),
    );
  }),
);

api.post(
  "/shelters",
  requirePermission("shelter.write"),
  asyncHandler(async (req, res) => {
    const body = ShelterInputSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid shelter" });
    const { id, name, capacity, lat, lng, contact } = body.data;
    const shelterId = id ?? `shelter-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO shelters (id, name, capacity, lat, lng, contact)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, capacity = EXCLUDED.capacity,
       lat = EXCLUDED.lat, lng = EXCLUDED.lng, contact = EXCLUDED.contact`,
      [shelterId, name, capacity, lat, lng, contact],
    );
    bus.emit("event", { type: "shelter.new", name });
    res.json({ ok: true, id: shelterId });
  }),
);

/* DBSCAN clustering of open SOS reports — the heat-map primitive. */
const clusterQuerySchema = z.object({
  eps: z.coerce.number().optional(),
  minPts: z.coerce.number().optional(),
});

api.get(
  "/cluster",
  requirePermission("cluster.read"),
  asyncHandler(async (req, res) => {
    const query = clusterQuerySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "invalid query" });
    const eps = Math.min(Math.max(query.data.eps ?? 150, 30), 2000);
    const minPts = Math.min(Math.max(query.data.minPts ?? 3, 1), 20);
    const r = await pool.query(
      `SELECT id, lat, lng, severity FROM sos_reports WHERE status IN ('open','acknowledged','dispatched')`,
    );
    const points: Pt[] = r.rows.map((p: any) => ({
      id: p.id,
      lat: Number(p.lat),
      lng: Number(p.lng),
      severity: p.severity,
    }));
    res.json({ eps, minPts, total: points.length, clusters: dbscan(points, eps, minPts) });
  }),
);

api.get(
  "/stats",
  requirePermission("stats.read"),
  asyncHandler(async (_req, res) => {
    const [sos, hazards, devices, lastSync, safe, shelterCount] = await Promise.all([
      pool.query(
        `SELECT status, severity, kind, count(*)::int AS n FROM sos_reports GROUP BY status, severity, kind`,
      ),
      pool.query(`SELECT count(*)::int AS n FROM hazard_reports`),
      pool.query(`SELECT count(DISTINCT origin_device)::int AS n FROM sos_reports`),
      pool.query(`SELECT max(received_at) AS t FROM sync_log`),
      pool.query(`SELECT count(*)::int AS n FROM checkins`),
      pool.query(`SELECT count(*)::int AS n FROM shelters`),
    ]);

    const byStatus: Record<string, number> = {};
    let open = 0;
    let critical = 0;
    let emergencies = 0;
    let helpRequests = 0;
    for (const row of sos.rows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + row.n;
      if (["open", "acknowledged", "dispatched"].includes(row.status)) {
        open += row.n;
        if (row.kind === "help") helpRequests += row.n;
        else emergencies += row.n;
      }
      if (row.status === "open" && row.severity === "critical") critical += row.n;
    }

    res.json({
      open,
      critical,
      emergencies,
      helpRequests,
      byStatus,
      hazards: hazards.rows[0].n,
      devices: devices.rows[0].n,
      safe: safe.rows[0].n,
      shelters: shelterCount.rows[0].n,
      lastSync: lastSync.rows[0].t,
    });
  }),
);
