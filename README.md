# Beacon — Offline-First P2P Mesh for Disaster Response

Beacon (formerly LifeLine) is a zero-install-capable emergency platform that keeps
working when cellular and internet infrastructure fail. Phones on the same local
network form a peer-to-peer WebRTC mesh; any device that regains connectivity acts
as a **data mule**, pushing the neighbourhood's data to a responder command centre.

The citizen app separates two kinds of distress, following the "I'm safe / I need
help" convention used by Red Cross, AlertTraveler and QuakeReady:

- **Emergency** — life-threatening SOS. Hold-to-confirm button, shares location and
  the victim's Medical ID (ICE). Red, always the hero of the home screen.
- **Help** — non-urgent assistance (drinking water, food, shelter, medical supplies,
  transport, other). Amber, one tap + optional note. Queued separately for responders.

One Node process plays every infrastructure role: REST API, Postgres persistence,
WebRTC signalling/presence, live dashboard push, and static hosting of the app
(the "captive portal" role — point any phone on the LAN at `http://<host>:8787`).

## Feature map

**Beacon (citizen app, light & calm)**

- Two distinct flows: **Emergency SOS** (hold, red) and **Help request** (categories, amber)
- **Medical ID (ICE)** — blood type, allergies, conditions, next of kin; attached to
  every emergency SOS automatically
- **Shake-to-SOS**, **"I'm safe" check-ins**, **SOS strobe** (Morse flasher + wake-lock)
- Offline map with SOS / help / hazard / shelter markers; tap-to-report hazards
- Mesh chat (neighbourhood + rescue channels), cached survival guides with CPR metronome
- Device status (mesh, sync, battery) lives on the Profile page — the SOS page stays clean

**Beacon Command (responder console, dark & restrained)**

- **Responder sign-in** (JWT + refresh cookie, role-based: admin / dispatcher / viewer);
  the citizen field app stays account-free
- Operations board: bare-number KPI strip (emergencies / critical / help / safe /
  hazards / shelters / devices), incident map with DBSCAN clusters, dispatch queue
  for critical emergencies, sector-density ranking, live dispatch ticker
- Requests table with **All / Emergencies / Help** tabs, triage status machine, ICE chips
- **Shelter registry** — responder-created shelters propagate to every phone
- Hazard board

## Stack (PERN)

| Layer    | Technology                                                 |
| -------- | ---------------------------------------------------------- |
| Postgres | PostgreSQL 16 (Docker), versioned SQL migrations + seeds   |
| Express  | REST API, static hosting, WS upgrade routing               |
| React    | Vite + TypeScript PWA, Tailwind v4, Inter, Motion, Leaflet |
| Node     | Express 4, `ws` signalling, `pg`                           |
| Mesh     | Yjs CRDT over WebRTC DataChannels, IndexedDB storage       |

## Quick start

Requires Node 20+ and Docker (or any local Postgres). The compose file maps
Postgres to **host port 5433** to avoid clashing with a locally installed Postgres;
`server/.env` (copy from `server/.env.example`) points the server at it.

```bash
# 1. install everything (workspaces)
npm install

# 2. start Postgres
docker compose up -d db

# 3. create schema (versioned migrations) + demo data
npm run db:init
npm run db:seed

# 4. configure the connection (defaults to localhost:5433)
cp server/.env.example server/.env

# 5a. development (API on :8787, Vite on :5173 with proxy)
npm run dev

# 5b. production (single origin — the "portal" role)
npm run build
npm run start        # serves app + API at http://localhost:8787
```

Open `http://localhost:8787` (or `:5173` in dev). First run asks for a callsign.
`/dashboard` asks responders to sign in — seeded demo accounts are
`admin` / `dispatcher` / `viewer` with the `BEACON_DEMO_PASSWORD` value
(`demo-only-password` unless overridden). Migrations run automatically at server
boot and are tracked in `schema_migrations`; `npm run db:init` applies them manually.

**Mesh demo (no internet needed):** build the client, run `npm run start`, then open
the URL from two devices on the same Wi-Fi. The top bar shows linked peers; SOS, chat
and hazards sync directly between them. Toggle airplane mode with Wi-Fi kept on to
prove the P2P path — the `SERVER` chip flips to `OFFLINE` while mesh keeps working.

**Endpoints:** `GET /api/stats`_, `GET /api/sos[?status=]`, `PATCH /api/sos/:id/status`_,
`GET /api/hazards`, `GET /api/shelters`, `POST /api/shelters`_, `GET /api/cluster?eps=150&minPts=3`_,
`POST /api/sync` (mule ingest: SOS + hazards + check-ins), `GET /api/health`,
`POST /api/auth/login|refresh|logout`. (* = responder JWT required.)

**Security model:** the mesh-sync surface (`/api/sync`, public reads) is open to any
device because every phone acts as a data mule, but it is strictly schema-validated
(shared Zod schemas), rate-limited, and **ICE medical cards are stripped from
unauthenticated `GET /api/sos` responses** — only responder tokens see them.
Responder routes require a JWT access token (15 min) with role enforcement;
`/ws/live` authenticates with a first-message token handshake. Demo seeding is
refused in production unless `BEACON_ALLOW_DEMO_SEED=1`.

## How the mesh works

```
phone A ←→ phone B ←→ phone C        Yjs updates over WebRTC DataChannels
   ↓         ↓         ↓             (server never sees mesh payloads)
        portal server                 REST POST /api/sync when reachable
             ↓                        (any device can be the mule)
        Postgres → dashboard          DBSCAN clustering, triage queue
```

- **Discovery & signalling** — `/ws/mesh` tracks presence and relays SDP/ICE. Peers use
  empty `iceServers` (host candidates only): the connection is genuinely LAN-local.
- **Replication** — one `Y.Doc` holds SOS, hazards and chat. Full state is exchanged when
  a DataChannel opens; incremental updates are gossiped to every other peer. Received
  updates are rebroadcast (epidemic protocol) and Yjs state vectors make re-delivery
  idempotent — no manual dedup.
- **Persistence** — `y-indexeddb` survives reloads/crashes; storage is marked persistent.
- **Mule sync** — every device polls `/api/health`; on reachability it pushes local state
  (idempotent upserts keyed by client UUID) and pulls server-side triage status changes
  back into the CRDT.
- **Routing constraint (known, by design):** browsers cannot create Wi-Fi links themselves,
  so peers must share a network first. The portal server on a battery-powered router is the
  software stand-in for the planned portable "RescuePod" hardware.

## Repository layout

```
server/                 Express + Postgres + signalling
  src/index.ts          portal composition, static hosting, WS upgrade, boot migrations
  src/app.ts            API app factory (shared by portal and integration tests)
  src/routes/api.ts     REST: sync ingest, queries, cluster, stats (role-guarded)
  src/routes/auth.ts    responder JWT login/refresh/logout + role middleware
  src/migrate.ts        versioned, checksum-tracked migration runner
  migrations/           numbered SQL migrations (001 baseline, 002 indexes/retention)
  src/dbscan.ts         geographic DBSCAN (haversine, metres)
  src/ws.ts             /ws/mesh signalling + /ws/live authenticated push
  src/logger.ts         structured JSON logging with sensitive-data redaction
  src/ratelimit.ts      in-memory sliding-window rate limiter
  src/config.ts         zod-validated environment configuration
  src/seed.ts           reproducible demo dataset (Phagwara/LPU area)
  src/__tests__/        unit + integration suites (see docs/TESTING.md)
client/
  src/lib/net.ts        mesh engine: Y.Doc, WebRTC peers, gossip, mule merge
  src/lib/sync.ts       data-mule sync agent (validated push + pull)
  src/lib/auth.ts       responder session (memory token + silent refresh)
  src/pages/field/      SOS hold-button, map, chat, survival wiki
  src/pages/dash/       login gate + command centre: overview, SOS queue, hazards
  public/sw.js          app-shell service worker (HTTPS/localhost only)
docs/                   architecture, threat model, roadmap, API, testing, offline capabilities
```

## Field-app vs. dashboard

- `/` — field mode: hold-to-broadcast SOS (GPS with manual pin fallback), offline map with
  hazard reporting, broadcast channels, cached first-aid wiki with a 110 BPM CPR metronome.
- `/dashboard` — command mode: KPI row, live incident map with DBSCAN cluster circles,
  priority queue, full SOS table with triage status transitions, hazard board.

## Known constraints (deliberate, documented)

- **Secure contexts:** service workers and browser geolocation require HTTPS or localhost.
  On plain-HTTP LAN deployments the app runs per-session from the portal; SOS falls back
  to manual pin placement. The hardened field build wraps the same UI as an Android APK
  (Capacitor) — next milestone.
- **Identity** is a device-local callsign, not authenticated accounts. The crypto
  primitives (Ed25519 signing, sealed encryption) already exist in `@beacon/crypto`;
  wiring them into mesh reports is the next phase.
- **ICE cards on fresh devices:** unauthenticated server pulls omit ICE medical data
  (data minimization). A freshly wiped device receives ICE for older records only via
  mesh gossip from peers that hold them — by design.
- **Chat identity** is callsign-based; duplicates possible. v2 adds per-device suffixes.
- **PostGIS** not required yet — DBSCAN runs in-process. Swap when datasets outgrow it.

## Next milestones

1. Contraction of hazard-weighted offline routing (A* in WASM over OSM graph extracts).
2. Capacitor APK field build + distribution page on the portal.
3. Mesh simulator (500 virtual nodes) for delivery-ratio/latency evaluation.
4. Signed reports + N-of-M hazard consensus to defend against spoofing.
5. Battery-aware relay election and gateway election for shared uplinks.

## Architecture

```mermaid
flowchart LR
  subgraph Devices["Device tier (offline-capable)"]
    C1["Citizen PWA / Android shell<br/>Ed25519 identity · signed events"]
    C2["Citizen / responder device"]
  end
  subgraph Mesh["Mesh tier (no internet)"]
    W["WebRTC data channels<br/>P0–P5 priority queues · TTL · dedup"]
  end
  subgraph Portal["Portal tier (Express + PostgreSQL)"]
    API["REST API + RBAC + audit"]
    EV["Signed-event ingest (v2)"]
    PB["Public portal (verified-only)"]
    WS["Signalling + live push"]
  end
  GW["Gateway / data mule device"]

  C1 <--> W
  C2 <--> W
  W -->|store-and-forward| GW
  GW -->|portal-signed receipts| API
  C1 -->|outbox sync when reachable| EV
  API --> PB
  WS -.-> C1
```

```mermaid
sequenceDiagram
  participant V as Victim device (offline)
  participant N as Neighbour device
  participant M as Gateway/mule
  participant P as Portal
  V->>V: hold SOS → sign EventEnvelopeV1 (Ed25519)
  V->>N: relay frame [P0, ttl 8] over WebRTC
  N-->>V: peer ack (delivery: shared_with_peers)
  M->>V: gossip pull (mule passes by)
  M->>P: POST /api/sync (outbox, backoff+jitter)
  P->>P: verify RAW envelope · bind identity · idempotent ingest
  P-->>M: portal-signed receipt (received_by_server)
  P->>P: dispatcher acknowledges (acknowledged_by_responder)
```

### Data model (core entities)

```mermaid
erDiagram
  sos_reports ||--o{ event_log : "entity events"
  incidents ||--o{ rescue_missions : coordinates
  rescue_missions ||--o{ mission_events : state trail
  rescue_teams ||--o{ rescue_missions : assigned
  shelters ||--o{ shelter_events : occupancy
  relief_items ||--o{ relief_transactions : reserve/consume/release
  relief_requests }o--|| relief_items : allocated
  family_groups ||--o{ family_members : device-signed
  family_groups ||--o{ family_invites : single-use atomic
  missing_cases ||--o{ sightings : reviewed
  portal_registrations ||--o{ portal_sync_log : push/pull
  responder_users ||--o{ responder_keys : sealed-ICE recipients
```

### Deployment

```mermaid
flowchart TB
  U["Users"] -->|HTTPS| CD["Caddy (auto-TLS, beacon.vectorbase.in)"]
  CD -->|reverse_proxy :8787| NP["beacon-portal container (non-root, healthcheck)"]
  NP --> PG[("lifeline-db container (pgdata volume)")]
  NP -.->|Docker secret| SEC[("jwt secret file")]
  DEV["Dev: npm run dev (tsx + vite)"] -.-> LDB[("docker db :5433")]
```

## Verification (Phase 5)

| Gate                | Result                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------- |
| Tests               | **225 passing** (153 server incl. security-audit suite + 57 client + 9 crypto + 6 simulator) |
| TypeScript / ESLint | 0 errors / 0 problems                                                                        |
| Production build    | green                                                                                        |
| Simulator           | 54 deterministic runs, 10–500 devices, full-vs-adaptive — `research/simulation/`             |
| Benchmarks          | API p99 ≤ 28 ms · 200 WS in 411 ms · DBSCAN 5k pts 68.5 ms — `research/benchmarks/`          |
| Security            | 67 audit findings fixed; boundaries regression-tested                                        |

Key docs: [Architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [Threat model](docs/THREAT_MODEL.md) · [Offline capabilities](docs/OFFLINE_CAPABILITIES.md) · [Deployment](docs/DEPLOYMENT.md) · [Mobile/Android](docs/MOBILE.md) · [Multi-portal](docs/MULTI_PORTAL.md) · [Demo drill](docs/DEMO.md) · [Device testing](docs/DEVICE_TESTING.md) · [Research paper](docs/RESEARCH_PAPER.md) · [Testing](docs/TESTING.md)

## Deployment

- **Local dev**: `npm install` → `docker compose up -d db` → `npm run dev` (API :8787, Vite :5173)
- **Single VM (production shape)**: `docker compose up -d --build` → front with Caddy per `docs/DEPLOYMENT.md`
- **Live pilot instance**: deployed at `98.70.60.82` (Caddy active; `https://beacon.vectorbase.in` activates automatically once the DNS A-record points at the VM)
- **Drill demo**: `npm run db:drill` then `docs/DEMO.md`

## Status

Beacon is a **prototype / controlled-pilot system**. It is not approved for
unsupervised real-world emergency reliance until operational, security,
real-device and emergency-management stakeholder validation completes.
Simulator results are model estimates, never physical measurements; the
physical-device validation matrix and its pending rows live in
[docs/DEVICE_TESTING.md](docs/DEVICE_TESTING.md).
