# Beacon — Testing Guide

## How to run

```bash
npm install          # workspace install (npm ci in CI)
docker compose up -d db

npm run lint         # ESLint (flat config)
npm run typecheck    # server + client + @beacon/shared + @beacon/crypto
npm test             # all workspace test scripts
npm run build        # client production build (includes tsc --noEmit)
```

## Database-backed tests

Server integration suites (`api.integration.test.ts`, `migrate.test.ts`) need a
**disposable** Postgres database:

```bash
docker compose exec db psql -U lifeline -c "CREATE DATABASE beacon_test"
cd server
BEACON_TEST_DATABASE_URL="postgres://lifeline:lifeline@localhost:5433/beacon_test" \
DATABASE_URL="postgres://lifeline:lifeline@localhost:5433/beacon_test" \
npx vitest run
```

Without `BEACON_TEST_DATABASE_URL` those suites **skip loudly** (a visible
console warning marks the skip — never a silent pass). CI always provides the
database via a service container, so GitHub runs always execute them.

The integration tests boot the **same app factory the portal serves**
(`server/src/app.ts buildApp()`) on an ephemeral port and exercise real HTTP +
WebSocket flows, including the `/ws/live` auth handshake.

## Suite inventory (baseline 2026-11-28, after Phase 4 — all green)

| Suite                    | File                                           | Count | Kind                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared schema validation | `server/src/__tests__/validation.test.ts`      | 19    | unit (Zod contracts, caps, numeric-string rejection)                                                                                                                                  |
| Auth middleware          | `server/src/__tests__/auth.test.ts`            | 15    | unit (jose-signed tokens: 401/403/claims/expiry paths)                                                                                                                                |
| Rate limiter             | `server/src/__tests__/ratelimit.test.ts`       | 5     | unit (windowing, keying, Retry-After)                                                                                                                                                 |
| DBSCAN                   | `server/src/__tests__/dbscan.test.ts`          | 8     | unit (haversine, clusters, border points, radius floor)                                                                                                                               |
| Migrations               | `server/src/__tests__/migrate.test.ts`         | 4     | integration vs real Postgres (apply, idempotency, checksums, tamper)                                                                                                                  |
| HTTP/WS API              | `server/src/__tests__/api.integration.test.ts` | 24    | integration (sync ingest positive/negative, role matrix, ICE minimization, request IDs, JSON 404, refresh rotation + disabled recheck, WS handshake accept/reject/timeout, login 429) |
| Client utils             | `client/src/lib/__tests__/utils.test.ts`       | 11    | unit (geo, ice, uid, toast store, envelope validation)                                                                                                                                |
| Crypto                   | `packages/crypto/src/index.test.ts`            | 3     | unit (sign/verify round-trip + tamper, seed determinism, seal/open)                                                                                                                   |

Totals: **187 tests** (129 server incl. DB suites, 53 client, 5 crypto) — plus
lint, typecheck (4 workspaces) and production build as release gates.

## What is not automated (and why)

- **End-to-end browser flows** (login → board → field SOS) are verified manually
  per phase with a real browser; a Playwright smoke suite is on the roadmap once
  flows stabilize — it would be the first new dev dependency beyond the current
  set.
- **Mesh behaviour between two real devices** (airplane-mode demo) needs physical
  radios; the manual checklist below covers it.
- **Load/soak** — deferred to the mesh-simulator phase (500 virtual nodes).

## Manual verification checklist (per release)

1. `docker compose up -d db && npm run db:init && npm run db:seed && npm run build && npm run start`
2. Field app: onboarding consent → "I'm safe" check-in → hold-to-SOS → cancel →
   hazard report → chat message → wiki page opens offline.
3. Dashboard: login (`dispatcher` / `BEACON_DEMO_PASSWORD`) → board renders with
   "Live feed connected" → triage PATCH on a critical SOS → create a shelter →
   sign out → refresh page → login gate returns.
4. Mesh: two devices/simulated tabs on the same LAN; `SERVER` chip flips
   `OFFLINE` with airplane mode on while chat/SOS still sync peer-to-peer.
5. Ops: `curl -i /api/health` shows `X-Request-Id`; `/api/ready` flips 503 while
   Postgres is stopped; `/api/nope` returns JSON 404; response headers include
   CSP, nosniff, DENY.
6. Migrations: run `npm run db:init` twice (second is a no-op); data from the
   previous seed survives.

## Conventions for new tests

- Pure logic → unit tests next to the module (`__tests__/`), no DB.
- Anything touching Postgres → integration style with the env-gated suite;
  create data with unique `it-*`/run-scoped ids so re-runs stay green.
- Never skip a failing test; the env-gate pattern (loud `console.warn` +
  `describe.skip`) is the only sanctioned skip.
- Every phase must record its results in `docs/CURRENT_STATE.md`.
