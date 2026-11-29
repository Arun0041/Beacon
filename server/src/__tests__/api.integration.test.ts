import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import bcrypt from "bcryptjs";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";
import { bus } from "../events.js";
import { liveWss, LIVE_AUTH_TIMEOUT_MS } from "../ws.js";

/* The pool must point at the disposable test database before db.js loads. */
vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
  // This suite exercises the production login throttle policy (429 after 10/min).
  process.env.BEACON_LOGIN_MAX = "10";
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[api.integration.test] BEACON_TEST_DATABASE_URL is not set — API integration tests SKIPPED (visible, not silent). " +
      "Start Postgres and set it, or run CI which provides a service container.",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;

const PASSWORD = "test-password-123";
const USERS: Array<{ username: string; role: string }> = [
  { username: "ia_admin", role: "admin" },
  { username: "ia_dispatcher", role: "dispatcher" },
  { username: "ia_viewer", role: "viewer" },
  { username: "ia_medical", role: "medical_responder" },
];

const run = Date.now();
const DEVICE = `it-device-${run}`;

let base = "";
let server: Server | null = null;
let dispatcherToken = "";
let viewerToken = "";
let medicalToken = "";

async function login(username: string, password = PASSWORD): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accessToken: string };
  return body.accessToken;
}

function get(path: string, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

function post(path: string, body: unknown, token?: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    ...init,
  });
}

function patch(path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const validSos = (id: string, ice: unknown = null) => ({
  id,
  kind: "emergency",
  lat: 31.2537,
  lng: 75.7033,
  severity: "critical",
  tags: [],
  note: "integration test",
  origin: DEVICE,
  status: "open",
  ts: run,
  ice,
});

describeDb("API integration (auth, validation, data minimization)", () => {
  beforeAll(async () => {
    await runMigrations();

    const hash = await bcrypt.hash(PASSWORD, 4);
    for (const user of USERS) {
      await pool.query(
        `INSERT INTO responder_users (username, password_hash, role)
         VALUES ($1,$2,$3)
         ON CONFLICT (username) DO UPDATE SET
           password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
           disabled = false, failed_attempts = 0, locked_until = NULL`,
        [user.username, hash, user.role],
      );
    }

    // The same composition the portal serves — middleware, routers, 404, errors.
    const app = buildApp();
    app.use(errorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    // route /ws/live upgrades to the same WebSocketServer the real portal uses
    server!.on("upgrade", (req, socket, head) => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (pathname === "/ws/live") {
        liveWss.handleUpgrade(req, socket, head, (ws) => liveWss.emit("connection", ws, req));
      } else {
        socket.destroy();
      }
    });
    const addr = server!.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;

    dispatcherToken = await login("ia_dispatcher");
    viewerToken = await login("ia_viewer");
    medicalToken = await login("ia_medical");
  }, 20_000);

  it("keeps /health public", async () => {
    const res = await get("/api/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("reports readiness based on the database", async () => {
    const res = await get("/api/ready");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("stamps every response with an X-Request-Id (honouring inbound values)", async () => {
    const res = await fetch(`${base}/api/health`, { headers: { "X-Request-Id": "it-req-42" } });
    expect(res.headers.get("x-request-id")).toBe("it-req-42");
    const bare = await fetch(`${base}/api/health`);
    expect(bare.headers.get("x-request-id")).toMatch(/[\w.-]{8,64}/);
  });

  it("answers JSON 404 for unknown API routes", async () => {
    const res = await get("/api/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("not found");
  });

  it("rotates the refresh cookie and rechecks account state on refresh", async () => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ia_viewer", password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("beacon_refresh");

    // First refresh: accepted, and a rotated cookie is issued.
    const refresh = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { cookie: "beacon_refresh=" + cookie.split("beacon_refresh=")[1].split(";")[0] },
    });
    expect(refresh.status).toBe(200);
    expect((refresh.headers.get("set-cookie") ?? "").length).toBeGreaterThan(0);
    expect(((await refresh.json()) as { role: string }).role).toBe("viewer");
  });

  it("refuses refresh for a disabled responder account", async () => {
    // Mint a refresh cookie for a temp user, then disable them.
    const username = `ia_disabled_${run}`;
    const hash = await bcrypt.hash(PASSWORD, 4);
    await pool.query(
      `INSERT INTO responder_users (username, password_hash, role) VALUES ($1,$2,'viewer')`,
      [username, hash],
    );
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const token = (login.headers.get("set-cookie") ?? "").split("beacon_refresh=")[1].split(";")[0];
    await pool.query(`UPDATE responder_users SET disabled=true WHERE username=$1`, [username]);

    const refresh = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { cookie: `beacon_refresh=${token}` },
    });
    expect(refresh.status).toBe(403);
    expect(((await refresh.json()) as { error: string }).error).toBe("account disabled");
  });

  it("accepts a valid mule sync without authentication", async () => {
    const res = await post("/api/sync", {
      deviceId: DEVICE,
      sos: [
        validSos(`it-sos-a-${run}`, {
          blood: "O-",
          allergies: "",
          conditions: "",
          contact: "Mom",
          phone: "15550001",
        }),
      ],
      hazards: [
        {
          id: `it-haz-${run}`,
          kind: "flood",
          lat: 31.25,
          lng: 75.7,
          note: "knee deep",
          origin: DEVICE,
          ts: run,
        },
      ],
      checkins: [{ deviceId: DEVICE, name: "tester", lat: 31.25, lng: 75.7, ts: run }],
      removed: [],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; applied: number; skipped: number };
    expect(body.ok).toBe(true);
    // applied counts SOS + hazard ingest; check-in upserts are not counted
    expect(body.applied).toBe(2);
    expect(body.skipped).toBe(0);
  });

  it("hides ICE medical data from anonymous readers and non-ice.open roles, shows it to medical responders", async () => {
    const anon = await get("/api/sos");
    expect(anon.status).toBe(200);
    const anonRows = (await anon.json()) as Array<{ id: string; ice: unknown }>;
    const anonRow = anonRows.find((r) => r.id === `it-sos-a-${run}`);
    expect(anonRow).toBeDefined();
    expect(anonRow?.ice).toBeNull();

    // dispatcher holds READ_ONLY + triage but NOT ice.open — sealed medical
    // payloads must stay hidden (permission matrix, not just "any responder")
    const dispatcherView = await get("/api/sos", dispatcherToken);
    const dispatcherRows = (await dispatcherView.json()) as Array<{ id: string; ice: unknown }>;
    expect(dispatcherRows.find((r) => r.id === `it-sos-a-${run}`)?.ice).toBeNull();

    const authed = await get("/api/sos", medicalToken);
    const authedRows = (await authed.json()) as Array<{
      id: string;
      ice: { blood?: string } | null;
    }>;
    const authedRow = authedRows.find((r) => r.id === `it-sos-a-${run}`);
    expect(authedRow?.ice?.blood).toBe("O-");
  });

  it("skips untrusted sync items instead of failing the whole sync", async () => {
    const res = await post("/api/sync", {
      deviceId: DEVICE,
      sos: [
        validSos(`it-sos-good-${run}`),
        { ...validSos(`it-sos-strlat-${run}`), lat: "31.2537" }, // numeric string: the old isFinite hole
        { ...validSos(`it-sos-oob-${run}`), lat: 999 }, // out of range
      ],
      hazards: [{ id: `it-haz-bad-${run}`, kind: "landslide", lat: 31.25, lng: 75.7, ts: run }],
      checkins: [],
      removed: [],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { applied: number; skipped: number };
    expect(body.applied).toBe(1);
    expect(body.skipped).toBe(3);

    const rows = (await (await get("/api/sos")).json()) as Array<{ id: string }>;
    const ids = new Set(rows.map((r) => r.id));
    expect(ids.has(`it-sos-good-${run}`)).toBe(true);
    expect(ids.has(`it-sos-strlat-${run}`)).toBe(false);
    expect(ids.has(`it-sos-oob-${run}`)).toBe(false);
  });

  it("rejects a malformed envelope with 400", async () => {
    const res = await post("/api/sync", { sos: "not-an-array" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid sync payload");
  });

  it("answers 400 with a clear message for malformed JSON bodies", async () => {
    const res = await fetch(`${base}/api/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{definitely-not-json",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("malformed JSON body");
  });

  it("cancels removed SOS reports via the mule path", async () => {
    const id = `it-sos-del-${run}`;
    await post("/api/sync", { deviceId: DEVICE, sos: [validSos(id)], removed: [] });
    const res = await post("/api/sync", { deviceId: DEVICE, sos: [], removed: [id] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { removed: number }).removed).toBeGreaterThanOrEqual(1);
    const rows = (await (await get("/api/sos")).json()) as Array<{ id: string }>;
    expect(rows.some((r) => r.id === id)).toBe(false);
  });

  describe("PATCH /api/sos/:id/status", () => {
    let sosId = "";

    beforeAll(async () => {
      sosId = `it-sos-triage-${run}`;
      const res = await post("/api/sync", {
        deviceId: DEVICE,
        sos: [validSos(sosId)],
        removed: [],
      });
      expect(res.status).toBe(200);
    });

    it("rejects anonymous callers with 401", async () => {
      const res = await patch(`/api/sos/${sosId}/status`, { status: "acknowledged" });
      expect(res.status).toBe(401);
    });

    it("rejects viewers with 403", async () => {
      const res = await patch(`/api/sos/${sosId}/status`, { status: "acknowledged" }, viewerToken);
      expect(res.status).toBe(403);
    });

    it("allows dispatchers and updates triage status", async () => {
      const res = await patch(
        `/api/sos/${sosId}/status`,
        { status: "acknowledged" },
        dispatcherToken,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: string }).status).toBe("acknowledged");
    });

    it("validates the status value", async () => {
      const res = await patch(`/api/sos/${sosId}/status`, { status: "closed" }, dispatcherToken);
      expect(res.status).toBe(400);
    });

    it("404s for unknown ids", async () => {
      const res = await patch(
        "/api/sos/does-not-exist/status",
        { status: "rescued" },
        dispatcherToken,
      );
      expect(res.status).toBe(404);
    });
  });

  describe("responder-only reads", () => {
    it("GET /api/stats is 401 anonymous and 200 for a viewer", async () => {
      expect((await get("/api/stats")).status).toBe(401);
      const res = await get("/api/stats", viewerToken);
      expect(res.status).toBe(200);
      const stats = (await res.json()) as { open: number; hazards: number };
      expect(typeof stats.open).toBe("number");
    });

    it("GET /api/cluster is 401 anonymous and 200 for a viewer", async () => {
      expect((await get("/api/cluster?eps=150&minPts=3")).status).toBe(401);
      const res = await get("/api/cluster?eps=150&minPts=3", viewerToken);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { eps: number }).eps).toBe(150);
    });
  });

  describe("shelter registry", () => {
    it("rejects anonymous and viewer writes", async () => {
      expect(
        (await post("/api/shelters", { name: "x", capacity: 1, lat: 31.2, lng: 75.7 })).status,
      ).toBe(401);
      expect(
        (await post("/api/shelters", { name: "x", capacity: 1, lat: 31.2, lng: 75.7 }, viewerToken))
          .status,
      ).toBe(403);
    });

    it("rejects invalid payloads from dispatchers", async () => {
      const res = await post(
        "/api/shelters",
        { capacity: -5, lat: 31.2, lng: 75.7 },
        dispatcherToken,
      );
      expect(res.status).toBe(400);
    });

    it("lets dispatchers create shelters, publicly readable afterwards", async () => {
      const res = await post(
        "/api/shelters",
        { name: "Integration shelter", capacity: 42, lat: 31.25, lng: 75.7, contact: "555" },
        dispatcherToken,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);

      const rows = (await (await get("/api/shelters")).json()) as Array<{
        id: string;
        name: string;
        capacity: number;
      }>;
      const created = rows.find((s) => s.name === "Integration shelter");
      expect(created?.capacity).toBe(42);
    });
  });

  describe("/ws/live auth handshake", () => {
    function waitMessage(
      ws: WebSocket,
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 8000,
    ) {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timeout waiting for ws message")),
          timeoutMs,
        );
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (predicate(msg)) {
            clearTimeout(timer);
            resolve(msg);
          }
        });
        ws.on("close", (code) => {
          clearTimeout(timer);
          reject(new Error(`socket closed early (code ${code})`));
        });
      });
    }

    function waitClose(ws: WebSocket, timeoutMs: number) {
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no close within timeout")), timeoutMs);
        ws.on("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    }

    const wsUrl = () => `ws://127.0.0.1:${(server!.address() as AddressInfo).port}/ws/live`;

    it(
      "closes sockets that never authenticate",
      { timeout: LIVE_AUTH_TIMEOUT_MS + 6000 },
      async () => {
        const ws = new WebSocket(wsUrl());
        const code = await waitClose(ws, LIVE_AUTH_TIMEOUT_MS + 4000);
        expect(code).toBe(4001);
      },
    );

    it("closes with 4001 on an invalid token", async () => {
      const ws = new WebSocket(wsUrl());
      ws.on("open", () => ws.send(JSON.stringify({ t: "auth", token: "garbage" })));
      const code = await waitClose(ws, LIVE_AUTH_TIMEOUT_MS + 2000);
      expect(code).toBe(4001);
    });

    it("accepts a valid responder token and pushes live events", async () => {
      const ws = new WebSocket(wsUrl());
      ws.on("open", () => ws.send(JSON.stringify({ t: "auth", token: dispatcherToken })));
      const ready = await waitMessage(ws, (m) => m.t === "ready");
      expect(ready.t).toBe("ready");

      bus.emit("event", { type: "checkin", name: "ws-integration" });
      const evt = await waitMessage(ws, (m) => m.type === "checkin" && m.name === "ws-integration");
      expect(evt.type).toBe("checkin");
      ws.close();
    });
  });

  it("throttles credential brute-force with 429", async () => {
    // Bucket is shared with earlier logins in this run, so loop until 429.
    let saw429 = false;
    let saw401 = false;
    for (let i = 0; i < 20 && !saw429; i++) {
      const res = await post("/api/auth/login", {
        username: "no-such-user-xyz",
        password: "wrong-password-123",
      });
      if (res.status === 429) saw429 = true;
      if (res.status === 401) saw401 = true;
    }
    expect(saw401).toBe(true);
    expect(saw429).toBe(true);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await pool.end();
  });
});
