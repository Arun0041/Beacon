import { Router } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { asyncHandler } from "../http.js";
import { requirePermission } from "./auth.js";
import { dbscan, clusterEvolution, sectorSummary, type Pt } from "../dbscan.js";

/**
 * Phase-3 intelligence: extended clustering (time windows, incident scoping,
 * evolution, sector summaries) and a transparent priority recommendation
 * service. Recommendations are advisory — humans decide; nothing here can
 * deny rescue or make treatment decisions.
 */

export const intelligence = Router();

intelligence.get(
  "/cluster",
  requirePermission("cluster.read"),
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        eps: z.coerce.number().optional(),
        minPts: z.coerce.number().optional(),
        incidentId: z.string().max(64).optional(),
        /** hours back from now; default 72h */
        windowHours: z.coerce.number().min(1).max(720).optional(),
        includeEvolution: z.string().optional(),
        bbox: z.string().optional(), // "minLng,minLat,maxLng,maxLat"
      })
      .safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: "invalid query" });
    const { eps, minPts, incidentId, includeEvolution, bbox } = q.data;
    const windowHours = q.data.windowHours ?? 72;
    const windowMs = windowHours * 3_600_000;
    const cutoff = Date.now() - windowMs;

    const params: unknown[] = [];
    const where: string[] = ["status IN ('open','acknowledged','assigned','en_route')"];
    where.push(`created_at >= $${params.push(new Date(cutoff))}`);
    if (incidentId) {
      params.push(incidentId);
      where.push(`incident_id = $${params.length}`);
    }
    const r = await pool.query(
      `SELECT id, kind, severity, lat, lng, created_at, EXTRACT(EPOCH FROM created_at) * 1000 AS ts FROM sos_reports WHERE ${where.join(" AND ")}`,
      params,
    );
    const points: Pt[] = (r.rows as Array<Record<string, unknown>>).map((row) => ({
      id: row.id as string,
      kind: String(row.kind),
      lat: Number(row.lat),
      lng: Number(row.lng),
      severity: String(row.severity),
      ts: Number(row.ts),
    })) as Pt[];

    const clusters = dbscan(
      points,
      Math.min(Math.max(eps ?? 150, 30), 2000),
      Math.min(Math.max(minPts ?? 3, 1), 20),
    );

    // No hardcoded geographic default: derive the analysis bbox from current
    // incident centroids; without incidents the summary is empty rather than
    // silently pinned to one city.
    const bboxParsed = bbox
      ? (bbox.split(",").map(Number) as [number, number, number, number])
      : await (async () => {
          // sector summaries cluster SOS reports, so the bbox follows the
          // same source of truth (recent SOS geometry), not a fixed region
          const r = await pool.query(
            `SELECT MIN(lat) AS w, MIN(lng) AS x, MAX(lat) AS y, MAX(lng) AS z
             FROM sos_reports WHERE cancelled_at IS NULL`,
          );
          const g = r.rows[0] as {
            w: number | null;
            x: number | null;
            y: number | null;
            z: number | null;
          };
          if (g.w === null || g.x === null || g.y === null || g.z === null) {
            return [0, 0, -1, -1] as [number, number, number, number]; // empty bbox -> no sectors
          }
          return [g.w, g.x, g.y, g.z] as [number, number, number, number];
        })();
    const sectors = sectorSummary(points, bboxParsed);

    let evolution: ReturnType<typeof clusterEvolution> = [];
    if (includeEvolution) {
      const prev = await pool.query(
        `SELECT id, kind, severity, lat, lng, created_at, EXTRACT(EPOCH FROM created_at) * 1000 AS ts FROM sos_reports
         WHERE status IN ('open','acknowledged','assigned','en_route') AND created_at >= $1 AND created_at < $2`,
        [new Date(cutoff - windowMs), new Date(cutoff)],
      );
      const prevPoints = (prev.rows as Array<Record<string, unknown>>).map((row) => ({
        id: row.id as string,
        lat: Number(row.lat),
        lng: Number(row.lng),
        severity: String(row.severity),
      })) as Pt[];
      evolution = clusterEvolution(dbscan(prevPoints, eps ?? 150, minPts ?? 3), clusters);
    }

    res.json({
      windowHours,
      total: points.length,
      clusters,
      ...(includeEvolution ? { evolution, sectors } : { sectors }),
      timeBase: "occurrence (device created_at) — clustering runs on occurrence time",
    });
  }),
);

/**
 * Transparent priority recommendation for a report. Advisory only — a human
 * dispatcher confirms or overrides. Factors are itemized with weights.
 */
export async function priorityRecommendation(row: {
  id: string;
  kind: string;
  severity: string;
  affected_count: number | null;
  created_at: Date;
  verified_hazards_nearby: boolean;
  accessibility_present: boolean;
}): Promise<{
  reportId: string;
  score: number;
  band: "p0" | "p1" | "p2";
  factors: Record<string, number | string>;
  override: string;
}> {
  const factors: Record<string, number | string> = {};
  let score = 0;
  const sevScore: Record<string, number> = { critical: 40, high: 30, medium: 15, low: 5 };
  factors.severity = sevScore[row.severity] ?? 0;
  score += factors.severity as number;

  const pop = row.affected_count ?? 0;
  factors.affectedPopulation = Math.min(20, pop * 2);
  score += factors.affectedPopulation as number;

  const waitingHours = Math.max(0, (Date.now() - new Date(row.created_at).getTime()) / 3_600_000);
  factors.waitingHours = Math.round(waitingHours * 10) / 10;
  const waitingScore = Math.min(20, Math.floor(waitingHours * 2));
  factors.waiting = waitingScore;
  score += waitingScore;

  factors.verifiedHazardsNearby = row.verified_hazards_nearby ? 15 : 0;
  score += factors.verifiedHazardsNearby as number;

  factors.accessibilityNeeds = row.accessibility_present ? 10 : 0;
  score += factors.accessibilityNeeds as number;

  factors.kind =
    row.kind === "emergency" ? "emergency — always prioritizable by a human" : row.kind;
  const band = score >= 70 ? "p0" : score >= 40 ? "p1" : "p2";
  return {
    reportId: row.id,
    score,
    band,
    factors,
    override:
      "Advisory only — dispatchers may override the suggested band; nothing is auto-denied or auto-dispatched.",
  };
}

intelligence.get(
  "/priorities",
  requirePermission("sos.triage"),
  asyncHandler(async (_req, res) => {
    const r = await pool.query(
      `SELECT s.id, s.kind, s.severity, s.affected_count, s.created_at,
         EXISTS (SELECT 1 FROM hazard_observations h WHERE h.verification='responder_verified' AND h.geometry->>'shape'='point'
                 AND sqrt(
                pow((h.geometry->>'lat')::numeric - s.lat, 2)
                + pow((h.geometry->>'lng')::numeric - s.lng, 2)
              ) < 0.02) AS hazards_nearby,
         s.tags && ARRAY['wheelchair','elderly','children','pregnant','hearing','vision']::text[] AS accessibility_present
       FROM sos_reports s WHERE s.cancelled_at IS NULL AND s.status NOT IN ('rescued','resolved')
       ORDER BY s.created_at DESC LIMIT 50`,
    );
    const recs = [];
    for (const row of r.rows as Array<Record<string, unknown>>) {
      recs.push(
        await priorityRecommendation({
          id: String(row.id),
          kind: String(row.kind),
          severity: String(row.severity),
          affected_count: row.affected_count === null ? null : Number(row.affected_count),
          created_at: new Date(String(row.created_at)),
          verified_hazards_nearby: Boolean(row.hazards_nearby),
          accessibility_present: Boolean(row.accessibility_present),
        }),
      );
    }
    res.json({ recommendations: recs.sort((a, b) => b.score - a.score), advisory: true });
  }),
);
