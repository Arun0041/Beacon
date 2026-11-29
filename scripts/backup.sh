#!/usr/bin/env sh
# Beacon portal backup: consistent pg_dump + AES-256 encryption.
#
# Usage:
#   ./scripts/backup.sh [output-dir]
#
# Environment:
#   BEACON_DB_CONTAINER   container name (default: lifeline-db)
#   BEACON_DB_USER        database user   (default: lifeline)
#   BEACON_DB_NAME        database name   (default: lifeline)
#   BEACON_BACKUP_PASSPHRASE  passphrase for AES-256 encryption (REQUIRED —
#                         backups without a passphrase are refused so an
#                         unencrypted dump is never left on disk)
#
# Cron example (daily 02:30, keep 14 days):
#   30 2 * * * cd /opt/beacon && ./scripts/backup.sh /var/backups/beacon

set -eu

CONTAINER="${BEACON_DB_CONTAINER:-lifeline-db}"
USER="${BEACON_DB_USER:-lifeline}"
DBNAME="${BEACON_DB_NAME:-lifeline}"
OUT_DIR="${1:-./backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"

if [ -z "${BEACON_BACKUP_PASSPHRASE:-}" ]; then
  echo "ERROR: BEACON_BACKUP_PASSPHRASE is not set — refusing to write an unencrypted backup." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
DUMP="$OUT_DIR/beacon-$STAMP.sql"
ENC="$DUMP.enc"

echo "[$(date -Iseconds)] dumping $DBNAME from container $CONTAINER"
docker exec "$CONTAINER" pg_dump -U "$USER" --no-owner --no-privileges "$DBNAME" > "$DUMP"

echo "[$(date -Iseconds)] encrypting (AES-256)"
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -in "$DUMP" -out "$ENC" -pass env:BEACON_BACKUP_PASSPHRASE

# plaintext dump never stays on disk
shred -u "$DUMP" 2>/dev/null || rm -P "$DUMP" 2>/dev/null || rm -f "$DUMP"

# integrity line for the operator log
SHA="$(sha256sum "$ENC" | cut -d' ' -f1)"
echo "[$(date -Iseconds)] backup complete: $ENC ($SHA)"

# retention: keep the newest 14 encrypted backups
ls -1t "$OUT_DIR"/beacon-*.sql.enc 2>/dev/null | tail -n +15 | while read -r old; do
  echo "[$(date -Iseconds)] pruning $old"
  rm -f "$old"
done
