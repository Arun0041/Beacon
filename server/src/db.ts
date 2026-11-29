import pg from "pg";
import { config } from "./config.js";
import { log } from "./logger.js";

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  // Explicit bounds instead of pg defaults: acquire cannot hang forever and a
  // runaway query cannot hold a connection indefinitely (single-process portal).
  max: 10,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 15_000,
  // A forgotten COMMIT must not hold a connection hostage forever.
  idle_in_transaction_session_timeout: 30_000,
  application_name: "beacon-portal",
});

pool.on("error", (err) => {
  log.error("idle postgres client error", { error: err.message });
});

/**
 * Run work inside a REAL transaction on a pinned client.
 *
 * pool.query("BEGIN") does NOT pin a client — every subsequent pool.query()
 * checks out a different connection, so BEGIN/COMMIT/ROLLBACK on the pool are
 * meaningless and row locks vanish at statement end. All multi-statement
 * writes MUST use this helper.
 */
export async function withTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const out = await work(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    client.release();
  }
}

/** True when the error is a Postgres unique-constraint violation for `name`. */
export function isUniqueViolation(err: unknown, name?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  if (e?.code !== "23505") return false;
  return name ? e.constraint === name : true;
}
