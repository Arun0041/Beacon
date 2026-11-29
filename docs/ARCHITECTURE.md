# Beacon — Architecture

Beacon is an offline-first disaster-communication platform. One Node process (the
**portal**) plays every infrastructure role: REST API, Postgres persistence, WebRTC
signalling/presence, live dashboard push, and static hosting of the app. Phones on
the same LAN form a peer-to-peer WebRTC mesh and replicate application state with a
Yjs CRDT; any device that regains connectivity acts as a **data mule**, pushing the
neighbourhood's data to the portal and pulling triage updates back.

There is no dedicated hardware. Every capability is software running on ordinary
phones, laptops and Wi-Fi. The portal on a battery-powered router is the software
stand-in for a portable "RescuePod".

## Component map

```
┌────────────────────────────── one Node process (portal) ─────────────────────────────┐
│  client/dist (static)   Express REST API   /ws/mesh (signalling)   /ws/live (push)   │
│            │                  │                    │                     │          │
│            │            routes/api.ts           ws.ts                  ws.ts        │
│            │                  │                    │                     │          │
│            │            Postgres 16 ◄── migrations (server/migrations/*.sql)  │      │
└───────────┼──────────────────┼────────────────────┼─────────────────────┼──────────┘
            │                  │  /api/sync (mule) │                     │
     browser tabs        data-mule devices     phone peers          responder console
            │                  │                    │                     │
            └──────────── client (React PWA, one bundle, two shells) ───────┘
                              │
              Y.Doc (yjs) over WebRTC DataChannels (iceServers: [] — LAN-local)
              persisted per device in IndexedDB ("lifeline-mesh")
```

## Workspaces

| Workspace         | Role                                                                                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`          | React 18 + Vite + TypeScript PWA. Field app (`/`) and responder console (`/dashboard`) in one bundle. Yjs/WebRTC mesh engine, IndexedDB persistence, service worker app-shell cache.                            |
| `server`          | Express 4 + TypeScript. REST API, JWT responder auth, DBSCAN clustering, versioned migrations, WS signalling + authenticated live push.                                                                         |
| `packages/shared` | Zod schemas + inferred types for every replicated record and the mule-sync envelope. The single source of truth for data models on both sides.                                                                  |
| `packages/crypto` | Ed25519 device identity, canonical-JSON (RFC 8785) `signRecord`/`verifyRecord`, X25519+HKDF+XChaCha20-Poly1305 sealed encryption. Primitives exist; report signing is not yet wired into the mesh (next phase). |

## Data flow

1. **Local-first signed events.** Every citizen mutation produces an immutable
   signed event (author = device Ed25519 key, monotonic seq) stored in the Y.Doc's
   `events` map. Derived views reconstruct report state per entity chain; legacy
   pre-event records surface as explicit unverified entries. UI reads come from
   the zustand replica rebuilt on every doc update.
2. **Mesh gossip.** Each doc update is rebroadcast to every open WebRTC
   DataChannel (epidemic gossip). Full state is exchanged when a channel opens;
   Yjs state vectors make re-delivery idempotent — no manual dedup.
3. **Mule sync (v2).** Every 15 s each device polls `/api/health` (protocol
   negotiation), pushes its outbox of signed events to `POST /api/sync` (bounded
   batches, backoff+jitter, portal-signed receipts) and pulls only events past its
   cursor (`GET /api/events`). Gateway election (sync history, backlog, battery)
   picks who pushes for a cluster; critical events always push directly.
4. **Live push.** REST mutations emit events on an in-process bus; `/ws/live`
   forwards them to authenticated dashboard sockets (`{t:"auth", token}`
   handshake) for the dispatch ticker and instant refreshes.
5. **Clustering.** `GET /api/cluster` runs in-process DBSCAN (haversine, metres)
   over open SOS reports to drive the incident map; PostGIS is a documented swap
   when volumes outgrow it.

## Trust boundaries

- **Phone ↔ phone (mesh):** untrusted peers. Payloads are schema-validated on
  ingest; identity is callsign-based until signed reports land. See
  [THREAT_MODEL.md](THREAT_MODEL.md).
- **Device ↔ portal (mule):** unauthenticated but rate-limited and strictly
  validated; ICE medical cards are purpose-restricted to responder tokens.
- **Responder ↔ portal:** JWT (15-min access token in memory + rotating
  httpOnly refresh cookie), role-based authorization
  (`admin`/`dispatcher`/`viewer`), `/ws/live` first-message handshake.

## Key module map

Server: `index.ts` (composition, static, WS upgrade, boot migrations, retention
prune, graceful shutdown) · `app.ts` (the API app factory shared with tests) ·
`routes/api.ts` · `routes/auth.ts` · `ws.ts` · `migrate.ts` + `../migrations/*.sql` ·
`ratelimit.ts` · `logger.ts` · `dbscan.ts` · `config.ts` (zod-validated env).

Client: `lib/net.ts` (mesh engine) · `lib/sync.ts` (mule agent) · `lib/auth.ts`
(responder session) · `lib/identity.ts` (device keys) · `lib/store.ts` (zustand) ·
`pages/field/*` · `pages/dash/*` · `public/sw.js` (app-shell cache; never caches
`/api` or `/ws`).

## Deliberate constraints (documented, not accidents)

- Browsers cannot create Wi-Fi links; peers must share a network. The portal is
  the software stand-in for a portable hotspot.
- Service workers/geolocation need HTTPS or localhost; on plain-HTTP LAN
  deployments the app runs per-session and SOS falls back to manual pin placement.
- Identity is a device-local callsign + key pair; signed reports are the next phase.
- One process scales to a neighbourhood, not a city; PostGIS and sharding are
  roadmap items.
