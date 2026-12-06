import { Router } from "express";
import { z } from "zod";
import {
  CheckinRecordSchema,
  HazardRecordSchema,
  SERVER_ONLY_EVENT_TYPES,
  SosRecordSchema,
  SyncEnvelopeSchema,
  SyncV2PushSchema,
  parseEvent,
  type ParsedEvent,
} from "@beacon/shared";
import { deviceIdFromKey, seedFromBase64, verifyEvent } from "@beacon/crypto";
import { pool } from "../db.js";
import { bus } from "../events.js";
import { config } from "../config.js";
import { asyncHandler, reqId } from "../http.js";
import { ipOf, rateLimit } from "../ratelimit.js";
import { signReceipt, serverIdentity } from "../identity.js";
import { audit } from "../audit.js";
import { log } from "../logger.js";
import { broadcastSyncWake } from "../ws.js";

/**
 * Data-mule ingest, protocol v2.
 *
 * v2 bodies carry SIGNED EVENTS ({protocol:2, deviceId, events[], removed[]}).
 * Every event passes the full verification pipeline before it may touch a
 * projection table:
 *   1. envelope + payload schema (parseEvent)
 *   2. Ed25519 signature over the canonical envelope (verifyEvent)
 *   3. author identity binding (deviceId == fingerprint of embedded key)
 *   4. server-only types must be signed by the portal identity
 *   5. per-author sequence monotonicity (replay guard)
 *   6. chain integrity (prevEventId must exist for the same entity)
 * Accepted events land in event_log and are projected into the query tables;
 * duplicates are counted (idempotent re-delivery is normal mesh behaviour),
 * rejections carry a machine-readable reason, and every accepted event gets
 * a portal-signed receipt the client can verify offline.
 *
 * The legacy v1 shape (plain unsigned records) is still accepted and stored
 * as `legacy`/unverified events — historical records are preserved, never
 * silently trusted.
 */

export const sync = Router();

const syncThrottle = rateLimit({
  name: "sync",
  windowMs: config.rateLimits.sync.windowMs,
  max: config.rateLimits.sync.max,
  keyBy: ipOf,
});

type Rejection = { eventId: string; reason: string };

async function incidentForLocation(lat: number, lng: number): Promise<string | null> {
  const r = await pool.query(
    `SELECT id, boundary FROM incidents
     WHERE status IN ('active','response')
     ORDER BY created_at DESC LIMIT 20`,
  );
  for (const row of r.rows as Array<{
    id: string;
    boundary: { lat: number; lng: number; radiusM: number };
  }>) {
    const b = row.boundary;
    if (
      typeof b?.lat === "number" &&
      typeof b?.lng === "number" &&
      typeof b?.radiusM === "number"
    ) {
      const dLat = ((lat - b.lat) * Math.PI) / 180;
      const dLng = ((lng - b.lng) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((b.lat * Math.PI) / 180) *
          Math.cos((lat * Math.PI) / 180) *
          Math.sin(dLng / 2) ** 2;
      const metres = 2 * 6_371_000 * Math.asin(Math.sqrt(a));
      if (metres <= b.radiusM) return row.id;
    }
  }
  return null;
}

type EventInsert = {
  eventId: string;
  entityId: string;
  type: string;
  incidentId: string | null;
  author: { deviceId: string; signingPublicKey: string };
  payload: unknown;
  sig: string;
  ts: number;
  seq: number;
  prevEventId: string | null;
};

async function insertEvent(
  event: EventInsert,
  verified: boolean,
  legacy: boolean,
): Promise<"applied" | "duplicate"> {
  // Offline reports are associated with an incident later — by location at
  // ingest when an active incident covers the coordinates, or manually by a
  // commander via POST /api/incidents/:id/associate.
  let incidentId = event.incidentId;
  if (!incidentId) {
    const p = event.payload as { lat?: number; lng?: number } | null | undefined;
    if (
      p &&
      typeof p.lat === "number" &&
      typeof p.lng === "number" &&
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lng)
    ) {
      incidentId = await incidentForLocation(p.lat, p.lng);
    }
  }
  const r = await pool.query(
    `INSERT INTO event_log
       (event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT DO NOTHING
     RETURNING log_id`,
    [
      event.eventId,
      event.entityId,
      event.type,
      incidentId,
      event.author.deviceId,
      event.author.signingPublicKey,
      JSON.stringify(event.payload),
      event.sig,
      event.ts,
      event.seq,
      event.prevEventId,
      verified,
      legacy,
    ],
  );
  return r.rowCount ? "applied" : "duplicate";
}

/** Project a verified event into the query tables the dashboard reads. */
async function project(event: ParsedEvent, deviceId: string): Promise<void> {
  const p = event.payload as Record<string, unknown>;
  switch (event.type) {
    case "sos.created": {
      await pool.query(
        `INSERT INTO sos_reports (id, kind, lat, lng, severity, tags, note, origin_device, ice, status, created_at,
                                  event_id, incident_id, category, affected_count, gps_accuracy, revision, verified)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open', to_timestamp($10/1000.0), $11,$12,$13,$14,$15,0,true)
         ON CONFLICT (id) DO UPDATE SET
           kind=EXCLUDED.kind, lat=EXCLUDED.lat, lng=EXCLUDED.lng, severity=EXCLUDED.severity,
           tags=EXCLUDED.tags, note=EXCLUDED.note, origin_device=EXCLUDED.origin_device,
           event_id=EXCLUDED.event_id, incident_id=EXCLUDED.incident_id, category=EXCLUDED.category,
           affected_count=EXCLUDED.affected_count, gps_accuracy=EXCLUDED.gps_accuracy, verified=true`,
        [
          event.entityId,
          p.kind,
          p.lat,
          p.lng,
          p.severity,
          p.tags,
          p.note,
          event.author.deviceId || deviceId,
          null, // plaintext ICE never stored — sealed envelopes live in event_log.payload only
          p.ts ?? event.ts,
          event.eventId,
          event.incidentId,
          p.category,
          p.affectedCount ?? null,
          p.gpsAccuracy ?? null,
        ],
      );
      bus.emit("event", {
        type: "sos.new",
        id: event.entityId,
        severity: p.severity,
        lat: p.lat,
        lng: p.lng,
        origin: event.author.deviceId || deviceId,
      });
      break;
    }
    case "sos.amended": {
      await pool.query(
        `UPDATE sos_reports SET
           severity = COALESCE($2, severity), category = COALESCE($3, category),
           tags = COALESCE($4, tags), note = COALESCE($5, note),
           lat = COALESCE($6, lat), lng = COALESCE($7, lng),
           affected_count = COALESCE($8, affected_count), gps_accuracy = COALESCE($9, gps_accuracy),
           revision = revision + 1, updated_at = now()
         WHERE id = $1`,
        [
          event.entityId,
          p.severity ?? null,
          p.category ?? null,
          JSON.stringify(p.tags ?? null) === "null" ? null : (p.tags ?? null),
          p.note ?? null,
          p.lat ?? null,
          p.lng ?? null,
          p.affectedCount ?? null,
          p.gpsAccuracy ?? null,
        ],
      );
      break;
    }
    case "sos.cancelled": {
      await pool.query(
        `UPDATE sos_reports SET cancelled_at = now(), updated_at = now() WHERE id = $1`,
        [event.entityId],
      );
      bus.emit("event", { type: "sos.removed", id: event.entityId });
      break;
    }
    case "hazard.created": {
      await pool.query(
        `INSERT INTO hazard_reports (id, kind, lat, lng, note, origin_device, reported_at, event_id, incident_id, verified)
         VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7/1000.0), $8,$9,true)
         ON CONFLICT (id) DO UPDATE SET
           kind=EXCLUDED.kind, lat=EXCLUDED.lat, lng=EXCLUDED.lng, note=EXCLUDED.note,
           event_id=EXCLUDED.event_id, incident_id=EXCLUDED.incident_id, verified=true`,
        [
          event.entityId,
          p.kind,
          p.lat,
          p.lng,
          p.note,
          event.author.deviceId || deviceId,
          event.ts,
          event.eventId,
          event.incidentId,
        ],
      );
      bus.emit("event", {
        type: "hazard.new",
        id: event.entityId,
        kind: p.kind,
        lat: p.lat,
        lng: p.lng,
        origin: event.author.deviceId || deviceId,
      });
      break;
    }
    case "checkin.created": {
      await pool.query(
        `INSERT INTO checkins (device_id, name, lat, lng, checked_at)
         VALUES ($1,$2,$3,$4, to_timestamp($5/1000.0))
         ON CONFLICT (device_id) DO UPDATE SET
           name=EXCLUDED.name, lat=EXCLUDED.lat, lng=EXCLUDED.lng, checked_at=EXCLUDED.checked_at`,
        [event.author.deviceId || deviceId, p.name || "anonymous", p.lat, p.lng, event.ts],
      );
      bus.emit("event", { type: "checkin", name: p.name || "anonymous" });
      break;
    }
    case "chat.message":
      // chat lives in the mesh only; no server projection by design
      break;
    case "status.changed": {
      const r = await pool.query(
        `UPDATE sos_reports SET status=$1, updated_at=now() WHERE id=$2 RETURNING id`,
        [p.status, event.entityId],
      );
      bus.emit("event", { type: "sos.status", id: event.entityId, status: p.status });
      if (!r.rowCount) log.warn("status change for unknown report", { entityId: event.entityId });
      break;
    }
    case "shelter.created": {
      const s = p.shelter as Record<string, unknown>;
      await pool.query(
        `INSERT INTO shelters (id, name, capacity, lat, lng, contact)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET
           name=EXCLUDED.name, capacity=EXCLUDED.capacity, lat=EXCLUDED.lat, lng=EXCLUDED.lng, contact=EXCLUDED.contact`,
        [s.id, s.name, s.capacity, s.lat, s.lng, s.contact],
      );
      bus.emit("event", { type: "shelter.new", name: String(s.name ?? "") });
      break;
    }
  }
}

async function verifyPipeline(
  raw: unknown,
  portalKeyB64: string,
): Promise<{ event: ParsedEvent; duplicate?: boolean } | { rejection: Rejection }> {
  const event = parseEvent(raw);
  if (!event) {
    const maybeId = (raw as { eventId?: string } | null)?.eventId;
    return {
      rejection: { eventId: maybeId ?? "unknown", reason: "malformed envelope or payload" },
    };
  }
  // server-only event types must carry the portal's signature
  const isServerOnly = SERVER_ONLY_EVENT_TYPES.includes(event.type);
  let keyBytes: Uint8Array;
  try {
    keyBytes = seedFromBase64(event.author.signingPublicKey);
  } catch {
    return { rejection: { eventId: event.eventId, reason: "unparseable author key" } };
  }
  if (isServerOnly) {
    if (event.author.signingPublicKey !== portalKeyB64) {
      return {
        rejection: { eventId: event.eventId, reason: "server-only type signed by non-portal key" },
      };
    }
  } else {
    // identity binding: deviceId must be the fingerprint of the embedded key
    if (deviceIdFromKey(keyBytes) !== event.author.deviceId) {
      return { rejection: { eventId: event.eventId, reason: "author identity mismatch" } };
    }
  }
  // Verify over the RAW payload: parseEvent normalizes defaults, which would
  // not match the signed canonical bytes.
  if (!verifyEvent(raw as Record<string, unknown>, keyBytes)) {
    return { rejection: { eventId: event.eventId, reason: "bad signature" } };
  }
  // Duplicate re-delivery is normal mesh behaviour: an already-known eventId
  // short-circuits to "duplicate" BEFORE the replay guard can misread it.
  const known = await pool.query(`SELECT 1 FROM event_log WHERE event_id = $1`, [event.eventId]);
  if ((known.rowCount ?? 0) > 0) return { event, duplicate: true };
  // replay guard: per-author sequence must be strictly increasing
  const seqRow = await pool.query(
    `SELECT MAX(seq) AS max_seq FROM event_log WHERE author_device = $1`,
    [event.author.deviceId],
  );
  const maxSeq = Number(
    (seqRow.rows[0] as { max_seq: string | number | null } | undefined)?.max_seq ?? -1,
  );
  if (Number.isFinite(maxSeq) && event.seq <= maxSeq) {
    return { rejection: { eventId: event.eventId, reason: `sequence replay (max ${maxSeq})` } };
  }
  // chain integrity: amendments/cancellations must continue a known chain
  if (event.prevEventId) {
    const prev = await pool.query(
      `SELECT 1 FROM event_log WHERE event_id=$1 AND entity_id=$2 AND author_device=$3`,
      [event.prevEventId, event.entityId, event.author.deviceId],
    );
    if (!prev.rowCount) {
      return { rejection: { eventId: event.eventId, reason: "broken amendment chain" } };
    }
  } else if (event.type === "sos.amended" || event.type === "sos.cancelled") {
    return { rejection: { eventId: event.eventId, reason: "amendment without chain anchor" } };
  }
  return { event };
}

async function ingestV2(
  deviceId: string,
  events: unknown[],
  removed: unknown[],
  requestId?: string,
) {
  const portal = await serverIdentity();
  const appliedIds: Array<{ eventId: string; entityId: string }> = [];
  const receipts: Array<{
    eventId: string;
    state: "received" | "acknowledged";
    ts: number;
    sig: string;
  }> = [];
  const rejected: Rejection[] = [];
  let duplicates = 0;

  for (const raw of events) {
    const outcome = await verifyPipeline(raw, portal.signingPublicKeyB64);
    if ("rejection" in outcome) {
      rejected.push(outcome.rejection);
      continue;
    }
    const event = outcome.event;
    if (outcome.duplicate) {
      duplicates++;
      receipts.push(await signReceipt(event.eventId, "received"));
      continue;
    }
    try {
      const state = await insertEvent(event, true, false);
      if (state === "duplicate") {
        duplicates++;
        receipts.push(await signReceipt(event.eventId, "received"));
        continue;
      }
      await project(event, deviceId);
      appliedIds.push({ eventId: event.eventId, entityId: event.entityId });
      receipts.push(await signReceipt(event.eventId, "received"));
    } catch (err) {
      rejected.push({
        eventId: event.eventId,
        reason: `ingestion failure: ${err instanceof Error ? err.message.slice(0, 80) : "unknown"}`,
      });
    }
  }

  // Signed removals: the author must prove ownership of the entity's chain.
  let removedCount = 0;
  for (const raw of removed) {
    const req = raw as { eventId?: string; entityId?: string; deviceId?: string; sig?: string };
    if (!req?.eventId || !req?.entityId || !req?.deviceId || !req?.sig) {
      rejected.push({ eventId: req?.eventId ?? "unknown", reason: "malformed removal request" });
      continue;
    }
    const authorRow = await pool.query(
      `SELECT author_key FROM event_log WHERE entity_id=$1 AND author_device=$2
       ORDER BY ts DESC LIMIT 1`,
      [req.entityId, req.deviceId],
    );
    const authorKey = (authorRow.rows[0] as { author_key: string } | undefined)?.author_key;
    if (!authorKey) {
      rejected.push({ eventId: req.eventId, reason: "no known chain for this author+entity" });
      continue;
    }
    // verifyEvent checks the sig field inside the object it validates
    const ok = verifyEvent(
      { eventId: req.eventId, entityId: req.entityId, deviceId: req.deviceId, sig: req.sig },
      seedFromBase64(authorKey),
    );
    if (!ok) {
      rejected.push({ eventId: req.eventId, reason: "invalid removal signature" });
      continue;
    }
    const del = await pool.query(
      `UPDATE sos_reports SET cancelled_at = now(), updated_at = now()
       WHERE id=$1 AND cancelled_at IS NULL RETURNING id`,
      [req.entityId],
    );
    if ((del.rowCount ?? 0) > 0) {
      removedCount++;
      bus.emit("event", { type: "sos.removed", id: req.entityId });
    }
  }

  const cursorRow = await pool.query(`SELECT COALESCE(MAX(log_id), 0) AS cursor FROM event_log`);
  const cursor = Number((cursorRow.rows[0] as { cursor: string | number }).cursor);

  if (rejected.length > 0) {
    void audit({
      actorType: "device",
      actorId: deviceId,
      action: "sync.rejected",
      meta: { rejected: rejected.length, applied: appliedIds.length },
      requestId,
    });
  }

  if (appliedIds.length > 0) {
    broadcastSyncWake(deviceId);
  }

  return {
    ok: true as const,
    protocol: 2 as const,
    applied: appliedIds.length,
    duplicates,
    rejected,
    cursor,
    receipts,
    removed: removedCount,
  };
}

/* ---------------- legacy v1: preserve unsigned records ---------------- */

async function ingestLegacyV1(body: Record<string, unknown>, requestId?: string) {
  // legacy envelope keeps the v1 validation contract (deviceId included)
  const envelope = SyncEnvelopeSchema.safeParse(body);
  if (!envelope.success) return { ok: false as const, error: "invalid sync payload" };
  const deviceId = envelope.data.deviceId;
  const sos = envelope.data.sos as Array<Record<string, unknown>>;
  const hazards = envelope.data.hazards as Array<Record<string, unknown>>;
  const checkins = envelope.data.checkins as Array<Record<string, unknown>>;
  const removed = envelope.data.removed as unknown[];
  let pushed = 0;
  let duplicates = 0;
  let skipped = 0;
  // Legacy events carry no author-supplied sequence; assign a per-device
  // monotonic one so the (author_device, seq) uniqueness holds per record.
  const seqBase = await pool.query(
    `SELECT COALESCE(MAX(seq), -1) AS max_seq FROM event_log WHERE author_device=$1`,
    [deviceId],
  );
  let nextSeq = Number((seqBase.rows[0] as { max_seq: string | number }).max_seq) + 1;

  for (const raw of sos) {
    const rec = raw;
    if (!SosRecordSchema.safeParse(rec).success) {
      skipped++;
      continue;
    }
    // legacy projection: same upsert as the pre-event pipeline, marked unverified
    await pool.query(
      `INSERT INTO sos_reports (id, kind, lat, lng, severity, tags, note, origin_device, ice, status, created_at, verified)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, to_timestamp($11/1000.0), false)
       ON CONFLICT (id) DO UPDATE SET
         kind=EXCLUDED.kind, lat=EXCLUDED.lat, lng=EXCLUDED.lng, severity=EXCLUDED.severity,
         tags=EXCLUDED.tags, note=EXCLUDED.note, origin_device=EXCLUDED.origin_device, ice=EXCLUDED.ice`,
      [
        String(rec.id),
        rec.kind === "help" ? "help" : "emergency",
        rec.lat,
        rec.lng,
        ["critical", "high", "medium", "low"].includes(String(rec.severity))
          ? rec.severity
          : "medium",
        Array.isArray(rec.tags) ? rec.tags.map(String) : [],
        String(rec.note ?? ""),
        String(rec.origin ?? deviceId),
        rec.ice ? JSON.stringify(rec.ice) : null,
        [
          "open",
          "acknowledged",
          "assigned",
          "en_route",
          "arrived",
          "resolved",
          "dispatched",
          "rescued",
        ].includes(String(rec.status))
          ? rec.status
          : "open",
        Number(rec.ts) || Date.now(),
      ],
    );
    const legacyEvent: EventInsert = {
      eventId: `legacy-sos-${String(rec.id).slice(0, 48)}`,
      entityId: String(rec.id),
      type: "sos.created",
      incidentId: null,
      author: { deviceId, signingPublicKey: "" },
      payload: rec,
      sig: "",
      ts: Number(rec.ts) || Date.now(),
      seq: nextSeq++,
      prevEventId: null,
    };
    const state = await insertEvent(legacyEvent, false, true);
    if (state === "duplicate") duplicates++;
    else {
      pushed++;
      bus.emit("event", {
        type: "sos.new",
        id: String(rec.id),
        severity: rec.severity ?? "medium",
        lat: rec.lat,
        lng: rec.lng,
        origin: String(rec.origin ?? deviceId),
      });
    }
  }

  for (const raw of hazards) {
    const rec = raw;
    if (!HazardRecordSchema.safeParse(rec).success) {
      skipped++;
      continue;
    }
    await pool.query(
      `INSERT INTO hazard_reports (id, kind, lat, lng, note, origin_device, reported_at, verified)
       VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7/1000.0), false)
       ON CONFLICT (id) DO UPDATE SET
         kind=EXCLUDED.kind, lat=EXCLUDED.lat, lng=EXCLUDED.lng, note=EXCLUDED.note, origin_device=EXCLUDED.origin_device`,
      [
        String(rec.id),
        ["flood", "fire", "rubble", "landslide", "other"].includes(String(rec.kind))
          ? rec.kind
          : "other",
        rec.lat,
        rec.lng,
        String(rec.note ?? ""),
        String(rec.origin ?? deviceId),
        Number(rec.ts) || Date.now(),
      ],
    );
    const legacyEvent: EventInsert = {
      eventId: `legacy-haz-${String(rec.id).slice(0, 48)}`,
      entityId: String(rec.id),
      type: "hazard.created",
      incidentId: null,
      author: { deviceId, signingPublicKey: "" },
      payload: rec,
      sig: "",
      ts: Number(rec.ts) || Date.now(),
      seq: nextSeq++,
      prevEventId: null,
    };
    const state = await insertEvent(legacyEvent, false, true);
    if (state === "duplicate") duplicates++;
    else pushed++;
  }

  for (const raw of checkins) {
    const rec = raw;
    if (!CheckinRecordSchema.safeParse(rec).success) {
      skipped++;
      continue;
    }
    await pool.query(
      `INSERT INTO checkins (device_id, name, lat, lng, checked_at)
       VALUES ($1,$2,$3,$4, to_timestamp($5/1000.0))
       ON CONFLICT (device_id) DO UPDATE SET
         name=EXCLUDED.name, lat=EXCLUDED.lat, lng=EXCLUDED.lng, checked_at=EXCLUDED.checked_at`,
      [
        String(rec.deviceId),
        String(rec.name ?? "anonymous"),
        Number.isFinite(rec.lat) ? rec.lat : 0,
        Number.isFinite(rec.lng) ? rec.lng : 0,
        Number(rec.ts) || Date.now(),
      ],
    );
    bus.emit("event", { type: "checkin", name: String(rec.name ?? "anonymous") });
  }

  const legacyLog = await pool.query(
    `INSERT INTO sync_log (device_id, pushed, removed) VALUES ($1,$2,$3)`,
    [deviceId, pushed, 0],
  );
  void legacyLog;

  // legacy removals stay hard deletes (pre-signed-records behaviour)
  const removedIds = removed.filter(
    (id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128,
  );
  let removedCount = 0;
  if (removedIds.length > 0) {
    const r = await pool.query(`DELETE FROM sos_reports WHERE id = ANY($1::text[])`, [removedIds]);
    removedCount = r.rowCount ?? 0;
    if (removedCount > 0) bus.emit("event", { type: "sos.removed" });
  }

  const cursorRow = await pool.query(`SELECT COALESCE(MAX(log_id), 0) AS cursor FROM event_log`);
  const cursor = Number((cursorRow.rows[0] as { cursor: string | number }).cursor);
  void requestId;
  if (pushed > 0) {
    broadcastSyncWake(deviceId);
  }

  return {
    ok: true as const,
    protocol: 1 as const,
    applied: pushed,
    duplicates,
    skipped,
    rejected: [] as Rejection[],
    cursor,
    receipts: [] as never[],
    removed: removedCount,
  };
}

const qrSchema = z.object({
  payload: z.record(z.unknown()),
});

sync.post(
  "/qr",
  syncThrottle,
  asyncHandler(async (req, res) => {
    const body = qrSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid qr payload" });
    const { QR_PROTOCOL_VERSION, qrMaxAgeMs, QrEmergencyPayloadSchema } =
      await import("@beacon/shared");
    const raw = body.data.payload as Record<string, unknown>;
    if (raw.qrVersion !== QR_PROTOCOL_VERSION) {
      return res.status(400).json({ error: `qr protocol mismatch (want ${QR_PROTOCOL_VERSION})` });
    }
    const issuedAt = Number(raw.issuedAt ?? 0);
    const expiresAt = Number(raw.expiresAt ?? 0);
    const now = Date.now();
    if (!issuedAt || !expiresAt || expiresAt < now || now - issuedAt > qrMaxAgeMs()) {
      return res.status(400).json({ error: "qr payload expired or invalid timestamps" });
    }
    let eventInput: unknown = raw;
    const qrParsed = QrEmergencyPayloadSchema.safeParse(raw);
    if (qrParsed.success) {
      const p = qrParsed.data;
      eventInput = {
        v: 1,
        eventId: p.payloadId,
        entityId: p.event.entityId,
        type: p.event.type,
        incidentId: null,
        author: { deviceId: p.deviceId, signingPublicKey: p.signingPublicKey },
        payload: {
          kind: p.event.payload.kind,
          lat: p.event.payload.lat,
          lng: p.event.payload.lng,
          severity: p.event.payload.severity,
          category: p.event.payload.category ?? "other",
          tags: [],
          note: p.event.payload.note ?? "",
          ...(p.event.payload.affectedCount !== undefined
            ? { affectedCount: p.event.payload.affectedCount }
            : {}),
          manualLocation: p.event.payload.manualLocation ?? false,
          accessibility: [],
          preferredLanguage: "",
          evidence: [],
          iceSealed: [],
        },
        ts: p.event.ts,
        seq: p.event.seq,
        prevEventId: p.event.prevEventId ?? null,
        sig: p.sig,
      };
    }
    const outcome = await verifyPipeline(eventInput, portalSigningKeyB64());
    if ("rejection" in outcome) {
      return res.status(400).json({ ok: false, rejected: [outcome.rejection] });
    }
    const event = outcome.event;
    const state = await insertEvent(event, true, false);
    if (state === "duplicate") {
      return res.json({ ok: true, duplicate: true });
    }
    await project(event, event.author.deviceId);
    broadcastSyncWake(event.author.deviceId);
    const receipt = await signReceipt(event.eventId, "received");
    res.json({ ok: true, applied: 1, eventId: event.eventId, receipt });
  }),
);

function portalSigningKeyB64(): string {
  // lazily cached — the identity promise is resolved at boot
  return portalKeyCache ?? "";
}

let portalKeyCache: string | null = null;

export async function primePortalKey(): Promise<void> {
  const portal = await serverIdentity();
  portalKeyCache = portal.signingPublicKeyB64;
}

sync.post(
  "/",
  syncThrottle,
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.protocol === 2) {
      const parsed = SyncV2PushSchema.safeParse(body);
      if (!parsed.success) return res.status(400).json({ error: "invalid sync payload" });
      const result = await ingestV2(
        parsed.data.deviceId,
        parsed.data.events,
        parsed.data.removed,
        reqId(req),
      );
      res.json(result);
      return;
    }
    const result = await ingestLegacyV1(body, reqId(req));
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  }),
);

/* ---------------- QR emergency ingest ----------------
 * Compact signed payloads scanned/imported on another device, forwarded to
 * the portal. Full validation: protocol version, expiry window, signature,
 * author binding. Photos/medical cards are excluded by design (QR size). */
