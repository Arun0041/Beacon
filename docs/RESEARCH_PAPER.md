# Beacon: A Secure Offline-First Disaster Response Platform Using Adaptive Peer-to-Peer Networking and Hazard-Aware Evacuation Routing

**Status:** prototype / controlled-pilot system. The measured results in this
paper are simulator results (explicitly modelled networking) and local
benchmark measurements; they are not physical-device field trials.

## Abstract

Disasters simultaneously destroy the infrastructure that coordination systems
depend on: cellular backhaul, internet gateways, and power. Beacon is a
software-only, offline-first disaster-response platform that keeps a
neighbourhood connected and coordinated when none of that infrastructure
works. It combines (1) a signed-event peer-to-peer mesh over WebRTC data
channels with an adaptive partial topology, priority queues and
store-and-forward relaying; (2) end-to-end cryptographic integrity and
privacy (Ed25519 device identities, sealed medical payloads, device-signed
citizen endpoints); (3) hazard-aware offline evacuation routing over
client-side map packs; and (4) a portal that provides command-grade
coordination (incidents, rescue missions, shelters, relief inventory,
analytics) and converges with the mesh through gateway/data-mule
synchronization. We evaluate the networking layer with a deterministic,
seeded discrete-event simulator that reuses Beacon's production control
logic (peer caps, gateway election, priority queues, TTL/dedup) and compare
full-mesh against adaptive partial meshing from 10 to 500 devices. Adaptive
meshing retains 91–100% SOS delivery and near-full event coverage while
reducing per-event network overhead by up to two orders of magnitude and
keeping simulated per-device battery drain under 1.6% of budget per 10-minute
drill, versus up to 123% (budget exhaustion) for full mesh at 500 devices.
Failure experiments quantify gateway failover (~15–16 s to next server
receipt after the primary gateway fails) and partition recovery (416 ms
convergence for adaptive mesh after heal). We describe the security model,
its audit-driven hardening, and the boundaries that remain open. Beacon is
released as a prototype for controlled pilots, not for unsupervised
real-world emergency reliance.

## 1. Problem statement

During a regional disaster, the communication patterns that matter are local
(neighbours, nearby responders) yet the infrastructure that existing
coordination platforms assume is exactly what fails. Cloud SaaS platforms
need backhaul; ad-hoc radio solutions need dedicated hardware; paper-based
coordination does not scale to thousands of affected households. The gap: a
**software-only** system, installable on commodity phones and laptops in
minutes, that (a) works with zero internet, (b) preserves message integrity
and privacy under adversarial conditions, (c) gives professional responders
a command view once any connectivity exists, and (d) routes evacuations
around measured hazards offline.

## 2. Objectives

1. Offline-first operation for every citizen and responder workflow (SOS,
   check-ins, chat, family safety, missing persons, maps, routing).
2. Cryptographically verifiable event provenance at every boundary, without
   custom cryptography.
3. Mesh networking that scales beyond the connectivity degree of a single
   radio: adaptive partial topology with prioritized forwarding.
4. Guaranteed eventual convergence to the portal through gateways/data mules
   with evidence-based delivery states — never optimistic claims.
5. Command console with role-based access control, audit trails and honest
   public information publication.

## 3. Related work

**Delay/disruption-tolerant networking.** Epidemic routing [1] floods
bundles to all contacts — maximal delivery, maximal overhead. Probabilistic
routing (PRoPHET [3]) and controlled replication (Spray-and-Wait [2]) bound
overhead by limiting the number of forwarding tickets. Beacon's adaptive
partial mesh applies the same principle to a WebRTC data-channel overlay: a
bounded peer degree (target 4, cap 6) with gossip + TTL and a bounded dedup
cache, plus strict priority queues so emergency traffic preempts chat.

**Opportunistic mesh platforms.** Serval Mesh, Bridgefy and FireChat
demonstrate consumer mesh messaging; Serval adds end-to-end crypto.
Beacon differs in scope: it couples the mesh to a professional command
system (RBAC, incidents, missions, inventory) and adds hazard-aware routing.

**Offline maps and routing.** MapLibre GL [8] renders vector tiles client
side; PMTiles [9] enables single-file serverless tile archives. Beacon
packages both into versioned `.bmap` packs with SHA-256 integrity, and runs
Dijkstra/A* [7] in a Web Worker with a hazard penalty model.

**Cryptography.** Ed25519 (RFC 8032) [4][5] for device identities and event
signatures; X25519 + XChaCha20-Poly1305 (libsodium-compatible primitives)
for sealed payloads. Canonical JSON serialization follows the JCS approach
(RFC 8785) [6] so signatures are byte-stable across implementations.

**CRDTs.** Yjs [10] provides Conflict-free Replicated Data Types for
presence and shared state; Beacon uses it for operational state that must
converge without a server, complementing the append-only signed event log.

## 4. Existing system limitations

Cloud incident platforms (e.g., web dashboards over SaaS) fail without
backhaul and expose citizen location data to the operator by design. Radio
meshes (LoRa/ham) need special hardware and licensing. Pure mesh messengers
lack responder workflows, RBAC and public-information surfaces. None of the
surveyed systems combine offline maps, hazard-aware routing, sealed medical
privacy, and a signed-event audit trail in a software-only package.

## 5. Proposed architecture

Three tiers with no hidden trust boundaries:

- **Device tier (citizen/responder PWA + Android shell).** IndexedDB holds
  the Ed25519 identity seed; every user action becomes a signed
  `EventEnvelopeV1` (type, entity, payload, ts, seq, prevEventId, sig).
  Delivery evidence is tracked as `saved_locally → shared_with_peers →
received_by_server → acknowledged_by_responder`, advanced only by verified
  evidence (peer acks, portal-signed receipts, portal-signed status events).
- **Mesh tier.** WebRTC data channels with a versioned frame envelope
  `[ver=2][type][priority][ttl]`; six priority classes (P0 SOS/alerts … P5
  background); highest-priority-first drain with per-channel backpressure;
  TTL 8 gossip relay; 4096-entry FIFO dedup; deterministic dial planning
  (initiate only from the lexicographically smaller id); gateway election
  by `gatewayScore(syncSuccess, backlog, battery)` with immediate direct
  upload for pending P0 traffic.
- **Portal tier (Express + PostgreSQL).** Verifies every envelope over the
  RAW received object (schema-normalized copies change canonical bytes and
  break signatures); applies events idempotently by `event_id`; enforces
  RBAC (8 roles / 30+ permissions) and per-route permissions; emits
  portal-signed receipts, status events and official alerts (CAP feed
  integration gated); publishes a verified-only aggregate to the public
  portal (no private coordinates, medical data or responder movement).

**Store-and-forward.** A bounded IndexedDB outbox retries with exponential
backoff + jitter; poison items park after 8 attempts (never deleted);
pulls use a monotonic cursor that never advances past events whose
verification could not complete.

## 6. Adaptive partial mesh (design)

Full mesh maximizes reachability but the overlay cost grows quadratically.
Beacon maintains up to 6 peers (target 4) chosen from discovered neighbours,
relays new events once per dedup key, and drops frames at TTL expiry.
Chat/hazard/chat-poll cadences scale with power mode (normal 15 s / low 45 s
/ emergency 8 s sync) — low power also stops P5 background relays.

## 7. Cryptographic security and privacy

Every citizen endpoint that exposes private state authenticates with the
device identity: the request carries the signing public key (`x-beacon-key`)
and a signature over the canonical payload; the claimed device id must equal
the SHA-256 fingerprint of that key. Family locations, hazard writes,
corroborations and volunteer accepts are all device-signed and
membership-bound. Medical ICE cards are sealed per-responder at SOS
creation; plaintext never reaches views lacking the `ice.open` permission.
The same-origin CSRF guard protects cookie endpoints; refresh tokens rotate
with httpOnly/SameSite=Strict cookies; login, refresh, change-password and
portal-sync are rate limited; structured logs redact credential-shaped keys
(camelCase-aware).

## 8. Hazard-aware routing

The routing worker loads the packed road graph, applies penalties for
verified hazards (responder-verified > corroborated > reported; decay with
age), and computes evacuation routes with Dijkstra/A*. Everything runs on
device; the map pack's SHA-256 is verified before use and corrupted packs
are rejected.

## 9. Experimental methodology

A deterministic discrete-event simulator (`packages/simulator`, seeded
mulberry32 RNG — identical seeds reproduce bit-identical metrics) reuses
Beacon's production control logic by import: dial planning, gateway scoring
and election rule, power-profile cadences, priority classes, TTL and dedup
constants. Links model latency (base+jitter), loss, duplication, corruption,
and bandwidth serialization; churn, partitions, gateway failure and waypoint
mobility are scenario-driven. Battery is a relative model (tx/rx mJ/byte +
idle) explicitly separated from physical measurement. We ran 54 experiments:
{10,25,50,100,250,500} devices × {full, adaptive} × seeds {1,2,3} plus
churn/partition/failover scenarios at 100 devices, each a 10-minute
simulated drill with SOS, alerts, hazards, shelter and chat traffic.

## 10. Measured results (simulator)

| Devices | Mode     | SOS delivery | Convergence | Coverage | Connections avg | Overhead/event | Battery used (avg) |
| ------- | -------- | ------------ | ----------- | -------- | --------------- | -------------- | ------------------ |
| 100     | adaptive | 92%          | 390 ms      | 93%      | 278             | 202 KB         | 1.32%              |
| 100     | full     | 100%         | 93 ms       | 100%     | 4,950           | 3.94 MB        | 24.8%              |
| 250     | adaptive | 100%         | 435 ms      | 95%      | 751             | 533 KB         | 1.39%              |
| 250     | full     | 100%         | 94 ms       | 100%     | 31,125          | 24.6 MB        | 62.0%              |
| 500     | adaptive | 100%         | 464 ms      | 91%      | 1,542           | 977 KB         | 1.27%              |
| 500     | full     | 100%         | 94 ms       | 100%     | 124,750         | 98.5 MB        | 123.5%             |

Failure scenarios (100 devices): churn — adaptive 96% vs full 83% SOS
delivery; gateway failover ≈ 15–16 s (both, cadence-bound) with adaptive
92% delivery; partition — adaptive recovers in 416 ms vs full 88 ms, with
delivery dipping to 75–79% during the split. Full findings, charts and raw
CSV/JSON are in `research/simulation/`.

**Interpretation.** Full mesh converges marginally faster and reaches
everyone in a connected component, but its per-event overhead and simulated
energy cost become operationally absurd beyond ~250 devices (budget
exhaustion at 500). Adaptive partial mesh trades a few points of coverage
for ~2×–100× overhead reduction and stable energy — matching the design
intent of Spray-and-Wait-style controlled replication [2].

**Portal benchmarks (local measurement, Node 20, Postgres 16):** API p99
≤ 28 ms across health/ready/public/event-pull (300 samples each); 200
concurrent WebSocket handshakes in 411 ms; hot queries 0.04–0.18 ms; DBSCAN
clustering 5,000 points in 68.5 ms after grid-hash acceleration (19.3 s
before — the one measured bottleneck, fixed without changing results).

## 11. Limitations

1. Physical-device trials (Wi-Fi Direct nearby transport, foreground
   service, GPS behaviour, optical QR scanning, battery) are **pending**;
   procedures exist in `docs/DEVICE_TESTING.md`.
2. The simulator models links statistically; it does not execute WebRTC.
3. Corroboration scarcity: signatures prove possession, not uniqueness —
   an adversary can mint identities (accepted pilot risk).
4. Region scoping is enforced on incidents only today.
5. Android APK build requires the Android SDK (not present in the dev
   environment); the scaffold is complete and reproducible.

## 12. Future work

Per-portal device-registration quotas or web-of-trust admission for
corroboration weighting; region-scoped RBAC across all operational routes;
server-side refresh-token revocation store; physical-device measurement
campaign; Android nearby-transport plugin implementation and Play-store
distribution; PostGIS-backed clustering when incident volumes outgrow the
grid hash; formal verification of the event-chain rules.

## 13. Conclusion

Beacon demonstrates that a software-only, offline-first disaster platform
can combine verifiable event provenance, privacy-preserving public data,
adaptive P2P networking with controlled overhead, and a professional
command console — and that its core design choice (bounded-degree partial
mesh with prioritized forwarding) is what makes it viable beyond toy fleet
sizes. All simulated numbers above come from a reproducible harness
reusing production control logic; the platform remains a prototype for
controlled pilots until real-device and stakeholder validation completes.

## References

1. Vahdat, A., Becker, D. _Epidemic Routing for Partially-Connected Ad Hoc
   Networks._ Duke University CS Technical Report CS-200006, 2000.
2. Spyropoulos, T., Psounis, K., Raghavendra, C.S. _Efficient Routing in
   Partially Connected Ad Hoc Networks (Spray and Wait)._ IEEE WoWMoM, 2005. doi:10.1109/WOWMOM.2005.1539215
3. Lindgren, A., Doria, A., Schelén, O. _Probabilistic Routing in
   Intermittently Connected Networks (PRoPHET)._ ACM SIGMOBILE MC4R 7(3), 2003. doi:10.1145/961268.961272
4. Bernstein, D.J., Duif, N., Lange, T., Schwabe, P., Yang, B.-Y. _High-
   speed high-security signatures (Ed25519)._ Journal of Cryptographic
   Engineering 2(2), 2012. doi:10.1007/s13389-012-0027-1
5. Josefsson, S., Liusvaara, I. _Edwards-Curve Digital Signature Algorithm
   (EdDSA)._ RFC 8032, IETF, 2017.
6. Rundgren, A., Jordan, B., Erdtman, S. _JSON Canonicalization Scheme._
   RFC 8785, IETF, 2020.
7. Hart, P.E., Nilsson, N.J., Raphael, B. _A Formal Basis for the
   Heuristic Determination of Minimum Cost Paths._ IEEE Trans. SSC 4(2), 1968. doi:10.1109/TSSC.1968.300136
8. MapLibre GL JS. Open-source vector map rendering engine.
   https://maplibre.org/
9. Protomaps. _PMTiles: Cloud-Optimized Tile Archives._
   https://protomaps.com/docs/pmtiles
10. Shapiro, M., Preguiça, N., Baquero, C., Zawirski, M. _Conflict-free
    Replicated Data Types (CRDTs)._ Sosp'11 / INRIA RR-7687, 2011.

_Verification: all simulator/benchmark claims trace to artifacts in
`research/` (results.csv, results.json, SUMMARY.md, benchmarks) and to the
test suites (`npm test`, `npm run bench`); no result in this paper is
invented._
