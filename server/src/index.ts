import express from "express";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { pool } from "./db.js";
import { meshWss, liveWss, stopHeartbeat } from "./ws.js";
import { runMigrations } from "./migrate.js";
import { buildApp, errorHandler } from "./app.js";
import { primePortalKey } from "./routes/sync.js";
import { log } from "./logger.js";

const app = buildApp();

/* Serve the built client — one Node process acts as the "portal":
 * API + WebSocket signalling + static app, reachable at http://<lan-ip>:8787 */
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../client/dist");
if (fs.existsSync(path.join(publicDir, "index.html"))) {
  app.use(express.static(publicDir));
  app.get(/^\/(?!api|ws).*/, (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });
} else {
  app.get("/", (_req, res) =>
    res.status(200).send("Beacon API running. Build the client (npm run build) to serve the app."),
  );
}

/* Central handler: route rejections, body-parser failures, anything thrown.
 * Registered after the static/SPA handlers so it covers them too. */
app.use(errorHandler);

const server = http.createServer(app);
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url ?? "/", "http://localhost");
  if (pathname === "/ws/mesh")
    meshWss.handleUpgrade(req, socket, head, (ws) => meshWss.emit("connection", ws, req));
  else if (pathname === "/ws/live")
    liveWss.handleUpgrade(req, socket, head, (ws) => liveWss.emit("connection", ws, req));
  else socket.destroy();
});

async function main() {
  // Versioned migrations run before the port opens; restarts are idempotent.
  const applied = await runMigrations();
  if (applied.length === 0) log.info("migrations up to date");
  // Retention: sync_log is the only ever-growing table; prune at boot.
  const pruned = await pool.query(
    `DELETE FROM sync_log WHERE received_at < now() - ($1 || ' days')::interval`,
    [String(config.syncLogRetentionDays)],
  );
  if ((pruned.rowCount ?? 0) > 0) log.info("pruned sync_log", { rows: pruned.rowCount });
  await primePortalKey();
  await pool.query("SELECT 1");
  server.listen(config.port, () => {
    log.info("portal listening", { port: config.port, production: config.isProd });
  });
}

/* Graceful shutdown: stop accepting connections, close HTTP + WebSocket
 * servers, then drain the pool. Keeps in-flight emergency syncs intact. */
async function shutdown(signal: string) {
  log.info("shutting down", { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  try {
    stopHeartbeat();
    server.close(() => log.info("http server closed"));
    meshWss.close();
    liveWss.close();
    await pool.end();
    clearTimeout(force);
    process.exit(0);
  } catch (err) {
    log.error("shutdown failed", { error: err instanceof Error ? err.message : String(err) });
    clearTimeout(force);
    process.exit(1);
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

main().catch((err: Error) => {
  log.error("failed to start", {
    error: err.message,
    hint: "Is Postgres running? docker compose up -d db",
  });
  process.exit(1);
});
