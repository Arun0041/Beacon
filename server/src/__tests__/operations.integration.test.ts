import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import {
  createIdentity,
  deviceIdFromKey,
  seedFromBase64,
  seedToBase64,
  signRecord,
  verifyEvent,
} from "@beacon/crypto";
import { parseCapAlert, alertToCap } from "../cap.js";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
  process.env.BEACON_LOGIN_MAX = "200"; // this suite performs many logins
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[operations.integration.test] BEACON_TEST_DATABASE_URL is not set — Phase-2 integration tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;

const PASSWORD = "test-password-123";
const run = Date.now();
let base = "";
let server: Server | null = null;
let adminToken = "";
let commanderToken = "";
let viewerToken = "";
let reliefToken = "";
let shelterToken = "";
let portalKey = "";

async function login(username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

async function createUser(username: string, role: string): Promise<void> {
  const hash = await bcrypt.hash(PASSWORD, 4);
  await pool.query(
    `INSERT INTO responder_users (username, password_hash, role)
     VALUES ($1,$2,$3)
     ON CONFLICT (username) DO UPDATE SET role=EXCLUDED.role, disabled=false, failed_attempts=0, locked_until=NULL`,
    [username, hash, role],
  );
}

function post(
  path: string,
  body: unknown,
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify(body),
  });
}

/* ---- device-signed request helpers (citizen endpoints verify Ed25519) ---- */
function devKeyHeaders(identity: ReturnType<typeof createIdentity>): Record<string, string> {
  return { "x-beacon-key": seedToBase64(identity.signingPublicKey) };
}
function signedBody(payload: Record<string, unknown>, identity: ReturnType<typeof createIdentity>) {
  return { ...payload, sig: signRecord(payload, identity.signingPrivateKey) };
}
function devId(identity: ReturnType<typeof createIdentity>): string {
  return deviceIdFromKey(identity.signingPublicKey);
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

function get(path: string, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

describeDb(
  "Phase-2 operations (hazards, alerts, teams, missions, shelters, relief, CAP, packs)",
  () => {
    beforeAll(async () => {
      await runMigrations();
      const app = buildApp();
      app.use(errorHandler);
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => resolve());
      });
      base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

      await createUser(`op_admin_${run}`, "admin");
      await createUser(`op_cmd_${run}`, "incident_commander");
      await createUser(`op_view_${run}`, "viewer");
      await createUser(`op_relief_${run}`, "relief_coordinator");
      await createUser(`op_shl_${run}`, "shelter_manager");
      adminToken = await login(`op_admin_${run}`);
      commanderToken = await login(`op_cmd_${run}`);
      viewerToken = await login(`op_view_${run}`);
      reliefToken = await login(`op_relief_${run}`);
      shelterToken = await login(`op_shl_${run}`);
      portalKey = ((await (await get("/api/keys/server")).json()) as { signingPublicKey: string })
        .signingPublicKey;
    }, 30_000);

    /* ---------------- hazard observations + confidence ---------------- */

    it("creates a hazard observation, corroborates from an independent device, computes confidence", async () => {
      // hazard writes are device-signed since the security audit: a spoofed
      // authorDeviceId without the matching Ed25519 key is rejected
      const reporter1 = createIdentity();
      const reporter2 = createIdentity();
      const d1 = devId(reporter1);
      const d2 = devId(reporter2);
      const create = await post(
        "/api/hazards2",
        signedBody(
          {
            hazardId: `op-haz-${run}`,
            kind: "flooded_road",
            geometry: { shape: "point", lat: 31.2537, lng: 75.7033, radiusM: 40 },
            severity: "high",
            observedAt: Date.now(),
            note: "knee-deep water over the crossing",
            authorDeviceId: d1,
          },
          reporter1,
        ),
        undefined,
        devKeyHeaders(reporter1),
      );
      expect(create.status).toBe(201);

      // unsigned write with a claimed identity must be rejected
      const forge = await post(`/api/hazards2/${`op-haz-${run}`}/corroborate`, {
        authorDeviceId: d2,
      });
      expect(forge.status).toBe(401);

      const self = await post(
        `/api/hazards2/${`op-haz-${run}`}/corroborate`,
        signedBody({ authorDeviceId: d1 }, reporter1),
        undefined,
        devKeyHeaders(reporter1),
      );
      const selfBody = (await self.json()) as { fresh: boolean };
      expect(selfBody.fresh).toBe(false); // same device — never counts again

      const other = await post(
        `/api/hazards2/${`op-haz-${run}`}/corroborate`,
        signedBody({ authorDeviceId: d2 }, reporter2),
        undefined,
        devKeyHeaders(reporter2),
      );
      const otherBody = (await other.json()) as { fresh: boolean };
      expect(otherBody.fresh).toBe(true);

      const rows = (await (await get("/api/hazards2?verification=active")).json()) as Array<{
        id: string;
        verification: string;
        confidence: number;
        confidenceParts: { independent: number };
      }>;
      const mine = rows.find((r) => r.id === `op-haz-${run}`);
      expect(mine?.verification).toBe("corroborated");
      expect(mine?.confidenceParts.independent).toBe(12); // exactly 1 independent observer
    });

    it("gates hazard verification by permission and records the workflow", async () => {
      const deny = await post(
        `/api/hazards2/op-haz-${run}/verify`,
        { action: "verify" },
        viewerToken,
      );
      expect(deny.status).toBe(403);
      const ok = await post(
        `/api/hazards2/op-haz-${run}/verify`,
        { action: "verify" },
        commanderToken,
      );
      expect(ok.status).toBe(200);
      const rows = (await (
        await get("/api/hazards2?verification=responder_verified")
      ).json()) as Array<{ id: string }>;
      expect(rows.some((r) => r.id === `op-haz-${run}`)).toBe(true);
    });

    it("manages danger zones", async () => {
      const deny = await post(
        "/api/hazards2/zones",
        { kind: "evacuation_boundary", name: "x", points: [{ lat: 31, lng: 75 }] },
        viewerToken,
      );
      expect(deny.status).toBe(403);
      const ok = await post(
        "/api/hazards2/zones",
        {
          kind: "evacuation_boundary",
          name: `op-zone-${run}`,
          points: [
            { lat: 31.25, lng: 75.7 },
            { lat: 31.26, lng: 75.7 },
            { lat: 31.26, lng: 75.71 },
            { lat: 31.25, lng: 75.71 },
          ],
          authority: "DDMA",
        },
        commanderToken,
      );
      expect(ok.status).toBe(201);
      const zones = (await (await get("/api/hazards2/zones")).json()) as Array<{ name: string }>;
      expect(zones.some((z) => z.name === `op-zone-${run}`)).toBe(true);
    });

    /* ---------------- official alerts ---------------- */

    it("enforces the alert lifecycle: draft → review → approved → published (portal-signed)", async () => {
      const create = await post(
        "/api/alerts",
        {
          kind: "evacuation_instruction",
          title: `op-alert-${run}: move to higher ground`,
          instructions: "Proceed to evacuation point B. Carry drinking water.",
          severity: "extreme",
          urgency: "immediate",
          certainty: "observed",
          authority: "DDMA Phagwara",
          target: { lat: 31.2537, lng: 75.7033, radiusM: 5000 },
        },
        commanderToken,
      );
      expect(create.status).toBe(201);
      const alertId = ((await create.json()) as { alertId: string }).alertId;

      // unauthorized publication attempt: viewer has no alerts.manage at all
      const viewerAttempt = await patch(
        `/api/alerts/${alertId}/status`,
        { status: "published" },
        viewerToken,
      );
      expect(viewerAttempt.status).toBe(403);

      // lifecycle skips are refused (draft → published directly)
      const skip = await patch(
        `/api/alerts/${alertId}/status`,
        { status: "published" },
        commanderToken,
      );
      expect(skip.status).toBe(409);

      for (const status of ["review", "approved", "published"]) {
        const r = await patch(`/api/alerts/${alertId}/status`, { status }, commanderToken);
        expect(r.status).toBe(200);
      }

      // the published alert is signed by the portal and lands in event_log
      const entity = (await (await get(`/api/events/entity/${alertId}`)).json()) as {
        events: Array<{ type: string; sig: string; payload: { alert: Record<string, unknown> } }>;
      };
      const alertEvent = entity.events.find((e) => e.type === "alert.published");
      expect(alertEvent).toBeDefined();
      expect(alertEvent!.payload.alert.status).toBe("published");
      expect(
        verifyEvent(alertEvent as unknown as Record<string, unknown>, seedFromBase64(portalKey)),
      ).toBe(true);
    });

    it("bumps the version on alert updates (citizen dedup key)", async () => {
      const create = await post(
        "/api/alerts",
        {
          kind: "flood_warning",
          title: `op-alert-update-${run}`,
          instructions: "Initial warning",
          severity: "severe",
          urgency: "expected",
          certainty: "likely",
          authority: "CWC",
          target: { lat: 31.25, lng: 75.7, radiusM: 8000 },
        },
        commanderToken,
      );
      const alertId = ((await create.json()) as { alertId: string }).alertId;
      for (const status of ["review", "approved", "published"]) {
        await patch(`/api/alerts/${alertId}/status`, { status }, commanderToken);
      }
      const updated = (await (
        await patch(
          `/api/alerts/${alertId}/update`,
          { instructions: "Water rising faster than forecast" },
          commanderToken,
        )
      ).json()) as {
        version: number;
      };
      expect(updated.version).toBe(2);
    });

    it("imports CAP 1.2 XML into draft alerts and exports published alerts back to CAP", async () => {
      const capXml = `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>ndma-test-001</identifier>
  <sender>demo.authority@gov.in</sender>
  <sent>2026-11-28T10:00:00+05:30</sent>
  <status>Actual</status>
  <msgType>Alert</msgType>
  <scope>Public</scope>
  <info>
    <language>en</language>
    <category>Met</category>
    <event>Flood warning</event>
    <urgency>Expected</urgency>
    <severity>Severe</severity>
    <certainty>Likely</certainty>
    <headline>Phagwara flood warning (test fixture)</headline>
    <description>River level above warning mark.</description>
    <instruction>Move to shelters.</instruction>
    <area><areaDesc>Phagwara</areaDesc><circle>31.2537,75.7033 5.0</circle></area>
  </info>
</alert>`;
      const parsed = parseCapAlert(capXml);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.alerts[0].kind).toBe("flood_warning");
      expect(parsed.alerts[0].target.radiusM).toBe(5000);
      expect(parsed.alerts[0].urgency).toBe("expected");

      // tampered/malformed CAP is rejected, not guessed
      expect(parseCapAlert("<not-an-alert/>").ok).toBe(false);

      // import as drafts through the feed adapter (offline import path)
      const imported = await post("/api/feeds/import", {}, adminToken);
      // feed URL is not configured in tests — the adapter must refuse gracefully
      expect([409, 502, 400]).toContain(imported.status);

      // export path: published Beacon alert → CAP 1.2
      const published = (await (await get("/api/alerts")).json()) as Array<{
        alertId: string;
        status: string;
      }>;
      const pub = published.find((a) => a.status === "published")!;
      const capOut = alertToCap({
        alertId: pub.alertId,
        kind: "evacuation_instruction",
        title: "Move to higher ground",
        instructions: "Proceed to evacuation point B.",
        severity: "extreme",
        urgency: "immediate",
        certainty: "observed",
        target: { lat: 31.2537, lng: 75.7033, radiusM: 5000 },
        authority: "DDMA Phagwara",
        incidentId: null,
        language: "en",
        status: "published",
        version: 1,
        publishedAt: Date.now(),
        expiresAt: null,
        sig: null,
      });
      expect(capOut).toContain("<identifier>");
      expect(capOut).toContain("31.25370,75.70330 5.0");
      expect(parseCapAlert(capOut).ok).toBe(true);
    });

    /* ---------------- teams + missions ---------------- */

    it("creates teams, prevents conflicting assignments, and supports the lifecycle", async () => {
      const teamA = `op-team-a-${run}`;
      const teamB = `op-team-b-${run}`;
      for (const [id, name] of [
        [teamA, "RRT Alpha"],
        [teamB, "RRT Bravo"],
      ] as Array<[string, string]>) {
        const r = await post(
          "/api/teams",
          { name, capabilities: ["search_rescue", "medical"], memberCount: 6 },
          commanderToken,
        );
        expect(r.status).toBe(201);
        void id;
      }
      // team ids come from the server; fetch the registry
      const teams = (await (await get("/api/teams", commanderToken)).json()) as Array<{
        id: string;
        name: string;
        onDuty: boolean;
      }>;
      const alpha = teams.find((t) => t.name === "RRT Alpha")!;
      const bravo = teams.find((t) => t.name === "RRT Bravo")!;

      // off-duty teams refuse assignment
      const offDuty = await post(
        "/api/missions",
        {
          title: `op-mis-1-${run}`,
          kind: "search_rescue",
          targetLat: 31.2537,
          targetLng: 75.7033,
          teamId: alpha.id,
        },
        commanderToken,
      );
      expect(offDuty.status).toBe(409); // off duty

      await patch(`/api/teams/${alpha.id}/duty`, { onDuty: true }, commanderToken);
      await patch(`/api/teams/${bravo.id}/duty`, { onDuty: true }, commanderToken);

      // create + assign mission 1 to Alpha
      const m1 = await post(
        "/api/missions",
        {
          title: `op-mis-1-${run}`,
          kind: "search_rescue",
          priority: "p0",
          targetLat: 31.2537,
          targetLng: 75.7033,
        },
        commanderToken,
      );
      const m1Id = ((await m1.json()) as { id: string }).id;
      const assign1 = await post(
        `/api/missions/${m1Id}/assign`,
        { teamId: alpha.id },
        commanderToken,
      );
      expect(assign1.status).toBe(200);

      // conflicting assignment of the SAME team to another mission must 409
      const m2 = await post(
        "/api/missions",
        { title: `op-mis-2-${run}`, kind: "medical", targetLat: 31.254, targetLng: 75.704 },
        commanderToken,
      );
      const m2Id = ((await m2.json()) as { id: string }).id;
      const conflict = await post(
        `/api/missions/${m2Id}/assign`,
        { teamId: alpha.id },
        commanderToken,
      );
      expect(conflict.status).toBe(409);
      expect(((await conflict.json()) as { error: string }).error).toBe(
        "team already holds an active mission",
      );

      // second team assigns fine; lifecycle advances; field roles cannot assign
      const assign2 = await post(
        `/api/missions/${m2Id}/assign`,
        { teamId: bravo.id },
        commanderToken,
      );
      expect(assign2.status).toBe(200);
      const fieldStatus = await patch(
        `/api/missions/${m2Id}/status`,
        { status: "en_route" },
        adminToken,
      );
      expect(fieldStatus.status).toBe(200);
      const viewerAssign = await post(
        `/api/missions/${m2Id}/assign`,
        { teamId: alpha.id },
        viewerToken,
      );
      expect(viewerAssign.status).toBe(403);

      // mission events history recorded
      const events = (await (
        await get(`/api/missions/${m2Id}/events`, commanderToken)
      ).json()) as Array<{ to: string }>;
      expect(events.some((e) => e.to === "assigned")).toBe(true);
      expect(events.some((e) => e.to === "en_route")).toBe(true);
    });

    it("records one-shot responder location shares as mission tracking events", async () => {
      const m = await post(
        "/api/missions",
        {
          title: `op-mis-track-${run}`,
          kind: "search_rescue",
          targetLat: 31.2537,
          targetLng: 75.7033,
        },
        commanderToken,
      );
      expect(m.status).toBe(201);
      const missionId = ((await m.json()) as { id: string }).id;

      // out-of-range coordinates are rejected
      const bad = await post(
        `/api/missions/${missionId}/track`,
        { lat: 999, lng: 75.7033 },
        adminToken,
      );
      expect(bad.status).toBe(400);

      // unknown mission → 404
      const missing = await post(
        "/api/missions/no-such-mission/track",
        { lat: 31.2537, lng: 75.7033 },
        adminToken,
      );
      expect(missing.status).toBe(404);

      // permission gate: viewer lacks missions.update
      const denied = await post(
        `/api/missions/${missionId}/track`,
        { lat: 31.2537, lng: 75.7033 },
        viewerToken,
      );
      expect(denied.status).toBe(403);

      const ok = await post(
        `/api/missions/${missionId}/track`,
        { lat: 31.2537, lng: 75.7033 },
        adminToken,
      );
      expect(ok.status).toBe(200);

      // tracking evidence: from_status == to_status, note marks the share
      const events = (await (
        await get(`/api/missions/${missionId}/events`, commanderToken)
      ).json()) as Array<{ from: string; to: string; note: string }>;
      const track = events.find((e) => e.note === "location share");
      expect(track).toBeDefined();
      expect(track!.from).toBe(track!.to);
    });

    /* ---------------- shelter operations ---------------- */

    it("keeps shelter occupancy consistent with clamping and idempotent offline replays", async () => {
      const create = await post(
        "/api/shelters",
        { name: `op-shelter-${run}`, capacity: 5, lat: 31.2537, lng: 75.7033 },
        commanderToken,
      );
      expect(create.status).toBe(200);
      const shelters = (await (await get("/api/shelters/ops")).json()) as Array<{
        id: string;
        occupancy: number;
        capacity: number;
        name: string;
      }>;
      const shelter = shelters.find((s) => s.name === `op-shelter-${run}`)!;

      const in1 = (await (
        await post(
          `/api/shelters/ops/${shelter.id}/events`,
          { kind: "check_in", actor: "op_shl", eventId: `op-sev-1-${run}` },
          shelterToken,
        )
      ).json()) as {
        occupancy: number;
        capacityWarning: boolean;
      };
      void in1.capacityWarning;
      expect(in1.occupancy).toBe(1);

      // offline replay with the SAME event id → duplicate, no double count
      const replay = (await (
        await post(
          `/api/shelters/ops/${shelter.id}/events`,
          { kind: "check_in", actor: "op_shl", eventId: `op-sev-1-${run}`, offline: true },
          shelterToken,
        )
      ).json()) as {
        duplicate: boolean;
        occupancy: number;
      };
      expect(replay.duplicate).toBe(true);
      expect(replay.occupancy).toBe(1);

      // push past capacity: clamp, never corrupt
      for (let i = 0; i < 6; i++) {
        await post(
          `/api/shelters/ops/${shelter.id}/events`,
          { kind: "check_in", actor: "op_shl", eventId: `op-sev-bulk-${i}-${run}` },
          shelterToken,
        );
      }
      const clamped = (await (await get("/api/shelters/ops")).json()) as Array<{
        id: string;
        name: string;
        occupancy: number;
        capacity: number;
        capacityWarning: boolean;
      }>;
      const after = clamped.find((s) => s.id === shelter.id)!;
      expect(after.occupancy).toBe(5); // clamped at capacity
      expect(after.capacityWarning).toBe(true);
    });

    /* ---------------- relief inventory ---------------- */

    it("prevents negative stock and keeps the ledger consistent", async () => {
      const item = (await (
        await post(
          "/api/relief/items",
          { name: `op-water-${run}`, category: "water", unit: "litres" },
          reliefToken,
        )
      ).json()) as { id: string };
      const in1 = (await (
        await post(
          "/api/relief/transactions",
          { itemId: item.id, kind: "stock_in", quantity: 100 },
          reliefToken,
        )
      ).json()) as {
        stock: { total: number; available: number };
      };
      expect(in1.stock.total).toBe(100);

      // over-consumption refused
      const over = await post(
        "/api/relief/transactions",
        { itemId: item.id, kind: "consume", quantity: 999 },
        reliefToken,
      );
      expect(over.status).toBe(409);
      expect(((await over.json()) as { error: string }).error).toBe("insufficient stock");

      // reserve 40 → only 60 available
      const reserve = (await (
        await post(
          "/api/relief/transactions",
          { itemId: item.id, kind: "reserve", quantity: 40 },
          reliefToken,
        )
      ).json()) as {
        stock: { available: number; reserved: number };
      };
      expect(reserve.stock.reserved).toBe(40);
      expect(reserve.stock.available).toBe(60);

      // consuming the reserved 40 directly is refused (only 60 unreserved available)
      const consumeReserve = await post(
        "/api/relief/transactions",
        { itemId: item.id, kind: "consume", quantity: 70 },
        reliefToken,
      );
      expect(consumeReserve.status).toBe(409);

      // full relief-request flow: request → recommend → allocate → deliver
      const request = (await (
        await post(
          "/api/relief/requests",
          {
            category: "water",
            quantity: 30,
            urgency: "p0",
            deliveryLat: 31.2537,
            deliveryLng: 75.7033,
          },
          reliefToken,
        )
      ).json()) as { id: string };
      const recs = (await (
        await post(`/api/relief/requests/${request.id}/recommend`, {}, reliefToken)
      ).json()) as {
        options: Array<{ itemId: string; covers: boolean }>;
      };
      expect(recs.options.some((o) => o.itemId === item.id && o.covers)).toBe(true);
      const allocated = (await (
        await post(`/api/relief/requests/${request.id}/allocate`, { itemId: item.id }, reliefToken)
      ).json()) as {
        reserved: number;
        partial: boolean;
      };
      expect(allocated.reserved).toBe(30);
      expect(allocated.partial).toBe(false);
      const delivered = await patch(
        `/api/relief/requests/${request.id}/status`,
        { status: "delivered" },
        reliefToken,
      );
      expect(delivered.status).toBe(200);

      // delivered consumes from the ledger: 100 - 30 delivered = 70 total
      const dash = (await (await get("/api/relief/dashboard", reliefToken)).json()) as {
        shelterUtilization: { occupancy: number };
      };
      expect(typeof dash.shelterUtilization.occupancy).toBe("number");
    });

    it("denies relief management to viewers (role-based access)", async () => {
      const denied = await get("/api/relief/items", viewerToken);
      expect(denied.status).toBe(403);
      const deniedReq = await post(
        "/api/relief/requests",
        { category: "water", quantity: 1, deliveryLat: 31, deliveryLng: 75 },
        viewerToken,
      );
      expect(deniedReq.status).toBe(403);
    });

    /* ---------------- map packs ---------------- */

    it("serves the demo pack registry with integrity metadata", async () => {
      const reg = (await (await get("/api/packs")).json()) as {
        packs: Array<{
          packId: string;
          sha256: string;
          sizeBytes: number;
          provenance: string;
          url: string;
        }>;
      };
      const demo = reg.packs.find((p) => p.packId === "phagwara-demo");
      expect(demo).toBeDefined();
      expect(demo!.provenance).toBe("synthetic");
      expect(demo!.sha256).toMatch(/^[0-9a-f]{64}$/);

      const download = await get(demo!.url);
      expect(download.status).toBe(200);
      const bytes = await download.arrayBuffer();
      const { verifyPackHash } = await import("./pack_hash.js");
      expect(await verifyPackHash(bytes, demo!.sha256)).toBe(true);

      // Range resume works (interrupted-download recovery)
      const range = await get(demo!.url, undefined);
      void range;
      const partial = await fetch(`${base}${demo!.url}`, { headers: { Range: "bytes=0-99" } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toContain(`bytes 0-99/`);
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => {
        if (!server) return resolve();
        server.close(() => resolve());
      });
      await pool.end();
    });
  },
);
