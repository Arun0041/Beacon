import { Router } from "express";
import { z } from "zod";
import { AlertInputSchema, OfficialAlertSchema } from "@beacon/shared";
import { isUniqueViolation, pool } from "../db.js";
import { bus } from "../events.js";
import { asyncHandler, reqId } from "../http.js";
import { requirePermission } from "./auth.js";
import { audit } from "../audit.js";
import { serverIdentity, serverSignEvent } from "../identity.js";
import { log } from "../logger.js";

/**
 * Official emergency alerts.
 *
 * Lifecycle: draft → review → approved → published (→ updated/cancelled/expired).
 * Publication is a portal-authority action: the published alert is signed by the
 * portal identity and ALSO emitted as a portal-signed `status.changed`-class
 * event (`shelter.created`-style server-only event type is reused via the
 * event_log channel) so citizen devices receive it over the mesh and verify it
 * offline. Deduplication on citizens is by (alertId, version).
 */

export const alerts = Router();

type AlertRow = Record<string, unknown>;

function toAlert(row: AlertRow) {
  return {
    alertId: row.alert_id as string,
    kind: row.kind as string,
    title: row.title as string,
    instructions: row.instructions as string,
    severity: row.severity as string,
    urgency: row.urgency as string,
    certainty: row.certainty as string,
    target: row.target as { lat: number; lng: number; radiusM: number },
    authority: row.authority as string,
    incidentId: row.incident_id as string | null,
    language: row.language as string,
    status: row.status as string,
    version: Number(row.version),
    publishedAt: row.published_at ? Number(row.published_at) : null,
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    sig: (row.sig as string | null) ?? null,
  };
}

alerts.get(
  "/",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT * FROM alerts WHERE status IN ('published','cancelled') ORDER BY published_at DESC NULLS LAST LIMIT 100`,
    );
    res.json((r.rows as AlertRow[]).map(toAlert));
  }),
);

alerts.get(
  "/all",
  requirePermission("alerts.manage"),
  asyncHandler(async (_req, res) => {
    const r = await pool.query(`SELECT * FROM alerts ORDER BY created_at DESC LIMIT 200`);
    res.json((r.rows as AlertRow[]).map(toAlert));
  }),
);

alerts.post(
  "/",
  requirePermission("alerts.manage"),
  asyncHandler(async (req, res) => {
    const parsed = AlertInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid alert" });
    const input = parsed.data;
    const alertId = input.alertId ?? `alert-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO alerts (alert_id, kind, title, instructions, severity, urgency, certainty, target, authority, incident_id, language, status, version, expires_at, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',1,$12,$13,$14,$14)`,
      [
        alertId,
        input.kind,
        input.title,
        input.instructions,
        input.severity,
        input.urgency,
        input.certainty,
        JSON.stringify(input.target),
        input.authority,
        input.incidentId,
        input.language,
        input.expiresAt ?? null,
        req.responderId ?? null,
        now,
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "alert.drafted",
      target: alertId,
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, alertId });
  }),
);

/** Legal alert lifecycle transitions (cancel anywhere pre-publish; published
 * alerts may only expire). Enforced in PATCH /:id/status. */
const ALERT_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ["review", "cancelled"],
  review: ["approved", "cancelled", "draft"],
  approved: ["published", "cancelled", "review"],
  published: ["expired"],
  cancelled: [],
  expired: [],
};

/** Lifecycle transitions: review → approved → published; cancel anywhere pre-publish. */
alerts.patch(
  "/:id/status",
  requirePermission("alerts.manage"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        status: z.enum(["review", "approved", "published", "cancelled", "expired", "draft"]),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid status" });
    const current = await pool.query(`SELECT status FROM alerts WHERE alert_id=$1`, [
      req.params.id,
    ]);
    if (!current.rowCount) return res.status(404).json({ error: "not found" });
    const from = (current.rows[0] as { status: string }).status;
    const to = body.data.status;

    // explicit lifecycle state machine (draft→review→approved→published→expired)
    if (!(ALERT_TRANSITIONS[from] ?? []).includes(to)) {
      return res.status(409).json({ error: `illegal alert transition ${from} → ${to}` });
    }

    // publishing requires the separate publish permission AND an approved alert
    if (to === "published") {
      if (from !== "approved") {
        return res.status(409).json({ error: "only approved alerts can be published" });
      }
      if (!canPublish(req)) {
        return res.status(403).json({ error: "alerts.publish permission required" });
      }
    }

    if (to === "published") {
      const published = await publishAlert(req.params.id, req.responderId ?? "system", reqId(req));
      return res.json(published);
    }

    const r = await pool.query(
      `UPDATE alerts SET status=$1, updated_at=$2 WHERE alert_id=$3 RETURNING *`,
      [to, Date.now(), req.params.id],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: `alert.${to}`,
      target: req.params.id,
      requestId: reqId(req),
    });
    res.json(toAlert(r.rows[0] as AlertRow));
  }),
);

function canPublish(req: { responderRole?: string }): boolean {
  // requirePermission already gated alerts.manage; publishing additionally
  // needs alerts.publish (incident_commander, admin) — checked from the token role.
  const role = req.responderRole ?? "";
  return role === "incident_commander" || role === "admin";
}

/** Sign + publish + emit a portal-signed event for mesh propagation. */

/** Allocate the next portal event seq and insert, retrying on the
 * (author_device, seq) unique violation so concurrent publishes cannot
 * silently drop evidence. */
async function insertEventLogWithSeqRetry(build: (seq: number) => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const seqRow = await pool.query(
      `SELECT COALESCE(MAX(seq), -1) AS m FROM event_log WHERE author_device='portal'`,
    );
    const seq = Number((seqRow.rows[0] as { m: string | number }).m) + 1;
    try {
      await build(seq);
      return;
    } catch (err) {
      if (isUniqueViolation(err, "event_log_author_device_seq_key")) continue;
      throw err;
    }
  }
  throw new Error("event_log seq allocation contention");
}

async function publishAlert(alertId: string, responderId: string, requestId?: string) {
  const row = await pool.query(`SELECT * FROM alerts WHERE alert_id=$1`, [alertId]);
  if (!row.rowCount) throw new Error("alert vanished");
  const alertRow = row.rows[0] as AlertRow;
  const now = Date.now();
  const published = {
    ...toAlert({ ...alertRow, status: "published", published_at: now }),
  };
  const portal = await serverIdentity();
  // seq allocation retries on the (author_device, seq) unique violation so a
  // concurrent publish cannot silently drop the evidence event
  let publishedSig = "";
  await insertEventLogWithSeqRetry(async (seq) => {
    const envelope = {
      v: 1 as const,
      eventId: `alert-${alertId}-v${published.version}-${now}`,
      entityId: alertId,
      type: "alert.published" as const, // server-only channel (portal signature required)
      incidentId: published.incidentId,
      author: { deviceId: "portal", signingPublicKey: portal.signingPublicKeyB64 },
      payload: { alertEvent: true, alert: published },
      ts: now,
      seq,
      prevEventId: null,
    };
    publishedSig = await serverSignEvent(envelope);
    await pool.query(
      `INSERT INTO event_log (event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy)
       VALUES ($1,$2,'alert.published',$3,'portal',$4,$5,$6,$7,$8,NULL,true,false)
       ON CONFLICT DO NOTHING`,
      [
        envelope.eventId,
        alertId,
        published.incidentId,
        portal.signingPublicKeyB64,
        JSON.stringify(envelope.payload),
        publishedSig,
        now,
        seq,
      ],
    );
  });
  await pool.query(
    `UPDATE alerts SET status='published', published_at=$1, sig=$2, updated_at=$1 WHERE alert_id=$3`,
    [now, publishedSig, alertId],
  );
  void audit({
    actorType: "responder",
    actorId: responderId,
    action: "alert.published",
    target: alertId,
    requestId,
  });
  bus.emit("event", {
    type: "alert.published",
    alertId,
    kind: published.kind,
    severity: published.severity,
    title: published.title,
  });
  log.info("alert published", { alertId, version: published.version });
  return published;
}

/** Update a published alert → new signed version (citizens dedup by version). */
alerts.patch(
  "/:id/update",
  requirePermission("alerts.manage"),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        title: z.string().max(160).optional(),
        instructions: z.string().max(2000).optional(),
        severity: z.enum(["extreme", "severe", "moderate", "minor"]).optional(),
        expiresAt: z.number().int().nonnegative().nullable().optional(),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid update" });
    const cur = await pool.query(`SELECT * FROM alerts WHERE alert_id=$1`, [req.params.id]);
    if (!cur.rowCount) return res.status(404).json({ error: "not found" });
    const row = cur.rows[0] as AlertRow;
    if (row.status !== "published")
      return res.status(409).json({ error: "only published alerts can be updated" });

    const merged = { ...toAlert(row), ...body.data, version: Number(row.version) + 1 };
    const portal = await serverIdentity();
    const seqRow = await pool.query(
      `SELECT COALESCE(MAX(seq), -1) AS m FROM event_log WHERE author_device='portal'`,
    );
    const seq = Number((seqRow.rows[0] as { m: string | number }).m) + 1;
    const envelope = {
      v: 1 as const,
      eventId: `alert-${req.params.id}-v${merged.version}-${Date.now()}`,
      entityId: req.params.id,
      type: "shelter.created" as const,
      incidentId: merged.incidentId,
      author: { deviceId: "portal", signingPublicKey: portal.signingPublicKeyB64 },
      payload: { alertEvent: true, alert: merged },
      ts: Date.now(),
      seq,
      prevEventId: null,
    };
    const sig = await serverSignEvent(envelope);
    await pool.query(
      `INSERT INTO event_log (event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy)
       VALUES ($1,$2,'alert.published',$3,'portal',$4,$5,$6,$7,$8,NULL,true,false)
       ON CONFLICT DO NOTHING`,
      [
        envelope.eventId,
        req.params.id,
        merged.incidentId,
        portal.signingPublicKeyB64,
        JSON.stringify(envelope.payload),
        sig,
        envelope.ts,
        seq,
      ],
    );
    await pool.query(
      `UPDATE alerts SET title=$1, instructions=$2, severity=$3, version=$4, expires_at=$5, updated_at=$6 WHERE alert_id=$7`,
      [
        merged.title,
        merged.instructions,
        merged.severity,
        merged.version,
        merged.expiresAt ?? null,
        Date.now(),
        req.params.id,
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "alert.updated",
      target: req.params.id,
      meta: { version: merged.version },
      requestId: reqId(req),
    });
    bus.emit("event", { type: "alert.updated", alertId: req.params.id, version: merged.version });
    res.json(merged);
  }),
);

void OfficialAlertSchema; // re-exported shape documentation; validation lives in AlertInputSchema
