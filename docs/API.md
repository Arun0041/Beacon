# Beacon — API Reference

Base: `http://<portal-host>:8787` (same origin as the app — the portal serves
both). All bodies are JSON. Every response carries an `X-Request-Id` header;
inbound `X-Request-Id` values matching `[\w.-]{8,64}` are honoured so gateways
can correlate. Errors use the shape `{"error": "<message>", "requestId": "…"}`
(with `500` bodies never leaking internals). Unknown `/api/*` paths answer
JSON `404 {"error":"not found"}`.

## Authentication

- `POST /api/auth/login` — `{username, password}` → `{accessToken, role, userId}`
  - httpOnly `beacon_refresh` cookie (rotated on every refresh). Rate limit
    10/min/IP → `429`; 5 failed attempts lock an account 15 min → `423`.
    Roles: `admin`, `dispatcher`, `viewer`.
- `POST /api/auth/refresh` — cookie → new `{accessToken, role}` + rotated
  cookie. Re-checks `disabled`/`locked_until` server-side.
- `POST /api/auth/logout` — clears the cookie. (Server-side token revocation
  is a documented later addition.)
- Access tokens: 15 min, HS256, `iss: beacon-portal`, `aud: beacon-responder`.
  Send as `Authorization: Bearer <token>`.

## Endpoints

| Method & path               | Auth             | Body / query                                                       | Response                                                                                            | Notes                                                                                                                                                                                                                                           |
| --------------------------- | ---------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`           | public           | —                                                                  | `{ok, time, uptime}`                                                                                | liveness only (no DB touch)                                                                                                                                                                                                                     |
| `GET /api/ready`            | public           | —                                                                  | `{ok:true}` or `503 {ok:false, error}`                                                              | readiness; pings Postgres                                                                                                                                                                                                                       |
| `POST /api/sync`            | public*          | `{deviceId, sos[], hazards[], checkins[], removed[]}` (≤500/array) | `{ok, pushed, removed, skipped, failed}`                                                            | mule ingest. * rate-limited 60/min/IP. Envelope 400 on bad deviceId/shapes; each item validated against `@beacon/shared` schemas — untrusted items are skipped (`skipped`), DB failures counted (`failed`); one bad item never aborts the batch |
| `GET /api/sos`              | public           | `?status=`, `?kind=`, `?since=<ms>`                                | `SosRecord[]`                                                                                       | newest-first, LIMIT 500. **ICE cards omitted (`ice:null`) without a responder token**                                                                                                                                                           |
| `PATCH /api/sos/:id/status` | dispatcher/admin | `{status}`                                                         | `SosRecord`                                                                                         | triage state machine; 404 unknown id; 400 bad status                                                                                                                                                                                            |
| `GET /api/hazards`          | public           | —                                                                  | `HazardRecord[]`                                                                                    | newest-first, LIMIT 500                                                                                                                                                                                                                         |
| `GET /api/shelters`         | public           | —                                                                  | `ShelterRecord[]`                                                                                   | registry replicated to phones                                                                                                                                                                                                                   |
| `POST /api/shelters`        | dispatcher/admin | `ShelterInput` (id optional)                                       | `{ok, id}`                                                                                          | validated by `ShelterInputSchema`                                                                                                                                                                                                               |
| `GET /api/cluster`          | responder (any)  | `?eps=<m 30-2000>`, `?minPts=<1-20>`                               | `{eps, minPts, total, clusters[]}`                                                                  | in-process DBSCAN over open SOS reports                                                                                                                                                                                                         |
| `GET /api/stats`            | responder (any)  | —                                                                  | `{open, critical, emergencies, helpRequests, byStatus, hazards, devices, safe, shelters, lastSync}` | dashboard KPI strip                                                                                                                                                                                                                             |

Record schemas are defined once in `packages/shared/src/index.ts` and enforced
server-side on ingest; clients validate the outgoing sync envelope locally
before spending bandwidth.

## Sync protocol v2 (signed events)

- `GET /api/health` returns `{ok, protocol: 2, ...}` — clients negotiate by version.
- `POST /api/sync` (public*, 60/min/IP) — `{protocol: 2, deviceId, events[], removed[]}`
  (≤200 signed events, ≤100 signed removals). Every event must pass:
  envelope/payload schema → Ed25519 signature over the RAW received object →
  deviceId = fingerprint of the embedded key → portal key for `status.changed`/
  `shelter.created` → per-author monotonic seq → amendment-chain integrity.
  Known eventIds short-circuit as duplicates (idempotent).
  Response: `{ok, protocol: 2, applied, duplicates, rejected[{eventId,reason}],
cursor, receipts[{eventId,state,ts,sig}], removed}`. Receipts are Ed25519-signed
  by the portal and verifiable offline via the key endpoint.
- Legacy v1 bodies (plain unsigned records) are still accepted and stored as
  unverified legacy events; projections keep working.
- `GET /api/events?since=<cursor>&limit≤200` (public) — incremental event pull;
  `GET /api/events/entity/:entityId` — all events for one report (sealed ICE
  envelopes only; unreadable without a responder key).

## Keys

- `GET /api/keys/server` (public) — portal Ed25519 identity (`{server, keyId,
signingPublicKey, alg}`); verifies receipts and portal-signed events offline.
- `GET /api/keys/responders` (public) — active responder X25519 keys (citizens
  seal ICE to ≤3).
- `POST /api/keys/responders` (`ice.open`) — register/rotate the caller's key.
- `DELETE /api/keys/responders/:keyId` (`keys.manage`) — revoke (stops new seals).

## Incidents

- `GET /api/incidents` (`incident.read`; region-scoped when the token carries a region)
- `POST /api/incidents` (`incident.write`) — id/status/timestamps assigned server-side (draft)
- `PATCH /api/incidents/:id/status` (`incident.write`) — strict single-step lifecycle
  draft → active → response → recovery → closed → archived (409 on skips/backwards)
- `POST /api/incidents/:id/associate` (`incident.associate`) — attach reports by
  event id or entity id; overrides location-based auto-association

## Administration & audit

- `POST /api/admin/users/:id/password` (`users.manage`) — reset + token-version bump
- `PATCH /api/admin/users/:id/disabled` (`users.manage`)
- `GET /api/admin/audit?limit≤200` (`audit.read`)
- `GET /api/auth/me` — session identity + capability snapshot for the UI
- `POST /api/auth/change-password` — self-service; bumps token_version (all refresh
  tokens die); refresh tokens are single-use (rotated + jti-revoked on logout)

## WebSockets

**`/ws/mesh`** — citizen signalling + presence (unauthenticated by design).

- Client → server: `{t:"hello", id, name}` (id ≤128 chars, name ≤80) and
  `{t:"signal", to, data}` (SDP/ICE; relayed verbatim to the target peer).
- Server → client: `{t:"peers", peers:[{id,name}]}` on every presence change,
  `{t:"signal", from, data}`.
- Guards: 10 MB `maxPayload` (full-state exchange goes over DataChannels, not
  here), duplicate-id takeover refused (`{t:"error", error:"id already in use"}`),
  30 s ping/pong heartbeat evicts dead sockets.

**`/ws/live`** — responder dashboard push. First message within 5 s must be
`{t:"auth", token}` (a valid access token); success → `{t:"ready"}` then a
stream of events: `sos.new`, `hazard.new`, `sos.status`, `sos.removed`,
`checkin`, `shelter.new`, `sync`. Failures close with `4001 unauthorized` or
`4003 forbidden`. 64 KB maxPayload; heartbeat as above.

## Conventions

- Response shapes are the ones the shipped client consumes (documented above);
  there is no envelope rewrites-in-progress — don't change a shape without
  updating `client/src/lib/api.ts` and its tests in the same commit.
- Mutations return `ok: true` plus operation counters; queries return bare
  payloads.
- Data minimization: sensitive fields (currently ICE) are purpose-restricted —
  add new sensitive fields behind the same pattern.
- Retention: `sync_log` rows older than 30 days are pruned at boot.
