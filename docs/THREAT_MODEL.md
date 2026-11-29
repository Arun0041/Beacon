# Beacon — Threat Model

Scope: the software platform as deployed today (portal + PWA + LAN mesh).
Asset-first: what we protect, from whom, with what controls today, and what
remains open. Status labels: **Mitigated** (control present and tested),
**Partial**, **Open** (accepted risk with an owner phase).

## Assets and sensitivity

| Asset                          | Sensitivity                 | Where                                                    |
| ------------------------------ | --------------------------- | -------------------------------------------------------- |
| SOS/help content, locations    | high                        | Y.Doc on devices, Postgres at portal                     |
| ICE medical cards              | high (purpose-restricted)   | device localStorage, `sos_reports.ice`, mesh gossip      |
| Responder credentials/sessions | high                        | `responder_users`, JWTs (memory token + httpOnly cookie) |
| Device identity keys           | high                        | Ed25519 seed in IndexedDB (`beacon-identity`)            |
| Chat/check-ins                 | medium                      | Y.Doc, Postgres                                          |
| Shelter registry               | medium (responder-authored) | Postgres, replicated                                     |
| `sync_log` metadata            | low                         | Postgres (retention: 30 days, pruned at boot)            |

## Actors

1. **Victim/citizen** — trusted with their own data; no account.
2. **Responder** (admin/dispatcher/viewer) — authenticated human operator.
3. **Bystander on the LAN** — can reach the portal and join mesh signalling.
4. **Malicious mesh peer** — a device that joins `/ws/mesh` and gossips crafted
   Yjs updates / sync payloads.
5. **Compromised portal** — the strongest adversary; sees all traffic that
   transits it (mesh payloads are designed _not_ to transit it).

## Attack surface and controls

| #   | Threat                                      | Vector                                | Status               | Notes / owner                                                                                                                                                                          |
| --- | ------------------------------------------- | ------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Responder impersonation                     | `/api/auth/*`                         | **Mitigated**        | bcrypt(12), account lockout (5 → 15 min), per-IP throttle 429, JWT iss/aud checked, roles enforced per route                                                                           |
| 2   | Stolen refresh cookie                       | `/api/auth/refresh`                   | **Partial**          | httpOnly+SameSite=Strict+Secure(prod); rotates on every refresh; disabled/locked accounts re-checked. No server-side revocation store yet (owner: ops phase)                           |
| 3   | Responder-only intel leak                   | `GET /stats`, `/cluster`, ICE cards   | **Mitigated**        | `requireRole` on all three; ICE stripped from anon `/api/sos` responses (tested)                                                                                                       |
| 4   | Mesh presence hijack                        | `/ws/mesh` `hello` with a victim's id | **Partial**          | duplicate-id takeover now rejected + stale-eviction fixed; attacker can still invent _new_ ids/callsigns — full fix needs signed device identity (owner: signed-reports phase)         |
| 5   | Forged reports (fake SOS, spoofed `origin`) | `POST /api/sync`, mesh gossip         | **Open**             | client-asserted fields; server validates shape, not authorship. Owner: signed-reports phase (`signRecord` already exists)                                                              |
| 6   | Remote deletion of reports                  | `POST /api/sync removed[]`            | **Open**             | any device can delete any SOS id. Owner: signed-reports phase (require author signature on delete)                                                                                     |
| 7   | DoS via giant WS messages                   | `/ws/mesh`, `/ws/live`                | **Mitigated**        | explicit `maxPayload` (10 MB mesh for full-state exchange, 64 KB live); hello id/name length caps                                                                                      |
| 8   | DoS via giant sync payloads                 | `POST /api/sync`                      | **Mitigated**        | 2 MB body cap; per-array `max(500)`; per-item validation with `skipped`/`failed` counters; 60/min/IP                                                                                   |
| 9   | Credential brute force over HTTP            | login endpoint                        | **Mitigated**        | per-IP sliding window + account lockout; documented that NAT/proxies share a bucket                                                                                                    |
| 10  | ICE card exposure via server                | `GET /api/sos`                        | **Mitigated**        | purpose-based omission without a responder token                                                                                                                                       |
| 11  | ICE card exposure on the mesh               | DataChannel gossip                    | **Open**             | plaintext to any peer on the LAN; `sealToResponder`/`openSealed` exist but are unwired (owner: signed-reports/privacy phase). Onboarding consent + medical-only-on-SOS reduce exposure |
| 12  | Malicious CRDT update (memory/consistency)  | Yjs applyUpdate from peers            | **Partial**          | bounded by WS maxPayload; content validated only at the _portal_ boundary, not at peer ingress. Owner: signed-reports phase (validate at apply time)                                   |
| 13  | XSS via app shell                           | third-party script injection          | **Mitigated**        | strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options`, no `dangerouslySetInnerHTML` in the codebase                                                     |
| 14  | Clickjacking / framing                      | embedding the console                 | **Mitigated**        | `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'`                                                                                                                                 |
| 15  | SQL injection                               | any query                             | **Mitigated**        | every query parameterized; dynamic SQL only concatenates fixed fragments + placeholder indexes                                                                                         |
| 16  | Secret leakage                              | repo/logs                             | **Mitigated**        | no secrets in source (dev secret is ephemeral + prod throws); structured logger redacts `password/token/ice/authorization/cookie`; `server/.env` gitignored and never tracked          |
| 17  | Portal compromise                           | full compromise of the Node box       | **Open (by design)** | the portal is the trust anchor for triage state and shelters; mesh P2P keeps _chat/gossip_ alive without it. Hardening (disk crypto, hardening guide) is a deployment concern          |
| 18  | Stale/renamed shared data caches            | service worker                        | **Mitigated**        | app-shell only, versioned cache name, network-first for navigations; `/api` + `/ws` never cached                                                                                       |

## Explicit non-goals

- DoS resistance at internet scale — the portal serves a neighbourhood, not the
  public internet.
- Anonymity of citizens — callsigns are visible to the LAN by design (documented
  in onboarding consent).
- Defence against a physically present attacker with device access — out of scope
  for software; device encryption is an OS concern.

## Phase-5 security-audit update (2026-11-29)

The Phase-5 audit (67 findings across client and server) closed the largest
open rows above and added tested boundaries. Changes:

- **Row 4 (mesh presence)**: mesh events are signature-verified end-to-end
  (raw-object Ed25519 + deviceId = key fingerprint binding). **Mitigated** for
  event authenticity; callsign-level spoofing in live presence remains Partial.
- **Row 5 (forged reports)**: **Mitigated** — sync v2 verifies envelopes over
  the raw received object, binds author identity, replays/chain checked
  (`security.audit.test.ts`).
- **Row 6 (remote deletion)**: **Mitigated** — removals require the author's
  signature over the removal record; unsigned removals rejected.
- **Row 11 (ICE on mesh)**: **Mitigated** — SOS medical cards are sealed to
  responder keys at creation (`sealToResponder`, X25519+XChaCha20-Poly1305);
  plaintext ICE never materialises in public views; server `ice.open`
  permission gates unsealing (viewer/dispatcher excluded — tested).
- **New — family locations were fully unauthenticated** (CRITICAL): every
  family route now requires a device signature + active membership; status
  reads too. BOLA regressions tested (anon 401, stranger 403, cross-member
  writes 403). **Mitigated**.
- **New — hazard writes/corroboration unauthenticated**: device-signed
  `x-beacon-key`/embedded `sig` protocol; `authorDeviceId` must match the
  signing key. Residual: an attacker can still MINT unlimited fresh device
  identities to pad corroboration counts — accepted risk for a pilot
  (mitigations documented below). **Partial**.
- **New — fake transactions**: all multi-statement writes now run on a pinned
  client (`withTransaction`) — missions, relief ledger, shelter occupancy
  (FOR UPDATE), volunteers, key rotation. **Mitigated**.
- **New — bulk-clear SQL precedence bug** (one hazard clear wiped every
  verified hazard): fixed, parenthesised, regression-tested. **Mitigated**.
- **New — relief delivered over-consumption**: consumes exactly the reserved
  quantity, idempotent, transactional. **Mitigated**.
- **New — mission status had no state machine / ownership**: explicit
  transition map, team-leader ownership, illegal transitions 409 (tested).
  **Mitigated**.
- **New — missing-person photos via spoofable `?deviceId=`**: reporter must
  now sign `{caseId}`; vulnerable-case detail gated on `missing.review`.
  **Mitigated**.
- **New — rate-limit gaps**: portal sync throttled (60/min, flood→429 tested),
  refresh + change-password throttled, `ipOf` honours trust proxy behind TLS.
  **Mitigated**.
- **New — sensitive logging**: redactor upgraded to segment-aware matching
  (camelCase `refreshToken` was previously missed — caught by the security
  suite). **Mitigated**.
- **New — alert lifecycle**: explicit transitions (published→expired only);
  published alert `sig` persisted (was always null). **Mitigated**.

## Residual risks (accepted, with owners)

1. **LAN HTTP portal** — offline accessibility means the portal serves plain
   HTTP on the LAN; internet-facing deployments must front it with TLS
   (Caddy recipe in docs/DEPLOYMENT.md) and set `BEACON_TRUST_PROXY=1`.
2. **Identity minting for corroboration** — device signatures prove
   integrity/possession, not scarcity; a determined attacker can create many
   identities. Pilot-acceptable; future: web-of-trust or per-portal device
   registration quotas.
3. **Region scoping** enforced on incidents only — shelters/relief/missions
   remain cross-region for region-bound accounts. Owner: operations phase.
4. **No server-side refresh-token revocation store** — rotation + account
   disable mitigate; a full revocation list is ops-phase work.
5. **Simulator battery/latency numbers are model estimates** — never cite
   them as physical measurements (see docs/DEVICE_TESTING.md).
6. **Beacon remains a prototype / controlled-pilot system.** It is NOT
   approved for unsupervised real-world emergency reliance until operational,
   security, real-device and emergency-management stakeholder validation
   completes.
