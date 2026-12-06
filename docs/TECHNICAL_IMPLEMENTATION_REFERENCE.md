# Beacon — Complete Technical Architecture & Implementation Reference

> **Purpose:** Exhaustive, code-verified technical reference for research paper writing. Every module path, schema, constant, cryptographic primitive, protocol rule, database table, and measured/simulated figure below is traced directly to the Beacon source tree.

---

## 1. System Overview & Core Problem

**Beacon** (formerly _LifeLine_) is a software-only, offline-first disaster-response and emergency-coordination platform built for scenarios where cellular backhaul, internet gateways, and grid power fail simultaneously.

### Three-Tier Hybrid Architecture

1. **Device Tier (Citizen PWA + Responder Console + Capacitor Android Shell)**
   - Account-free citizen field app (`/`), authenticated responder command console (`/dashboard`), field responder views (`/responder`), and native Android wrapper (`client/android`).
   - Stores an Ed25519 device identity seed and an immutable signed-event log in browser `IndexedDB` (`beacon-identity`, `lifeline-mesh`, `beacon-outbox`), with UI state derived into a Zustand store (`useNet`).
2. **Mesh & Zero-Infrastructure Tier**
   - Combines **WebRTC `RTCDataChannel`s**, **same-device `BroadcastChannel`**, **serverless QR/compact-code pairing (`BCN1:`)**, **zero-Wi-Fi signed event QR/Web NFC transfer (`BCE1:` & `QrEmergencyPayload`)**, **online `/ws/mesh` relay fallback**, and **native Android Google Nearby Connections (`Strategy.P2P_CLUSTER`: Bluetooth + BLE + Wi-Fi Direct)** through a unified `MeshTransport` abstraction.
3. **Portal Tier (Single-Process Node.js + Express + PostgreSQL 16)**
   - Serves the static SPA (`client/dist`), REST API (`/api/*`), WebSocket peer signalling & relay (`/ws/mesh`), authenticated responder push (`/ws/live`), and multi-portal synchronization (`/api/portal/*`).
   - Acts as a portable "RescuePod" on any laptop/router on a LAN (`http://<host>:8787`) and converges with partitioned neighbourhoods via **data-mule** store-and-forward devices.

---

## 2. Monorepo Structure & Technology Stack

Defined in [package.json](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/package.json) (Node.js `>=20`, npm workspaces):

| Workspace             | Package Name        | Key Technologies & Versions                                                                                                                                                                                                                                                                                                          | Responsibility                                                                                                                                              |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client/`             | `client`            | React `^18.3.1`, Vite `^5.4.11`, TypeScript `^5.6.3`, Tailwind CSS `^4.1.0`, Yjs `^13.6.18`, `y-indexeddb` `^9.0.12`, Zustand `^4.5.5`, `idb` `^8.0.4`, Leaflet `^1.9.4`, MapLibre GL `^4.7.1`, PMTiles `^3.2.0`, Motion `^14.6.0`, `qrcode` `^1.5.4`, `@capacitor/core`, `@capacitor/geolocation`, `@capacitor/local-notifications` | Citizen PWA, Responder console, WebRTC/Yjs mesh engine, IndexedDB outbox, Web Worker evacuation router, offline map pack manager, Capacitor bridge          |
| `server/`             | `server`            | Express `^4.21.2`, `ws` `^8.18.0`, `pg` `^8.13.1`, `jose` `^6.2.18`, `bcryptjs` `^3.0.3`, `zod` `^3.25.76`, `dotenv` `^16.4.5`                                                                                                                                                                                                       | REST API, PostgreSQL persistence, versioned migrations, Ed25519 event verification, DBSCAN clustering, RBAC, WS signalling/push, optional AI & CAP adapters |
| `packages/shared/`    | `@beacon/shared`    | TypeScript `^5.6.3`, Zod `^3.25.76`                                                                                                                                                                                                                                                                                                  | Single source of truth for event envelopes, payloads, RBAC permission matrix, power profiles, QR schemas, and community/operations schemas                  |
| `packages/crypto/`    | `@beacon/crypto`    | `@noble/curves` `^1.9.7` (Ed25519, X25519), `@noble/hashes` `^1.8.0` (SHA-256, HKDF), `@noble/ciphers` `^1.3.0` (XChaCha20-Poly1305), `canonicalize` `^2.1.0` (RFC 8785)                                                                                                                                                             | Device identity generation, key-fingerprinted `deviceId`, deterministic canonical JSON signing/verification, authenticated sealed envelopes                 |
| `packages/simulator/` | `@beacon/simulator` | TypeScript, Vitest, seeded `mulberry32` PRNG                                                                                                                                                                                                                                                                                         | Deterministic discrete-event network simulator reusing production mesh logic (`planDials`, `gatewayScore`, `POWER_PROFILE`)                                 |

---

## 3. Cryptographic Architecture (`packages/crypto/src/index.ts`)

Beacon avoids custom cryptography and uses audited primitives (`@noble/curves`, `@noble/hashes`, `@noble/ciphers`, `canonicalize`):

### 3.1 Device Identity & Key Derivation (`createIdentity`)

- **Master Seed:** 32 random bytes (`randomBytes(32)`), persisted locally in IndexedDB (`beacon-identity`, store `keys`, key `device-seed`).
- **Signing Keypair (Ed25519 / RFC 8032):**
  - `signingPrivateKey = seed`
  - `signingPublicKey = ed25519.getPublicKey(signingPrivateKey)` (32 bytes, encoded as 43-char unpadded base64url).
- **Encryption Keypair (X25519):**
  - `encryptionPrivateKey = HKDF-SHA256(ikm = seed, salt = undefined, info = "Beacon/X25519/v1", length = 32)`
  - `encryptionPublicKey = x25519.getPublicKey(encryptionPrivateKey)`
- **Self-Certifying `deviceId` (`deviceIdFromKey`):**
  - `deviceId = base64url(SHA-256(signingPublicKey)[0..16])` (22-character URL-safe fingerprint).
  - Eliminates central identity registration: any peer or server can verify that `event.author.deviceId` is cryptographically bound to `event.author.signingPublicKey`.

### 3.2 Canonical Serialization & Event Signing (RFC 8785)

- `canonicalJson(value)` uses `canonicalize()` (JSON Canonicalization Scheme, RFC 8785) for deterministic key ordering and formatting across browser and Node.js.
- Before signing or verifying, `stripUnsigned()` removes transport/presentation annotations (`sig`, `serverSig`, `verified`, `legacy`).
- `signEvent(event, privateKey)` produces a base64url Ed25519 signature over UTF-8 bytes of `canonicalJson(stripUnsigned(event))`.
- **Important Security Invariant (`sync.ts`):** Server-side `verifyPipeline()` verifies the Ed25519 signature over the **raw received JSON object** _before_ applying Zod default normalization (`parseEvent`), preventing default-field injection from altering canonical bytes.

### 3.3 Sealed Medical ICE & E2E Private Messaging (`sealToResponder` / `openSealed`)

- Citizen medical IDs (ICE: blood type, allergies, conditions, emergency contact, phone) and private DMs/family messages never travel in plaintext on the mesh or database projection tables.
- **Sealing Algorithm:**
  1. Generate a fresh 32-byte ephemeral X25519 keypair (`ephemeralPrivateKey`, `ephemeralPublicKey`).
  2. Compute ECDH shared secret: `shared = X25519(ephemeralPrivateKey, recipientPublicKey)`.
  3. Generate a 24-byte random nonce (`randomBytes(24)`).
  4. Derive symmetric key: `key = HKDF-SHA256(ikm = shared, salt = nonce, info = "Beacon/XChaCha20-Poly1305/v1", length = 32)`.
  5. Encrypt plaintext: `ciphertext = XChaCha20-Poly1305(key, nonce).encrypt(utf8(plaintext))`.
  6. Output `SignedEnvelope`: `{ keyId: base64url(SHA-256(recipientPublicKey)[0..8]), ephemeralPublicKey, nonce, ciphertext }`.
- **ICE Access Control:** At SOS creation (`net.ts`), the ICE card is sealed to up to 3 cached active responder keys (`iceSealed` array). Public `GET /api/sos` always sets `ice: null`; only responders holding both a valid X25519 private key and the `ice.open` RBAC permission (`medical_responder`, `admin`) can decrypt it locally.

---

## 4. Signed Event Model & CRDT State Layer

### 4.1 Event Envelope (`packages/shared/src/events.ts`)

Every citizen and server mutation is represented as an immutable, versioned `EventEnvelope` (`v: 1`):

```ts
{
  v: 1,
  eventId: string,         // "<base36-ts>-<uuid>" (8..64 chars)
  entityId: string,        // stable report/message/device entity ID across amendments
  type: EventType,         // 9 canonical event types
  incidentId: string | null,
  author: {
    deviceId: string,
    signingPublicKey: string // 43-char base64url Ed25519 public key
  },
  payload: unknown,        // validated per type via EventPayloadSchemas
  ts: number,              // epoch ms
  seq: number,             // monotonic per-author sequence counter
  prevEventId: string | null, // chain link for amendments/cancellations
  sig: string              // Ed25519 signature
}
```

### 4.2 Supported Event Types & Authority

- **Citizen-Signed Types:** `sos.created`, `sos.amended`, `sos.cancelled`, `hazard.created`, `checkin.created`, `chat.message` (supports `general`, `rescue`, `announcements`, `incident:*`, `team:*`, `family:*`, `dm:*`, optional `senderName`, and optional `sealed` envelopes).
- **Portal-Only Types (`SERVER_ONLY_EVENT_TYPES`):** `status.changed`, `shelter.created`, `alert.published`. Clients reject these unless `author.signingPublicKey` matches the portal's Ed25519 public key (`GET /api/keys/server`).

### 4.3 Monotonic Sequence & Replay Protection

- Client (`client/src/lib/events.ts`, `net.ts`): Maintains `seqCounter` hydrated from `IndexeddbPersistence` (`lifeline-mesh`) **and** persisted per device in `localStorage` (`beacon.seq.<deviceId>` via `advanceSeqFloor()`), guaranteeing `seq` never resets across page reloads or multi-tab launches.
- Server (`server/src/routes/sync.ts`): Enforces `UNIQUE (author_device, seq)` in `event_log`. Duplicate `eventId` deliveries short-circuit as idempotent `duplicate`; previously unseen `eventId`s with `seq <= MAX(seq)` are rejected as `sequence replay`. Amendments/cancellations must reference an existing `prevEventId` owned by the same `(entity_id, author_device)`.

### 4.4 Derived Views & Evidence-Based Delivery (`buildViews`)

- **CRDT Storage (`Y.Doc`):** `Mesh` persists an append-only `Y.Map<StoredEvent>("events")` alongside read-only legacy maps (`sos`, `hazards`, `messages`, `checkins`, `shelters`).
- **Zero-Trust Transport Separation:** Yjs updates serve _only_ as a synchronization transport. On every update, `buildViews()` sorts events by `(seq, ts)`, runs `verifyEventEnvelope()` on each event (caching results per immutable `eventId`), **quarantines** invalid events from UI state, folds amendment/cancellation chains, and marks any pre-event legacy records explicitly as `verified: false, legacy: true`.
- **Evidence-Based Delivery State (`DeliveryState`):**
  - Strictly monotonic progression (`saved_locally` → `shared_with_peers` → `received_by_server` → `acknowledged_by_responder`), updated only upon cryptographic or protocol evidence (`FrameType.EventAck`, portal-signed `ServerReceipt`, or portal-signed `status.changed` event).

---

## 5. Hybrid & Offline Communication Engine

Implemented in [net.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/net.ts), [meshLogic.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/meshLogic.ts), [native.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/native.ts), [webNfc.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/webNfc.ts), [qr.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/qr.ts), and [ws.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/server/src/ws.ts).

### 5.1 Wire Frame Format (Version 2) & Priority Queues

Every mesh packet uses a 4-byte binary header followed by payload bytes:
`[ver = 2 (1B)][frameType (1B)][priority (1B)][ttl (1B)][payload...]`

- **Frame Types:** `Yjs = 1`, `Events = 2`, `EventAck = 3`, `Ping = 4`, `GatewayAdv = 5`.
- **6 Priority Queues (`P0..P5`):**
  - `P0_CRITICAL` (0): SOS created/amended/cancelled, official alerts, imported QR SOS.
  - `P1_RESCUE_ACK` (1): Rescue acknowledgements.
  - `P2_INCIDENT` (2): Hazards, mission updates, Yjs CRDT state gossip, `BCE1:` relayed events.
  - `P3_RELIEF` (3): Safe check-ins / location shares, shelter updates.
  - `P4_CHAT` (4): Citizen & responder mesh chat.
  - `P5_BACKGROUND` (5): EventAcks, RTT pings, gateway advertisements.
- **Forwarding & Congestion Controls:**
  - `TTL_MAX = 8` (decremented on every hop via `relayOthers()`).
  - Bounded FIFO duplicate cache (`DEDUP_CACHE_MAX = 4096` keyed by `frameType:len:head:tail`).
  - Automatic payload chunking (`CHUNK_BYTES = 48_000`) with bounded reassembly buffer (`REASSEMBLY_MAX = 32` concurrent batches).
  - Highest-priority-first drain loop (400 ms tick + immediate drain on send) with per-channel backpressure (`CHANNEL_BACKPRESSURE_BYTES = 512_000`) so chat/background sync never blocks P0 SOS delivery.

### 5.2 Adaptive Partial Mesh Topology

- **Degree Bounds:** `MAX_PEERS = 6`, `TARGET_PEERS = 4`, `HEAL_INTERVAL_MS = 15_000`.
- **Deterministic Initiator Rule (`planDials`):** Between two candidate IDs, only the lexicographically smaller `deviceId` initiates the WebRTC offer (`myId < peerId`), preventing duplicate symmetric connections.
- **Peer Scoring (`peerScore`):** Ranks candidates by `2 * txSuccessRate + freshness(60s window) + rttScore(1s window)`.
- **Resilience Fixes:**
  - `ws.onclose` **never** tears down open `RTCDataChannel`s or manually paired peers; existing P2P links continue operating when the portal goes offline.
  - Explicit `dc.binaryType = "arraybuffer"` with `ArrayBuffer`, `ArrayBufferView`, and `Blob` decoding across Chrome, Firefox, Safari, and Android WebView.
  - Polite-peer SDP glare rollback (`getDeviceId() > from`), 12-second dial timeout, and adaptive ICE configuration (STUN `stun.l.google.com:19302` when `navigator.onLine`, pure host candidates `iceServers: []` when offline).

### 5.3 Multi-Transport Communication Matrix

| Transport Path                                      | Medium / API                                                                         | Requires Internet? | Requires Portal Server? | Requires Shared Wi-Fi / Hotspot?  | Implementation Files                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------ | ----------------------- | --------------------------------- | --------------------------------------------------------------- |
| **1. Same-Device Multi-Tab**                        | `BroadcastChannel("beacon-mesh-v1")` + `IndexedDB`                                   | No                 | No                      | No                                | `client/src/lib/net.ts`                                         |
| **2. LAN / Hotspot WebRTC**                         | `RTCPeerConnection` + `RTCDataChannel` via `/ws/mesh`                                | No                 | Only to start handshake | Yes                               | `net.ts`, `server/src/ws.ts`                                    |
| **3. Serverless QR WebRTC Pairing (`BCN1:`)**       | Complete SDP+ICE bundle in QR / text (`waitForIce` 1.2s)                             | No                 | No                      | Yes (e.g. SIM-free phone hotspot) | `meshLogic.ts`, `net.ts`, `Chat.tsx`                            |
| **4. Zero-Wi-Fi Event Transfer (`BCE1:` & QR SOS)** | Camera `BarcodeDetector`, QR PNG (`qrcode`), copy/paste, Web NFC (`NDEFReader`)      | No                 | No                      | No                                | `meshLogic.ts`, `webNfc.ts`, `qr.ts`, `Chat.tsx`, `Profile.tsx` |
| **5. Native Android Nearby Mesh**                   | Google Nearby Connections (`Strategy.P2P_CLUSTER`: Bluetooth + BLE + Wi-Fi Direct)   | No                 | No                      | No                                | `BeaconNearbyPlugin.java`, `MainActivity.java`, `native.ts`     |
| **6. Online Hybrid Relay & Sync**                   | `/ws/mesh` signed-event `relay` + `sync.wake` + `POST /api/sync` + `GET /api/events` | Yes (or LAN)       | Yes                     | No (works across NAT/cellular)    | `ws.ts`, `routes/sync.ts`, `sync.ts`                            |

### 5.4 Capacitor Android Native Plugin (`BeaconNearbyPlugin.java`)

- Uses `com.google.android.gms:play-services-nearby:19.3.0` (`Strategy.P2P_CLUSTER`) under service ID `in.beacon.app.mesh`.
- Simultaneously runs `startAdvertising()` and `startDiscovery()` so Android phones discover and mesh directly over Bluetooth, BLE, and Wi-Fi Direct without any router or hotspot.
- Requests runtime permissions dynamically per Android API level (`ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION` on all supported SDKs `>=26`; `BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`, `BLUETOOTH_ADVERTISE` on Android 12+/API 31+; `NEARBY_WIFI_DEVICES` on Android 13+/API 33+; plus `POST_NOTIFICATIONS`, `CAMERA`, `VIBRATE` in `AndroidManifest.xml`).
- Exposes `requestNearbyPermissions`, `start`, `stop`, `connectedPeers`, `send`, `broadcast`, plus `frame` and `peersChanged` event listeners to JS via `@capacitor/core` (`registerPlugin("BeaconNearby")`).

---

## 6. Data-Mule Store-and-Forward & Power Profiles

Implemented in [outbox.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/outbox.ts), [sync.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/sync.ts), and `@beacon/shared/src/native.ts`:

- **Persistent Outbox (`beacon-outbox`):** Bounded batches (`MAX_BATCH = 100`), duplicate suppression by `eventId`, retry ceiling `MAX_ATTEMPTS = 8` (permanently rejected or ceiling-exceeded items park as `failed` so they never block valid events behind them and are never silently deleted).
- **Backoff & Jitter:** `min(500ms * 2^failures, 30_000ms)` with `[0.8, 1.2)` uniform jitter to prevent thundering-herd spikes when connectivity returns.
- **Cursor Pull (`GET /api/events?since=<log_id>&limit=200`):** Cursor advances only after verification completes; if the portal public key is not yet cached offline, cursor halts before server-only events so they are re-fetched safely once the key arrives.
- **Gateway Election (`gatewayScore`):**
  $$\text{score} = 3 \times \text{syncSuccess} + \frac{\max(0, 100 - \text{backlog})}{10} + \frac{\text{battery} \lor 50}{20}$$
  - Advertised every 30s (`FrameType.GatewayAdv`); stale peer scores expire after 60s.
  - Election is **non-mandatory**: isolated devices (`peerCount === 0`), P0 SOS events, and real-time chat bypass deferral and push directly.
- **Power Profiles (`POWER_PROFILE`):**
  - `normal`: sync 15 s, heal 15 s, chat poll 30 s.
  - `low_power` (auto-selected when battery $\le 20\%$): sync 45 s, heal 45 s, chat poll 90 s.
  - `emergency`: sync 8 s, heal 10 s, chat poll 15 s (overrides battery savings).

---

## 7. Offline Maps & Hazard-Aware Evacuation Routing

Implemented in [mappacks.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/mappacks.ts), [graph.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/routing/graph.ts), [penalties.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/routing/penalties.ts), and [engine.ts](file:///C:/Users/M%20Kaif/Desktop/CapeStone/Beacon/client/src/lib/routing/engine.ts):

- **Map Pack Storage:** `.bmap` / `.pmtiles` archives stored in Origin Private File System (OPFS) with IndexedDB fallback, supporting HTTP `Range` resume, version tracking, and mandatory SHA-256 verification before activation.
- **Road Graph & Profiles:**
  - Road classes: `motorway`, `primary`, `secondary`, `residential`, `path`, `steps`.
  - Walking speeds: 0.7–1.3 m/s (`motorway = 0`); Vehicle speeds: 7–22 m/s (`path = 0, steps = 0`).
  - Accessibility preference applies a `6x` traversal cost multiplier to `steps`.
- **Hazard Penalty Model (`penalties.ts`):**
  - Supports point (`radiusM`), line-segment (`widthM`), and polygon hazard geometries.
  - Verification multipliers: `reported` (1.5x), `corroborated` (2.5x), `responder_verified` (5.0x), `expired` (1.2x), `cleared` (1.0x).
  - Severity boost: `critical` (2.0), `high` (1.5), `medium` (1.0), `low` (0.5), modulated by a 12-hour freshness decay factor $\max(0.4, 1 - \text{ageH} / 12)$.
  - Roads within confirmed impassable zones exceeding `blockConfidence` are excluded (`Infinity` cost).
- **Routing Algorithms:** Runs **Dijkstra** and **A\*** (binary min-heap, haversine heuristic) inside a Web Worker; every output explicitly carries `hazardsOnRoute`, `penaltiesApplied`, and non-guarantee `limitations` text.

---

## 8. Portal Backend, Clustering, RBAC, Notifications & AI

### 8.1 PostgreSQL 16 Schema (7 Versioned Migrations)

Boot-applied and checksum-tracked in `schema_migrations`:

- `001_baseline.sql`: `sos_reports`, `hazard_reports`, `sync_log`, `checkins`, `shelters`, `responder_users`.
- `002_indexes_retention.sql`: query indexes + 30-day `sync_log` boot retention pruning.
- `003_signed_events_incidents.sql`: `event_log`, `incidents`, `responder_keys`, `audit_log`, `revoked_refresh`, `settings`.
- `004_phase2_operations.sql`: `hazard_observations`, `hazard_corroborations`, `danger_zones`, `alerts`, `rescue_teams`, `rescue_missions`, `mission_events`, `shelter_events`, `facilities`, `relief_items`, `relief_transactions`, `relief_requests`.
- `005_phase3_community.sql`: `citizen_keys`, `chat_reports`, `family_groups`, `family_members`, `family_invites`, `family_shares`, `missing_cases`, `case_sightings`, `medical_field_reports`, `volunteers`, `volunteer_tasks`, `volunteer_applications`, `recovery_assessments`, `recovery_needs`, `recovery_milestones`.
- `006_multi_portal.sql`: `portal_registrations`, `portal_sync_log`, `origin_portal` column on `event_log`.
- `007_drill_mode.sql`: drill/exercise tagging for non-production emergency drills.

### 8.2 Spatial Clustering & Analytics (`server/src/dbscan.ts`)

- **Grid-Hashed Haversine DBSCAN:** Partitions geographic points into cells of edge $\ge \varepsilon$ metres using latitude/longitude grid buckets and scans only the $3 \times 3$ neighbouring cells—preserving exact DBSCAN membership while reducing 5,000-point clustering latency from **19.3 s** to **68.5 ms**.
- Supports time-window freshness filtering, cluster evolution tracking (`new`, `growing`, `shrinking`, `stable`, `gone`), and $N \times N$ geographic sector summaries.

### 8.3 RBAC & Hardened Auth (`packages/shared/src/permissions.ts`, `server/src/routes/auth.ts`)

- **8 Responder Roles & 30 Fine-Grained Permissions:** `viewer`, `dispatcher`, `field_responder`, `medical_responder`, `shelter_manager`, `relief_coordinator`, `incident_commander`, `admin`.
- **Auth & Transport Hardening:**
  - `bcrypt` (cost 12) password hashing, 5-attempt lockout (15 min), sliding-window IP rate limits (`login`: 10/min prod, `sync`: 60/min, `refresh`: 30/min).
  - 15-minute JWT access tokens (`iss: "beacon-portal"`, `aud: "beacon-responder"`), rotating `httpOnly; SameSite=Strict` refresh cookies (`beacon_refresh`), `sameOriginGuard` CSRF check, strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), and segment-aware log redaction (`redact()`).

### 8.4 Offline Notifications & Nearby Devices Visibility

- **Offline Notifications (`client/src/lib/notify.ts`):** Fires on verified remote events arriving after IndexedDB hydration (`sos.created`, `hazard.created`, `checkin.created`, `chat.message`, `alert.published`) using in-app toasts, `navigator.vibrate`, synthesized Web Audio chimes (no audio file dependencies), Service Worker / browser `Notification` API, and Capacitor `LocalNotifications`.
- **Nearby Devices (`client/src/components/NearbyDevices.tsx`):** Surfaces live connected and discovered devices (`webrtc`, `qr-p2p`, `native`, `same-device`, `lan-ws`) with transport badges and measured ping RTT in `TopBar`, `Home`, and `Profile`.

### 8.5 Optional Provider-Independent AI Service (`server/src/ai/service.ts`)

- Disabled by default unless `BEACON_AI_URL` is configured; zero emergency or offline workflows depend on it.
- Strips 43-char base64url keys and phone numbers (`redactForProvider`), wraps untrusted text in `<data>` delimiters with an instruction-ignoring system prompt, validates JSON outputs with Zod (1 repair retry), and trips a circuit breaker after 3 consecutive failures (60 s cooldown).

---

## 9. Experimental Evaluation & Verification

### 9.1 Discrete-Event Mesh Simulator (`packages/simulator`, `research/simulation/SUMMARY.md`)

- **Methodology:** 54 deterministic seeded (`mulberry32`) runs across $\{10, 25, 50, 100, 250, 500\}$ devices $\times$ $\{\text{adaptive}, \text{full}\}$ $\times$ 3 seeds (10-minute simulated drills), plus 100-device churn, gateway failover, and network partition scenarios. Battery figures are explicitly modelled relative estimates (`tx/rx mJ/byte + idle`), not physical hardware readings.

| Devices | Mode     | SOS Delivery | Mean Latency (P95) | Convergence | Coverage | Avg Connections | Overhead / Event |        Avg Battery Used |
| ------: | -------- | -----------: | -----------------: | ----------: | -------: | --------------: | ---------------: | ----------------------: |
|      10 | adaptive |         100% |   620 ms (1052 ms) |      121 ms |      99% |              27 |          23.9 KB |                   1.52% |
|      10 | full     |         100% |   621 ms (1048 ms) |       73 ms |     100% |              45 |          39.6 KB |                   2.47% |
|      50 | adaptive |          96% |   707 ms (1146 ms) |      340 ms |      96% |             132 |         102.4 KB |                   1.33% |
|      50 | full     |         100% |    631 ms (973 ms) |       86 ms |     100% |           1,225 |         987.2 KB |                  12.37% |
|     100 | adaptive |          92% |   738 ms (1207 ms) |      390 ms |      93% |             278 |         202.1 KB |                   1.32% |
|     100 | full     |         100% |    493 ms (892 ms) |       93 ms |     100% |           4,950 |          3.94 MB |                  24.78% |
|     250 | adaptive |         100% |   719 ms (1234 ms) |      435 ms |      95% |             751 |         533.3 KB |                   1.39% |
|     250 | full     |         100% |    594 ms (948 ms) |       94 ms |     100% |          31,125 |         24.62 MB |                  61.98% |
|     500 | adaptive |         100% |   823 ms (1190 ms) |      464 ms |      91% |           1,542 |         976.8 KB |                   1.27% |
|     500 | full     |         100% |   698 ms (1024 ms) |       94 ms |     100% |         124,750 |         98.45 MB | **123.54%** (exhausted) |

**Failure Scenarios (100 devices):**

- **Churn:** adaptive **96%** vs. full **83%** SOS delivery (18 reconnections vs. 0).
- **Gateway Failover:** ~**15–16 s** recovery (16,047 ms adaptive, 15,382 ms full, cadence-bound); adaptive 92% delivery.
- **Partition Recovery:** adaptive converges in **416 ms** (79% delivery during split) vs. full **88 ms** (75% during split).

### 9.2 Local System Benchmarks & Test Suite

- **Documented Portal & Routing Benchmarks (`docs/RESEARCH_PAPER.md`, `routing.test.ts`):**
  - Portal API p99 $\le 28\text{ ms}$ (300 samples across health/ready/public/event-pull); 200 concurrent WS handshakes in 411 ms; hot queries 0.04–0.18 ms; DBSCAN 5,000 points in 68.5 ms; offline A\* on a 10,000-node grid in ~190–300 ms.
- **Automated Test Verification (without Postgres / `BEACON_TEST_DATABASE_URL`):**
  - `server`: 6 unit suites passed (**58 tests**); 8 DB integration suites (95 tests) skipped when Postgres test URL is unset (historically 129/129 passed with Postgres in `CURRENT_STATE.md`).
  - `client`: 5 suites passed (**65 tests**).
  - `@beacon/crypto`: 2 suites passed (**9 tests**).
  - `@beacon/simulator`: 1 suite passed (**6 tests**).
  - `tsc --noEmit` & Vite production build: 0 errors across all 4 TypeScript workspaces (`server`, `client`, `@beacon/shared`, `@beacon/crypto`).

---

## 10. Known Constraints & Security Boundaries (Honest Scope)

1. **Browser Radio Boundaries:** Pure web browsers cannot initiate Wi-Fi Direct, hotspots, or BLE peripheral mesh without a shared LAN/hotspot; zero-infrastructure Bluetooth + Wi-Fi Direct mesh requires the Capacitor Android APK (`BeaconNearbyPlugin`), while pure-web zero-Wi-Fi fallback relies on QR (`BCN1:`, `BCE1:`, `QrEmergencyPayload`) and Android Chrome Web NFC (`NDEFReader`).
2. **Physical Device Trials Pending:** Android APK compilation requires `ANDROID_HOME` (SDK 34+); physical multi-phone Nearby Connections and battery measurements are pending field trials (`docs/DEVICE_TESTING.md`).
3. **Sybil / Identity Minting Risk:** Because identities are self-certifying local Ed25519 keypairs without a central gatekeeper, an adversary can mint multiple identities to inflate hazard corroborations (accepted pilot trade-off for account-free zero-infrastructure access).
4. **Prototype Classification:** Built and evaluated for controlled pilots and research evaluation; not certified for unsupervised life-safety deployment.
