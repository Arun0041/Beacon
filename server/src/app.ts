import express from "express";
import type { Express } from "express";
import { config } from "./config.js";
import { api } from "./routes/api.js";
import { auth } from "./routes/auth.js";
import { sync } from "./routes/sync.js";
import { events } from "./routes/events.js";
import { keys } from "./routes/keys.js";
import { incidents } from "./routes/incidents.js";
import { admin } from "./routes/admin.js";
import { hazards } from "./routes/hazards.js";
import { alerts } from "./routes/alerts.js";
import { teams } from "./routes/teams.js";
import { missions } from "./routes/missions.js";
import { sheltersOps } from "./routes/shelters2.js";
import { facilities } from "./routes/facilities.js";
import { relief } from "./routes/relief.js";
import { packs } from "./routes/packs.js";
import { feeds } from "./routes/feeds.js";
import { family } from "./routes/family.js";
import { missing } from "./routes/missing.js";
import { medical } from "./routes/medical.js";
import { volunteers } from "./routes/volunteers.js";
import { recovery } from "./routes/recovery.js";
import { chat } from "./routes/chat.js";
import { ai } from "./routes/ai.js";
import { intelligence } from "./routes/intelligence.js";
import { analyticsRoutes } from "./routes/analyticsRoutes.js";
import { portal } from "./routes/portal.js";
import { publicData } from "./routes/public.js";
import { errorHandler, requestId } from "./http.js";

/**
 * Single source of truth for the API app composition — used by the portal
 * (index.ts) and by the integration tests, so the tested stack is the
 * served stack. Static/SPA serving and WS upgrade handling stay in index.ts.
 */
export function buildApp(): Express {
  const app = express();

  if (config.trustProxy) {
    // Behind the TLS reverse proxy: rate limits must see the real client IP.
    app.set("trust proxy", 1);
  }
  app.disable("x-powered-by");
  app.use(requestId);

  /*
   * Security headers for every response (API + app shell).
   * CSP notes: Leaflet injects inline styles (style-src 'unsafe-inline');
   * map tiles come from third-party HTTPS hosts (img-src https:); the app
   * shell is fully bundled (script-src 'self'); WebSockets are same-origin.
   */
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; "),
    );
    next();
  });

  app.use(express.json({ limit: "2mb" }));

  /* The portal is a same-origin deployment (the app is served from this very
   * process); cross-origin API access is an explicit opt-in via
   * BEACON_CORS_ORIGINS (comma-separated), e.g. for a separately hosted console. */
  if (config.corsOrigins.length > 0) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && config.corsOrigins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      }
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
    });
  }

  app.use("/api", api);
  app.use("/api/auth", auth);
  app.use("/api/sync", sync);
  app.use("/api/events", events);
  app.use("/api/keys", keys);
  app.use("/api/incidents", incidents);
  app.use("/api/admin", admin);
  app.use("/api/hazards2", hazards);
  app.use("/api/alerts", alerts);
  app.use("/api/teams", teams);
  app.use("/api/missions", missions);
  app.use("/api/shelters/ops", sheltersOps);
  app.use("/api/facilities", facilities);
  app.use("/api/relief", relief);
  app.use("/api/packs", packs);
  app.use("/api/feeds", feeds);
  app.use("/api/family", family);
  app.use("/api/missing", missing);
  app.use("/api/medical", medical);
  app.use("/api/volunteers", volunteers);
  app.use("/api/recovery", recovery);
  app.use("/api/chat", chat);
  app.use("/api/ai", ai);
  app.use("/api/intelligence", intelligence);
  app.use("/api/analytics", analyticsRoutes);
  app.use("/api/portal", portal);
  app.use("/api/public", publicData);

  /* Unknown API routes answer JSON (consistent with the API error convention),
   * never the SPA fallback. */
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  return app;
}

export { errorHandler };
