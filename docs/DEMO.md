# Beacon demonstration mode — fictional disaster drill

Everything below is **fictional drill data**. Every record created by the
drill seed carries `is_drill = true` and a `DRILL` text label, and the drill
seed refuses to run against a production environment. Drill data never mixes
with real operational records.

## Setup

```bash
npm run db:drill          # seeds the drill scenario (idempotent)
npm run dev               # portal on :8787, client dev server on :5173
```

Drill responder login: `drill_dispatcher` / `drill-only-password`
(log in at the dashboard login page).

## The 17-step walkthrough

| #   | Step                            | Where / how                                                                                                                                                                                                                                                  |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Official disaster warning       | Drill incident `drillinc-main` (Riverine Flood, Sector 7, status `response`) is pre-seeded. Publish a real alert on the **Alerts** page (dashboard → Alerts → compose → approve → publish) and observe the official-alert banner propagate to field devices. |
| 2   | Offline SOS creation            | On a citizen device (field app), hold the SOS button. To simulate true offline creation, open DevTools → Network → Offline before pressing. The SOS is signed locally (Ed25519) and enters the outbox with delivery state `saved_locally`.                   |
| 3   | Digital signature verification  | Restore the network. The outbox flushes; the server's v2 sync pipeline verifies the Ed25519 envelope (rejects tampering, forged authors, replays). See `server/src/__tests__/security.audit.test.ts` for the adversarial cases.                              |
| 4   | Peer-to-peer propagation        | With two browsers open (two citizen profiles), the second device receives the event over the WebRTC mesh and the TopBar peer count rises; delivery state advances to `shared_with_peers`.                                                                    |
| 5   | Data mule synchronization       | A gateway/mule device pushes buffered mesh events to the portal — delivery state `received_by_server` (see the DeliveryStrip on the SOS card).                                                                                                               |
| 6   | Dispatcher acknowledgement      | Log in as `drill_dispatcher`, open **SOS Table**, acknowledge `drillsos-1/2/3` and any live SOS; the citizen device's delivery state advances to `acknowledged_by_responder`.                                                                                |
| 7   | Incident clustering             | The **Overview** map and `/api/stats` cluster SOS reports (DBSCAN); drill SOS coordinates sit inside the drill incident boundary.                                                                                                                            |
| 8   | Hazard verification             | **Hazard Verify** page: verify the pre-seeded `drillhaz-1` (reported → responder_verified via `hazard.verify` permission). Corroboration and confidence accounting require distinct device signatures.                                                       |
| 9   | Rescue team assignment          | **Missions** page: create a rescue mission from a drill SOS, assign a team, and note the single-active-mission constraint and the mission state machine (illegal transitions are refused with 409).                                                          |
| 10  | Offline hazard-aware navigation | **Offline Map** page: open the map pack, request an evacuation route — the routing worker computes hazard-aware paths with the pre-seeded drill hazards as penalties. Disable the network to prove it is fully client-side.                                  |
| 11  | Mission completion              | As a field responder, advance the mission `en_route → arrived → assistance_in_progress → completed`; the state machine records the full event trail on the mission.                                                                                          |
| 12  | Shelter occupancy               | **Shelters** page: check in/out at `drillsh-1`/`drillsh-2` — occupancy updates are transactional (concurrent updates cannot be lost) and clamp at capacity with a warning event.                                                                             |
| 13  | Relief distribution             | **Relief** pages: allocate `drillreq-1` against `drillitem-water`, mark it delivered — the ledger consumes exactly what was reserved, atomically, idempotently.                                                                                              |
| 14  | Family safety updates           | Field **Family** page: create a family group (device-signed), invite a second browser as a member, share location, revoke it — membership and privacy boundaries are enforced by device signatures.                                                          |
| 15  | Missing-person reunification    | **Missing** page: the pre-seeded fictional case `drillmiss-1` (state `reported`) can be reviewed, matched, and moved to `reunited` by a reviewer.                                                                                                            |
| 16  | Recovery assessment             | **Recovery** page: file damage assessments for the drill incident; only `recovery.manage` holders file verified assessments; advance milestones and produce the closure report.                                                                              |
| 17  | Final incident analytics        | **Analytics** page: drill metrics with declared time bases (acknowledgement latency, resolution, shelter occupancy, network delivery rate). Export requires an authorized session.                                                                           |

## Resetting the drill

Re-run `npm run db:drill` — drill records with the fixed drill ids are
replaced, never duplicated, and real records are untouched.

## What is NOT demonstrated by the seed

- Real physical-device networking (WebRTC over LAN, Android nearby
  transport) — those require actual hardware; see `docs/DEVICE_TESTING.md`.
- AI-assisted triage — the optional AI provider is disabled unless configured.
