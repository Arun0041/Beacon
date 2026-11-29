import { afterAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";

/* Loud, explicit gate (never a silent skip): the DB suites run whenever a
 * disposable test database is configured — CI always configures one. */
if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[migrate.test] BEACON_TEST_DATABASE_URL is not set — DB integration tests SKIPPED (visible, not silent). " +
      "Start Postgres and set it, or run CI which provides a service container.",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;

const BASELINE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations/001_baseline.sql",
);

function baselineChecksum(): string {
  return crypto.createHash("sha256").update(fs.readFileSync(BASELINE_PATH, "utf8")).digest("hex");
}

describeDb("versioned migrations", () => {
  const EXPECTED_TABLES = [
    "sos_reports",
    "hazard_reports",
    "sync_log",
    "checkins",
    "shelters",
    "responder_users",
    "schema_migrations",
  ];

  async function tableExists(name: string): Promise<boolean> {
    const r = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
      [name],
    );
    return (r.rowCount ?? 0) > 0;
  }

  it("applies the baseline migration and creates every table", async () => {
    await runMigrations();
    // Fresh databases apply 001_baseline.sql now; databases migrated by an
    // earlier run find it recorded and skip it — both must end here.
    const recorded = await pool.query(
      `SELECT 1 FROM schema_migrations WHERE filename = '001_baseline.sql'`,
    );
    expect(recorded.rowCount).toBe(1);
    for (const table of EXPECTED_TABLES) {
      expect(await tableExists(table)).toBe(true);
    }
  });

  it("is idempotent — re-running applies nothing new", async () => {
    const applied = await runMigrations();
    expect(applied).toEqual([]);
  });

  it("records applied migrations with a checksum", async () => {
    const r = await pool.query(
      `SELECT filename, checksum, applied_at FROM schema_migrations WHERE filename = '001_baseline.sql'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].checksum).toBe(baselineChecksum());
    expect(new Date(r.rows[0].applied_at).getTime()).toBeGreaterThan(0);
  });

  it("fails loudly when an applied migration file is modified, and recovers after repair", async () => {
    await pool.query(
      `UPDATE schema_migrations SET checksum = $1 WHERE filename = '001_baseline.sql'`,
      ["c".repeat(64)],
    );
    await expect(runMigrations()).rejects.toThrow(/modified after being applied/);

    await pool.query(
      `UPDATE schema_migrations SET checksum = $1 WHERE filename = '001_baseline.sql'`,
      [baselineChecksum()],
    );
    const applied = await runMigrations();
    expect(applied).toEqual([]);
  });

  afterAll(async () => {
    await pool.end();
  });
});
