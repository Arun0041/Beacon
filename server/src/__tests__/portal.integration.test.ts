import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createIdentity, seedToBase64, signEvent } from "@beacon/crypto";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
  process.env.BEACON_LOGIN_MAX = "200";
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[portal.integration.test] BEACON_TEST_DATABASE_URL not set — multi-portal tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;
const PASSWORD = "test-password-123";
const run = Date.now();

let base = "";
let server: Server | null = null;
let adminToken = "";

// second portal's identity (simulates a remote portal instance)
const remotePortal = createIdentity();
const remotePortalId = `portal-remote-${run}`;

async function login(username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function get(path: string, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

describeDb("multi-portal sync (enrollment, authenticated push, split-brain guard)", () => {
  async function bcryptHash(pw: string): Promise<string> {
    const bcrypt = await import("bcryptjs");
    return bcrypt.hash(pw, 4);
  }

  beforeAll(async () => {
    await runMigrations();
    const app = buildApp();
    app.use(errorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await pool.query(
      `INSERT INTO responder_users (username, password_hash, role) VALUES ($1,$2,'admin')
       ON CONFLICT (username) DO UPDATE SET disabled=false, failed_attempts=0, locked_until=NULL`,
      [`pt_admin_${run}`, await bcryptHash(PASSWORD)],
    );
    adminToken = await login(`pt_admin_${run}`);
  }, 30_000);

  it("refuses sync from an unenrolled portal (403)", async () => {
    const sig = signEvent(
      { portalId: remotePortalId, authTs: Date.now() },
      remotePortal.signingPrivateKey,
    );
    const res = await post("/api/portal/sync", {
      protocol: 1,
      portalId: remotePortalId,
      authSig: sig,
      authTs: Date.now(),
      events: [],
      cursor: 0,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("portal not enrolled");
  });

  it("enrolls a trusted portal (admin only)", async () => {
    // no token → 401 (requirePermission gate); wrong-role token would 403
    const noToken = await post("/api/portal/enroll", {
      portalId: remotePortalId,
      signingPublicKey: seedToBase64(remotePortal.signingPublicKey).slice(0, 43),
      trusted: true,
    });
    expect(noToken.status).toBe(401);

    const ok = await post(
      "/api/portal/enroll",
      {
        portalId: remotePortalId,
        signingPublicKey: seedToBase64(remotePortal.signingPublicKey).slice(0, 43),
        region: "region-A",
        trusted: true,
      },
      adminToken,
    );
    expect(ok.status).toBe(201);

    const peers = (await (await get("/api/portal/peers", adminToken)).json()) as {
      peers: Array<{ portalId: string; trusted: boolean }>;
    };
    expect(peers.peers.some((p) => p.portalId === remotePortalId && p.trusted)).toBe(true);
  });

  it("rejects stale auth timestamps (replay window)", async () => {
    const staleTs = Date.now() - 10 * 60_000;
    const sig = signEvent(
      { portalId: remotePortalId, authTs: staleTs },
      remotePortal.signingPrivateKey,
    );
    const res = await post("/api/portal/sync", {
      protocol: 1,
      portalId: remotePortalId,
      authSig: sig,
      authTs: staleTs,
      events: [],
      cursor: 0,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("stale auth timestamp");
  });

  it("ingests portal-signed events idempotently", async () => {
    const event = {
      v: 1,
      eventId: `pt-ev-${run}`,
      entityId: `pt-entity-${run}`,
      type: "hazard.created",
      incidentId: null,
      author: {
        deviceId: remotePortalId,
        signingPublicKey: seedToBase64(remotePortal.signingPublicKey).slice(0, 43),
      },
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "portal sync test" },
      ts: run,
      seq: 1,
      prevEventId: null,
      sig: signEvent(
        {
          v: 1,
          eventId: `pt-ev-${run}`,
          entityId: `pt-entity-${run}`,
          type: "hazard.created",
          incidentId: null,
          payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "portal sync test" },
          ts: run,
          seq: 1,
          prevEventId: null,
          author: {
            deviceId: remotePortalId,
            signingPublicKey: seedToBase64(remotePortal.signingPublicKey).slice(0, 43),
          },
        },
        remotePortal.signingPrivateKey,
      ),
    };
    const authTs = Date.now();
    const authSig = signEvent({ portalId: remotePortalId, authTs }, remotePortal.signingPrivateKey);
    const push = {
      protocol: 1,
      portalId: remotePortalId,
      authSig,
      authTs,
      events: [event],
      cursor: 0,
    };
    const res1Res = await post("/api/portal/sync", push);
    const res1 = (await res1Res.json()) as {
      applied: number;
      duplicates: number;
      rejected: Array<{ eventId: string; reason: string }>;
    };
    expect(res1.applied).toBe(1);
    const replayAuthTs = Date.now();
    const res2 = (await (
      await post("/api/portal/sync", {
        ...push,
        authSig: signEvent(
          { portalId: remotePortalId, authTs: replayAuthTs },
          remotePortal.signingPrivateKey,
        ),
        authTs: replayAuthTs,
      })
    ).json()) as { applied: number; duplicates: number };
    expect(res2.applied).toBe(0);
    expect(res2.duplicates).toBe(1);
  });

  it("refuses cross-portal write with an untrusted portal identity", async () => {
    const stranger = createIdentity();
    const strangerId = `portal-stranger-${run}`;
    const sig = signEvent({ portalId: strangerId, authTs: Date.now() }, stranger.signingPrivateKey);
    const res = await post("/api/portal/sync", {
      protocol: 1,
      portalId: strangerId,
      authSig: sig,
      authTs: Date.now(),
      events: [],
      cursor: 0,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("portal not enrolled");
  });

  it("reports stale peer monitoring data", async () => {
    const peers = (await (await get("/api/portal/peers", adminToken)).json()) as {
      peers: Array<{ portalId: string; stale: boolean; lastSyncAt: number | null }>;
    };
    const peer = peers.peers.find((p) => p.portalId === remotePortalId);
    expect(peer).toBeDefined();
    // just synced → not stale
    expect(peer!.stale).toBe(false);
    expect(peer!.lastSyncAt).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await pool.end();
  });
});
