# Beacon — Offline Capabilities

What works, degrades, or stops under each connectivity condition. Verified
against the actual implementation (Yjs mesh engine, mule sync agent, service
worker) on 2026-11-28.

## Capability matrix

| Capability                          | Full internet | LAN Wi-Fi, portal reachable | LAN Wi-Fi, portal down               | Full isolation (no LAN peers) |
| ----------------------------------- | ------------- | --------------------------- | ------------------------------------ | ----------------------------- |
| Send SOS (hold / shake)             | ✅            | ✅                          | ✅                                   | ✅ local-only, queued in CRDT |
| Send help request                   | ✅            | ✅                          | ✅                                   | ✅ local-only                 |
| "I'm safe" check-in                 | ✅            | ✅                          | ✅                                   | ✅                            |
| Hazard reporting                    | ✅            | ✅                          | ✅                                   | ✅                            |
| Mesh chat (both channels)           | ✅            | ✅ peer-to-peer             | ✅ peer-to-peer                      | ⚠️ only your own messages     |
| See neighbours' SOS/chat            | ✅ (via mule) | ✅ live via mesh            | ✅ live via mesh                     | ❌                            |
| Triage status updates               | ✅            | ✅ pulled into doc          | ⚠️ stale until portal returns        | ❌                            |
| Shelter registry                    | ✅            | ✅                          | ⚠️ last replicated copy              | ⚠️ last replicated copy       |
| Responder dashboard                 | ✅            | ✅                          | ❌ (login/API need portal)           | ❌                            |
| Map tiles                           | ✅            | ⚠️ cached tiles only*       | ⚠️ cached tiles only*                | ⚠️ cached tiles only*         |
| App shell (UI) offline              | ✅ SW cache   | ✅ from portal or SW        | ✅ SW cache (HTTPS/localhost)        | ✅ SW cache (HTTPS/localhost) |
| Sync to command centre              | ✅ continuous | ✅ continuous               | ❌ queued, auto-push on reachability | ❌ queued (mule model)        |
| Receive others' queued data as mule | ✅            | ✅                          | n/a                                  | ❌ (no transport)             |

\* Service workers require a **secure context** (HTTPS or localhost). On
plain-HTTP LAN deployments the SW does not register: the app loads per-session
from the portal and map tiles need the network. The planned APK build removes
this constraint (secure-context in the WebView).

## How the offline path works

- **Storage:** one Yjs `Y.Doc` per device persisted in IndexedDB
  (`lifeline-mesh`, persistent storage requested); UI reads a zustand replica.
  Survives reloads, crashes, and days of isolation.
- **P2P transport:** WebRTC DataChannels with `iceServers: []` — genuinely
  LAN-local host candidates. Signalling (`/ws/mesh`) is only needed to _start_
  connections; existing DataChannels keep flowing if the portal dies mid-session.
- **Replication:** full-state exchange on channel open + epidemic gossip of
  incremental updates; state vectors make delivery idempotent.
- **Mule model:** any device that can reach the portal pushes its whole local
  state (`POST /api/sync`, idempotent upserts) and pulls server-authoritative
  changes (triage status, shelters) back into the CRDT. Every device is a mule;
  no special hardware.
- **Interruption safety:** sync failures only flip the `SERVER` chip; nothing is
  dropped. `removed[]` deletions replay until acknowledged server-side.

## What the portal being down does NOT mean

- Victims can still report, chat, and see each other on the same LAN.
- A device that later regains any connectivity delivers the neighbourhood's
  backlog automatically (this is the "data mule" rescue path).
- Triage decisions are **not** lost — they are queued until the portal (and
  dispatcher) return; the dashboard reconciles statuses on next pull.

## Hard limits (never claimed otherwise)

- Two devices on **physically disconnected** networks cannot communicate —
  browsers cannot create Wi-Fi links; a shared LAN (or Bluetooth-class transport,
  not implemented) is required. This is stated on the map screen and in the README.
- Mesh chat identity is callsign-based until signed identity lands; duplicate
  callsigns are possible (documented limitation).
- Emergency actions never depend on AI services — offline or otherwise.
- A route/evacuation feature (Phase 3) will always carry explicit non-guarantee
  wording; it does not exist today.
