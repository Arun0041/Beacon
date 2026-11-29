# Deployment

## Environments

| Environment        | How                                             | Purpose                                       |
| ------------------ | ----------------------------------------------- | --------------------------------------------- |
| Local development  | `npm run dev` + `docker compose up -d db`       | developer workstation                         |
| Automated testing  | GitHub Actions (`.github/workflows/ci.yml`)     | lint, typecheck, 190+ tests, build, audit     |
| Single-portal demo | `docker compose up -d --build`                  | one portal + Postgres, non-root, healthchecks |
| Multi-portal demo  | `docker compose -f docker-compose.multi.yml up` | two full portals + two databases              |
| Cloud command post | `deploy/` recipe below + TLS reverse proxy      | internet-facing command centre                |
| Android build      | `docs/MOBILE.md` (requires Android SDK)         | APK wrapping the same PWA bundle              |

## Cloud-hosted command centre (single VM recipe)

1. **Provision**: one Linux VM (2 vCPU / 4 GB is sufficient for a pilot),
   Docker Engine, a domain name pointing at it.
2. **Secrets**: `mkdir secrets && openssl rand -base64 48 > secrets/beacon_jwt_secret.txt`
   (compose mounts this as a Docker secret — the JWT secret never appears in
   `docker inspect` or `/proc`). Set `BEACON_DB_PASSWORD` in the shell
   environment or a root-owned `.env`.
3. **Launch**: `docker compose up -d --build`. The portal listens on :8787
   behind Docker; the database is on the internal compose network.
4. **HTTPS**: front the portal with Caddy (automatic certificates):

   ```
   beacon.example.com {
     reverse_proxy 127.0.0.1:8787
   }
   ```

   Set `BEACON_TRUST_PROXY=1` so rate limiting keys on the real client IP.
   Secure cookies activate automatically with `NODE_ENV=production`.

5. **Administrator provisioning**: create the first admin account manually
   (never via the demo seed):

   ```bash
   docker exec -it lifeline-db psql -U lifeline -c \
     "INSERT INTO responder_users (username, password_hash, role) VALUES ('admin.real', '<bcrypt hash>', 'admin')"
   ```

   Generate the hash with `npx bcryptjs` or the repo's auth tooling. The demo
   seed (`npm run db:seed`) is **refused** in production unless
   `BEACON_ALLOW_DEMO_SEED=1` is set explicitly — do not set it on real
   deployments.

6. **Backups**: schedule `scripts/backup.sh` (AES-256 encrypted, retention 14)
   and rehearse `scripts/restore.sh` quarterly. Restores snapshot the current
   database first, so a restore is itself reversible.
7. **Monitoring**: `/api/health` (liveness) and `/api/ready` (readiness:
   database reachable + migrations current) are unauthenticated; wire them to
   the platform's health probes. Structured JSON logs (request ids, redacted)
   go to `docker logs` — ship them to the operator's log store.
8. **Rollback**: deployments are immutable images — roll back by re-deploying
   the previous image tag. Migrations are rollforward; a data rollback uses
   the pre-restore snapshot from `scripts/restore.sh`.

## Production checklist

- [ ] `NODE_ENV=production` (enforces JWT secret, secure cookies)
- [ ] `BEACON_JWT_SECRET_FILE` mounted (or 32+ char env secret)
- [ ] `BEACON_TRUST_PROXY=1` behind TLS only
- [ ] TLS certificate active; plain HTTP never exposed to the internet
- [ ] Database port **not** published to the internet
- [ ] Demo seed never run (`BEACON_ALLOW_DEMO_SEED` unset)
- [ ] Real admin accounts provisioned with unique passwords
- [ ] Backup cron active and a restore rehearsed
- [ ] `/api/health` + `/api/ready` wired to monitoring
