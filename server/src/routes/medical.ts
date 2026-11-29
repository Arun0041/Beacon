import { Router } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler, reqId } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { audit } from "../audit.js";

/**
 * Medical field assistance records: first aid, referrals, patient transport.
 * Authored by medical responders (medical.assist); never a diagnostic system.
 */

export const medical = Router();

const reportSchema = z.object({
  sosId: z.string().max(64).nullable().default(null),
  patientRef: z.string().max(64).nullable().default(null),
  kind: z.enum(["first_aid", "referral", "transport_arranged", "transfer_handover"]),
  notes: z.string().max(2000).default(""),
  referralTarget: z.string().max(160).nullable().default(null),
  transferStatus: z.enum(["stable", "monitoring", "urgent", "critical"]).nullable().default(null),
});

medical.post(
  "/field-reports",
  requirePermission("medical.assist"),
  asyncHandler(async (req, res) => {
    const body = reportSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid field report" });
    const r = body.data;
    const reportId = `mfr-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO medical_field_reports (report_id, sos_id, patient_ref, kind, notes, referral_target, transfer_status, responder_user_id, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        reportId,
        r.sosId,
        r.patientRef,
        r.kind,
        r.notes,
        r.referralTarget,
        r.transferStatus,
        req.responderId ?? "system",
        Date.now(),
      ],
    );
    void audit({
      actorType: "responder",
      actorId: req.responderId ?? "system",
      action: "medical.field_report",
      target: reportId,
      meta: { kind: r.kind, sosId: r.sosId },
      requestId: reqId(req),
    });
    res.status(201).json({ ok: true, reportId });
  }),
);

medical.get(
  "/field-reports",
  requirePermission("medical.assist"),
  asyncHandler(async (req, res) => {
    const sosId = z.string().max(64).optional().parse(req.query.sosId);
    const r = await pool.query(
      `SELECT * FROM medical_field_reports ${sosId ? "WHERE sos_id=$1" : ""} ORDER BY ts DESC LIMIT 200`,
      sosId ? [sosId] : [],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        reportId: row.report_id,
        sosId: (row.sos_id as string | null) ?? null,
        patientRef: (row.patient_ref as string | null) ?? null,
        kind: row.kind,
        notes: row.notes,
        referralTarget: (row.referral_target as string | null) ?? null,
        transferStatus: (row.transfer_status as string | null) ?? null,
        responderUserId: row.responder_user_id,
        ts: Number(row.ts),
      })),
    );
  }),
);

/* ---------------- medical resource directory ---------------- */

medical.get(
  "/directory",
  optionalAuth,
  asyncHandler(async (_req, res) => {
    // hospitals + first-aid stations + emergency transport, with verification metadata
    const r = await pool.query(
      `SELECT id, kind, name, lat, lng, contact, capacity, created_at FROM facilities
       WHERE kind IN ('hospital','first_aid_station','emergency_transport')
       ORDER BY created_at DESC LIMIT 200`,
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        contact: row.contact,
        capacity: row.capacity === null || row.capacity === undefined ? null : Number(row.capacity),
        /** the directory is authoritative-verified at entry; staleness shown via age */
        source: "portal-verified registry",
        lastVerifiedAt: Number(row.created_at),
      })),
    );
  }),
);
