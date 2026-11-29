import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";
import { log } from "./logger.js";

/**
 * Versioned, checksum-tracked migrations.
 *
 * - `server/migrations/NNN_name.sql` files apply in lexical order, once each,
 *   inside a transaction that also records the row in schema_migrations.
 * - Re-applying a database skips already-recorded files.
 * - Modifying an already-applied file is a hard error (checksum mismatch) —
 *   fix forward with a new migration instead of rewriting history.
 * - The baseline uses IF NOT EXISTS, so databases created by the previous
 *   single-schema flow upgrade in place with records preserved.
 */

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

export async function runMigrations(verbose = true): Promise<string[]> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       filename   TEXT PRIMARY KEY,
       checksum   TEXT NOT NULL,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const applied = new Map<string, string>(
    (await pool.query(`SELECT filename, checksum FROM schema_migrations`)).rows.map(
      (r: { filename: string; checksum: string }) => [r.filename, r.checksum],
    ),
  );

  const appliedNow: string[] = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const checksum = crypto.createHash("sha256").update(sql).digest("hex");
    const existing = applied.get(file);
    if (existing) {
      if (existing !== checksum) {
        throw new Error(
          `migration ${file} was modified after being applied — revert it and add a new numbered migration instead`,
        );
      }
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(`INSERT INTO schema_migrations (filename, checksum) VALUES ($1,$2)`, [
        file,
        checksum,
      ]);
      await client.query("COMMIT");
      appliedNow.push(file);
      if (verbose) log.info("migration applied", { file });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  return appliedNow;
}

/* CLI entry: npm run db:init. The server also runs migrations at boot. */
const invokedDirectly = (() => {
  const argv = process.argv[1];
  if (!argv) return false;
  try {
    return path.resolve(argv) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  runMigrations()
    .then((applied) => {
      if (applied.length === 0) log.info("migrations up to date");
      log.info("schema ready");
    })
    .catch((err: Error) => {
      log.error("migration failed", { error: err.message });
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
