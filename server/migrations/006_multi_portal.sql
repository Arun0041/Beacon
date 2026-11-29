-- 006: multi-portal infrastructure — trusted portal registry, sync state,
-- and portal ownership on authoritative records (split-brain prevention).

CREATE TABLE IF NOT EXISTS portal_registrations (
  portal_id   TEXT PRIMARY KEY,
  signing_public_key TEXT NOT NULL,
  region      TEXT NOT NULL DEFAULT '',
  endpoint    TEXT NOT NULL DEFAULT '',
  trusted     BOOLEAN NOT NULL DEFAULT false,
  registered_at BIGINT NOT NULL,
  last_sync_at BIGINT
);

CREATE TABLE IF NOT EXISTS portal_sync_log (
  id          BIGSERIAL PRIMARY KEY,
  direction   TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  remote_portal_id TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  applied     BOOLEAN NOT NULL DEFAULT false,
  reason      TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_portal_sync_log_portal ON portal_sync_log (remote_portal_id, ts DESC);

-- portal ownership: which portal ingested each authoritative event — used to
-- prevent two portals from silently generating conflicting assignments.
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS origin_portal TEXT NOT NULL DEFAULT 'local';
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS origin_portal TEXT NOT NULL DEFAULT 'local';
ALTER TABLE rescue_missions ADD COLUMN IF NOT EXISTS origin_portal TEXT NOT NULL DEFAULT 'local';
