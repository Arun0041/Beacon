import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { createIdentity, seedFromBase64, seedToBase64, signEvent } from "@beacon/crypto";
import type { EventEnvelope } from "@beacon/shared";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";
import { liveWss, LIVE_AUTH_TIMEOUT_MS } from "../ws.js";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[events.integration.test] BEACON_TEST_DATABASE_URL is not set — signed-event integration tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;

const PASSWORD = "test-password-123";
const run = Date.now();
const DEVICE = `ev-device-${run}`;

let base = "";
let server: Server | null = null;
let portalKey = "";
let commanderToken = "";
let regionToken = "";
let viewerToken = "";
let shelterToken = "";

const identity = createIdentity();

/** Per-author monotonic sequence shared by every event this suite signs,
 * mirroring a real device's counter (replay protection is per author). */
let suiteSeq = Date.now(); // per-run monotonic base: DB persists across suite runs

/** Build a correctly-signed event exactly as a citizen device would. */
function signedEvent(params: {
  type: EventEnvelope["type"];
  entityId: string;
  payload: unknown;
  seq?: number;
  prevEventId?: string | null;
  signAs?: typeof identity;
  claimDeviceId?: string;
  tamper?: boolean;
}): EventEnvelope {
  const signer = params.signAs ?? identity;
  const envelope: Record<string, unknown> = {
    v: 1,
    eventId: `ev-${run}-${Math.random().toString(36).slice(2, 10)}`,
    entityId: params.entityId,
    type: params.type,
    incidentId: null,
    author: {
      deviceId: params.claimDeviceId ?? signer.deviceId,
      signingPublicKey: seedToBase64(signer.signingPublicKey).slice(0, 43),
    },
    payload: params.payload,
    ts: run,
    seq: params.seq ?? suiteSeq++,
    prevEventId: params.prevEventId ?? null,
  };
  const sig = signEvent(envelope, signer.signingPrivateKey);
  return {
    ...(envelope as unknown as EventEnvelope),
    sig: params.tamper ? sig.slice(0, -4) + "AAAA" : sig,
  };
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
  return fetch(`${base}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

async function createUser(username: string, role: string, region = ""): Promise<string> {
  const hash = await bcrypt.hash(PASSWORD, 4);
  await pool.query(
    `INSERT INTO responder_users (username, password_hash, role, region)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (username) DO UPDATE SET password_hash=EXCLUDED.password_hash,
       role=EXCLUDED.role, region=EXCLUDED.region, disabled=false,
       failed_attempts=0, locked_until=NULL`,
    [username, hash, role, region],
  );
  const res = await post("/api/auth/login", { username, password: PASSWORD });
  const body = (await res.json()) as { accessToken: string };
  return body.accessToken;
}

describeDb("signed-event sync pipeline (v2)", () => {
  beforeAll(async () => {
    await runMigrations();
    const app = buildApp();
    app.use(errorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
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

    const keyRes = await get("/api/keys/server");
    portalKey = ((await keyRes.json()) as { signingPublicKey: string }).signingPublicKey;

    commanderToken = await createUser(`ev_cmd_${run}`, "incident_commander");
    regionToken = await createUser(`ev_reg_${run}`, "incident_commander", "region-A");
    viewerToken = await createUser(`ev_view_${run}`, "viewer");
    shelterToken = await createUser(`ev_shl_${run}`, "shelter_manager");
  }, 30_000);

  it("ingests a signed sos.created event, projects it, and returns a verifiable receipt", async () => {
    const event = signedEvent({
      type: "sos.created",
      entityId: `ev-sos-${run}`,
      payload: {
        kind: "emergency",
        lat: 31.2537,
        lng: 75.7033,
        severity: "critical",
        category: "trapped",
        tags: [],
        note: "signed pipeline test",
        iceSealed: [
          {
            keyId: "key01",
            ephemeralPublicKey: "E".repeat(24),
            nonce: "N".repeat(20),
            ciphertext: "C".repeat(64),
          },
        ],
      },
    });
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: DEVICE,
      events: [event],
      removed: [],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      applied: number;
      duplicates: number;
      rejected: Array<{ eventId: string; reason: string }>;
      receipts: Array<{ eventId: string; state: string; ts: number; sig: string }>;
    };
    expect(body.applied).toBe(1);
    expect(body.rejected).toHaveLength(0);

    // Receipt verifies against the portal key.
    expect(body.receipts).toHaveLength(1);
    const receipt = body.receipts[0];
    expect(receipt.eventId).toBe(event.eventId);
    expect(signEvent).toBeDefined();
    const { verifyEvent } = await import("@beacon/crypto");
    expect(
      verifyEvent(receipt as unknown as Record<string, unknown>, seedFromBase64(portalKey)),
    ).toBe(true);

    // Projection: verified record visible, sealed ICE never in the REST body.
    const rows = (await (await get("/api/sos")).json()) as Array<Record<string, unknown>>;
    const projected = rows.find((r) => r.id === `ev-sos-${run}`) as
      { verified: boolean; ice: unknown; category: string; eventId: string } | undefined;
    expect(projected).toBeDefined();
    expect(projected!.verified).toBe(true);
    expect(projected!.category).toBe("trapped");
    expect(projected!.eventId).toBe(event.eventId);
    expect(projected!.ice === null || projected!.ice === undefined).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('"ciphertext"');
  });

  it("rejects tampered signatures with a reason", async () => {
    const event = signedEvent({
      type: "hazard.created",
      entityId: `ev-haz-tamper-${run}`,
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
      tamper: true,
    });
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: DEVICE,
      events: [event],
      removed: [],
    });
    const body = (await res.json()) as { applied: number; rejected: Array<{ reason: string }> };
    expect(body.applied).toBe(0);
    expect(body.rejected[0].reason).toBe("bad signature");
  });

  it("rejects author identity mismatches", async () => {
    const event = signedEvent({
      type: "hazard.created",
      entityId: `ev-haz-mismatch-${run}`,
      payload: { kind: "flood", lat: 31.25, lng: 75.7, note: "" },
      claimDeviceId: "impostor-device",
    });
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: DEVICE,
      events: [event],
      removed: [],
    });
    const body = (await res.json()) as { rejected: Array<{ reason: string }> };
    expect(body.rejected[0].reason).toBe("author identity mismatch");
  });

  it("counts re-delivered events as duplicates (idempotent ingest)", async () => {
    const event = signedEvent({
      type: "hazard.created",
      entityId: `ev-haz-dup-${run}`,
      payload: { kind: "fire", lat: 31.25, lng: 75.7, note: "" },
    });
    const first = (await (
      await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [event], removed: [] })
    ).json()) as {
      applied: number;
    };
    expect(first.applied).toBe(1);
    const second = (await (
      await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [event], removed: [] })
    ).json()) as {
      applied: number;
      duplicates: number;
    };
    expect(second.applied).toBe(0);
    expect(second.duplicates).toBe(1);
  });

  it("rejects sequence replay for the same author", async () => {
    const eventA = signedEvent({
      type: "checkin.created",
      entityId: DEVICE,
      payload: { lat: 31.25, lng: 75.7, name: "replayer" },
      seq: 5000,
    });
    await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [eventA], removed: [] });
    const eventReplay = signedEvent({
      type: "checkin.created",
      entityId: DEVICE,
      payload: { lat: 31.26, lng: 75.71, name: "replayer" },
      seq: 5000,
    });
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: DEVICE,
      events: [eventReplay],
      removed: [],
    });
    const body = (await res.json()) as { rejected: Array<{ reason: string }> };
    expect(body.rejected[0].reason).toContain("sequence replay");
  });

  it("rejects device-signed status.changed (portal-only type)", async () => {
    const event = signedEvent({
      type: "status.changed",
      entityId: `ev-sos-${run}`,
      payload: { status: "resolved", byResponder: "attacker" },
    });
    const res = await post("/api/sync", {
      protocol: 2,
      deviceId: DEVICE,
      events: [event],
      removed: [],
    });
    const body = (await res.json()) as { rejected: Array<{ reason: string }> };
    expect(body.rejected[0].reason).toBe("server-only type signed by non-portal key");
  });

  it("applies amendment chains and rejects broken ones", async () => {
    const created = signedEvent({
      type: "sos.created",
      entityId: `ev-chain-${run}`,
      payload: {
        kind: "emergency",
        lat: 31.2537,
        lng: 75.7033,
        severity: "critical",
        tags: [],
        note: "v1",
      },
    });
    await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [created], removed: [] });

    const amended = signedEvent({
      type: "sos.amended",
      entityId: `ev-chain-${run}`,
      prevEventId: created.eventId,
      payload: { revision: 1, note: "v2 — leg pinned" },
    });
    const ok = (await (
      await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [amended], removed: [] })
    ).json()) as {
      applied: number;
    };
    expect(ok.applied).toBe(1);

    const broken = signedEvent({
      type: "sos.amended",
      entityId: `ev-chain-${run}`,
      prevEventId: "ev-nonexistent-anchor",
      payload: { revision: 2, note: "forged chain" },
    });
    const bad = (await (
      await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [broken], removed: [] })
    ).json()) as {
      rejected: Array<{ reason: string }>;
    };
    expect(bad.rejected[0].reason).toBe("broken amendment chain");

    // projection revision bumped exactly once
    const rows = (await (await get("/api/sos")).json()) as Array<{
      id: string;
      note: string;
      revision: number;
    }>;
    const proj = rows.find((r) => r.id === `ev-chain-${run}`);
    expect(proj?.note).toBe("v2 — leg pinned");
    expect(proj?.revision).toBe(1);
  });

  it("honours author-signed cancellations and rejects forged removals", async () => {
    const created = signedEvent({
      type: "sos.created",
      entityId: `ev-cancel-${run}`,
      payload: {
        kind: "emergency",
        lat: 31.2537,
        lng: 75.7033,
        severity: "high",
        tags: [],
        note: "",
      },
    });
    await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [created], removed: [] });

    const forgedRemoval = {
      eventId: `rm-${run}-forged`,
      entityId: `ev-cancel-${run}`,
      deviceId: identity.deviceId,
      sig: "AAAA" + "b".repeat(80),
    };
    const forgedRes = (await (
      await post("/api/sync", {
        protocol: 2,
        deviceId: DEVICE,
        events: [],
        removed: [forgedRemoval],
      })
    ).json()) as { rejected: Array<{ reason: string }>; removed: number };
    expect(forgedRes.removed).toBe(0);
    expect(forgedRes.rejected[0].reason).toBe("invalid removal signature");

    const { signEvent: sign } = await import("@beacon/crypto");
    const removal = {
      eventId: `rm-${run}-real`,
      entityId: `ev-cancel-${run}`,
      deviceId: identity.deviceId,
    };
    const realRemoval = {
      ...removal,
      sig: sign(removal as unknown as Record<string, unknown>, identity.signingPrivateKey),
    };
    const realRes = (await (
      await post("/api/sync", {
        protocol: 2,
        deviceId: DEVICE,
        events: [],
        removed: [realRemoval],
      })
    ).json()) as { removed: number };
    expect(realRes.removed).toBe(1);
  });

  it("serves incremental pulls with a monotonic cursor", async () => {
    const page1 = (await (await get("/api/events?since=0&limit=200")).json()) as {
      cursor: number;
      drained: boolean;
      events: EventEnvelope[];
    };
    expect(page1.events.length).toBeGreaterThan(0);

    // push one more event, then pull only the delta
    const extra = signedEvent({
      type: "hazard.created",
      entityId: `ev-haz-delta-${run}`,
      payload: { kind: "landslide", lat: 31.25, lng: 75.7, note: "" },
    });
    // push response must confirm the ingest
    const pushRes = (await (
      await post("/api/sync", { protocol: 2, deviceId: DEVICE, events: [extra], removed: [] })
    ).json()) as { applied?: number };
    expect(pushRes.applied).toBe(1);

    // A long-lived shared database accumulates rows beyond one page — walk
    // pages with the monotonic cursor until the delta arrives (or the feed
    // drains), proving the cursor never replays earlier rows.
    let cursor = page1.cursor;
    let drained = false;
    let deltaFound = false;
    const seen = new Set<string>(page1.events.map((e) => e.eventId));
    for (let i = 0; i < 100 && !drained && !deltaFound; i++) {
      const page = (await (await get(`/api/events?since=${cursor}&limit=200`)).json()) as {
        cursor: number;
        drained: boolean;
        events: EventEnvelope[];
      };
      for (const e of page.events) {
        if (e.entityId === `ev-haz-delta-${run}`) deltaFound = true;
        expect(seen.has(e.eventId), `replayed event ${e.eventId}`).toBe(false);
        seen.add(e.eventId);
      }
      cursor = page.cursor;
      drained = page.drained;
    }
    expect(deltaFound).toBe(true);
  });

  it("keeps medical data confidential: entity events carry only sealed envelopes", async () => {
    const res = await get(`/api/events/entity/ev-sos-${run}`);
    const body = (await res.json()) as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const created = body.events.find((e) => e.type === "sos.created");
    expect(created).toBeDefined();
    const sealed = created!.payload.iceSealed as Array<{ ciphertext: string }>;
    expect(Array.isArray(sealed)).toBe(true);
    expect(sealed.length).toBe(1);
    // ciphertext is opaque — no plaintext medical fields anywhere in the event
    expect(JSON.stringify(body)).not.toContain('"blood"');
    expect(JSON.stringify(body)).not.toContain('"allergies"');
  });

  it("enforces portal-authority for status events via the PATCH endpoint (evidence)", async () => {
    const res = await fetch(`${base}/api/sos/ev-chain-${run}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${commanderToken}` },
      body: JSON.stringify({ status: "acknowledged" }),
    });
    expect(res.status).toBe(200);
    // a portal-signed status.changed event now exists for the entity
    const events = (await (await get(`/api/events/entity/ev-chain-${run}`)).json()) as {
      events: Array<{ type: string; payload: { status?: string } }>;
    };
    const statusEvent = events.events.find((e) => e.type === "status.changed");
    expect(statusEvent?.payload.status).toBe("acknowledged");
    const { verifyEvent } = await import("@beacon/crypto");
    const raw = events.events.find((e) => e.type === "status.changed") as unknown as EventEnvelope;
    expect(verifyEvent(raw as unknown as Record<string, unknown>, seedFromBase64(portalKey))).toBe(
      true,
    );
  });

  it("gates endpoint capabilities by the permission matrix", async () => {
    // viewer cannot triage
    const triage = await fetch(`${base}/api/sos/ev-chain-${run}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ status: "assigned" }),
    });
    expect(triage.status).toBe(403);

    // shelter_manager can create shelters
    const shelter = await post(
      "/api/shelters",
      { name: `ev-shelter-${run}`, capacity: 10, lat: 31.25, lng: 75.7 },
      shelterToken,
    );
    expect(shelter.status).toBe(200);

    // Phase 2: incident.read is now read-only baseline for every responder role;
    // viewer still cannot WRITE incidents (POST requires incident.write).
    expect((await get("/api/incidents", viewerToken)).status).toBe(200);
    expect((await get("/api/incidents", commanderToken)).status).toBe(200);
    const viewerIncidentWrite = await post(
      "/api/incidents",
      { name: "x", type: "flood", severity: "low", boundary: { lat: 31, lng: 75, radiusM: 100 } },
      viewerToken,
    );
    expect(viewerIncidentWrite.status).toBe(403);
  });

  it("keeps incidents lifecycle-ordered, associated and region-isolated", async () => {
    const inc = (await (
      await post(
        "/api/incidents",
        {
          name: `ev-incident-${run}`,
          type: "flood",
          severity: "high",
          region: "region-B",
          boundary: { lat: 31.2537, lng: 75.7033, radiusM: 5000 },
          authority: "DDMA",
        },
        commanderToken,
      )
    ).json()) as { id: string; status: string };
    expect(inc.status).toBe("draft");

    // forward-only lifecycle
    const back = await fetch(`${base}/api/incidents/${inc.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${commanderToken}` },
      body: JSON.stringify({ status: "archived" }),
    });
    expect(back.status).toBe(409);

    const active = await fetch(`${base}/api/incidents/${inc.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${commanderToken}` },
      body: JSON.stringify({ status: "active" }),
    });
    expect(active.status).toBe(200);

    // region-isolated commander cannot touch region-B
    const crossRegion = await fetch(`${base}/api/incidents/${inc.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${regionToken}` },
      body: JSON.stringify({ status: "response" }),
    });
    expect(crossRegion.status).toBe(403);

    // associate an event with the incident
    const assoc = await post(
      `/api/incidents/${inc.id}/associate`,
      { eventIds: [`ev-sos-${run}`] },
      commanderToken,
    );
    expect(assoc.status).toBe(200);
    const rows = (await (
      await get("/api/sos?incident=" + inc.id, commanderToken)
    ).json()) as Array<{ id: string }>;
    expect(rows.some((r) => r.id === `ev-sos-${run}`)).toBe(true);
  });

  it("supports password change (self) and administrator-assisted recovery", async () => {
    const username = `ev_pw_${run}`;
    const token = await createUser(username, "viewer");
    const change = await post(
      "/api/auth/change-password",
      { currentPassword: PASSWORD, newPassword: "brand-new-password-9" },
      token,
    );
    expect(change.status).toBe(200);

    // old password no longer works
    const oldLogin = await post("/api/auth/login", { username, password: PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await post("/api/auth/login", { username, password: "brand-new-password-9" });
    expect(newLogin.status).toBe(200);

    // admin-assisted reset
    const adminToken = await createUser(`ev_adm_${run}`, "admin");
    const newLoginBody = (await newLogin.json()) as { accessToken: string; userId: string };
    const userId = newLoginBody.userId;
    const reset = await post(
      `/api/admin/users/${userId}/password`,
      { newPassword: "admin-reset-pass-77" },
      adminToken,
    );
    expect(reset.status).toBe(200);
    const resetLogin = await post("/api/auth/login", { username, password: "admin-reset-pass-77" });
    expect(resetLogin.status).toBe(200);

    // viewer cannot use admin endpoints
    const denied = await post(
      `/api/admin/users/${userId}/password`,
      { newPassword: "nope-1234567" },
      token,
    );
    expect(denied.status).toBe(403);
  });

  it("revokes refresh tokens on logout", async () => {
    const username = `ev_logout_${run}`;
    await createUser(username, "viewer");
    const login = await post("/api/auth/login", { username, password: PASSWORD });
    const cookie = login.headers.get("set-cookie") ?? "";
    const token = cookie.split("beacon_refresh=")[1].split(";")[0];

    await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: `beacon_refresh=${token}` },
    });
    const refresh = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { cookie: `beacon_refresh=${token}` },
    });
    expect(refresh.status).toBe(401);
    expect(((await refresh.json()) as { error: string }).error).toBe("token revoked");
  });

  it("writes audit entries for auth and triage actions", async () => {
    const adminToken = await createUser(`ev_aud_${run}`, "admin");
    const res = await get("/api/admin/audit?limit=200", adminToken);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: Array<{ action: string }> };
    const actions = new Set(body.entries.map((e) => e.action));
    expect(actions.has("auth.login")).toBe(true);
    expect(actions.has("sos.status")).toBe(true);
  });

  it(
    "closes unauthenticated /ws/live sockets (regression)",
    { timeout: LIVE_AUTH_TIMEOUT_MS + 6000 },
    async () => {
      const { WebSocket } = await import("ws");
      const ws = new WebSocket(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}/ws/live`);
      const code = await new Promise<number>((resolve) => {
        ws.on("close", (c) => resolve(c));
      });
      expect(code).toBe(4001);
      void LIVE_AUTH_TIMEOUT_MS;
    },
  );

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await pool.end();
  });
});
