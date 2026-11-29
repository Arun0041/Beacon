import { Router } from "express";
import { pool } from "../db.js";
import { asyncHandler } from "../http.js";
import { requirePermission } from "./auth.js";
import {
  acknowledgementRate,
  criticalIncidents,
  emergencyVolume,
  missionCompletionRate,
  resourceShortages,
  seriesToCsv,
  seriesToPdf,
  shelterOccupancy,
  syncHealth,
  timeToAcknowledgeMs,
  timeToArrivalMs,
  timeToResolutionMs,
  volunteerUtilization,
  recoveryProgress,
  type MetricSeries,
} from "../analytics.js";

/**
 * Operational analytics. All metrics use persisted data with explicit time
 * semantics. Exports (CSV/JSON/PDF) require analytics.export.
 */

export const analyticsRoutes = Router();

async function computeAll(days: number): Promise<MetricSeries[]> {
  const sync = await syncHealth();
  return [
    await emergencyVolume(days),
    await criticalIncidents(days),
    await acknowledgementRate(),
    await missionCompletionRate(),
    await timeToAcknowledgeMs(),
    await timeToArrivalMs(),
    await timeToResolutionMs(),
    await shelterOccupancy(),
    await resourceShortages(),
    await volunteerUtilization(),
    sync.deliveryRate,
    sync.syncDelay,
    await recoveryProgress(),
  ];
}

analyticsRoutes.get(
  "/",
  requirePermission("stats.read"),
  asyncHandler(async (req, res) => {
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    res.json({ metrics: await computeAll(days), generatedAt: Date.now() });
  }),
);

analyticsRoutes.get(
  "/export",
  requirePermission("analytics.export"),
  asyncHandler(async (req, res) => {
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    const format = String(req.query.format ?? "json");
    const series = await computeAll(days);
    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="beacon-analytics-${days}d.csv"`);
      res.send(seriesToCsv(series));
      return;
    }
    if (format === "pdf") {
      const bytes = seriesToPdf(series, `Beacon operational analytics — last ${days} days`);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="beacon-analytics-${days}d.pdf"`);
      res.send(Buffer.from(bytes));
      return;
    }
    res.setHeader("Content-Disposition", `attachment; filename="beacon-analytics-${days}d.json"`);
    res.json({ generatedAt: Date.now(), metrics: series });
  }),
);

/** Privacy-preserving public summary: coarse aggregation only, no per-device data. */
analyticsRoutes.get(
  "/public-summary",
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT date_trunc('hour', created_at) AS h, count(*)::int AS n FROM sos_reports
       WHERE created_at > now() - interval '24 hours' GROUP BY h ORDER BY h`,
    );
    res.json({
      window: "24h",
      hourlyReportVolume: (r.rows as Array<{ h: Date; n: number }>).map((row) => ({
        hour: new Date(row.h).toISOString(),
        count: row.n,
      })),
      note: "Coarse aggregate only — no per-device or per-record detail in public summaries.",
    });
  }),
);
