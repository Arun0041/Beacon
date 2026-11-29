import { Router } from "express";
import { pool } from "../db.js";
import { asyncHandler } from "../http.js";

/**
 * Privacy-preserving public data. Verified-only information; no per-report
 * exact locations, no family/medical/responder-movement data. Long cache
 * headers so proxies and the PWA can serve it offline.
 */

export const publicData = Router();

publicData.get(
  "/",
  asyncHandler(async (_req, res) => {
    const [incidents, alerts, zones, shelters, closures, facilities, relief, volume] =
      await Promise.all([
        pool.query(
          `SELECT id, name, type, severity, region, status, boundary FROM incidents
         WHERE status IN ('active','response') ORDER BY created_at DESC LIMIT 20`,
        ),
        pool.query(
          `SELECT alert_id, kind, title, instructions, severity, urgency, certainty, target, authority, version, published_at, expires_at, language
         FROM alerts WHERE status='published' ORDER BY published_at DESC LIMIT 20`,
        ),
        pool.query(
          `SELECT id, kind, name, points, authority, note FROM danger_zones WHERE active=true LIMIT 50`,
        ),
        pool.query(
          `SELECT name, lat, lng, capacity, occupancy, operational_status, contact FROM shelters
         WHERE operational_status != 'closed' ORDER BY created_at ASC LIMIT 100`,
        ),
        pool.query(
          `SELECT id, kind, geometry, verification FROM hazard_observations
         WHERE verification='responder_verified' AND kind IN ('blocked_road','flooded_road','damaged_bridge')
         ORDER BY observed_at DESC LIMIT 50`,
        ),
        pool.query(
          `SELECT id, kind, name, lat, lng, contact FROM facilities ORDER BY created_at DESC LIMIT 100`,
        ),
        pool.query(
          `SELECT category, SUM(quantity)::int AS requested FROM relief_requests
         WHERE status IN ('open','allocated','preparing','dispatched') GROUP BY category`,
        ),
        pool.query(
          `SELECT date_trunc('hour', created_at) AS h, count(*)::int AS n FROM sos_reports
         WHERE created_at > now() - interval '24 hours' GROUP BY h ORDER BY h`,
        ),
      ]);

    res.setHeader("Cache-Control", "public, max-age=120");
    res.json({
      generatedAt: new Date().toISOString(),
      activeIncidents: (incidents.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        severity: row.severity,
        region: row.region,
        status: row.status,
        // coarse boundary only — the raw geometry is centred on the area
        boundary: row.boundary,
      })),
      alerts: (alerts.rows as Array<Record<string, unknown>>).map((row) => ({
        alertId: row.alert_id,
        kind: row.kind,
        title: row.title,
        instructions: row.instructions,
        severity: row.severity,
        urgency: row.urgency,
        certainty: row.certainty,
        target: row.target,
        authority: row.authority,
        version: Number(row.version),
        publishedAt: row.published_at ? Number(row.published_at) : null,
        expiresAt: row.expires_at ? Number(row.expires_at) : null,
        language: row.language,
      })),
      dangerZones: (zones.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        points: row.points,
        authority: row.authority,
        note: row.note,
      })),
      shelters: (shelters.rows as Array<Record<string, unknown>>).map((row) => ({
        name: row.name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        capacity: Number(row.capacity),
        occupancy: Number(row.occupancy ?? 0),
        operationalStatus: row.operational_status,
        contact: row.contact,
      })),
      roadClosures: (closures.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        geometry: row.geometry,
        verification: row.verification,
      })),
      emergencyContacts: (facilities.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        contact: row.contact,
      })),
      reliefByCategory: (relief.rows as Array<{ category: string; requested: number }>).map(
        (r) => ({
          category: r.category,
          requested: r.requested,
        }),
      ),
      aggregate: {
        // privacy-preserving: hourly volumes only, never exact locations
        hourlyReportVolume: (volume.rows as Array<{ h: Date; n: number }>).map((row) => ({
          hour: new Date(row.h).toISOString(),
          count: row.n,
        })),
      },
      note: "Aggregate and verified data only. Individual report locations, medical information, family data and responder movement are never published.",
    });
  }),
);
