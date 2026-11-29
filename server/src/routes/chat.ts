import { Router } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { requireRole } from "./auth.js";
import { optionalAuth } from "./auth.js";
import { audit } from "../audit.js";

/**
 * Chat moderation + citizen encryption-key directory.
 *
 * Public channel messages are signed events in the mesh/event pipeline —
 * this router handles the moderation side (reports → audit) and the public
 * citizen X25519 key directory that private-message sealing requires.
 * Private message plaintext never reaches the server: events carry sealed
 * envelopes per recipient.
 */

export const chat = Router();

/** Citizen key directory — publish your X25519 encryption key so others can
 * seal private messages to you. Citizen-signed registration happens on the
 * client; the server stores the directory without any plaintext content. */
chat.post(
  "/keys/citizen",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        deviceId: z.string().min(1).max(64),
        encryptionPublicKey: z.string().min(43).max(100),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid key payload" });
    await pool.query(
      `INSERT INTO citizen_keys (device_id, encryption_public_key, registered_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (device_id) DO UPDATE SET encryption_public_key=EXCLUDED.encryption_public_key, registered_at=EXCLUDED.registered_at`,
      [body.data.deviceId, body.data.encryptionPublicKey, Date.now()],
    );
    void audit({
      actorType: "device",
      actorId: body.data.deviceId,
      action: "keys.citizen.registered",
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

chat.get(
  "/keys/citizen/:deviceId",
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT device_id, encryption_public_key, registered_at FROM citizen_keys WHERE device_id=$1`,
      [req.params.deviceId],
    );
    if (!r.rowCount) return res.status(404).json({ error: "key not registered" });
    const row = r.rows[0] as {
      device_id: string;
      encryption_public_key: string;
      registered_at: string | number;
    };
    res.json({
      deviceId: row.device_id,
      encryptionPublicKey: row.encryption_public_key,
      registeredAt: Number(row.registered_at),
    });
  }),
);

/** Report a message (moderation). Reports are audited; the client block list
 * hides messages locally. Reporters never see hidden content again. */
chat.post(
  "/reports",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        messageEventId: z.string().min(1).max(64),
        channel: z.string().max(160).default(""),
        reporterDeviceId: z.string().min(1).max(64),
        reason: z.enum(["spam", "abuse", "misinformation", "other"]).default("other"),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid report" });
    const r = body.data;
    await pool.query(
      `INSERT INTO chat_reports (message_event_id, channel, reporter_device, reason, ts) VALUES ($1,$2,$3,$4,$5)`,
      [r.messageEventId, r.channel, r.reporterDeviceId, r.reason, Date.now()],
    );
    void audit({
      actorType: "device",
      actorId: r.reporterDeviceId,
      action: "chat.reported",
      target: r.messageEventId,
      meta: { channel: r.channel, reason: r.reason },
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true });
  }),
);

/** Moderation overview for responders (counts + recent reports). */
chat.get(
  "/reports",
  // moderation overview is responder-private; viewer stays read-only on
  // public data and cannot see reporter identities
  requireRole("dispatcher", "incident_commander", "admin"),
  asyncHandler(async (_req, res) => {
    const recent = await pool.query(
      `SELECT message_event_id, channel, reporter_device, reason, ts FROM chat_reports ORDER BY ts DESC LIMIT 100`,
    );
    const counts = await pool.query(
      `SELECT message_event_id, count(*)::int AS reports FROM chat_reports GROUP BY message_event_id`,
    );
    res.json({
      recent: (recent.rows as Array<Record<string, unknown>>).map((row) => ({
        messageEventId: row.message_event_id,
        channel: row.channel,
        reporterDeviceId: row.reporter_device,
        reason: row.reason,
        ts: Number(row.ts),
      })),
      reportsByMessage: (counts.rows as Array<Record<string, unknown>>).map((row) => ({
        messageEventId: row.message_event_id,
        reports: Number(row.reports),
      })),
    });
  }),
);
