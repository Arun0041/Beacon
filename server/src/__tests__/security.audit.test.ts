import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { createIdentity, deviceIdFromKey, seedToBase64, signRecord } from "@beacon/crypto";
import { redact } from "../logger.js";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[security.audit.test] BEACON_TEST_DATABASE_URL not set — security audit tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;

const PASSWORD = "test-password-123";
const run = Date.now();

let base = "";
let server: Server | null = null;

const attacker = createIdentity();
const citizen = createIdentity();

async function login(username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

function post(
  path: string,
  body: unknown,
  token?: string,
  headers?: Record<string, string>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

function get(path: string, token?: string, headers?: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
  });
}

/** Device-signed body per the family/hazard signature protocol. */
function signedBody(
  payload: Record<string, unknown>,
  identity: ReturnType<typeof createIdentity>,
  extra: object = {},
) {
  const merged = { ...payload, ...extra };
  return { ...merged, sig: signRecord(merged, identity.signingPrivateKey) };
}

function devHeaders(identity: ReturnType<typeof createIdentity>): Record<string, string> {
  return { "x-beacon-key": seedToBase64(identity.signingPublicKey) };
}

describeDb("security audit (boundaries fixed in Phase 5)", () => {
  beforeAll(async () => {
    await runMigrations();
    const app = buildApp();
    app.use(errorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await pool.query(
      `INSERT INTO responder_users (username, password_hash, role) VALUES ($1,$2,'incident_commander')
       ON CONFLICT (username) DO UPDATE SET disabled=false, failed_attempts=0, locked_until=NULL`,
      [`sec_cmd_${run}`, await bcrypt.hash(PASSWORD, 4)],
    );
  }, 30_000);

  it("redacts sensitive keys from log context (no tokens/passwords/ICE in logs)", () => {
    const out = redact({
      authorization: "Bearer abc.def.ghi",
      password: "hunter2",
      refreshToken: "should-not-appear-verbatim",
      nested: { token: "x", ICE: { blood: "O-" }, note: "safe text" },
      list: [{ cookie: "sid=1" }],
    }) as Record<string, unknown>;
    expect(out.authorization).toBe("[redacted]");
    expect(out.password).toBe("[redacted]");
    expect(out.refreshToken).toBe("[redacted]");
    const nested = out.nested as Record<string, unknown>;
    expect(nested.token).toBe("[redacted]");
    expect(nested.ICE).toBe("[redacted]");
    expect(nested.note).toBe("safe text");
    expect((out.list as Array<Record<string, unknown>>)[0].cookie).toBe("[redacted]");
  });

  it("rejects tampered event signatures (sync v2 pipeline)", async () => {
    const identity = createIdentity();
    const envelope = {
      v: 1,
      eventId: `sec-tamper-${run}`,
      entityId: `sec-entity-${run}`,
      type: "hazard.created" as const,
      incidentId: null,
      author: {
        deviceId: identity.deviceId,
        signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
      },
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "tamper test" },
      ts: run,
      seq: run,
      prevEventId: null,
    };
    const sig = signRecord(envelope, identity.signingPrivateKey);
    const tampered = { ...envelope, payload: { ...envelope.payload, note: "REWRITTEN" }, sig };
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: "sec-dev",
      events: [tampered],
      removed: [],
    });
    const body = (await res.json()) as { rejected: Array<{ eventId: string }> };
    expect(body.rejected.some((r) => r.eventId === `sec-tamper-${run}`)).toBe(true);
  });

  it("binds events to the signing key: forged author deviceId is rejected", async () => {
    // attacker signs with their own key but claims the citizen's deviceId
    const forged = {
      v: 1,
      eventId: `sec-forged-${run}`,
      entityId: `sec-entity-f-${run}`,
      type: "hazard.created" as const,
      incidentId: null,
      author: {
        deviceId: citizen.deviceId, // claimed identity ≠ signing key
        signingPublicKey: seedToBase64(attacker.signingPublicKey).slice(0, 43),
      },
      payload: { kind: "fire", lat: 31.25, lng: 75.7, note: "forged author" },
      ts: run,
      seq: run + 1,
      prevEventId: null,
      sig: signRecord(
        {
          v: 1,
          eventId: `sec-forged-${run}`,
          entityId: `sec-entity-f-${run}`,
          type: "hazard.created",
          incidentId: null,
          author: {
            deviceId: citizen.deviceId,
            signingPublicKey: seedToBase64(attacker.signingPublicKey).slice(0, 43),
          },
          payload: { kind: "fire", lat: 31.25, lng: 75.7, note: "forged author" },
          ts: run,
          seq: run + 1,
          prevEventId: null,
        },
        attacker.signingPrivateKey,
      ),
    };
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: "sec-dev",
      events: [forged],
      removed: [],
    });
    const body = (await res.json()) as { rejected: Array<{ eventId: string; reason: string }> };
    const rej = body.rejected.find((r) => r.eventId === `sec-forged-${run}`);
    expect(rej).toBeDefined();
    // identity binding: author deviceId must be the fingerprint of the signing key
    expect(rej!.reason).toMatch(/identity|key|author/i);
  });

  it("refuses replayed events (idempotent by eventId, no double-apply)", async () => {
    const identity = createIdentity();
    const env = {
      v: 1,
      eventId: `sec-replay-${run}`,
      entityId: `sec-entity-r-${run}`,
      type: "hazard.created" as const,
      incidentId: null,
      author: {
        deviceId: identity.deviceId,
        signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
      },
      payload: { kind: "landslide", lat: 31.25, lng: 75.7, note: "replay" },
      ts: run,
      seq: run + 2,
      prevEventId: null,
      sig: signRecord(
        {
          v: 1,
          eventId: `sec-replay-${run}`,
          entityId: `sec-entity-r-${run}`,
          type: "hazard.created",
          incidentId: null,
          author: {
            deviceId: identity.deviceId,
            signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
          },
          payload: { kind: "landslide", lat: 31.25, lng: 75.7, note: "replay" },
          ts: run,
          seq: run + 2,
          prevEventId: null,
        },
        identity.signingPrivateKey,
      ),
    };
    const push = { protocol: 2, deviceId: "sec-dev", events: [env], removed: [] };
    const r1 = (await (await post("/api/sync", push)).json()) as {
      applied: number;
      rejected?: Array<{ eventId: string; reason: string }>;
    };
    expect(r1.applied).toBe(1);
    const r2 = (await (await post("/api/sync", push)).json()) as {
      applied: number;
      duplicates: number;
    };
    expect(r2.applied).toBe(0);
    expect(r2.duplicates).toBeGreaterThanOrEqual(1);
  });

  it("rejects oversized request bodies (2mb parser limit)", async () => {
    const big = "x".repeat(3 * 1024 * 1024);
    const res = await fetch(`${base}/api/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        protocol: 2,
        deviceId: "sec-dev",
        events: [{ note: big }],
        removed: [],
      }),
    });
    expect(res.status).toBe(413);
  });

  it("enforces cross-origin protection on cookie-bearing endpoints", async () => {
    const res = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("cross-origin request refused");
  });

  it("rejects invalid bearer tokens (401, not 500)", async () => {
    const res = await get("/api/stats", "not-a-real-token");
    expect(res.status).toBe(401);
  });

  it("family endpoints: no anonymous reads, no spoofed device writes (BOLA regressions)", async () => {
    const creator = createIdentity();
    const creatorId = deviceIdFromKey(creator.signingPublicKey);
    const grp = (await (
      await post(
        "/api/family/groups",
        signedBody(
          {
            name: `sec-family-${run}`,
            creatorDeviceId: creatorId,
            creatorName: "Creator",
            creatorEncryptionPublicKey: seedToBase64(creator.encryptionPublicKey).slice(0, 43),
          },
          creator,
        ),
        undefined,
        devHeaders(creator),
      )
    ).json()) as { groupId: string };
    expect(grp.groupId).toBeDefined();

    // anonymous status read → 401 (family locations are member-private)
    const anon = await get(`/api/family/groups/${grp.groupId}/status`);
    expect(anon.status).toBe(401);

    // member-of-another-group signature → 403 (verified device, not a member)
    const strangerSig = signRecord({ groupId: grp.groupId }, citizen.signingPrivateKey);
    const stranger = await get(`/api/family/groups/${grp.groupId}/status`, undefined, {
      ...devHeaders(citizen),
      "x-beacon-sig": strangerSig,
    });
    expect(stranger.status).toBe(403);

    // location write claiming another member's deviceId → 403
    const forge = await post(
      `/api/family/groups/${grp.groupId}/location-share`,
      signedBody(
        { deviceId: creatorId, share: true, lat: 12.34, lng: 56.78, groupId: grp.groupId },
        citizen,
      ),
      undefined,
      devHeaders(citizen),
    );
    expect(forge.status).toBe(403);
  });

  it("hazard writes require a device signature matching the claimed author", async () => {
    const noSig = await post("/api/hazards2", {
      hazardId: `sec-haz-${run}`,
      kind: "flooded_road",
      geometry: { shape: "point", lat: 31.25, lng: 75.7, radiusM: 10 },
      severity: "medium",
      observedAt: Date.now(),
      note: "unsigned",
      authorDeviceId: deviceIdFromKey(attacker.signingPublicKey),
    });
    expect(noSig.status).toBe(401);
  });

  it("throttles portal sync floods (429 after the per-minute budget)", async () => {
    let saw429 = false;
    for (let i = 0; i < 65; i++) {
      const res = await post("/api/portal/sync", {
        protocol: 1,
        portalId: `sec-portal-${run}`,
        authSig: "A".repeat(86),
        authTs: Date.now(),
        events: [],
        cursor: 0,
      });
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });

  it("keeps SQL injection inert (parameterized queries)", async () => {
    const res = await get(
      "/api/sos?incident=" + encodeURIComponent("x'; DROP TABLE sos_reports;--"),
    );
    expect(res.status).toBe(200);
    // table still exists
    const check = await pool.query(`SELECT COUNT(*)::int AS n FROM sos_reports`);
    expect(check.rows[0].n).toBeGreaterThanOrEqual(0);
  });

  it("stores attack payloads as inert data (no server-side execution)", async () => {
    const identity = createIdentity();
    const script = "<script>alert(1)</script><img src=x onerror=alert(2)>";
    const env = {
      v: 1,
      eventId: `sec-xss-${run}`,
      entityId: `sec-entity-x-${run}`,
      type: "hazard.created" as const,
      incidentId: null,
      author: {
        deviceId: identity.deviceId,
        signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
      },
      payload: { kind: "other", lat: 31.25, lng: 75.7, note: script },
      ts: run,
      seq: run + 3,
      prevEventId: null,
      sig: signRecord(
        {
          v: 1,
          eventId: `sec-xss-${run}`,
          entityId: `sec-entity-x-${run}`,
          type: "hazard.created",
          incidentId: null,
          author: {
            deviceId: identity.deviceId,
            signingPublicKey: seedToBase64(identity.signingPublicKey).slice(0, 43),
          },
          payload: { kind: "other", lat: 31.25, lng: 75.7, note: script },
          ts: run,
          seq: run + 3,
          prevEventId: null,
        },
        identity.signingPrivateKey,
      ),
    };
    const push = (await (
      await post("/api/sync", { protocol: 2, deviceId: "sec-dev", events: [env], removed: [] })
    ).json()) as {
      applied?: number;
      rejected?: Array<{ eventId: string; reason: string }>;
    };
    expect(push.applied).toBe(1);
    // v2-synced hazards land in the hazard_reports table (served by /api/hazards)
    const rows = (await (await get("/api/hazards")).json()) as Array<{ note: string | null }>;
    const mine = rows.find((r) => r.note === script);
    expect(mine).toBeDefined(); // stored verbatim as DATA; rendering escapes it (client esc())
  });

  it("public endpoints expose no private coordinates or medical fields", async () => {
    const pub = (await (await get("/api/public")).json()) as Record<string, unknown>;
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain('"ice"');
    // no exact private SOS coordinates in the public aggregate
    const sosRows = await pool
      .query(
        `SELECT ST_X(location::geometry) AS lng, ST_Y(location::geometry) AS lat FROM sos_reports LIMIT 5`,
      )
      .catch(() => ({ rows: [] as Array<{ lat: number; lng: number }> }));
    for (const row of sosRows.rows) {
      const latStr = String(row.lat);
      const lngStr = String(row.lng);
      if (latStr.length >= 6 && lngStr.length >= 6) {
        // a pair like this appearing together in the public payload would leak a private position
        const both = serialized.includes(latStr) && serialized.includes(lngStr);
        expect(both).toBe(false);
      }
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await pool.end();
  });
});
