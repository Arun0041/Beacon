import { Router } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler } from "../http.js";
import { optionalAuth, requirePermission } from "./auth.js";
import { LatSchema, LngSchema } from "@beacon/shared";

/** Facilities registry: hospitals, evacuation points, relief centres. */

export const facilities = Router();

facilities.get(
  "/",
  optionalAuth,
  asyncHandler(async (req, res) => {
    const kind = z
      .enum(["hospital", "evacuation_point", "relief_centre"])
      .optional()
      .parse(req.query.kind);
    const r = await pool.query(
      `SELECT * FROM facilities ${kind ? "WHERE kind=$1" : ""} ORDER BY created_at DESC LIMIT 300`,
      kind ? [kind] : [],
    );
    res.json(
      (r.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        contact: row.contact,
        capacity: row.capacity === null ? null : Number(row.capacity),
        incidentId: (row.incident_id as string | null) ?? null,
        createdAt: Number(row.created_at),
      })),
    );
  }),
);

const createSchema = z.object({
  kind: z.enum(["hospital", "evacuation_point", "relief_centre"]),
  name: z.string().min(1).max(120),
  lat: LatSchema,
  lng: LngSchema,
  contact: z.string().max(120).default(""),
  capacity: z.number().int().min(0).max(1_000_000).nullable().default(null),
  incidentId: z.string().max(64).nullable().default(null),
});

facilities.post(
  "/",
  requirePermission("shelter.manage"),
  asyncHandler(async (req, res) => {
    const body = createSchema.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "invalid facility" });
    const f = body.data;
    const id = `fac-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    await pool.query(
      `INSERT INTO facilities (id, kind, name, lat, lng, contact, capacity, incident_id, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        f.kind,
        f.name,
        f.lat,
        f.lng,
        f.contact,
        f.capacity,
        f.incidentId,
        req.responderId ?? null,
        Date.now(),
      ],
    );
    res.status(201).json({ ok: true, id });
  }),
);
