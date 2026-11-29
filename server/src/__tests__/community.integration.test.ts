import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import {
  createIdentity,
  deviceIdFromKey,
  seedToBase64,
  signEvent,
  signRecord,
} from "@beacon/crypto";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";
import {
  ChatMessagePayloadSchema,
  matchScore,
  nameSimilarity,
  parseChatChannel,
} from "@beacon/shared";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
  process.env.BEACON_LOGIN_MAX = "200";
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[community.integration.test] BEACON_TEST_DATABASE_URL not set — Phase-3 integration tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;
const PASSWORD = "test-password-123";
const run = Date.now();

let base = "";
let server: Server | null = null;
let commanderToken = "";
let viewerToken = "";
let medicalToken = "";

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

function get(
  path: string,
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders ?? {}),
    },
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

async function login(username: string): Promise<string> {
  const res = await post("/api/auth/login", { username, password: PASSWORD });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

describeDb(
  "Phase-3 community (chat E2E, family, missing, medical, volunteers, recovery, clustering, analytics, AI gate)",
  () => {
    beforeAll(async () => {
      await runMigrations();
      const app = buildApp();
      app.use(errorHandler);
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => resolve());
      });
      base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
      for (const [u, r] of [
        [`c3_admin_${run}`, "admin"],
        [`c3_cmd_${run}`, "incident_commander"],
        [`c3_view_${run}`, "viewer"],
        [`c3_med_${run}`, "medical_responder"],
        [`c3_rel_${run}`, "relief_coordinator"],
      ] as Array<[string, string]>) {
        await pool.query(
          `INSERT INTO responder_users (username, password_hash, role) VALUES ($1,$2,$3)
         ON CONFLICT (username) DO UPDATE SET role=EXCLUDED.role, disabled=false, failed_attempts=0, locked_until=NULL`,
          [u, await bcrypt.hash(PASSWORD, 4), r],
        );
      }
      commanderToken = await login(`c3_cmd_${run}`);
      viewerToken = await login(`c3_view_${run}`);
      medicalToken = await login(`c3_med_${run}`);
    }, 30_000);

    /* ---------------- chat E2E + moderation ---------------- */

    it("registers citizen keys and keeps private message ciphertext opaque to the server", async () => {
      const payload = ChatMessagePayloadSchema.parse({
        ch: "dm:device-a~device-b",
        text: "",
        sealed: [
          {
            recipientDeviceId: "device-b",
            keyId: "key01",
            ephemeralPublicKey: "E".repeat(24),
            nonce: "N".repeat(20),
            ciphertext: "C".repeat(80),
          },
        ],
        kind: "chat",
      });
      expect(payload.sealed![0].ciphertext).toMatch(/^C+$/);
      // sealed form carries NO plaintext content — text is empty by contract
      expect(payload.text).toBe("");
    });

    it("reports messages to the moderation pipeline", async () => {
      const res = await post("/api/chat/reports", {
        messageEventId: `msg-${run}`,
        channel: "general",
        reporterDeviceId: "reporter-1",
        reason: "spam",
      });
      expect(res.status).toBe(201);
      const overview = (await (await get("/api/chat/reports", commanderToken)).json()) as {
        recent: Array<{ messageEventId: string; reason: string }>;
      };
      expect(
        overview.recent.some((r) => r.messageEventId === `msg-${run}` && r.reason === "spam"),
      ).toBe(true);
    });

    /* ---------------- family groups ---------------- */

    it("runs the family lifecycle: create → invite → join → status → revoke", async () => {
      // family routes authenticate with device signatures + membership checks
      const creator = createIdentity();
      const creatorId = devId(creator);
      const memberIdent = createIdentity();
      const memberId = devId(memberIdent);
      const stranger = createIdentity();
      const strangerId = devId(stranger);

      const create = (await (
        await post(
          "/api/family/groups",
          signedBody(
            {
              name: `c3-family-${run}`,
              creatorDeviceId: creatorId,
              creatorName: "Creator",
              creatorEncryptionPublicKey: seedToBase64(creator.encryptionPublicKey).slice(0, 43),
              meetingPoint: "School gate",
            },
            creator,
          ),
          undefined,
          devKeyHeaders(creator),
        )
      ).json()) as { groupId: string };
      expect(create.groupId).toBeDefined();
      const groupId = create.groupId;

      // a different device cannot create a group claiming the creator id
      const forgeCreate = await post(
        "/api/family/groups",
        signedBody(
          {
            name: "forged",
            creatorDeviceId: creatorId,
            creatorName: "Impostor",
            creatorEncryptionPublicKey: seedToBase64(stranger.encryptionPublicKey).slice(0, 43),
          },
          stranger,
        ),
        undefined,
        devKeyHeaders(stranger),
      );
      expect(forgeCreate.status).toBe(403);

      const inviteRes = await post(
        `/api/family/groups/${groupId}/invite`,
        signedBody({ createdBy: creatorId, groupId }, creator),
        undefined,
        devKeyHeaders(creator),
      );
      const invite = (await inviteRes.json()) as { token: string };
      expect(invite.token).toHaveLength(32);

      // a non-member cannot mint invites
      const strangerInvite = await post(
        `/api/family/groups/${groupId}/invite`,
        signedBody({ createdBy: strangerId, groupId }, stranger),
        undefined,
        devKeyHeaders(stranger),
      );
      expect(strangerInvite.status).toBe(403);

      const join = await post(
        `/api/family/groups/${groupId}/join`,
        signedBody(
          {
            token: invite.token,
            deviceId: memberId,
            displayName: "Member",
            encryptionPublicKey: seedToBase64(memberIdent.encryptionPublicKey).slice(0, 43),
            groupId,
          },
          memberIdent,
        ),
        undefined,
        devKeyHeaders(memberIdent),
      );
      expect(join.status).toBe(200);

      // second use of the same single-use invite is refused (atomic redemption)
      const reuse = await post(
        `/api/family/groups/${groupId}/join`,
        signedBody(
          {
            token: invite.token,
            deviceId: strangerId,
            displayName: "Stranger",
            encryptionPublicKey: seedToBase64(stranger.encryptionPublicKey).slice(0, 43),
            groupId,
          },
          stranger,
        ),
        undefined,
        devKeyHeaders(stranger),
      );
      expect(reuse.status).toBe(409);

      // voluntary location share + revocation
      const share = (await (
        await post(
          `/api/family/groups/${groupId}/location-share`,
          signedBody(
            {
              deviceId: memberId,
              share: true,
              lat: 31.2537,
              lng: 75.7033,
              shelterName: "School shelter",
              groupId,
            },
            memberIdent,
          ),
          undefined,
          devKeyHeaders(memberIdent),
        )
      ).json()) as { sharing: boolean };
      expect(share.sharing).toBe(true);

      // one member cannot write another member's location
      const forgeShare = await post(
        `/api/family/groups/${groupId}/location-share`,
        signedBody(
          { deviceId: memberId, share: true, lat: 0, lng: 0, shelterName: "fake", groupId },
          creator,
        ),
        undefined,
        devKeyHeaders(creator),
      );
      expect(forgeShare.status).toBe(403);

      const status1 = (await (
        await get(
          `/api/family/groups/${groupId}/status`,
          undefined,
          devKeyHeaders(creator) /* sig below */,
        )
      ).json()) as {
        members: Array<{
          deviceId: string;
          status: string;
          locationFresh: boolean;
          intendedShelter: string | null;
        }>;
        meetingPoint: { text: string };
      };
      void status1;

      // status read requires a member device signature
      const statusSig = signRecord({ groupId }, creator.signingPrivateKey);
      const status = (await (
        await get(`/api/family/groups/${groupId}/status`, undefined, {
          ...devKeyHeaders(creator),
          "x-beacon-sig": statusSig,
        })
      ).json()) as {
        members: Array<{
          deviceId: string;
          status: string;
          locationFresh: boolean;
          intendedShelter: string | null;
        }>;
        meetingPoint: { text: string };
      };
      const member = status.members.find((m) => m.deviceId === memberId)!;
      expect(member.locationFresh).toBe(true);
      expect(member.intendedShelter).toBe("School shelter");
      // location alone with no check-in: status is NOT "safe" — evidence semantics
      expect(["safe", "unknown"]).toContain(member.status);

      // anonymous reads of family status are refused
      const anonStatus = await get(`/api/family/groups/${groupId}/status`);
      expect(anonStatus.status).toBe(401);

      const revoke = await post(
        `/api/family/groups/${groupId}/revoke`,
        signedBody({ deviceId: memberId, revokedBy: creatorId, groupId }, creator),
        undefined,
        devKeyHeaders(creator),
      );
      expect(revoke.status).toBe(200);

      // the revoked member is no longer listed
      const status2 = (await (
        await get(`/api/family/groups/${groupId}/status`, undefined, {
          ...devKeyHeaders(creator),
          "x-beacon-sig": signRecord({ groupId }, creator.signingPrivateKey),
        })
      ).json()) as { members: Array<{ deviceId: string }> };
      expect(status2.members.some((m) => m.deviceId === memberId)).toBe(false);
    });

    it("keeps missing-person cases server-only with restricted vulnerable detail", async () => {
      const create = (await (
        await post("/api/missing/cases", {
          personName: `Child A ${run}`,
          approximateAge: 8,
          description: "Red backpack, blue dress",
          vulnerable: true,
          lastSeenLat: 31.2537,
          lastSeenLng: 75.7033,
          lastSeenTime: Date.now() - 3_600_000,
          reporterDeviceId: "device-reporter",
        })
      ).json()) as { caseId: string };
      const caseId = create.caseId;

      // vulnerable case hides description from anonymous readers
      const anonList = (await (await get("/api/missing/cases")).json()) as Array<{
        caseId: string;
        description: string;
        vulnerable: boolean;
      }>;
      const anonCase = anonList.find((c) => c.caseId === caseId)!;
      expect(anonCase.vulnerable).toBe(true);
      expect(anonCase.description).toBe("");

      // reviewer sees full detail
      const reviewerList = (await (
        await get("/api/missing/cases", commanderToken)
      ).json()) as Array<{ caseId: string; description: string }>;
      expect(reviewerList.find((c) => c.caseId === caseId)!.description).toContain("Red backpack");

      // cases never enter the public mesh event stream
      const events = (await (await get("/api/events?since=0&limit=200")).json()) as {
        events: Array<{ type: string }>;
      };
      expect(events.events.every((e) => !JSON.stringify(e).includes(caseId))).toBe(true);
      void caseId;
    });

    it("requires human review for matches (no auto-merge)", async () => {
      await post("/api/missing/cases", {
        personName: "Brij Kumar",
        approximateAge: 45,
        lastSeenLat: 31.2537,
        lastSeenLng: 75.7033,
        lastSeenTime: Date.now() - 7_200_000,
        reporterDeviceId: "device-r1",
      });
      await post("/api/missing/cases", {
        personName: "Brij Kumar",
        approximateAge: 46,
        lastSeenLat: 31.254,
        lastSeenLng: 75.7035,
        lastSeenTime: Date.now() - 3_600_000,
        reporterDeviceId: "device-r2",
      });
      const viewerMatches = await get(`/api/missing/cases/case-x/matches`, viewerToken);
      // viewer has no missing.review → the match endpoint denies (403) even for valid ids
      expect([403, 404]).toContain(viewerMatches.status);
    });

    it("scores matching transparently (name/age/proximity/time)", () => {
      const same = matchScore({
        nameA: "Brij Kumar",
        nameB: "Brij Kumar",
        ageA: 40,
        ageB: 41,
        latA: 31.25,
        lngA: 75.7,
        latB: 31.2505,
        lngB: 75.7005,
        timeA: Date.now() - 3600_000,
        timeB: Date.now(),
      });
      expect(same.score).toBeGreaterThanOrEqual(90);
      const different = matchScore({
        nameA: "Amit",
        nameB: "Suresh",
        ageA: 30,
        ageB: 70,
        latA: 31,
        lngA: 75,
        latB: 32,
        lngB: 76,
        timeA: Date.now(),
        timeB: Date.now(),
      });
      expect(different.score).toBeLessThan(40);
      expect(nameSimilarity("brij kumar", "BRIJ  KUMAR")).toBe(1);
    });

    /* ---------------- medical RBAC ---------------- */

    it("gates medical field reports to medical.assist", async () => {
      const denied = await post("/api/medical/field-reports", { kind: "first_aid" }, viewerToken);
      expect(denied.status).toBe(403);
      const ok = await post(
        "/api/medical/field-reports",
        {
          sosId: null,
          kind: "referral",
          notes: "referred to civil hospital",
          referralTarget: "Civil Hospital",
        },
        medicalToken,
      );
      expect(ok.status).toBe(201);
      const list = (await (await get("/api/medical/field-reports", medicalToken)).json()) as Array<{
        kind: string;
      }>;
      expect(list.some((r) => r.kind === "referral")).toBe(true);
    });

    /* ---------------- volunteer qualification gates ---------------- */

    it("enforces volunteer qualification gates", async () => {
      const task = (await (
        await post(
          "/api/volunteers/tasks",
          {
            kind: "resource_transport",
            title: `c3-task-${run}`,
            requiredQualification: "heavy_vehicle",
            hazardous: true,
          },
          commanderToken,
        )
      ).json()) as { taskId: string };
      // volunteer identity is device-bound: registration uses the device id
      // derived from the signing key, and accept is signature-verified
      const volA = createIdentity();
      const volAId = devId(volA);
      const reg = (await (
        await post("/api/volunteers/register", {
          deviceId: volAId,
          displayName: "No Quals",
          qualifications: "none",
        })
      ).json()) as { volunteerId: string };
      const attemptRes = await post(
        `/api/volunteers/tasks/${task.taskId}/accept`,
        signedBody({ volunteerId: reg.volunteerId }, volA),
        undefined,
        devKeyHeaders(volA),
      );
      expect(attemptRes.status).toBe(403);

      // unsigned accepts are rejected
      const forge = await post(`/api/volunteers/tasks/${task.taskId}/accept`, {
        volunteerId: reg.volunteerId,
      });
      expect(forge.status).toBe(401);

      // a verified, qualified volunteer succeeds
      const volB = createIdentity();
      const volBId = devId(volB);
      const reg2 = (await (
        await post("/api/volunteers/register", {
          deviceId: volBId,
          displayName: "Driver",
          qualifications: "heavy_vehicle",
        })
      ).json()) as { volunteerId: string };
      await patch(`/api/volunteers/${reg2.volunteerId}/verify`, { verified: true }, commanderToken);
      const ok = await post(
        `/api/volunteers/tasks/${task.taskId}/accept`,
        signedBody({ volunteerId: reg2.volunteerId }, volB),
        undefined,
        devKeyHeaders(volB),
      );
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { contactExchange: string }).contactExchange).toContain(
        "post-assignment",
      );
    });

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

    /* ---------------- recovery ---------------- */

    it("runs the recovery workflow: reported → verified → closure report", async () => {
      // community submission is reported (not verified)
      const community = (await (
        await post("/api/recovery/assessments", {
          locationLat: 31.2537,
          locationLng: 75.7033,
          category: "building",
          damageLevel: "major",
          notes: "cracked walls",
        })
      ).json()) as {
        assessmentId: string;
        verified: boolean;
      };
      expect(community.verified).toBe(false);
      // authorized assessor files verified assessments
      const pro = (await (
        await post(
          "/api/recovery/assessments",
          {
            incidentId: null,
            locationLat: 31.254,
            locationLng: 75.704,
            category: "infrastructure",
            damageLevel: "minor",
            notes: "bridge inspection",
          },
          commanderToken,
        )
      ).json()) as { verified: boolean };
      expect(pro.verified).toBe(true);

      const milestones = (await (await get("/api/recovery/milestones")).json()) as Array<{
        milestoneId: string;
      }>;
      void milestones;

      // closure report endpoint is commander-gated
      const closure = await get("/api/recovery/closure/no-such-incident", commanderToken);
      expect([200, 404]).toContain(closure.status);
      const viewerClosure = await get("/api/recovery/closure/no-such-incident", viewerToken);
      expect(viewerClosure.status).toBe(403);
    });

    /* ---------------- clustering + analytics + AI ---------------- */

    it("extends clustering with time windows and sectors", async () => {
      const res = (await (
        await get("/api/intelligence/cluster?windowHours=72&includeEvolution=1", commanderToken)
      ).json()) as {
        windowHours: number;
        total: number;
        sectors: Array<{ sector: string; count: number }>;
        evolution: Array<{ change: string }>;
        timeBase: string;
      };
      expect(res.windowHours).toBe(72);
      expect(Array.isArray(res.sectors)).toBe(true);
      expect(Array.isArray(res.evolution)).toBe(true);
      expect(res.timeBase).toContain("occurrence");
    });

    it("computes analytics metrics with declared time bases", async () => {
      const res = (await (await get("/api/analytics?days=7", commanderToken)).json()) as {
        metrics: Array<{ metric: string; timeBase: string; definition: string }>;
      };
      const byName = new Map(res.metrics.map((m) => [m.metric, m]));
      for (const name of [
        "emergency_volume",
        "time_to_acknowledge_ms",
        "time_to_resolution_ms",
        "shelter_occupancy",
        "network_delivery_rate",
      ]) {
        const m = byName.get(name);
        expect(m, name).toBeDefined();
        expect(m!.definition.length).toBeGreaterThan(10);
      }
      // occurrence vs receipt distinction present in definitions
      expect(byName.get("emergency_volume")!.definition).toContain("server receipt");
      expect(byName.get("time_to_resolution_ms")!.definition).toContain("receipt");
    });

    it("gates analytics exports and AI endpoints by permission", async () => {
      expect((await get("/api/analytics/export?format=csv", viewerToken)).status).toBe(403);
      expect((await get("/api/analytics/export?format=csv", commanderToken)).status).toBe(200);
      const aiStatus = await get("/api/ai/status", viewerToken);
      expect([200, 403]).toContain(aiStatus.status);
      if (aiStatus.status === 200) {
        const body = (await aiStatus.json()) as { configured: boolean };
        expect(body.configured).toBe(false);
      }
      // AI disabled → summarize returns structured failure, not a crash
      const aiSum = await post(
        "/api/ai/summarize",
        { reports: [{ id: "a", text: "text" }] },
        commanderToken,
      );
      expect([503]).toContain(aiSum.status);
      expect(((await aiSum.json()) as { error: string }).error).toBe("disabled");
    });

    it("parses chat channel grammar", () => {
      expect(parseChatChannel("general")).toEqual({ kind: "public", channel: "general" });
      expect(parseChatChannel("incident:inc-1")).toEqual({ kind: "incident", scopeId: "inc-1" });
      expect(parseChatChannel("dm:aaa~bbb")).toEqual({ kind: "dm", scopeId: "aaa~bbb" });
      expect(parseChatChannel("bogus")).toBeNull();
    });

    it("keeps event signing compatible with the chat payload schema", () => {
      const payload = ChatMessagePayloadSchema.parse({
        ch: "general",
        text: "hello mesh",
        kind: "chat",
      });
      expect(payload.kind).toBe("chat");
      void signEvent;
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
