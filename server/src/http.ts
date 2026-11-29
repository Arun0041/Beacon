import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler } from "express";
import { log } from "./logger.js";

/**
 * Request IDs: every request gets an identifier (honouring an inbound
 * X-Request-Id so gateways can correlate), returned on every response and
 * embedded in error payloads and logs for troubleshooting.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const inbound = req.headers["x-request-id"];
  const id = typeof inbound === "string" && /^[\w.-]{8,64}$/.test(inbound) ? inbound : randomUUID();
  (req as Request & { requestId?: string }).requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
};

/** Reads the request id assigned by the requestId middleware. */
export function reqId(req: Request): string | undefined {
  return (req as Request & { requestId?: string }).requestId;
}

/**
 * Express 4 does not route rejected async handlers anywhere — the rejection
 * becomes an unhandledRejection, which kills the process on Node 20+. Every
 * async route handler must be wrapped with asyncHandler so errors land in
 * the central errorHandler instead.
 */
export function asyncHandler(
  fn: (req: Request, res: import("express").Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  const id = reqId(req);
  if (res.headersSent) return;
  // express.json body-parser failures carry a .type marker — answer 400, not 500.
  if ((err as { type?: string } | null)?.type === "entity.parse.failed") {
    res.status(400).json({ error: "malformed JSON body", requestId: id });
    return;
  }
  log.error("unhandled route error", {
    requestId: id,
    method: req.method,
    path: req.originalUrl,
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
  });
  // Routes may throw failures carrying an intended status code (authz 401/403,
  // conflict 409...); anything else stays an opaque 500 — internal details
  // are never leaked to clients.
  const status = (err as { statusCode?: number } | null)?.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ error: (err as Error).message, requestId: id });
    return;
  }
  res.status(500).json({ error: "internal server error", requestId: id });
};
