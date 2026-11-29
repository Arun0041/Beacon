import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { ipOf, rateLimit, resetRateLimits } from "../ratelimit.js";

function makeReq(ip = "127.0.0.1"): Request {
  return { socket: { remoteAddress: ip } } as unknown as Request;
}

function makeRes() {
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => {
      headers[k] = v;
    },
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return { res: res as unknown as import("express").Response, status: res.status, headers };
}

afterEach(() => {
  resetRateLimits();
  vi.restoreAllMocks();
});

describe("rateLimit", () => {
  it("lets requests up to the maximum through", () => {
    const limiter = rateLimit({ name: "t1", windowMs: 60_000, max: 3, keyBy: ipOf });
    for (let i = 0; i < 3; i++) {
      const { res, status } = makeRes();
      const next = vi.fn();
      limiter(makeReq(), res, next);
      expect(next).toHaveBeenCalledOnce();
      expect(status).not.toHaveBeenCalled();
    }
  });

  it("returns 429 with Retry-After once the maximum is exceeded", () => {
    const limiter = rateLimit({ name: "t2", windowMs: 60_000, max: 2, keyBy: ipOf });
    const next1 = vi.fn();
    limiter(makeReq(), makeRes().res, next1);
    limiter(makeReq(), makeRes().res, vi.fn());
    expect(next1).toHaveBeenCalledOnce();

    const { res, status, headers } = makeRes();
    const next3 = vi.fn();
    limiter(makeReq(), res, next3);
    expect(next3).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(429);
    expect(Number(headers["Retry-After"])).toBeGreaterThan(0);
  });

  it("keys independently per client IP", () => {
    const limiter = rateLimit({ name: "t3", windowMs: 60_000, max: 1, keyBy: ipOf });
    limiter(makeReq("10.0.0.1"), makeRes().res, vi.fn());
    const { res: res2, status } = makeRes();
    const next = vi.fn();
    limiter(makeReq("10.0.0.2"), res2, next);
    expect(status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it("keys independently per endpoint name", () => {
    const a = rateLimit({ name: "a", windowMs: 60_000, max: 1, keyBy: ipOf });
    const b = rateLimit({ name: "b", windowMs: 60_000, max: 1, keyBy: ipOf });
    a(makeReq(), makeRes().res, vi.fn());
    const { res, status } = makeRes();
    b(makeReq(), res, vi.fn());
    expect(status).not.toHaveBeenCalled();
  });

  it("lets the window expire (in-process semantics, no external clock needed)", () => {
    vi.useFakeTimers();
    try {
      const limiter = rateLimit({ name: "t4", windowMs: 1_000, max: 1, keyBy: ipOf });
      limiter(makeReq(), makeRes().res, vi.fn());
      const { res, status } = makeRes();
      limiter(makeReq(), res, vi.fn());
      expect(status).toHaveBeenCalledWith(429);
      vi.advanceTimersByTime(1_100);
      const { res: res2, status: status2 } = makeRes();
      limiter(makeReq(), res2, vi.fn());
      expect(status2).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
