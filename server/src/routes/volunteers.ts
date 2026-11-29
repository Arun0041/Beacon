import { Router } from "express";
import { authFailure, verifySignedBody } from "../deviceAuth.js";
import { withTransaction } from "../db.js";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";

/**
 * Volunteer coordination. Qualification gates: tasks requiring medical /
 * search_rescue / heavy_vehicle qualifications only accept volunteers with
 * that qualification AND verified status; hazardous tasks additionally
 * require verified status. Contact details are exchanged only after assignment.
 */

export const volunteers = Router();

type VRow = Record<string, unknown>;

function toVolunteer(row: VRow) {
  return {
    volunteerId: row.volunteer_id as string,
    deviceId: row.device_id as string,
    displayName: row.display_name as string,
    skills: (row.skills as string[]) ?? [],
    languages: (row.languages as string[]) ?? [],
    region: row.region as string,
    qualifications: row.qualifications as string,
    verified: Boolean(row.verified),
    available: Boolean(row.available),
    registeredAt: Number(row.registered_at),
  };
}

volunteers.post(
  "/register",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        deviceId: z.string().min(1).max(64),
        displayName: z.string().min(1).max(80),
        skills: z.array(z.string().max(60)).max(10).default([]),
        languages: z.array(z.string().max(16)).max(8).default([]),
        region: z.string().max(80).default(""),
        qualifications: z
          .enum(["medical", "search_rescue", "heavy_vehicle", "none"])
          .default("none"),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid volunteer" });
    const v = body.data;
    const id = `vol-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    // re-registration updates the existing row — return the CANONICAL id so
    // callers never hold a stale volunteer_id (the conflict path keeps the
    // original row id).
    const r = await pool.query(
      `INSERT INTO volunteers (volunteer_id, device_id, display_name, skills, languages, region, qualifications, verified, available, registered_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,false,true,$8)
       ON CONFLICT (device_id) DO UPDATE SET display_name=EXCLUDED.display_name, skills=EXCLUDED.skills,
         languages=EXCLUDED.languages, region=EXCLUDED.region, qualifications=EXCLUDED.qualifications
       RETURNING volunteer_id`,
      [
        id,
        v.deviceId,
        v.displayName,
        v.skills,
        v.languages,
        v.region,
        v.qualifications,
        Date.now(),
      ],
    );
    const canonicalId = (r.rows[0] as { volunteer_id: string }).volunteer_id;
    void audit({
      actorType: "device",
      actorId: v.deviceId,
      action: "volunteer.registered",
      target: canonicalId,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, volunteerId: canonicalId });
  }),
);

volunteers.get(
  "/",
  requirePermission("volunteers.manage"),
  asyncHandler(async (req, res) => {
    const available = z.string().optional().parse(req.query.available);
    const r = await pool.query(
      `SELECT * FROM volunteers ${available === "true" ? "WHERE available=true" : ""} ORDER BY registered_at DESC LIMIT 300`,
      available === "true" ? [] : [],
    );
    res.json((r.rows as VRow[]).map(toVolunteer));
  }),
);

volunteers.patch(
  "/:id/verify",
  requirePermission("volunteers.manage"),
  asyncHandler(async (req, res) => {
    const body = z.object({ verified: z.boolean() }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid payload" });
    const r = await pool.query(
      `UPDATE volunteers SET verified=$1 WHERE volunteer_id=$2 RETURNING volunteer_id`,
      [body.data.verified, req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "volunteer.verified",
      target: req.params.id,
      meta: { verified: body.data.verified },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

/* ---------------- tasks ---------------- */

volunteers.get(
  "/tasks",
  asyncHandler(async (_req, res) => {
    // public read: community volunteers without accounts can see tasks
    const r = await pool.query(`SELECT * FROM volunteer_tasks ORDER BY created_at DESC LIMIT 200`);
    res.json(
      (r.rows as VRow[]).map((row) => ({
        taskId: row.task_id,
        kind: row.kind,
        title: row.title,
        description: row.description,
        region: row.region,
        incidentId: (row.incident_id as string | null) ?? null,
        requiredQualification: row.required_qualification,
        hazardous: Boolean(row.hazardous),
        status: row.status,
        createdAt: Number(row.created_at),
      })),
    );
  }),
);

const taskSchema = z.object({
  kind: z.enum([
    "shelter_assistance",
    "food_distribution",
    "resource_transport",
    "translation",
    "community_checkins",
    "information_verification",
    "administrative_support",
  ]),
  title: z.string().min(1).max(160),
  description: z.string().max(1000).default(""),
  region: z.string().max(80).default(""),
  incidentId: z.string().max(64).nullable().default(null),
  requiredQualification: z
    .enum(["medical", "search_rescue", "heavy_vehicle", "none"])
    .default("none"),
  hazardous: z.boolean().default(false),
});

volunteers.post(
  "/tasks",
  requirePermission("volunteers.manage"),
  asyncHandler(async (req, res) => {
    const body = taskSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid task" });
    const t = body.data;
    const id = `vtask-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO volunteer_tasks (task_id, kind, title, description, region, incident_id, required_qualification, hazardous, status, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10,$10)`,
      [
        id,
        t.kind,
        t.title,
        t.description,
        t.region,
        t.incidentId,
        t.requiredQualification,
        t.hazardous,
        req.responderId ?? "system",
        now,
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "volunteer.task.created",
      target: id,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, taskId: id });
  }),
);

/** Qualification gate: hazardous or qualified tasks need verified + matching quals. */
function canAcceptTask(
  task: { required_qualification: string; hazardous: boolean },
  volunteer: { qualifications: string; verified: boolean },
): { ok: boolean; reason?: string } {
  if (
    task.required_qualification !== "none" &&
    volunteer.qualifications !== task.required_qualification
  ) {
    return { ok: false, reason: `requires ${task.required_qualification} qualification` };
  }
  if (task.hazardous && !volunteer.verified) {
    return { ok: false, reason: "hazardous tasks require verified volunteers" };
  }
  if (task.required_qualification !== "none" && !volunteer.verified) {
    return { ok: false, reason: "qualified tasks require verified status" };
  }
  return { ok: true };
}

volunteers.post(
  "/tasks/:id/accept",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = z.object({ volunteerId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid volunteer" });
    // Identity binding: the accepter signs the request; the claimed
    // volunteerId must equal the signing-key fingerprint, so one volunteer
    // cannot accept as another.
    let device;
    try {
      device = verifySignedBody(req);
    } catch (e) {
      return res
        .status((e as { statusCode?: number }).statusCode ?? 401)
        .json({ error: (e as Error).message });
    }
    try {
      await withTransaction(async (tx) => {
        // row lock held to COMMIT serializes concurrent accepts
        const task = await tx.query(`SELECT * FROM volunteer_tasks WHERE task_id=$1 FOR UPDATE`, [
          req.params.id,
        ]);
        if (!task.rowCount) {
          throw authFailure(404, "task not found");
        }
        const t = task.rows[0] as VRow;
        if (t.status !== "open") {
          throw authFailure(409, `task is ${String(t.status)}`);
        }
        const vol = await tx.query(`SELECT * FROM volunteers WHERE volunteer_id=$1`, [
          body.data.volunteerId,
        ]);
        if (!vol.rowCount) {
          throw authFailure(404, "volunteer not found");
        }
        // identity binding: the claimed volunteer ACCOUNT must belong to the
        // signing device (volunteer_id is server-generated; device_id is the
        // cryptographic identity)
        if ((vol.rows[0] as { device_id: string }).device_id !== device.deviceId) {
          throw authFailure(403, "volunteerId does not belong to the signing device");
        }
        const gate = canAcceptTask(
          {
            required_qualification: String(t.required_qualification),
            hazardous: Boolean(t.hazardous),
          },
          {
            qualifications: String(vol.rows[0].qualifications),
            verified: Boolean(vol.rows[0].verified),
          },
        );
        if (!gate.ok) {
          throw authFailure(403, gate.reason ?? "not eligible");
        }
        const dup = await tx.query(
          `SELECT 1 FROM volunteer_applications WHERE task_id=$1 AND volunteer_id=$2 AND state='assigned'`,
          [req.params.id, body.data.volunteerId],
        );
        if ((dup.rowCount ?? 0) > 0) {
          throw authFailure(409, "already assigned");
        }
        await tx.query(
          `UPDATE volunteer_tasks SET status='assigned', assigned_volunteer_id=$1, updated_at=$2 WHERE task_id=$3`,
          [body.data.volunteerId, Date.now(), req.params.id],
        );
        await tx.query(
          `INSERT INTO volunteer_applications (task_id, volunteer_id, state, ts) VALUES ($1,$2,'assigned',$3)
           ON CONFLICT (task_id, volunteer_id) DO UPDATE SET state='assigned'`,
          [req.params.id, body.data.volunteerId, Date.now()],
        );
      });
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code) return res.status(code).json({ error: (e as Error).message });
      throw e;
    }
    void audit({
      actorType: "device",
      actorId: body.data.volunteerId,
      action: "volunteer.task.accepted",
      target: req.params.id,
      requestId: reqId(req),
    });
    // contact exchange happens only now — after acceptance
    res.json({ ok: true, contactExchange: "coordinator contact released post-assignment" });
  }),
);

volunteers.get(
  "/tasks/:id",
  asyncHandler(async (req, res) => {
    const r = await pool.query(`SELECT * FROM volunteer_tasks WHERE task_id=$1`, [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    const row = r.rows[0] as VRow;
    res.json({
      taskId: row.task_id,
      kind: row.kind,
      title: row.title,
      description: row.description,
      region: row.region,
      incidentId: (row.incident_id as string | null) ?? null,
      requiredQualification: row.required_qualification,
      hazardous: Boolean(row.hazardous),
      status: row.status,
      // contact of the assigned volunteer: only revealed in accept response, not here
      createdAt: Number(row.created_at),
    });
  }),
);

volunteers.patch(
  "/tasks/:id/status",
  requirePermission("volunteers.manage"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({ status: z.enum(["open", "assigned", "in_progress", "completed", "cancelled"]) })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid status" });
    const r = await pool.query(
      `UPDATE volunteer_tasks SET status=$1, updated_at=$2 WHERE task_id=$3 RETURNING task_id`,
      [body.data.status, Date.now(), req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "volunteer.task.status",
      target: req.params.id,
      meta: { status: body.data.status },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);
