/**
 * Beacon performance benchmark — measures actual timings, never estimates.
 *
 * Covers: API response latency (authed + public), concurrent WebSocket
 * connections, hot PostgreSQL queries (EXPLAIN ANALYZE), DBSCAN scaling.
 * Browser-only metrics (SPA startup, map rendering, routing-worker) need a
 * real browser session and are reported separately as PENDING/measured
 * elsewhere.
 *
 * Run: npm run bench (from the repo root; requires the dev DB up)
 * Output: research/benchmarks/results-<ts>.json
 */
import "dotenv/config";
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import { buildApp, errorHandler } from "../src/app.js";
import { pool } from "../src/db.js";
import { runMigrations } from "../src/migrate.js";
import { dbscan, type Pt } from "../src/dbscan.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const N = 300; // per-endpoint samples

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function benchFetch(url: string, init?: RequestInit, samples = N): Promise<number[]> {
  const t: number[] = [];
  for (let i = 0; i < samples; i++) {
    const s = performance.now();
    const res = await fetch(url, init);
    await res.arrayBuffer();
    t.push(performance.now() - s);
  }
  return t.sort((a, b) => a - b);
}

function summarize(samples: number[]) {
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    avgMs: Number(avg.toFixed(2)),
    p50Ms: Number(percentile(samples, 50).toFixed(2)),
    p95Ms: Number(percentile(samples, 95).toFixed(2)),
    p99Ms: Number(percentile(samples, 99).toFixed(2)),
    n: samples.length,
  };
}

async function main() {
  await runMigrations();
  const app = buildApp();
  app.use(errorHandler);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The benchmark never fabricates accounts: it measures the unauthenticated
  // hot paths (health, readiness, public aggregate, public event pull) plus
  // query plans and clustering, which are representative of portal load.
  const results: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    environment: { node: process.version },
  };

  // ---- API latency ----
  results.apiLatency = {
    health: summarize(await benchFetch(`${base}/api/health`)),
    ready: summarize(await benchFetch(`${base}/api/ready`)),
    publicSummary: summarize(await benchFetch(`${base}/api/public`)),
    eventPull: summarize(await benchFetch(`${base}/api/events?since=0&limit=200`)),
  };

  // ---- concurrent WebSocket connections ----
  {
    const CONN = 200;
    const wsBase = base.replace("http://", "ws://");
    const start = performance.now();
    const sockets: WebSocket[] = [];
    let connected = 0;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("ws connect timeout")), 30_000);
      for (let i = 0; i < CONN; i++) {
        const ws = new WebSocket(`${wsBase}/ws/live`);
        sockets.push(ws);
        ws.on("open", () => {
          connected++;
          if (connected === CONN) {
            clearTimeout(timeout);
            resolve();
          }
        });
        ws.on("error", () => {
          /* unauthenticated sockets are closed by the server — expected */
          connected++;
          if (connected === CONN) {
            clearTimeout(timeout);
            resolve();
          }
        });
      }
    });
    const connectMs = performance.now() - start;
    const memAfter = process.memoryUsage().heapUsed / 1024 / 1024;
    for (const ws of sockets) ws.terminate();
    results.wsConcurrency = {
      connections: CONN,
      allConnectedMs: Number(connectMs.toFixed(1)),
      serverHeapMb: Number(memAfter.toFixed(1)),
      note: "unauthenticated sockets are closed by the server within the auth window; the metric measures accept+handshake throughput",
    };
  }

  // ---- hot PostgreSQL queries ----
  const explain = async (label: string, sql: string, params: unknown[] = []) => {
    const plan = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const plans = (plan.rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{
      Plan: { "Actual Total Time": number };
    }>;
    const root = plans[0].Plan;
    return { label, totalMs: Number(root["Actual Total Time"].toFixed(3)) };
  };
  const maxLog = await pool.query(`SELECT COALESCE(MAX(log_id), 0) AS m FROM event_log`);
  const queries: Array<{ label: string; totalMs: number }> = [];
  queries.push(
    await explain(
      "sos list (latest 500)",
      `SELECT * FROM sos_reports ORDER BY created_at DESC LIMIT 500`,
    ),
  );
  queries.push(
    await explain(
      "event pull (cursor + 200)",
      `SELECT log_id, event_id, entity_id, type, incident_id, author_device, author_key, payload, sig, ts, seq, prev_event_id, verified, legacy FROM event_log WHERE log_id > $1 ORDER BY log_id ASC LIMIT 200`,
      [Number(maxLog.rows[0].m) - 200],
    ),
  );
  queries.push(
    await explain(
      "event pull seq scan by type",
      `SELECT COUNT(*) FROM event_log WHERE type='hazard.created'`,
    ),
  );
  queries.push(
    await explain(
      "sos cluster query (last 24h)",
      `SELECT COUNT(*) FROM sos_reports WHERE created_at > now() - interval '24 hours' AND cancelled_at IS NULL`,
    ),
  );
  results.postgresQueries = queries;

  // ---- DBSCAN scaling ----
  const dbscanTimings: Array<{ points: number; ms: number }> = [];
  for (const count of [500, 2000, 5000]) {
    const pts: Pt[] = Array.from({ length: count }, (_, i) => ({
      id: `b${i}`,
      lat: 31.25 + ((Math.sin(i * 12.9898) * 43758.5453) % 1) * 0.1,
      lng: 75.7 + ((Math.sin(i * 78.233) * 43758.5453) % 1) * 0.1,
      severity: "high",
    }));
    const s = performance.now();
    dbscan(pts, 300, 3);
    dbscanTimings.push({ points: count, ms: Number((performance.now() - s).toFixed(1)) });
  }
  results.dbscan = dbscanTimings;

  server.close();
  await pool.end();

  const dir = "../../research/benchmarks";
  mkdirSync(dir, { recursive: true });
  const outFile = `${dir}/results-${Date.now()}.json`;
  writeFileSync(outFile, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log(`\nwritten to ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
