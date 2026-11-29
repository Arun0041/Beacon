import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { SignJWT } from "jose";
import { config } from "../config.js";
import {
  JWT_AUDIENCE,
  JWT_ISSUER,
  optionalAuth,
  requireRole,
  type ResponderRole,
} from "../routes/auth.js";

const secret = new TextEncoder().encode(config.jwtSecret);

async function signToken(payload: Record<string, unknown>, expiresIn: string): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("user-1")
    .setIssuedAt()
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setExpirationTime(expiresIn)
    .sign(secret);
}

function makeReq(authorization?: string): Request {
  return {
    headers: authorization ? { authorization } : {},
  } as unknown as Request;
}

function makeRes() {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  } as unknown as Response;
  vi.mocked(res.status).mockReturnValue(res);
  vi.mocked(res.json).mockReturnValue(res as never);
  return {
    res,
    status: res.status as ReturnType<typeof vi.fn>,
    json: res.json as ReturnType<typeof vi.fn>,
  };
}

const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;

function bearer(token: string): string {
  return `Bearer ${token}`;
}

describe("requireRole", () => {
  it("401 when no token is present", async () => {
    const handler = requireRole("admin", "dispatcher", "viewer");
    const { res, status, json } = makeRes();
    await handler(makeReq(), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({ error: "access token required" });
    expect(next).not.toHaveBeenCalled();
  });

  it("401 for a non-access token (refresh token replay)", async () => {
    const token = await signToken({ role: "admin", type: "refresh" }, "1h");
    const handler = requireRole("admin");
    const { res, status } = makeRes();
    await handler(makeReq(bearer(token)), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401 for a garbage token", async () => {
    const { res, status } = makeRes();
    await requireRole("admin")(makeReq(bearer("not-a-jwt")), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401 for an expired token", async () => {
    const token = await signToken({ role: "admin", type: "access" }, "1s");
    await new Promise((r) => setTimeout(r, 1100));
    const { res, status } = makeRes();
    await requireRole("admin")(makeReq(bearer(token)), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  }, 5000);

  it("403 when the role is not allowed (viewer cannot dispatch)", async () => {
    const token = await signToken({ role: "viewer", type: "access" }, "1h");
    const { res, status } = makeRes();
    const req = makeReq(bearer(token));
    await requireRole("admin", "dispatcher")(req, res, next);
    expect(status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("403 for a token with an unknown role", async () => {
    const token = await signToken({ role: "superadmin", type: "access" }, "1h");
    const { res, status } = makeRes();
    await requireRole("admin", "dispatcher", "viewer")(makeReq(bearer(token)), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401 for a token missing the expected issuer/audience claims", async () => {
    const bare = await new SignJWT({ role: "admin", type: "access" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(secret);
    const { res, status } = makeRes();
    await requireRole("admin")(makeReq(bearer(bare)), res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it.each<ResponderRole>(["admin", "dispatcher", "viewer"])(
    "attaches role and continues for valid %s tokens",
    async (role) => {
      const token = await signToken({ role, type: "access" }, "1h");
      const { res } = makeRes();
      const req = makeReq(bearer(token));
      const localNext = vi.fn();
      await requireRole("admin", "dispatcher", "viewer")(req, res, localNext);
      expect(localNext).toHaveBeenCalledOnce();
      expect(res.status).not.toHaveBeenCalled();
      expect(req.responderRole).toBe(role);
    },
  );

  it("rejects a viewer for dispatcher-only routes but allows a dispatcher", async () => {
    const viewerToken = await signToken({ role: "viewer", type: "access" }, "1h");
    const dispatcherToken = await signToken({ role: "dispatcher", type: "access" }, "1h");
    const { res: res1, status: status1 } = makeRes();
    await requireRole("admin", "dispatcher")(makeReq(bearer(viewerToken)), res1, next);
    expect(status1).toHaveBeenCalledWith(403);

    const { res: res2 } = makeRes();
    const localNext = vi.fn();
    await requireRole("admin", "dispatcher")(makeReq(bearer(dispatcherToken)), res2, localNext);
    expect(localNext).toHaveBeenCalledOnce();
  });
});

describe("optionalAuth", () => {
  it("continues without a role when no token is present", async () => {
    const { res } = makeRes();
    const req = makeReq();
    const localNext = vi.fn();
    await optionalAuth(req, res, localNext);
    expect(localNext).toHaveBeenCalledOnce();
    expect(req.responderRole).toBeUndefined();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("attaches the role for a valid token", async () => {
    const token = await signToken({ role: "dispatcher", type: "access" }, "1h");
    const req = makeReq(bearer(token));
    const localNext = vi.fn();
    await optionalAuth(req, makeRes().res, localNext);
    expect(localNext).toHaveBeenCalledOnce();
    expect(req.responderRole).toBe("dispatcher");
  });

  it("continues gracefully (no 401) on an invalid token — public readers must not break", async () => {
    const req = makeReq(bearer("garbage"));
    const { res } = makeRes();
    const localNext = vi.fn();
    await optionalAuth(req, res, localNext);
    expect(localNext).toHaveBeenCalledOnce();
    expect(req.responderRole).toBeUndefined();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("ignores refresh tokens", async () => {
    const token = await signToken({ role: "admin", type: "refresh" }, "1h");
    const req = makeReq(bearer(token));
    const localNext = vi.fn();
    await optionalAuth(req, makeRes().res, localNext);
    expect(localNext).toHaveBeenCalledOnce();
    expect(req.responderRole).toBeUndefined();
  });
});
