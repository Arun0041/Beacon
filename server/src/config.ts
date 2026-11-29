import "dotenv/config";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { log } from "./logger.js";

export const isProd = process.env.NODE_ENV === "production";

/**
 * Environment validation — every value the server reads is parsed once here,
 * so a bad deployment fails at boot with a clear message instead of at the
 * first request. Nothing outside config.ts (except the seed's demo guards)
 * reads process.env directly.
 */
const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .regex(
      /^postgres(ql)?:\/\/\S+:\S+@\S+:\d+\/\S+$/,
      "must be a postgres://user:pass@host:port/db URL",
    )
    .default("postgres://lifeline:lifeline@localhost:5433/lifeline"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  BEACON_JWT_SECRET: z.string().optional(),
  BEACON_CORS_ORIGINS: z.string().default(""),
  BEACON_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
});

const parsedEnv = envSchema.safeParse(process.env);
if (!parsedEnv.success) {
  const issues = parsedEnv.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid environment configuration — ${issues}`);
}
const env = parsedEnv.data;

/**
 * No hardcoded fallback secret (rule: never hardcode credentials).
 * Production refuses to boot without BEACON_JWT_SECRET; development gets an
 * ephemeral random secret (tokens and refresh cookies simply die on restart)
 * with a loud warning so the gap is never silent.
 */
function resolveJwtSecret(): string {
  // Docker/systemd secret mounts: read the secret from a file instead of an
  // environment variable when BEACON_JWT_SECRET_FILE is configured (env vars
  // leak via /proc and `docker inspect`).
  const secretFile = process.env.BEACON_JWT_SECRET_FILE;
  if (secretFile) {
    const fromFile = readFileSync(secretFile, "utf-8").trim();
    if (fromFile.length < 32 && isProd) {
      throw new Error("secret file must contain at least 32 characters");
    }
    if (fromFile) return fromFile;
  }
  const provided = env.BEACON_JWT_SECRET;
  if (provided && provided.length < 32 && isProd) {
    throw new Error("BEACON_JWT_SECRET must be at least 32 characters");
  }
  if (provided) return provided;
  if (isProd) {
    throw new Error("BEACON_JWT_SECRET is required in production");
  }
  log.warn(
    "BEACON_JWT_SECRET is not set — using an ephemeral secret; responder sessions will not survive a restart",
    {
      hint: "Set it in server/.env",
    },
  );
  return randomBytes(32).toString("base64");
}

export const config = {
  port: env.PORT,
  databaseUrl: env.DATABASE_URL,
  isProd,
  jwtSecret: resolveJwtSecret(),
  /** Comma-separated allow-list; empty means same-origin only (portal model). */
  corsOrigins: env.BEACON_CORS_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  /** Operator-provided CAP-compatible early-warning feed URL. Default OFF:
   * Beacon never invents official endpoints (see docs/API.md). */
  capFeedUrl: process.env.BEACON_CAP_FEED_URL || null,
  /** Optional AI provider (OpenAI-compatible). Default OFF — see docs/API.md. */
  aiUrl: process.env.BEACON_AI_URL || null,
  aiModel: process.env.BEACON_AI_MODEL || null,
  aiKey: process.env.BEACON_AI_KEY || null,
  /** This portal's stable id for multi-portal sync (defaults to the keyId). */
  portalIdEnv: process.env.BEACON_PORTAL_ID || null,
  /** Set BEACON_TRUST_PROXY=1 only behind a TLS reverse proxy so rate limits
   * key on the real client IP (X-Forwarded-For). */
  trustProxy: process.env.BEACON_TRUST_PROXY === "1",
  rateLimits: {
    // The integration suite performs many logins from one IP; the throttle is
    // production policy — relaxed only when NODE_ENV=test.
    login: {
      windowMs: 60_000,
      max: Number(process.env.BEACON_LOGIN_MAX) || (process.env.NODE_ENV === "test" ? 200 : 10),
    },
    sync: { windowMs: 60_000, max: 60 },
    // credential-bearing endpoints get their own tighter budgets
    refresh: { windowMs: 60_000, max: 30 },
    sensitive: { windowMs: 60_000, max: 10 },
  },
  /** sync_log rows older than this are pruned at boot (retention policy). */
  syncLogRetentionDays: 30,
  ws: {
    /** Yjs full-state exchanges can be large; live events are tiny JSON. */
    meshMaxPayload: 10 * 1024 * 1024,
    liveMaxPayload: 64 * 1024,
    heartbeatMs: 30_000,
  },
};
