import { Router } from "express";
import { z } from "zod";
import { ACTIVE_MISSION_STATUSES, MISSION_STATUSES, can } from "@beacon/shared";
import { pool, withTransaction } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { recommendTeams } from "./teams.js";
import { bus } from "../events.js";

/**
 * Rescue missions. Assignment is transactional and conflict-free: the
 * partial unique index `idx_team_single_active_mission` guarantees one
 * active mission per team, assignment runs inside a pinned-client
 * transaction (withTransaction) so two dispatchers cannot race the same
 * team, and status updates follow an explicit state machine with
 * ownership checks. Recommendations are transparent inputs — the human
 * dispatcher confirms.
 */

export const missions = Router();

type MissionRow = Record<string, unknown>;

/** Legal status transitions. Reassignment goes through POST /:id/assign. */
const MISSION_TRANSITIONS: Record<string, readonly string[]> = {
  unassigned: ["assigned", "reassigned", "cancelled"],
  assigned: ["accepted", "en_route", "blocked", "cancelled"],
  reassigned: ["cancelled"],
  accepted: ["en_route", "blocked", "cancelled"],
  en_route: ["arrived", "blocked", "cancelled", "unsuccessful"],
  arrived: ["assistance_in_progress", "completed", "blocked", "unsuccessful"],
  assistance_in_progress: ["completed", "blocked", "unsuccessful"],
  blocked: ["cancelled", "unsuccessful"],
  completed: [],
  cancelled: [],
  unsuccessful: [],
};

function toMission(row: MissionRow) {
  return {
    id: row.id as string,
    incidentId: (row.incident_id as string | null) ?? null,
    sosId: (row.sos_id as string | null) ?? null,
    title: row.title as string,
    kind: row.kind as string,
    priority: row.priority as string,
    status: row.status as string,
    teamId: (row.team_id as string | null) ?? null,
    targetLat: Number(row.target_lat),
    targetLng: Number(row.target_lng),
    note: row.note as string,
    outcomeNote: row.outcome_note as string,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

missions.get(
  "/",
  requirePermission("missions.assign"),
  asyncHandler(async (req, res) => {
    const status = z.enum(MISSION_STATUSES).optional().parse(req.query.status);
    const r = await pool.query(
      `SELECT * FROM rescue_missions ${status ? "WHERE status=$1" : ""} ORDER BY created_at DESC LIMIT 300`,
      status ? [status] : [],
    );
    res.json((r.rows as MissionRow[]).map(toMission));
  }),
);

const createSchema = z.object({
  title: z.string().min(1).max(160),
  kind: z.enum([
    "medical",
    "evacuation",
    "transport",
    "search_rescue",
    "logistics",
    "shelter_assistance",
  ]),
  priority: z.enum(["p0", "p1", "p2"]).default("p1"),
  incidentId: z.string().max(64).nullable().default(null),
  sosId: z.string().max(64).nullable().default(null),
  targetLat: z.number().min(-90).max(90),
  targetLng: z.number().min(-180).max(180),
  note: z.string().max(2000).default(""),
  teamId: z.string().max(64).nullable().default(null),
});

missions.post(
  "/",
  requirePermission("missions.assign"),
  asyncHandler(async (req, res) => {
    const body = createSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid mission" });
    const m = body.data;
    const id = `mis-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    try {
      const created = await withTransaction(async (tx) => {
        const rows = await tx.query(
          `INSERT INTO rescue_missions (id, incident_id, sos_id, title, kind, priority, status, team_id, target_lat, target_lng, note, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'unassigned',$7,$8,$9,$10,$11,$12,$12)
           RETURNING *`,
          [
            id,
            m.incidentId,
            m.sosId,
            m.title,
            m.kind,
            m.priority,
            m.teamId,
            m.targetLat,
            m.targetLng,
            m.note,
            req.responderId ?? null,
            now,
          ],
        );
        if (m.teamId) {
          await assignToTeam(tx, id, m.teamId, req.responderId ?? "system");
        }
        return rows;
      });
      void audit({
        actorType: "responder",
        actorId: req.responderId ?? "system",
        action: "mission.created",
        target: id,
        meta: { teamId: m.teamId, kind: m.kind, priority: m.priority },
        requestId: reqId(req),
      });
      bus.emit("event", {
        type: "mission.created",
        missionId: id,
        title: m.title,
        priority: m.priority,
      });
      res.status(201).json(toMission(created.rows[0] as MissionRow));
    } catch (err) {
      if (err instanceof Error && err.message.includes("idx_team_single_active_mission")) {
        return res.status(409).json({ error: "team already holds an active mission" });
      }
      if (err instanceof Error && err.message.includes("off duty")) {
        return res.status(409).json({ error: "team is off duty" });
      }
      if (err instanceof Error && err.message.includes("not found")) {
        return res.status(404).json({ error: err.message });
      }
      throw err;
    }
  }),
);

/** Assignment inside a locked transaction; conflict-safe. */
async function assignToTeam(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  missionId: string,
  teamId: string,
  actor: string,
) {
  // lock the team row to serialize concurrent dispatcher decisions
  const team = await tx.query(`SELECT id, on_duty FROM rescue_teams WHERE id=$1 FOR UPDATE`, [
    teamId,
  ]);
  if (!team.rowCount) throw new Error("team not found");
  if (!(team.rows[0] as { on_duty: boolean }).on_duty) {
    throw new Error("team is off duty");
  }
  const active = await tx.query(
    `SELECT id FROM rescue_missions
     WHERE team_id=$1 AND status = ANY($2::text[]) AND id <> $3`,
    [teamId, ACTIVE_MISSION_STATUSES, missionId],
  );
  if ((active.rowCount ?? 0) > 0) {
    throw new Error("team already holds an active mission");
  }
  const upd = await tx.query(
    `UPDATE rescue_missions SET status='assigned', team_id=$1, updated_at=$2 WHERE id=$3 RETURNING id`,
    [teamId, Date.now(), missionId],
  );
  await tx.query(
    `INSERT INTO mission_events (mission_id, actor, from_status, to_status, ts) VALUES ($1,$2,'unassigned','assigned',$3)`,
    [missionId, actor, Date.now()],
  );
  return upd;
}

missions.post(
  "/:id/assign",
  requirePermission("missions.assign"),
  asyncHandler(async (req, res) => {
    const body = z.object({ teamId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid team" });
    try {
      await withTransaction(async (tx) => {
        const cur = await tx.query(
          `SELECT status, team_id FROM rescue_missions WHERE id=$1 FOR UPDATE`,
          [req.params.id],
        );
        if (!cur.rowCount) {
          const e = new Error("not found") as Error & { statusCode?: number };
          e.statusCode = 404;
          throw e;
        }
        const mission = cur.rows[0] as { status: string; team_id: string | null };
        if (!["unassigned", "assigned", "reassigned"].includes(mission.status)) {
          const e = new Error(`cannot assign a mission in status ${mission.status}`) as Error & {
            statusCode?: number;
          };
          e.statusCode = 409;
          throw e;
        }
        const fromStatus =
          mission.team_id && mission.status === "assigned" ? "reassigned" : mission.status;
        await tx.query(
          `UPDATE rescue_missions SET status='reassigned', team_id=NULL, updated_at=$1 WHERE id=$2`,
          [Date.now(), req.params.id],
        );
        await assignToTeam(tx, req.params.id, body.data.teamId, req.responderId ?? "system");
        await tx.query(
          `INSERT INTO mission_events (mission_id, actor, from_status, to_status, ts) VALUES ($1,$2,$3,'assigned',$4)`,
          [req.params.id, req.responderId ?? "system", fromStatus, Date.now()],
        );
        bus.emit("event", {
          type: "mission.assigned",
          missionId: req.params.id,
          teamId: body.data.teamId,
        });
      });
      void audit({
        actorType: "responder",
        actorId: req.responderId ?? "system",
        action: "mission.assigned",
        target: req.params.id,
        meta: { teamId: body.data.teamId },
        requestId: reqId(req),
      });
      res.json({ ok: true, teamId: body.data.teamId });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 404) return res.status(404).json({ error: "not found" });
      if (code === 409) return res.status(409).json({ error: (err as Error).message });
      if (
        err instanceof Error &&
        (err.message.includes("idx_team_single_active_mission") ||
          err.message.includes("active mission"))
      ) {
        return res.status(409).json({ error: "team already holds an active mission" });
      }
      if (err instanceof Error && err.message.includes("off duty")) {
        return res.status(409).json({ error: "team is off duty" });
      }
      if (err instanceof Error && err.message.includes("not found")) {
        return res.status(404).json({ error: err.message });
      }
      throw err;
    }
  }),
);

const statusSchema = z.object({
  status: z.enum(MISSION_STATUSES),
  note: z.string().max(500).default(""),
});

/**
 * Status updates follow the mission state machine. Dispatchers
 * (missions.assign) may update any mission; field responders may update only
 * missions assigned to a team they lead.
 */
missions.patch(
  "/:id/status",
  requirePermission("missions.update"),
  asyncHandler(async (req, res) => {
    const body = statusSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid status" });
    const to = body.data.status;
    const actor = req.responderId ?? "system";
    try {
      const updated = await withTransaction(async (tx) => {
        const cur = await tx.query(
          `SELECT m.status, m.team_id, t.leader_user_id
           FROM rescue_missions m LEFT JOIN rescue_teams t ON t.id = m.team_id
           WHERE m.id=$1 FOR UPDATE OF m`,
          [req.params.id],
        );
        if (!cur.rowCount) {
          const e = new Error("not found") as Error & { statusCode?: number };
          e.statusCode = 404;
          throw e;
        }
        const row = cur.rows[0] as {
          status: string;
          team_id: string | null;
          leader_user_id: string | null;
        };
        const from = row.status;
        const legal = MISSION_TRANSITIONS[from] ?? [];
        if (!legal.includes(to)) {
          const e = new Error(`illegal transition ${from} → ${to}`) as Error & {
            statusCode?: number;
          };
          e.statusCode = 409;
          throw e;
        }
        // ownership: non-dispatchers may only advance their own team's mission
        const isDispatcher = req.responderRole ? can(req.responderRole, "missions.assign") : false;
        if (!isDispatcher) {
          const leader =
            row.leader_user_id ??
            (await tx.query(`SELECT leader_user_id FROM rescue_teams WHERE id=$1`, [row.team_id]))
              .rows[0]?.leader_user_id ??
            null;
          if (!row.team_id || leader !== actor) {
            const e = new Error("not your team's mission") as Error & { statusCode?: number };
            e.statusCode = 403;
            throw e;
          }
        }
        const r = await tx.query(
          `UPDATE rescue_missions SET status=$1, outcome_note=$2, updated_at=$3 WHERE id=$4 RETURNING *`,
          [to, body.data.note, Date.now(), req.params.id],
        );
        await tx.query(
          `INSERT INTO mission_events (mission_id, actor, from_status, to_status, note, ts) VALUES ($1,$2,$3,$4,$5,$6)`,
          [req.params.id, actor, from, to, body.data.note, Date.now()],
        );
        return { mission: r.rows[0] as MissionRow, from };
      });
      void audit({
        actorType: "responder",
        actorId: actor,
        action: "mission.status",
        target: req.params.id,
        meta: { from: updated.from, to },
        requestId: reqId(req),
      });
      bus.emit("event", {
        type: "mission.status",
        missionId: req.params.id,
        status: to,
      });
      res.json(toMission(updated.mission));
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 404) return res.status(404).json({ error: "not found" });
      if (code === 409) return res.status(409).json({ error: (err as Error).message });
      if (code === 403) return res.status(403).json({ error: (err as Error).message });
      throw err;
    }
  }),
);

const trackSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

/** One-shot responder location share: recorded as a tracking event whose
 * from_status and to_status both equal the mission's current status (evidence
 * only — no state transition). Voluntary; triggered from the mission screen. */
missions.post(
  "/:id/track",
  requirePermission("missions.update"),
  asyncHandler(async (req, res) => {
    const body = trackSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid coordinates" });
    const cur = await pool.query(`SELECT status FROM rescue_missions WHERE id=$1`, [req.params.id]);
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const status = (cur.rows[0] as { status: string }).status;
    await pool.query(
      `INSERT INTO mission_events (mission_id, actor, from_status, to_status, note, ts)
       VALUES ($1,$2,$3,$3,'location share',$4)`,
      [req.params.id, req.responderId ?? "system", status, Date.now()],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "mission.track",
      target: req.params.id,
      meta: { status },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

missions.get(
  "/:id/events",
  requirePermission("missions.assign"),
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT actor, from_status, to_status, note, ts FROM mission_events WHERE mission_id=$1 ORDER BY ts ASC LIMIT 200`,
      [req.params.id],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        actor: row.actor,
        from: row.from_status,
        to: row.to_status,
        note: row.note,
        ts: Number(row.ts),
      })),
    );
  }),
);

/** Transparent team recommendations — human confirms the assignment. */
missions.post(
  "/recommend",
  requirePermission("missions.assign"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({ kind: z.string().min(1).max(40), targetLat: z.number(), targetLng: z.number() })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid input" });
    const recs = await recommendTeams(body.data);
    res.json({
      recommendations: recs,
      note: "Recommendations only — a human dispatcher confirms every assignment.",
    });
  }),
);
