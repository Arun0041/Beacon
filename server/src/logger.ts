/**
 * Structured JSON-line logging with sensitive-data redaction.
 *
 * Every log line is a single JSON object: {ts, level, msg, ...context}.
 * `redact()` recursively replaces values of sensitive keys with "[redacted]"
 * so credentials, tokens and medical payloads never reach log aggregators.
 * Keys are matched case-insensitively on whole-word boundaries
 * (password, token, ice, authorization, cookie, secret, refresh).
 */

const SENSITIVE_WORDS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "refresh",
  "ice",
  "authorization",
  "auth",
  "cookie",
  "set-cookie",
]);
const REDACTED = "[redacted]";

/** Key-name check that handles camelCase/snake_case/kebab-case: splits the
 * name into word segments ("refreshToken" -> ["refresh","token"]) and
 * redacts when ANY segment is sensitive. Whole-word matching avoids
 * over-redacting unrelated keys ("notepad", "rice"). */
function isSensitiveKey(key: string): boolean {
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_.]/g, " ")
    .toLowerCase()
    .split(/\s+/);
  return segments.some((seg) => SENSITIVE_WORDS.has(seg));
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1);
    }
    return out;
  }
  return value;
}

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel: Level =
  (process.env.BEACON_LOG_LEVEL as Level | undefined) ??
  (process.env.NODE_ENV === "production" ? "info" : "debug");

function write(level: Level, msg: string, context?: Record<string, unknown>) {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    ...(context ? (redact(context) as Record<string, unknown>) : {}),
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const log = {
  debug: (msg: string, context?: Record<string, unknown>) => write("debug", msg, context),
  info: (msg: string, context?: Record<string, unknown>) => write("info", msg, context),
  warn: (msg: string, context?: Record<string, unknown>) => write("warn", msg, context),
  error: (msg: string, context?: Record<string, unknown>) => write("error", msg, context),
};
