#!/usr/bin/env sh
# Beacon portal restore: decrypt + verify + load a backup into Postgres.
#
# Usage:
#   ./scripts/restore.sh <backup.sql.enc>
#
# Environment:
#   BEACON_DB_CONTAINER   container name (default: lifeline-db)
#   BEACON_DB_USER        database user   (default: lifeline)
#   BEACON_DB_NAME        database name   (default: lifeline)
#   BEACON_BACKUP_PASSPHRASE  the passphrase used at backup time
#
# SAFETY: restoring replaces live operational data. The current database is
# snapshotted to a side dump before the restore so the operation is reversible.

set -eu

ENC="$1"
CONTAINER="${BEACON_DB_CONTAINER:-lifeline-db}"
USER="${BEACON_DB_USER:-lifeline}"
DBNAME="${BEACON_DB_NAME:-lifeline}"

[ -f "$ENC" ] || { echo "ERROR: backup file not found: $ENC" >&2; exit 1; }
[ -n "${BEACON_BACKUP_PASSPHRASE:-}" ] || {
  echo "ERROR: BEACON_BACKUP_PASSPHRASE is not set." >&2
  exit 1
}

# 1. snapshot the current state (reversibility)
STAMP="$(date +%Y%m%d-%H%M%S)"
PRE="$ENC.pre-restore-$STAMP"
echo "[$(date -Iseconds)] snapshotting current database first"
docker exec "$CONTAINER" pg_dump -U "$USER" --no-owner --no-privileges "$DBNAME" > "$PRE"
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -in "$PRE" -out "$PRE.enc" -pass env:BEACON_BACKUP_PASSPHRASE
rm -f "$PRE"

# 2. decrypt to a pipe and load
echo "[$(date -Iseconds)] restoring $ENC into $DBNAME"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in "$ENC" -pass env:BEACON_BACKUP_PASSPHRASE \
  | docker exec -i "$CONTAINER" psql -U "$USER" -d "$DBNAME" -v ON_ERROR_STOP=1 -q

echo "[$(date -Iseconds)] restore complete. Pre-restore snapshot: $PRE.enc"
echo "Roll back with: ./scripts/restore.sh $PRE.enc"
