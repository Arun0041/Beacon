import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";

/** Administrator-assisted recovery + audit trail reads. */

export const admin = Router();

const resetSchema = z.object({ newPassword: z.string().min(10).max(128) });
const disableSchema = z.object({ disabled: z.boolean() });

admin.post(
  "/users/:id/password",
  requirePermission("users.manage"),
  asyncHandler(async (req, res) => {
    const parsed = resetSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid payload" });
    const hash = await bcrypt.hash(parsed.data.newPassword, 12);
    // token_version bump kills every existing refresh token for the account;
    // must_change_password forces a self-service change at next sign-in.
    const r = await pool.query(
      `UPDATE responder_users
       SET password_hash=$1, token_version=token_version+1, must_change_password=true,
           failed_attempts=0, locked_until=NULL, disabled=false, updated_at=now()
       WHERE id=$2
       RETURNING username`,
      [hash, req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "account not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "auth.password.reset",
      target: req.params.id,
      meta: { username: (r.rows[0] as { username: string }).username },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

admin.patch(
  "/users/:id/disabled",
  requirePermission("users.manage"),
  asyncHandler(async (req, res) => {
    const parsed = disableSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid payload" });
    const r = await pool.query(
      `UPDATE responder_users SET disabled=$1, token_version=token_version+1, updated_at=now()
       WHERE id=$2 RETURNING username`,
      [parsed.data.disabled, req.params.id],
    );
    if (!r.rowCount) return res.status(404).json({ error: "account not found" });
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: parsed.data.disabled ? "user.disabled" : "user.enabled",
      target: req.params.id,
      meta: { username: (r.rows[0] as { username: string }).username },
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

admin.get(
  "/audit",
  requirePermission("audit.read"),
  asyncHandler(async (req, res) => {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.floor(limitRaw), 1), 200)
      : 100;
    const r = await pool.query(
      `SELECT id, actor_type, actor_id, action, target, meta, request_id, ts
       FROM audit_log ORDER BY ts DESC, id DESC LIMIT $1`,
      [limit],
    );
    res.json({
      entries: r.rows.map((row: any) => ({
        id: row.id,
        actorType: row.actor_type,
        actorId: row.actor_id,
        action: row.action,
        target: row.target,
        meta: row.meta,
        requestId: row.request_id,
        ts: new Date(row.ts).getTime(),
      })),
    });
  }),
);
