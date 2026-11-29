import { Router } from "express";
import { z } from "zod";
import { PORTAL_SYNC_PROTOCOL, PortalSyncResultSchema } from "@beacon/shared";
import { seedFromBase64, verifyEvent } from "@beacon/crypto";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { ipOf, rateLimit } from "../ratelimit.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { serverIdentity } from "../identity.js";
import { config } from "../config.js";
import { log } from "../logger.js";

/**
 * Multi-portal sync: trusted portal enrollment, authenticated push of
 * verified events between portals (idempotent by event_id), cursors, and
 * peer monitoring. Portal identity = Ed25519 keypair per portal instance;
 * trust is explicit (admin-enrolled, region-scoped).
 *
 * Split-brain prevention: portal-signed authority events carry the origin
 * portal id; conflicts on the same entity resolve first-write-wins at
 * ingestion (event_id PK) and every decision is logged for review.
 */

export const portal = Router();

// Portal sync is signature-heavy (Ed25519 verify per event); unthrottled
// bad-signature floods are a cheap DoS. Same budget as citizen sync.
const portalSyncThrottle = rateLimit({
  name: "portal-sync",
  windowMs: 60_000,
  max: 60,
  keyBy: ipOf,
});

function thisPortalId(keyId: string): string {
  return config.portalIdEnv ?? `portal-${keyId}`;
}

/* ---------------- enrollment (admin) ---------------- */

const enrollSchema = z.object({
  portalId: z.string().min(1).max(64),
  signingPublicKey: z.string().min(43).max(100),
  region: z.string().max(80).default(""),
  endpoint: z.string().max(300).default(""),
  trusted: z.boolean().default(true),
});

portal.post(
  "/enroll",
  requirePermission("users.manage"),
  asyncHandler(async (req, res) => {
    const body = enrollSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid enrollment" });
    const e = body.data;
    await pool.query(
      `INSERT INTO portal_registrations (portal_id, signing_public_key, region, endpoint, trusted, registered_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (portal_id) DO UPDATE SET signing_public_key=EXCLUDED.signing_public_key,
         region=EXCLUDED.region, endpoint=EXCLUDED.endpoint, trusted=EXCLUDED.trusted`,
      [e.portalId, e.signingPublicKey, e.region, e.endpoint, e.trusted, Date.now()],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "portal.enrolled",
      target: e.portalId,
      meta: { region: e.region, trusted: e.trusted },
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, portalId: e.portalId });
  }),
);

portal.get(
  "/peers",
  requirePermission("stats.read"),
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT * FROM portal_registrations ORDER BY registered_at DESC LIMIT 50`,
    );
    const me = await serverIdentity();
    res.json({
      self: { portalId: thisPortalId(me.keyId), keyId: me.keyId },
      peers: (r.rows as Array<Record<string, unknown>>).map((row) => ({
        portalId: row.portal_id,
        region: row.region,
        endpoint: row.endpoint,
        trusted: Boolean(row.trusted),
        registeredAt: Number(row.registered_at),
        lastSyncAt: row.last_sync_at ? Number(row.last_sync_at) : null,
        stale: !row.last_sync_at || Date.now() - Number(row.last_sync_at) > 10 * 60_000,
      })),
    });
  }),
);

/* ---------------- authenticated push ingestion ---------------- */

async function authenticatePortal(
  portalId: string,
  authSig: string,
  authTs: number,
): Promise<{ ok: true; row: Record<string, unknown> } | { ok: false; reason: string }> {
  if (Math.abs(Date.now() - authTs) > 5 * 60_000)
    return { ok: false, reason: "stale auth timestamp" };
  const r = await pool.query(`SELECT * FROM portal_registrations WHERE portal_id=$1`, [portalId]);
  const reg = r.rows[0] as Record<string, unknown> | undefined;
  if (!reg) return { ok: false, reason: "portal not enrolled" };
  if (!reg.trusted) return { ok: false, reason: "portal not trusted" };
  const keyB64 = String(reg.signing_public_key);
  const ok = verifyEvent({ portalId, authTs, sig: authSig }, seedFromBase64(keyB64));
  if (!ok) return { ok: false, reason: "invalid portal signature" };
  return { ok: true, row: reg };
}

portal.post(
  "/sync",
  portalSyncThrottle,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        protocol: z.number().int(),
        portalId: z.string().max(64),
        authSig: z.string().min(64).max(200),
        authTs: z.number().int().nonnegative(),
        events: z.array(z.unknown()).max(500).default([]),
        cursor: z.number().int().nonnegative().default(0),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid sync payload" });
    const push = body.data;
    if (push.protocol !== PORTAL_SYNC_PROTOCOL) {
      return res.status(400).json({ error: `protocol mismatch (want ${PORTAL_SYNC_PROTOCOL})` });
    }

    const auth = await authenticatePortal(push.portalId, push.authSig, push.authTs);
    if (!auth.ok) {
      log.warn("portal sync refused", { portalId: push.portalId, reason: auth.reason });
      return res.status(403).json({ error: auth.reason });
    }

    let applied = 0;
    let duplicates = 0;
    const rejected: Array<{ eventId: string; reason: string }> = [];

    for (const raw of push.events) {
      const event = raw as {
        eventId?: string;
        entityId?: string;
        type?: string;
        incidentId?: string | null;
        payload?: unknown;
        sig?: string;
        ts?: number;
        seq?: number;
        prevEventId?: string | null;
      };
      const eventId = event?.eventId ?? "unknown";
      try {
        const keyB64 = String(auth.row.signing_public_key);
        const okSig = verifyEvent(raw as Record<string, unknown>, seedFromBase64(keyB64));
        if (!okSig) {
          rejected.push({ eventId, reason: "invalid portal signature on event" });
          continue;
        }
        const r = await pool.query(
          `INSERT INTO event_log
             (event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy, origin_portal)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,false,$12)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING log_id`,
          [
            event.eventId,
            event.entityId,
            event.type,
            (event as { incidentId?: string | null }).incidentId ?? null,
            `portal:${push.portalId}`,
            keyB64,
            JSON.stringify(event.payload ?? {}),
            event.sig ?? "",
            event.ts ?? Date.now(),
            event.seq ?? 0,
            (event as { prevEventId?: string | null }).prevEventId ?? null,
            push.portalId,
          ],
        );
        if (r.rowCount) {
          applied++;
          await pool.query(
            `INSERT INTO portal_sync_log (direction, remote_portal_id, event_id, applied, ts) VALUES ('inbound',$1,$2,true,$3)`,
            [push.portalId, eventId, Date.now()],
          );
        } else {
          duplicates++;
          await pool.query(
            `INSERT INTO portal_sync_log (direction, remote_portal_id, event_id, applied, reason, ts) VALUES ('inbound',$1,$2,false,'duplicate',$3)`,
            [push.portalId, eventId, Date.now()],
          );
        }
      } catch (err) {
        rejected.push({
          eventId,
          reason: `ingestion failure: ${err instanceof Error ? err.message.slice(0, 80) : "unknown"}`,
        });
      }
    }

    const cursorRow = await pool.query(`SELECT COALESCE(MAX(log_id), 0) AS cursor FROM event_log`);
    const cursor = Number((cursorRow.rows[0] as { cursor: string | number }).cursor);
    await pool.query(`UPDATE portal_registrations SET last_sync_at=$1 WHERE portal_id=$2`, [
      Date.now(),
      push.portalId,
    ]);

    const result = PortalSyncResultSchema.parse({
      ok: true,
      protocol: PORTAL_SYNC_PROTOCOL,
      applied,
      duplicates,
      rejected,
      cursor,
    });
    res.json(result);
  }),
);

/** Pull: a trusted portal fetches events past its cursor. Auth same as push. */
portal.get(
  "/sync",
  portalSyncThrottle,
  asyncHandler(async (req, res) => {
    const portalId = z.string().max(64).optional().parse(req.query.portalId);
    const authSig = z.string().max(200).optional().parse(req.query.authSig);
    const authTs = z.coerce.number().optional().parse(req.query.authTs);
    const since = z.coerce.number().nonnegative().optional().parse(req.query.since) ?? 0;
    if (!portalId || !authSig || !authTs)
      return res.status(400).json({ error: "portalId, authSig and authTs required" });
    const auth = await authenticatePortal(portalId, authSig, authTs);
    if (!auth.ok) return res.status(403).json({ error: auth.reason });

    const limit = 200;
    const r = await pool.query(
      `SELECT log_id, event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id
       FROM event_log WHERE log_id > $1 AND legacy = false ORDER BY log_id ASC LIMIT $2`,
      [since, limit],
    );
    const rows = r.rows as Array<Record<string, unknown>>;
    const cursor = rows.length ? Number(rows[rows.length - 1].log_id) : since;
    res.json({
      protocol: PORTAL_SYNC_PROTOCOL,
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
        originPortal: "local",
      })),
    });
  }),
);
