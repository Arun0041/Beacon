import { Router } from "express";
import { pool } from "../db.js";
import { asyncHandler } from "../http.js";
import { optionalAuth } from "./auth.js";
import { z } from "zod";

/**
 * Incremental event pull — the sync-v2 download path (like GET /api/sos this
 * is public: events carry no plaintext medical data, only sealed envelopes).
 * `since` is the last log_id cursor the client consumed.
 */

export const events = Router();

const querySchema = z.object({
  since: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

type EventRow = {
  log_id: number;
  event_id: string;
  entity_id: string;
  type: string;
  incident_id: string | null;
  author_device: string;
  author_key: string;
  payload: unknown;
  sig: string;
  ts: string | number;
  seq: string | number;
  prev_event_id: string | null;
  verified: boolean;
  legacy: boolean;
};

/** All events for one entity (public: sealed medical data is unreadable
 * without a responder key; dashboards use this to open ICE locally). */
events.get(
  "/entity/:entityId",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT log_id, event_id, entity_id, type, incident_id, author_device,
              author_key, payload, sig, ts, seq, prev_event_id, verified, legacy
       FROM event_log WHERE entity_id = $1 ORDER BY log_id ASC LIMIT 100`,
      [req.params.entityId],
    );
    const rows = r.rows as EventRow[];
    res.json({
      events: rows.map((row) => ({
        v: 1,
        eventId: row.event_id,
        entityId: row.entity_id,
        type: row.type,
        incidentId: row.incident_id,
        author: { deviceId: row.author_device, signingPublicKey: row.author_key },
        payload: row.payload,
        ts: Number(row.ts),
        seq: Number(row.seq),
        prevEventId: row.prev_event_id,
        sig: row.sig,
        verified: row.verified,
        legacy: row.legacy,
      })),
    });
  }),
);

events.get(
  "/",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: "invalid query" });
    const since = parsed.data.since ?? 0;
    const limit = parsed.data.limit ?? 200;

    const r = await pool.query(
      `SELECT log_id, event_id, entity_id, type, incident_id, author_device,
              author_key, payload, sig, ts, seq, prev_event_id, verified, legacy
       FROM event_log WHERE log_id > $1 ORDER BY log_id ASC LIMIT $2`,
      [since, limit],
    );
    const rows = r.rows as EventRow[];
    const cursor = rows.length ? rows[rows.length - 1].log_id : since;
    res.json({
      protocol: 2,
      cursor,
      drained: rows.length < limit,
      events: rows.map((row) => ({
        v: 1,
        eventId: row.event_id,
        entityId: row.entity_id,
        type: row.type,
        incidentId: row.incident_id,
        author: { deviceId: row.author_device, signingPublicKey: row.author_key },
        payload: row.payload,
        ts: Number(row.ts),
        seq: Number(row.seq),
        prevEventId: row.prev_event_id,
        sig: row.sig,
        verified: row.verified,
        legacy: row.legacy,
      })),
    });
  }),
);
