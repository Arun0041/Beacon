import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { can, isResponderRoleV2, type Permission, type ResponderRoleV2 } from "@beacon/shared";
import { pool } from "../db.js";
import { config } from "../config.js";
import { asyncHandler } from "../http.js";
import { reqId } from "../http.js";
import { ipOf, rateLimit } from "../ratelimit.js";
import { audit } from "../audit.js";

/** v2 responder roles (legacy names remain valid DB values). */
export const RESPONDER_ROLES = [
  "viewer",
  "dispatcher",
  "field_responder",
  "medical_responder",
  "shelter_manager",
  "relief_coordinator",
  "incident_commander",
  "admin",
] as const;
export type ResponderRole = ResponderRoleV2;
export { isResponderRoleV2 as isResponderRole };
export function isLegacyRole(role: string): role is "admin" | "dispatcher" | "viewer" {
  return ["admin", "dispatcher", "viewer"].includes(role);
}

const loginSchema = z.object({
  username: z.string().trim().min(3).max(80),
  password: z.string().min(8).max(128),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(8).max(128),
  newPassword: z.string().min(10).max(128),
});

const secret = new TextEncoder().encode(config.jwtSecret);
/** Token issuer/audience — checked on every verify, limits token reuse across systems. */
export const JWT_ISSUER = "beacon-portal";
export const JWT_AUDIENCE = "beacon-responder";

const REFRESH_COOKIE = "beacon_refresh";

function cookieValue(req: Request, name: string): string | undefined {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.slice(name.length + 1));
  } catch {
    return undefined; // malformed %-encoding must 401, not throw a 500
  }
}

function setRefreshCookie(res: Response, refreshToken: string) {
  res.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    sameSite: "strict",
    secure: config.isProd,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

/**
 * Defense-in-depth CSRF check: refresh/logout rely on the cookie, so when a
 * browser sends an Origin that does not match the portal host, refuse. Non-
 * browser clients (curl, health checks) send no Origin and are unaffected;
 * SameSite=Strict remains the primary protection.
 */
export function sameOriginGuard(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      const host = req.headers.host;
      if (!host || originHost !== host) {
        res.status(403).json({ error: "cross-origin request refused" });
        return;
      }
    } catch {
      res.status(403).json({ error: "invalid origin" });
      return;
    }
  }
  next();
}

type TokenClaims = {
  role: ResponderRoleV2;
  type: "access" | "refresh";
  region: string;
  tv: number;
};

async function signToken(
  subject: string,
  claims: TokenClaims,
  expiresIn: string,
  withJti: boolean,
): Promise<string> {
  const builder = new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(subject)
    .setIssuedAt()
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setExpirationTime(expiresIn);
  if (withJti) builder.setJti(randomUUID());
  return builder.sign(secret);
}

/** Brute-force throttle on the credential endpoint, per client IP. */
const loginThrottle = rateLimit({
  name: "login",
  windowMs: config.rateLimits.login.windowMs,
  max: config.rateLimits.login.max,
  keyBy: ipOf,
});

/** Token refresh is cookie-bearing; throttle at a relaxed budget. */
const refreshThrottle = rateLimit({
  name: "auth-refresh",
  windowMs: config.rateLimits.refresh.windowMs,
  max: config.rateLimits.refresh.max,
  keyBy: ipOf,
});

/** change-password is an offline brute-force oracle for currentPassword. */
const sensitiveThrottle = rateLimit({
  name: "auth-sensitive",
  windowMs: config.rateLimits.sensitive.windowMs,
  max: config.rateLimits.sensitive.max,
  keyBy: ipOf,
});

export const auth = Router();

auth.use(sameOriginGuard);

auth.post(
  "/login",
  loginThrottle,
  asyncHandler(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid credentials" });

    const { username, password } = parsed.data;
    const result = await pool.query(
      `SELECT id, username, password_hash, role, disabled, region, token_version, failed_attempts, locked_until, must_change_password
     FROM responder_users WHERE username=$1`,
      [username],
    );
    const user = result.rows[0] as
      | {
          id: string;
          username: string;
          password_hash: string;
          role: string;
          disabled: boolean;
          region: string;
          token_version: number;
          failed_attempts: number;
          locked_until: Date | null;
          must_change_password: boolean;
        }
      | undefined;
    if (!user) return res.status(401).json({ error: "invalid credentials" });
    if (user.disabled) return res.status(403).json({ error: "account disabled" });
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(423).json({ error: "account temporarily locked" });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      // Atomic increment: Postgres SET expressions see the pre-UPDATE row, so
      // `failed_attempts + 1` in the CASE is the new attempt count — no
      // read-modify-write race between concurrent failed logins.
      await pool.query(
        `UPDATE responder_users
       SET failed_attempts = failed_attempts + 1,
           locked_until = CASE WHEN failed_attempts + 1 >= 5
                               THEN now() + interval '15 minutes' ELSE NULL END,
           updated_at = now()
       WHERE id=$1`,
        [user.id],
      );
      void audit({
        actorType: "responder",
        actorId: username,
        action: "auth.login.failed",
        target: username,
        requestId: reqId(req),
      });
      return res.status(401).json({ error: "invalid credentials" });
    }

    await pool.query(
      `UPDATE responder_users
     SET failed_attempts=0, locked_until=NULL, updated_at=now()
     WHERE id=$1`,
      [user.id],
    );
    const role = (isResponderRoleV2(user.role) ? user.role : "viewer") as ResponderRoleV2;
    const claims: TokenClaims = {
      role,
      type: "access",
      region: user.region ?? "",
      tv: Number(user.token_version ?? 0),
    };
    const accessToken = await signToken(user.id, { ...claims, type: "access" }, "15m", false);
    const refreshToken = await signToken(user.id, { ...claims, type: "refresh" }, "7d", true);
    setRefreshCookie(res, refreshToken);
    void audit({
      actorType: "responder",
      actorId: user.id,
      action: "auth.login",
      target: user.username,
      requestId: reqId(req),
    });
    res.json({
      accessToken,
      role,
      region: user.region ?? "",
      userId: user.id,
      mustChangePassword: user.must_change_password,
    });
  }),
);

auth.post(
  "/refresh",
  refreshThrottle,
  asyncHandler(async (req, res) => {
    const refreshToken = cookieValue(req, REFRESH_COOKIE);
    if (!refreshToken) return res.status(401).json({ error: "refresh token required" });
    try {
      const verified = await jwtVerify(refreshToken, secret, {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
      if (verified.payload.type !== "refresh" || typeof verified.payload.sub !== "string") {
        return res.status(401).json({ error: "invalid refresh token" });
      }
      const role = verified.payload.role as ResponderRoleV2;
      if (!isResponderRoleV2(role)) {
        return res.status(401).json({ error: "invalid role" });
      }
      // Revocation: a logged-out or consumed refresh token can never be reused.
      const jti = typeof verified.payload.jti === "string" ? verified.payload.jti : null;
      if (!jti) return res.status(401).json({ error: "invalid refresh token" });
      const revoked = await pool.query(`SELECT 1 FROM revoked_refresh WHERE jti=$1`, [jti]);
      if ((revoked.rowCount ?? 0) > 0) {
        return res.status(401).json({ error: "token revoked" });
      }
      // Account state + token version re-checked on every refresh: a disabled
      // or locked responder, or a pre-password-change token, cannot mint new
      // access tokens from a live cookie.
      const state = await pool.query(
        `SELECT disabled, locked_until, region, token_version FROM responder_users WHERE id=$1`,
        [verified.payload.sub],
      );
      const account = state.rows[0] as
        | { disabled: boolean; locked_until: Date | null; region: string; token_version: number }
        | undefined;
      if (!account || account.disabled) {
        return res.status(403).json({ error: "account disabled" });
      }
      if (account.locked_until && new Date(account.locked_until).getTime() > Date.now()) {
        return res.status(423).json({ error: "account temporarily locked" });
      }
      if (Number(verified.payload.tv ?? 0) !== Number(account.token_version ?? 0)) {
        return res.status(401).json({ error: "token superseded — sign in again" });
      }
      // Rotation: consume this token (single-use) and mint a fresh one, so a
      // stolen cookie has a single-use window (audit + revocation store is
      // server-side; offline access tokens stay valid ≤15 min, documented).
      await pool.query(
        `INSERT INTO revoked_refresh (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING`,
        [jti],
      );
      const claims: TokenClaims = {
        role,
        type: "access",
        region: account.region ?? "",
        tv: Number(account.token_version ?? 0),
      };
      const accessToken = await signToken(
        verified.payload.sub,
        { ...claims, type: "access" },
        "15m",
        false,
      );
      const nextRefresh = await signToken(
        verified.payload.sub,
        { ...claims, type: "refresh" },
        "7d",
        true,
      );
      setRefreshCookie(res, nextRefresh);
      res.json({ accessToken, role, region: account.region ?? "" });
    } catch {
      res.status(401).json({ error: "invalid refresh token" });
    }
  }),
);

auth.post(
  "/logout",
  asyncHandler(async (req, res) => {
    const refreshToken = cookieValue(req, REFRESH_COOKIE);
    if (refreshToken) {
      try {
        const verified = await jwtVerify(refreshToken, secret, {
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        });
        const jti = typeof verified.payload.jti === "string" ? verified.payload.jti : null;
        if (jti) {
          await pool.query(
            `INSERT INTO revoked_refresh (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING`,
            [jti],
          );
        }
        if (typeof verified.payload.sub === "string") {
          void audit({
            actorType: "responder",
            actorId: verified.payload.sub,
            action: "auth.logout",
            requestId: reqId(req),
          });
        }
      } catch {
        /* cookie already invalid — clearing it is still correct */
      }
    }
    res.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      sameSite: "strict",
      secure: config.isProd,
    });
    res.json({ ok: true });
  }),
);

auth.post(
  "/change-password",
  sensitiveThrottle,
  asyncHandler(async (req, res) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return res.status(401).json({ error: "access token required" });
    let sub: string | null = null;
    try {
      const verified = await jwtVerify(token, secret, {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
      if (verified.payload.type !== "access" || typeof verified.payload.sub !== "string") {
        return res.status(401).json({ error: "invalid access token" });
      }
      sub = verified.payload.sub;
    } catch {
      return res.status(401).json({ error: "invalid access token" });
    }
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid payload" });

    const row = await pool.query(
      `SELECT password_hash FROM responder_users WHERE id=$1 AND disabled=false`,
      [sub],
    );
    const user = row.rows[0] as { password_hash: string } | undefined;
    if (!user) return res.status(404).json({ error: "account not found" });
    const ok = await bcrypt.compare(parsed.data.currentPassword, user.password_hash);
    if (!ok) return res.status(401).json({ error: "current password incorrect" });

    // Bump token_version: every existing refresh token dies immediately.
    const hash = await bcrypt.hash(parsed.data.newPassword, 12);
    await pool.query(
      `UPDATE responder_users SET password_hash=$1, token_version=token_version+1,
         must_change_password=false, updated_at=now() WHERE id=$2`,
      [hash, sub],
    );
    void audit({
      actorType: "responder",
      actorId: sub,
      action: "auth.password.changed",
      requestId: reqId(req),
    });
    res.json({ ok: true });
  }),
);

auth.get(
  "/me",
  asyncHandler(async (req, res) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return res.status(401).json({ error: "access token required" });
    try {
      const verified = await jwtVerify(token, secret, {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
      if (verified.payload.type !== "access" || typeof verified.payload.sub !== "string") {
        return res.status(401).json({ error: "invalid access token" });
      }
      const role = verified.payload.role as ResponderRoleV2;
      res.json({
        userId: verified.payload.sub,
        role,
        region: (verified.payload.region as string) ?? "",
        can: Object.fromEntries(
          // permission snapshot for the UI — cheap and explicit
          (
            [
              "sos.read",
              "sos.triage",
              "shelter.write",
              "incident.read",
              "incident.write",
              "incident.associate",
              "ice.open",
              "audit.read",
              "users.manage",
              "keys.manage",
            ] as Permission[]
          ).map((p) => [p, can(role, p)]),
        ),
      });
    } catch {
      res.status(401).json({ error: "invalid access token" });
    }
  }),
);

function extractBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}

async function verifyAccessToken(token: string) {
  const verified = await jwtVerify(token, secret, {
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  if (verified.payload.type !== "access") return null;
  const role = verified.payload.role as ResponderRoleV2;
  if (!isResponderRoleV2(role)) return null;
  return {
    role,
    subject: verified.payload.sub ?? null,
    region: (verified.payload.region as string) ?? "",
  };
}

/** Reads a valid access token if present; never rejects the request either way. */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  const token = extractBearerToken(req);
  if (!token) return next();
  // the chain is returned so callers (and tests) can await completion
  return verifyAccessToken(token)
    .then((claims) => {
      if (claims) {
        req.responderRole = claims.role;
        req.responderId = claims.subject ?? undefined;
        req.responderRegion = claims.region;
      }
      next();
    })
    .catch(() => next());
};

export function requireRole(...allowed: ResponderRoleV2[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: "access token required" });
      return;
    }
    return verifyAccessToken(token)
      .then((claims) => {
        if (!claims) {
          res.status(401).json({ error: "invalid access token" });
          return;
        }
        if (!allowed.includes(claims.role)) {
          res.status(403).json({ error: "forbidden" });
          return;
        }
        req.responderRole = claims.role;
        req.responderId = claims.subject ?? undefined;
        req.responderRegion = claims.region;
        next();
      })
      .catch(() => {
        res.status(401).json({ error: "invalid access token" });
      });
  };
}

/** Central RBAC: authorize by capability, not by raw role name. */
export function requirePermission(permission: Permission): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: "access token required" });
      return;
    }
    return verifyAccessToken(token)
      .then((claims) => {
        if (!claims) {
          res.status(401).json({ error: "invalid access token" });
          return;
        }
        if (!can(claims.role, permission)) {
          res.status(403).json({ error: `forbidden: ${permission} required` });
          return;
        }
        req.responderRole = claims.role;
        req.responderId = claims.subject ?? undefined;
        req.responderRegion = claims.region;
        next();
      })
      .catch(() => {
        res.status(401).json({ error: "invalid access token" });
      });
  };
}

/** Any authenticated responder role (viewer included). */
export const anyResponder = () => requireRole(...RESPONDER_ROLES);
