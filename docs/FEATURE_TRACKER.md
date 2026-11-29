# Beacon — Feature Tracker

Statuses: **Completed** (implemented, tested, verified) · **Partial** (works
with documented limits) · **Missing** (not started) · **Experimental**
(prototype-quality, not relied upon). Owner phases reference
[IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md).

## Citizen field app

| Feature                                             | Status    | Notes                                                                                                                       |
| --------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| Onboarding (callsign, consent, location permission) | Completed | explicit consent checkboxes; identity key created at boot                                                                   |
| Emergency SOS hold-to-confirm                       | Completed | location attach + manual pin fallback; ICE attached automatically                                                           |
| Shake-to-SOS                                        | Partial   | 3-spike detector; GPS failure falls back to the demo centre coordinate (LPU) — documented fallback, refine in routing phase |
| Help requests (categories + note)                   | Completed | amber flow, distinct from SOS                                                                                               |
| Medical ID (ICE) card                               | Partial   | device-local, attached to emergencies; plaintext on mesh (threat model #11); sealing primitives unwired                     |
| Offline map + markers (SOS/hazard/shelter)          | Partial   | Leaflet; tiles need cache/network; plain-HTTP LAN lacks SW (APK phase)                                                      |
| Hazard reporting                                    | Completed | 4 kinds; validated on ingest                                                                                                |
| Mesh chat (general + rescue channels)               | Completed | Yjs replicated; callsign identity (duplicates possible — signed identity phase)                                             |
| Survival wiki + CPR metronome                       | Completed | bundled content; fully offline                                                                                              |
| "I'm safe" check-ins                                | Completed | replicated + counted in stats                                                                                               |
| Device status (mesh/sync/battery)                   | Partial   | Profile page; Battery API is deprecated on some browsers                                                                    |
| Push notifications / background alerts              | Missing   | needs service-worker push or APK phase                                                                                      |

## Mesh & synchronization

| Feature                              | Status    | Notes                                                                                                 |
| ------------------------------------ | --------- | ----------------------------------------------------------------------------------------------------- |
| Yjs CRDT replication (5 collections) | Completed | idempotent gossip, full-state exchange                                                                |
| WebRTC DataChannel mesh (LAN)        | Completed | empty ICE servers — genuinely LAN-local                                                               |
| Signalling + presence                | Partial   | duplicate-id takeover rejected, heartbeat eviction; identity spoofing needs signing (threat model #4) |
| IndexedDB persistence                | Completed | `lifeline-mesh`, persistent storage requested                                                         |
| Data-mule sync (push/pull)           | Completed | validated envelope, per-item resilience, counters                                                     |
| Signed reports / device authenticity | Missing   | owner: Phase 1 — `@beacon/crypto` primitives ready + tested                                           |
| N-of-M hazard consensus              | Missing   | owner: Phase 2                                                                                        |
| Relay / gateway election             | Missing   | owner: Phase 4                                                                                        |
| Mesh simulator (500 nodes)           | Missing   | owner: Phase 5                                                                                        |

## Responder console

| Feature                                         | Status    | Notes                                                  |
| ----------------------------------------------- | --------- | ------------------------------------------------------ |
| Responder login + roles + lockout               | Completed | JWT 15 min + rotating refresh; admin/dispatcher/viewer |
| Operations board (KPIs, ticker, sector density) | Completed | live via authenticated `/ws/live`                      |
| Incident map + DBSCAN clusters                  | Completed | in-process DBSCAN; unit-tested; PostGIS swap deferred  |
| Triage queue + status machine                   | Completed | dispatcher/admin only; 403 for viewer (tested)         |
| Shelter registry (create + propagate)           | Completed | dispatcher/admin only                                  |
| Hazard board                                    | Completed | read-only listing; no confirm workflow yet (Phase 2)   |
| Dispatch audit trail / operator identity        | Missing   | auth events not yet persisted per socket               |
| Evacuation routing                              | Missing   | owner: Phase 3; must carry non-guarantee framing       |

## Platform & operations

| Feature                                           | Status    | Notes                                                        |
| ------------------------------------------------- | --------- | ------------------------------------------------------------ |
| Versioned migrations + boot apply                 | Completed | checksum-tracked; tamper detection tested                    |
| Request IDs / structured redacted logging         | Completed | `X-Request-Id` honoured inbound; sensitive keys redacted     |
| Health & readiness endpoints                      | Completed | liveness (no DB) + readiness (DB ping)                       |
| Security headers / CSP                            | Completed | verified against tiles/fonts/WS in browser                   |
| Rate limiting                                     | Partial   | per-process; NAT/proxy shares buckets (documented)           |
| Refresh-token revocation store                    | Missing   | rotation exists; logout clears cookie only                   |
| CI (lint/typecheck/tests/build)                   | Completed | Postgres service; `npm ci`; not yet observed on GitHub       |
| E2E (Playwright) automation                       | Missing   | manual checklist in [TESTING.md](TESTING.md) covers it today |
| Deployment hardening guide (HTTPS, reverse proxy) | Missing   | portal currently assumes same-origin HTTP LAN                |
| Capacitor APK + distribution page                 | Missing   | owner: Phase 6                                               |

## Experimental (present, not relied upon)

| Item                        | Status                  | Notes                                                                                                                                |
| --------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Sealed ICE medical cards    | **Completed** (Phase 1) | sealed to ≤3 active responder keys at SOS time; dashboards with `ice.open` decrypt locally; keyless → basic SOS without medical data |
| Shake detection sensitivity | Experimental            | threshold 30 m/s² ×3 in 1.6 s; needs field tuning                                                                                    |
| Battery-aware logic         | Experimental            | battery level collected and displayed only                                                                                           |
