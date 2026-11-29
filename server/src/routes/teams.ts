import { Router } from "express";
import { z } from "zod";
import { TEAM_CAPABILITIES } from "@beacon/shared";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { bus } from "../events.js";

/** Rescue team registry: capabilities, duty status, staging locations. */

export const teams = Router();

type TeamRow = Record<string, unknown>;

function toTeam(row: TeamRow) {
  return {
    id: row.id as string,
    name: row.name as string,
    capabilities: row.capabilities as string[],
    leaderUserId: (row.leader_user_id as string | null) ?? null,
    memberCount: Number(row.member_count),
    onDuty: Boolean(row.on_duty),
    stagingLat: row.staging_lat as number | null,
    stagingLng: row.staging_lng as number | null,
    incidentId: (row.incident_id as string | null) ?? null,
    activeMissionId: (row.active_mission_id as string | null) ?? null,
    createdAt: Number(row.created_at),
  };
}

teams.get(
  "/",
  requirePermission("teams.manage"),
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT t.*, m.id AS active_mission_id
       FROM rescue_teams t
       LEFT JOIN rescue_missions m
         ON m.team_id = t.id AND m.status IN ('assigned','accepted','en_route','arrived','assistance_in_progress')
       ORDER BY t.created_at DESC LIMIT 200`,
    );
    res.json((r.rows as TeamRow[]).map(toTeam));
  }),
);

const teamSchema = z.object({
  name: z.string().min(1).max(120),
  capabilities: z.array(z.enum(TEAM_CAPABILITIES)).min(1).max(6),
  leaderUserId: z.string().max(64).nullable().default(null),
  memberCount: z.number().int().min(1).max(200).default(1),
  stagingLat: z.number().nullable().default(null),
  stagingLng: z.number().nullable().default(null),
  incidentId: z.string().max(64).nullable().default(null),
  id: z.string().max(64).optional(),
});

teams.post(
  "/",
  requirePermission("teams.manage"),
  asyncHandler(async (req, res) => {
    const body = teamSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid team" });
    const t = body.data;
    const id = t.id ?? `team-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO rescue_teams (id, name, capabilities, leader_user_id, member_count, on_duty, staging_lat, staging_lng, incident_id, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, capabilities=EXCLUDED.capabilities,
         leader_user_id=EXCLUDED.leader_user_id, member_count=EXCLUDED.member_count,
         staging_lat=EXCLUDED.staging_lat, staging_lng=EXCLUDED.staging_lng, incident_id=EXCLUDED.incident_id`,
      [
        id,
        t.name,
        t.capabilities,
        t.leaderUserId,
        t.memberCount,
        t.stagingLat,
        t.stagingLng,
        t.incidentId,
        req.responderId ?? null,
        Date.now(),
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "team.created",
      target: id,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, id });
  }),
);

teams.patch(
  "/:id/duty",
  requirePermission("teams.manage"),
  asyncHandler(async (req, res) => {
    const body = z.object({ onDuty: z.boolean() }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid payload" });
    const r = await pool.query(
      `UPDATE rescue_teams SET on_duty=$1 WHERE id=$2 RETURNING id, on_duty`,
      [body.data.onDuty, req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "team.duty",
      target: req.params.id,
      meta: { onDuty: body.data.onDuty },
      requestId: reqId(req),
    });
    bus.emit("event", { type: "team.duty", teamId: req.params.id, onDuty: body.data.onDuty });
    res.json({ ok: true });
  }),
);

/** Transparent recommendation list — the dispatcher confirms, never auto-assigns. */
export async function recommendTeams(params: {
  kind: string;
  targetLat: number;
  targetLng: number;
}): Promise<
  Array<{ teamId: string; name: string; score: number; reasons: Record<string, number> }>
> {
  const r = await pool.query(
    `SELECT t.*, m.id AS active_mission_id
     FROM rescue_teams t
     LEFT JOIN rescue_missions m
       ON m.team_id = t.id AND m.status IN ('assigned','accepted','en_route','arrived','assistance_in_progress')
     WHERE t.on_duty = true
     LIMIT 100`,
  );
  return (r.rows as TeamRow[])
    .map((row) => {
      const capabilities = (row.capabilities as string[]) ?? [];
      const reasons: Record<string, number> = {};
      reasons.capability = capabilities.includes(params.kind) ? 40 : 0;
      const lat = row.staging_lat as number | null;
      const lng = row.staging_lng as number | null;
      let distanceScore = 0;
      if (lat !== null && lng !== null) {
        const dLat = ((params.targetLat - lat) * Math.PI) / 180;
        const dLng = ((params.targetLng - lng) * Math.PI) / 180;
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos((lat * Math.PI) / 180) *
            Math.cos((params.targetLat * Math.PI) / 180) *
            Math.sin(dLng / 2) ** 2;
        const metres = 2 * 6_371_000 * Math.asin(Math.sqrt(a));
        distanceScore = Math.max(0, 30 - metres / 500); // 500 m ≈ 1 point, capped at 30
        reasons.proximity = distanceScore;
      }
      reasons.availability = (row.active_mission_id as string | null) ? 0 : 30;
      const memberScore = Math.min(10, (Number(row.member_count) || 1) * 2);
      reasons.members = memberScore;
      const score = reasons.capability + distanceScore + reasons.availability + memberScore;
      return { teamId: row.id as string, name: row.name as string, score, reasons };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}
