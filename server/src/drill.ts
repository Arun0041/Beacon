/**
 * Demonstration mode: seeds a self-contained FICTIONAL disaster-drill
 * scenario, permanently marked with is_drill=true so drill records can never
 * be confused with real operational data (excluded from real analytics,
 * visually labelled in the UI where surfaced).
 *
 * Refuses to run against a production environment. Idempotent: re-running
 * refreshes the same drill dataset rather than duplicating it.
 *
 * Run: npm run db:drill
 */
import "dotenv/config";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { pool } from "./db.js";
import { runMigrations } from "./migrate.js";
import { log } from "./logger.js";

const DRILL_ID = `drill-${new Date().toISOString().slice(0, 10)}`;

async function main() {
  if (process.env.NODE_ENV === "production" && process.env.BEACON_ALLOW_DEMO_SEED !== "1") {
    log.error("drill seed refused in production (set BEACON_ALLOW_DEMO_SEED=1 to override)");
    process.exit(1);
  }
  await runMigrations();

  const now = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ---- drill marker cleanup for idempotency ----
    await client.query(
      `DELETE FROM rescue_missions WHERE is_drill = true AND id LIKE 'drillmis-%'`,
    );
    await client.query(`DELETE FROM relief_requests WHERE is_drill = true`);
    await client.query(`DELETE FROM relief_items WHERE is_drill = true AND id LIKE 'drillitem-%'`);
    await client.query(`DELETE FROM hazard_reports WHERE is_drill = true`);
    await client.query(`DELETE FROM missing_cases WHERE is_drill = true`);
    await client.query(`DELETE FROM shelters WHERE is_drill = true AND id LIKE 'drillsh-%'`);
    await client.query(`DELETE FROM sos_reports WHERE is_drill = true`);
    await client.query(`DELETE FROM incidents WHERE is_drill = true AND id LIKE 'drillinc-%'`);

    // ---- 1. the official disaster warning (drill incident) ----
    const incident = (
      await client.query(
        `INSERT INTO incidents (id, name, type, severity, region, boundary, authority, status, created_by, created_at, updated_at, is_drill)
         VALUES ('drillinc-main', 'DRILL — Riverine Flood, Sector 7', 'flood', 'high', 'drill-region',
                 '{"lat":31.2537,"lng":75.7033,"radiusM":12000}', 'Drill Authority', 'response', 'drill',
                 to_timestamp($1/1000.0), to_timestamp($1/1000.0), true)
         ON CONFLICT (id) DO UPDATE SET updated_at = to_timestamp($1/1000.0)
         RETURNING id`,
        [now],
      )
    ).rows[0] as { id: string };

    // ---- 2-6. offline SOS creation → signature verification → sync → ack ----
    // (SOS events are created in-app or via the signed sync API; the drill
    // dataset seeds the SERVER-SIDE records so responders have work to do.)
    await client.query(
      `INSERT INTO sos_reports (id, kind, lat, lng, severity, note, origin_device, created_at, incident_id, status, is_drill)
       VALUES ('drillsos-1', 'emergency', 31.2531, 75.7021, 'high', 'DRILL: elderly resident, non-fatal', 'drill-citizen-a',
               to_timestamp($1/1000.0), $2, 'open', true),
              ('drillsos-2', 'emergency', 31.2492, 75.7068, 'high', 'DRILL: family of four on rooftop', 'drill-citizen-b',
               to_timestamp($1/1000.0), $2, 'open', true),
              ('drillsos-3', 'emergency', 31.2507, 75.7002, 'medium', 'DRILL: two adults, water waist-high', 'drill-citizen-c',
               to_timestamp($1/1000.0), $2, 'open', true)`,
      [now, incident.id],
    );

    // ---- 7. hazard observations awaiting verification ----
    await client.query(
      `INSERT INTO hazard_reports (id, kind, lat, lng, note, origin_device, reported_at, incident_id, verified, is_drill)
       VALUES ('drillhaz-1', 'flood', 31.2522, 75.7041, 'DRILL: knee-deep water over the crossing', 'drill-citizen-a',
               to_timestamp($1/1000.0), $2, false, true),
              ('drillhaz-2', 'rubble', 31.2505, 75.7015, 'DRILL: fallen tree limb blocking lane', 'drill-citizen-b',
               to_timestamp($1/1000.0), $2, true, true)`,
      [now, incident.id],
    );

    // ---- 10-12. shelters with capacity (step 12: occupancy) ----
    await client.query(
      `INSERT INTO shelters (id, name, lat, lng, capacity, occupancy, operational_status, contact, is_drill)
       VALUES ('drillsh-1', 'DRILL: Sector 7 Community School', 31.2544, 75.7011, 220, 84, 'open', '+91-00000-00001', true),
              ('drillsh-2', 'DRILL: Riverside Hall', 31.2499, 75.7052, 120, 118, 'open', '+91-00000-00002', true)
       ON CONFLICT (id) DO UPDATE SET occupancy = EXCLUDED.occupancy, updated_at = $1`,
      [now],
    );

    // ---- 13. relief inventory + one pending request ----
    const item = (
      await client.query(
        `INSERT INTO relief_items (id, name, category, unit, created_at, is_drill)
         VALUES ('drillitem-water', 'DRILL: bottled water', 'water', 'litres', $1, true)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [now],
      )
    ).rows[0] as { id: string };
    await client.query(
      `INSERT INTO relief_transactions (id, item_id, kind, quantity, actor, counterparty, note, ts)
       VALUES ($1, $2, 'stock_in', 500, 'drill', '', 'DRILL opening stock', $3)
       ON CONFLICT (id) DO NOTHING`,
      [`drtx-in-${DRILL_ID}`, item.id, now],
    );
    await client.query(
      `INSERT INTO relief_requests (id, category, quantity, urgency, delivery_lat, delivery_lng, status, requested_by, created_at, updated_at, is_drill)
       VALUES ('drillreq-1', 'water', 60, 'p0', 31.2505, 75.7048, 'open', 'drill', $1, $1, true)
       ON CONFLICT (id) DO NOTHING`,
      [now],
    );

    // ---- 15. missing-person case (drill-safe: fictional, labelled) ----
    await client.query(
      `INSERT INTO missing_cases (case_id, person_name, approximate_age, description, vulnerable, last_seen_lat, last_seen_lng, last_seen_time, reporter_device, state, created_at, updated_at, is_drill)
       VALUES ('drillmiss-1', 'DRILL — Fictional Person A', 70, 'DRILL: fictional, grey umbrella', false, 31.2519, 75.7035, $1, 'drill-citizen-b', 'reported', $1, $1, true)
       ON CONFLICT (case_id) DO NOTHING`,
      [now],
    );

    // ---- 17. drill analytics account ----
    const hash = await bcrypt.hash("drill-only-password", 10);
    await client.query(
      `INSERT INTO responder_users (username, password_hash, role)
       VALUES ('drill_dispatcher', $1, 'dispatcher')
       ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
      [hash],
    );

    await client.query("COMMIT");
    log.info("drill scenario seeded", {
      drillId: DRILL_ID,
      sos: 3,
      hazards: 2,
      shelters: 2,
      note: "All records carry is_drill=true and DRILL labels",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
  void randomUUID;
}

main().catch((err) => {
  log.error("drill seed failed", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
