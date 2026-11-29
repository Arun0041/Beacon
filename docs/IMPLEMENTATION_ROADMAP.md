# Beacon — Implementation Roadmap

Phase sequencing with acceptance criteria. Status: **done** / **next** /
**planned**. Phase 0 and the security-hardening pass (Phase A) are complete in
the working tree; everything else is pending. Each phase must pass the master
workflow (inspect → plan → implement → verify → report) and may be implemented
incrementally without touching unrelated features.

## Phase 0 — Audit, foundation, documentation — **done (2026-11-28)**

Audit of all workspaces; request IDs, structured redacted logging, readiness +
liveness endpoints, security headers, WS hardening (maxPayload, presence fixes,
heartbeat), auth fixes (refresh recheck/rotation, iss/aud, atomic lockout),
sync per-item resilience, migration `002` (indexes, sync_log retention), env
validation, unified tsconfigs, client test foundation, CI `npm ci` + Postgres
service, docs set. Baselines recorded in [CURRENT_STATE.md](CURRENT_STATE.md).

## Phase A — Security hardening — **done (2026-11-28, same tree)**

Route-level RBAC, shared Zod validation, dashboard login + silent refresh,
`/ws/live` auth handshake, ICE data minimization, versioned migrations,
rate limits, JSON 404, error middleware. (Committed together with Phase 0 or
as two commits — see repo state.)

## Phase 1 — Secure foundation and decentralized communication — **done (2026-11-28)**

Goal: make mesh and sync data _authenticable_.

- Attach `sig` (Ed25519 via `@beacon/crypto signRecord`) to SOS, hazards,
  check-ins, chat at creation time; device id becomes the signing-key fingerprint.
- `POST /api/sync` verifies signatures (reject or quarantine unsigned), requires
  author signature for `removed[]` deletions, stops trusting `origin`.
- Mesh peers verify at apply time; the portal exposes a device-key registry.
- Acceptance: a forged or tampered report is rejected at both the portal and a
  peer; deletion of another device's report fails; all existing tests still pass;
  new negative tests for tamper/replay/foreign-key cases.

## Phase 2 — Disaster intelligence, offline navigation and rescue operations — **done (2026-11-28)**

Offline MapLibre + map packs (demo synthetic pack + PMTiles support + integrity/resume),
hazard-aware Dijkstra/A* routing worker, hazard verification + transparent confidence,
rescue teams/missions + responder app, portal-signed official alerts with CAP adapters
(feed off by default), shelter operations ledger, relief inventory + allocation.
Acceptance: every mandatory-validation item has a named passing test (103 server +
46 client + 5 crypto); live curl matrix + browser pack flow verified.

## Phase 3 — Community safety, humanitarian assistance and AI — **done (2026-11-28)**

Advanced chat (public/incident/announcement/team channels + E2E-sealed private DMs and
family messages reusing the audited X25519/XChaCha primitive), family safety groups with
voluntary revocable location sharing and evidence-based statuses, server-only missing-person
cases with human-reviewed transparent matching, medical field reports + verified resource
directory + extended preparedness guides with source metadata, volunteer coordination with
qualification gates, disaster recovery workflows, DBSCAN extensions (time windows, incident
scoping, evolution, sectors) + transparent priority recommendations, operational analytics with
CSV/JSON/PDF exports, and a provider-independent optional AI layer (disabled by default,
circuit breaker, Zod-validated outputs, prompt-injection hardening).

## Phase 4 — Native mobile, distributed infrastructure and complete product experience — **done (2026-11-28)**

Capacitor Android scaffold with reproducible build instructions (APK pending — no SDK in
environment), nearby-transport bridge implementing MeshTransport (physical-device testing
pending), QR emergency transfer (signed compact payloads, server-side re-verification),
power modes (normal/low-power/emergency with interval overrides), i18n (en/hi/pa with key
parity tests), multi-portal sync (enrollment, authenticated push/pull, idempotent ingest,
split-brain prevention via origin_portal + first-write-wins), public information portal
(verified-only, aggregate, cacheable), operational UX integration.

## Phase 5 — Hazard consensus (N-of-M) — **planned**

Goal: no single device (or single peer) can inject a hazard that everyone sees.

- Weight hazard acceptance on corroboration: N distinct signed reports within a
  radius/time window promote a hazard from "reported" to "confirmed".
- Portal dashboard distinguishes unconfirmed vs confirmed; routing consumes
  confirmed only (ties into Phase 3).
- Acceptance: single-device spoofed flood hazard never reaches "confirmed";
  consensus math unit-tested; dashboard shows both states.

## Phase 3 — Hazard-weighted offline evacuation routing — **planned**

Goal: safest-path evacuation, never presented as guaranteed safe.

- OSM graph extract for the operating area bundled/served by the portal;
  A* in-process (WASM optional) with edge weights penalizing confirmed hazards,
  flood polygons, and road closure reports.
- "Evacuate" surface on the field app: route to nearest shelter or ring exit;
  explicit "route may cross danger — verify surroundings" framing (rule 22).
- Acceptance: routes avoid confirmed hazards in seeded scenarios; works with
  zero connectivity after prefetch; explicit non-guarantee wording in UI.

## Phase 4 — Relay & gateway election (battery-aware) — **planned**

- Mesh keeps working when peers leave; elect relay roles by battery/uptime
  signal already collected (`watchBattery`), with hysteresis and re-election.
- Portal exposure: mule election for shared uplinks (single device pushes for
  its cluster to prevent sync storms — coordinate via `/api/sync` 429s).
- Acceptance: simulated churn keeps delivery ratio above baseline; no more than
  one active mule per cluster in tests.

## Phase 5 — Mesh simulator & evaluation harness — **planned**

- 500 virtual nodes over a real Yjs + WebRTC topology (server-side peers),
  scenarios: flat mesh, clustered, gateway loss, partition + heal.
- Metrics: delivery ratio, latency percentiles, duplicate suppression.
- Acceptance: reproducible runs from one command; results recorded in docs.

## Phase 6 — Field APK build (Capacitor) — **planned**

- Wrap the client as an Android APK; secure-context features (SW, geolocation)
  become available on LAN HTTP deployments; distribution page on the portal.
- Acceptance: APK installs, SOS/chat/mesh work device-to-device, documented
  signing process.

## Ongoing (not phase-gated)

- Dependency majors: `zod@4` (breaking; array caps already mitigate the known
  memory-exhaustion advisory), `react-router-dom@7` (breaking; SPA uses neither
  SSR nor external links).
- PostGIS swap when datasets outgrow in-process DBSCAN.
- Playwright e2e smoke suite (login → board → field SOS) once flows stabilize.Goal: authenticable records, sealed medical privacy, adaptive mesh, reliable sync, incidents.
- Delivered: signed event envelopes end-to-end (device Ed25519 identity binding,
  portal-signed status/shelter events + receipts, verification at every boundary,
  legacy records preserved as unverified); sealed ICE to ≤3 responder keys with
  keyless graceful degradation; 8-role permission matrix + audit log + refresh
  revocation + password flows; adaptive partial mesh (cap 6, target 4, scoring,
  healing, P0–P5 priority queues, versioned frames, dedup/ttl/backpressure);
  sync v2 (incremental cursor, persistent outbox, backoff+jitter, evidence-based
  delivery states, non-mandatory gateway election with P0 direct fallback);
  structured SOS fields + amendments/cancellations + emergency dialing shortcuts;
  first-class incidents with lifecycle, association and region scoping.
- Acceptance: every mandatory validation item has a named passing test (see
  docs/TESTING.md baseline table).
