import { Router } from "express";
import { config } from "../config.js";
import { asyncHandler } from "../http.js";
import { requirePermission } from "./auth.js";
import { parseCapAlert } from "../cap.js";
import { pool } from "../db.js";
import { log } from "../logger.js";

/**
 * External early-warning feed adapter (provider-independent).
 *
 * The feed URL is operator-provided configuration (BEACON_CAP_FEED_URL) and
 * defaults to OFF — Beacon never invents official endpoints. The adapter
 * fetches whatever CAP-compatible XML the operator points it at, imports
 * them as draft alerts (a human reviews/publishes), and any provider outage
 * degrades to a status flag, never to a Beacon outage.
 */

export const feeds = Router();

feeds.get(
  "/status",
  requirePermission("alerts.manage"),
  asyncHandler(async (_req, res) => {
    res.json({
      configured: Boolean(config.capFeedUrl),
      url: config.capFeedUrl ?? null,
      lastResult: lastFeedResult,
    });
  }),
);

let lastFeedResult: { ts: number; ok: boolean; imported: number; error?: string } | null = null;

feeds.post(
  "/import",
  requirePermission("alerts.manage"),
  asyncHandler(async (_req, res) => {
    if (!config.capFeedUrl) {
      return res.status(409).json({ error: "no CAP feed configured (BEACON_CAP_FEED_URL)" });
    }
    try {
      const res2 = await fetch(config.capFeedUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res2.ok) throw new Error(`feed HTTP ${res2.status}`);
      const xml = await res2.text();
      const parsed = parseCapAlert(xml);
      if (!parsed.ok) {
        lastFeedResult = { ts: Date.now(), ok: false, imported: 0, error: parsed.error };
        return res.status(400).json({ error: parsed.error });
      }
      let imported = 0;
      for (const alert of parsed.alerts) {
        const exists = await pool.query(`SELECT 1 FROM alerts WHERE alert_id=$1`, [alert.alertId]);
        if ((exists.rowCount ?? 0) > 0) continue; // dedup by provider identifier
        await pool.query(
          `INSERT INTO alerts (alert_id, kind, title, instructions, severity, urgency, certainty, target, authority, incident_id, language, status, version, expires_at, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,'draft',1,$11,'cap-feed',$12,$12)
           ON CONFLICT (alert_id) DO NOTHING`,
          [
            alert.alertId,
            alert.kind,
            alert.title,
            alert.instructions,
            alert.severity,
            alert.urgency,
            alert.certainty,
            JSON.stringify(alert.target),
            alert.authority,
            alert.language,
            alert.expiresAt ?? null,
            Date.now(),
          ],
        );
        imported++;
      }
      lastFeedResult = { ts: Date.now(), ok: true, imported };
      log.info("CAP feed imported", { imported });
      res.json({ ok: true, imported, alerts: parsed.alerts.length });
    } catch (err) {
      // Provider outage must never break Beacon — record and answer gracefully.
      lastFeedResult = {
        ts: Date.now(),
        ok: false,
        imported: 0,
        error: err instanceof Error ? err.message : "fetch failed",
      };
      log.warn("CAP feed fetch failed", { error: lastFeedResult.error });
      res.status(502).json({
        error: "feed unreachable — local emergency functions unaffected",
        detail: lastFeedResult.error,
      });
    }
  }),
);
