# Beacon — Current State

Snapshot date: **2026-11-28** (after Phase 4) · baseline commit: `de9ea07` (Phase A/0/1/2/3/4 work uncommitted on top of it) · Node 20 · PostgreSQL 16.

## Verified inventory (against the actual checkout, not claims)

| Area                                                                                      | Status                                 | Evidence                                                                                                        |
| ----------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Citizen PWA (SOS hold, help requests, map, chat, wiki, ICE, shake-to-SOS)                 | working                                | field pages render; flows write to Y.Doc; verified in browser                                                   |
| Responder console (login, KPI board, DBSCAN map, triage table, shelters, hazards, ticker) | working                                | verified in browser incl. role chip + sign-out                                                                  |
| Yjs + WebRTC LAN mesh                                                                     | working                                | deterministic dialer, full-state exchange + gossip, IndexedDB persistence; no server dependency                 |
| Data-mule sync (push + pull)                                                              | working                                | `/api/sync` idempotent upserts; validated envelope; pull merges triage status + shelters                        |
| Responder auth (JWT + roles + lockout + throttles)                                        | working                                | curl matrix + integration tests                                                                                 |
| ICE data minimization                                                                     | working                                | anon `GET /api/sos` returns `ice:null`; responder tokens see the card                                           |
| Versioned migrations                                                                      | working                                | `001_baseline`, `002_indexes_retention`; checksum-tracked, boot-applied, idempotent                             |
| Ops foundation                                                                            | working                                | request IDs, structured redacted logging, `/api/ready`, security headers, graceful shutdown, sync_log retention |
| CI (lint, typecheck, tests with Postgres service, build)                                  | configured, not yet observed on GitHub | `.github/workflows/ci.yml`                                                                                      |
| Signed mesh reports                                                                       | **completed**                          | every citizen record is a signed event; verified at all boundaries                                              |
| Offline maps (MapLibre + packs)                                                           | **completed**                          | demo pack shipped; download/verify/resume/version/delete; local search; OSM pipeline documented                 |
| Offline routing                                                                           | **completed**                          | Dijkstra/A* in a Web Worker; hazard penalties; alternatives; 10k-node benchmark                                 |
| Hazard verification + confidence                                                          | **completed**                          | observation workflow + transparent scoring (identity non-stacking)                                              |
| Rescue teams/missions + responder app                                                     | **completed**                          | lifecycle, conflict-safe assignment, /responder surfaces, offline-tolerant updates                              |
| Official alerts + CAP adapters                                                            | **completed**                          | portal-signed alerts, dedup, draft→publish lifecycle; CAP 1.2 import/export (feed off by default)               |
| Shelter ops + relief inventory                                                            | **completed**                          | occupancy ledger + clamping; transaction ledger with negative-stock prevention; allocation flow                 |
| Offline routing, N-of-M consensus, relay election, mesh simulator, APK                    | **missing**                            | roadmap                                                                                                         |
| Capacitor/field APK build                                                                 | **missing**                            | roadmap                                                                                                         |

## Baseline test results (2026-11-28, after Phase 1)

| Suite                                                | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`                                       | clean (0 errors, 0 warnings)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `npm run typecheck`                                  | 0 errors across server, client, @beacon/shared, @beacon/crypto                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `npm test` (server, with `BEACON_TEST_DATABASE_URL`) | **129/129 passed** (incl. Phase-4 multi-portal suite: unauthorized 403, enrollment, stale-auth rejection, idempotent ingest, cross-portal refusal, peer staleness) (incl. Phase-3 community suite: chat E2E/moderation, family lifecycle/revocation, missing-person privacy/matching, medical RBAC, volunteer gates, recovery, clustering extensions, analytics time-bases, AI gates) — 75 pre-Phase-1 (schemas, auth, ratelimit, dbscan, migrations, HTTP/WS integration) + 17 new signed-event pipeline tests (ingest+receipt, tamper, identity mismatch, duplicates, seq replay, portal-authority, amendment chains, signed cancellations, incremental cursor, ICE confidentiality, incident isolation/lifecycle, password change + admin reset, logout revocation, audit, WS regression) |
| `npm test` (client)                                  | **33/33 passed** — utils (11) + signed-event layer (22: gateway election, dial planner, chunking, delivery ordering, verification/tamper/identity, derived views incl. legacy merge + quarantine, portal-status evidence, payload caps)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `@beacon/crypto` tests                               | **5/5 passed** (sign/verify round-trip, tamper, seed determinism, seal/open, event signing, deviceId↔key binding)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `npm run build`                                      | success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Live E2E                                             | node-signed SOS pushed via `/api/sync` v2 → applied → portal receipt verified offline → projection `verified=true`, `ice=null`; incidents created/transitioned/region-isolated via curl; browser field app shows mesh metrics + delivery strip and syncs ("server syncing"); dashboard shows Delivery/Status/Trust columns, Incidents page, role gating                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`npm audit --omit=dev`: body-parser and qs fixed via `npm audit fix` during this
phase. Remaining, **deliberately not auto-fixed** (breaking majors):

- `react-router` 6 → 7 (moderate: open redirect via `<Link>` backslash; SSR
  error-deserialization — this SPA uses neither SSR nor external Links). Upgrade
  scheduled with the next client dependency pass.
- `zod` 3 → 4 (high: memory exhaustion on oversized constrained collections).
  Mitigated today by the shared schemas' hard array caps (`max(500)`); the major
  upgrade is a roadmap item.

## Known limitations (documented, owner phases assigned)

See [FEATURE_TRACKER.md](FEATURE_TRACKER.md) for the full per-feature status and
[IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md) for sequencing. Highlights:

- `/api/sync` `removed[]` and `origin` are client-asserted — authenticated by
  device signatures in the next phase, not by server trust.
- `/ws/mesh` presence is unauthenticated by design; duplicate-id takeover is now
  rejected and the stale-eviction bug fixed, but full identity requires signing.
- ICE cards travel in plaintext over the mesh; sealed encryption exists but is
  unwired.
- Refresh tokens rotate but have no server-side revocation store (logout clears
  the cookie only).
- Rate limiting is per-process (correct for the single-portal model); behind a
  NAT/proxy all clients share one bucket.
- Demo seeding still resets data tables and re-enables the three demo accounts
  (`npm run db:seed`); it refuses to run in production without an override.

## Repository state

- `main` == `origin/main` == `de9ea07`; `origin/anurag/features` fully merged; no
  divergent branches.
- All Phase A + Phase 0 work is uncommitted in the working tree, ready for one
  or two commits (`git ls-files server/.env` confirms no secrets are tracked).
- `.agents/`, `agent/`, `.claude/`, `.tools/`, `.zcode/`, `skills-lock.json` are
  local tooling, now gitignored.
