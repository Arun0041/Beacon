# Multi-portal operation

Beacon portals are independent Express instances, each with its own Postgres
database and Ed25519 portal identity. Trust between portals is explicit —
enrolled by an administrator with the remote portal's signing key and region
scope. No central coordinator exists.

## Enrollment

On portal A (admin token):

```bash
curl -X POST https://portal-a/api/portal/enroll \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"portalId":"portal-b","signingPublicKey":"<portal-b key>","region":"region-B","trusted":true}'
```

Fetch portal B's key: `GET https://portal-b/api/keys/server` →
`signingPublicKey`.

## Sync protocol (v1)

- **Push**: portal B → portal A `POST /api/portal/sync` with
  `{protocol:1, portalId, authSig, authTs, events[], cursor}`. `authSig` is
  Ed25519 over `{portalId, authTs}` (5-minute replay window). Each event must
  verify against the enrolled portal key; ingestion is idempotent by
  `event_id` PK.
- **Pull**: portal B → portal A `GET /api/portal/sync?portalId&authSig&authTs&since=<log_id>`.
- Cursors track per-portal progress; retries use exponential backoff in the
  same outbox pipeline as citizen mule sync.
- Only `legacy=false` events replicate; citizen private data (sealed ICE,
  family ciphertext) replicates as opaque envelopes — portals see ciphertext.

## Split-brain prevention

Authority for a record belongs to the portal that ingested it first
(`origin_portal` column). A second portal receiving the same `event_id` finds
the PK conflict and logs a duplicate instead of overwriting. Conflicting
authoritative writes (status/alert for the same incident) are logged in
`portal_sync_log` for human review — they never silently overwrite.

## Ownership rules

| Record                    | Authority                                   |
| ------------------------- | ------------------------------------------- |
| Incident lifecycle        | the portal that created the incident        |
| Official alerts           | the alert's origin portal; others replicate |
| Rescue mission assignment | the assigning portal's region owner         |

## Monitoring

- `GET /api/portal/peers` — enrolled portals, last-sync timestamps, stale
  flags (>10 min).
- `portal_sync_log` — every push/pull decision with reason.
- Stale peers and refused syncs appear in the audit trail.

## Multi-portal demo

```bash
docker compose -f docker-compose.multi.yml up -d
# portal-1: http://localhost:8787  portal-2: http://localhost:8788
# enroll mutually, then push/pull via /api/portal/sync
```

## HTTPS and secure context

The portal serves plain HTTP on the LAN for offline accessibility (service
worker and geolocation need HTTPS/localhost — the planned APK removes this
constraint). For internet-facing deployment, front the portal with a TLS
reverse proxy (Caddy/nginx) and set secure cookies (`NODE_ENV=production`).
