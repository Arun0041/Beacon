import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { pool } from "../db.js";
import { runMigrations } from "../migrate.js";
import { buildApp, errorHandler } from "../app.js";

vi.hoisted(() => {
  const testDb = process.env.BEACON_TEST_DATABASE_URL;
  if (testDb && !process.env.DATABASE_URL) process.env.DATABASE_URL = testDb;
});

if (!process.env.BEACON_TEST_DATABASE_URL) {
  console.warn(
    "[incident.state.test] BEACON_TEST_DATABASE_URL not set — incident state machine tests SKIPPED (visible, not silent).",
  );
  void pool.end().catch(() => {});
}

const describeDb = process.env.BEACON_TEST_DATABASE_URL ? describe : describe.skip;
const PASSWORD = "test-password-123";
const run = Date.now();

let base = "";
let server: Server | null = null;
let token = "";

async function login(username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

function patch(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

describeDb("incident lifecycle state machine", () => {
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
      [`inc_cmd_${run}`, await bcrypt.hash(PASSWORD, 4)],
    );
    token = await login(`inc_cmd_${run}`);
  }, 30_000);

  async function createIncident(): Promise<string> {
    const res = await post("/api/incidents", {
      name: `sm-inc-${run}-${Math.random().toString(36).slice(2, 7)}`,
      type: "flood",
      severity: "high",
      region: "test-region",
      boundary: { lat: 31.2537, lng: 75.7033, radiusM: 5000 },
      authority: "test",
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  it("advances one legal step at a time (draft→active→response→recovery→closed→archived)", async () => {
    const id = await createIncident();
    const legal = ["active", "response", "recovery", "closed", "archived"];
    for (const to of legal) {
      const r = await patch(`/api/incidents/${id}/status`, { status: to });
      expect(r.status, `transition to ${to}`).toBe(200);
    }
  });

  it("rejects skipping steps and illegal reversals (409)", async () => {
    const id = await createIncident();
    // skip: draft → response
    const skip = await patch(`/api/incidents/${id}/status`, { status: "response" });
    expect(skip.status).toBe(409);
    // advance once, then try to reverse
    await patch(`/api/incidents/${id}/status`, { status: "active" });
    const reverse = await patch(`/api/incidents/${id}/status`, { status: "draft" });
    expect(reverse.status).toBe(409);
    // resolved → active (archived terminal)
    await patch(`/api/incidents/${id}/status`, { status: "response" });
    await patch(`/api/incidents/${id}/status`, { status: "recovery" });
    await patch(`/api/incidents/${id}/status`, { status: "closed" });
    await patch(`/api/incidents/${id}/status`, { status: "archived" });
    const reopen = await patch(`/api/incidents/${id}/status`, { status: "active" });
    expect(reopen.status).toBe(409);
  });

  it("rejects invalid status values (400) and unknown incidents (404)", async () => {
    const id = await createIncident();
    const bad = await patch(`/api/incidents/${id}/status`, { status: "not-a-status" });
    expect(bad.status).toBe(400);
    const missing = await patch(`/api/incidents/no-such-${run}/status`, { status: "active" });
    expect(missing.status).toBe(404);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    await pool.end();
  });
});
