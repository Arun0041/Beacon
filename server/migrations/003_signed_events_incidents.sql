-- 003: signed events, incidents, responder keys, audit, session revocation.
-- Purely additive: existing tables gain nullable/structured columns and
-- widened CHECK constraints; historical rows keep their values and are
-- reported as unverified (verified=false) until re-attested.

-- ============ signed event log (source of truth for app records) ============
CREATE TABLE IF NOT EXISTS event_log (
  log_id       BIGSERIAL UNIQUE,
  event_id     TEXT PRIMARY KEY,
  entity_id    TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN (
                 'sos.created','sos.amended','sos.cancelled','hazard.created',
                 'checkin.created','chat.message','status.changed','shelter.created')),
  incident_id  TEXT,
  author_device TEXT NOT NULL,
  author_key   TEXT NOT NULL,
  payload      JSONB NOT NULL,
  sig          TEXT NOT NULL,
  ts           BIGINT NOT NULL,
  seq          BIGINT NOT NULL,
  prev_event_id TEXT,
  verified     BOOLEAN NOT NULL DEFAULT false,
  legacy       BOOLEAN NOT NULL DEFAULT false,
  ingested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (author_device, seq)
);
CREATE INDEX IF NOT EXISTS idx_event_entity ON event_log (entity_id);
CREATE INDEX IF NOT EXISTS idx_event_ingested ON event_log (ingested_at);
CREATE INDEX IF NOT EXISTS idx_event_incident ON event_log (incident_id);

-- ============ disaster incidents ============
CREATE TABLE IF NOT EXISTS incidents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('flood','earthquake','fire','landslide','cyclone','other')),
  severity    TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  region      TEXT NOT NULL DEFAULT '',
  boundary    JSONB NOT NULL,
  authority   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','active','response','recovery','closed','archived')),
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status);

-- ============ responder encryption keys (sealed ICE recipients) ============
CREATE TABLE IF NOT EXISTS responder_keys (
  key_id       TEXT PRIMARY KEY,
  responder_user_id UUID NOT NULL REFERENCES responder_users(id) ON DELETE CASCADE,
  encryption_public_key TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_responder_keys_user ON responder_keys (responder_user_id);

-- ============ audit log ============
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('responder','device','system')),
  actor_id    TEXT NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL DEFAULT '',
  meta        JSONB NOT NULL DEFAULT '{}',
  request_id  TEXT,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log (actor_id);

-- ============ refresh-token revocation ============
CREATE TABLE IF NOT EXISTS revoked_refresh (
  jti         TEXT PRIMARY KEY,
  revoked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ server-managed settings (portal keypair persistence) ============
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL
);

-- ============ widen sos_reports for structured + verified records ============
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS incident_id TEXT;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS affected_count INTEGER;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS gps_accuracy DOUBLE PRECISION;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT false;
-- widen the status CHECK to the v2 operational state machine (legacy values stay valid)
ALTER TABLE sos_reports DROP CONSTRAINT IF EXISTS sos_reports_status_check;
ALTER TABLE sos_reports DROP CONSTRAINT IF EXISTS sos_reports_status_v2;
ALTER TABLE sos_reports ADD CONSTRAINT sos_reports_status_v2
  CHECK (status IN ('open','acknowledged','assigned','en_route','arrived','resolved','dispatched','rescued'));
ALTER TABLE sos_reports DROP CONSTRAINT IF EXISTS sos_reports_category_check;
ALTER TABLE sos_reports DROP CONSTRAINT IF EXISTS sos_reports_category_v1;
ALTER TABLE sos_reports ADD CONSTRAINT sos_reports_category_v1
  CHECK (category IS NULL OR category IN ('medical_emergency','trapped','building_collapse','flood','fire','earthquake','landslide','accident','other'));
CREATE INDEX IF NOT EXISTS idx_sos_incident ON sos_reports (incident_id);
CREATE INDEX IF NOT EXISTS idx_sos_event ON sos_reports (event_id);

-- ============ widen hazard_reports ============
ALTER TABLE hazard_reports ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE hazard_reports ADD COLUMN IF NOT EXISTS incident_id TEXT;
ALTER TABLE hazard_reports ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hazard_reports DROP CONSTRAINT IF EXISTS hazard_reports_kind_check;
ALTER TABLE hazard_reports DROP CONSTRAINT IF EXISTS hazard_reports_kind_v2;
ALTER TABLE hazard_reports ADD CONSTRAINT hazard_reports_kind_v2
  CHECK (kind IN ('flood','fire','rubble','landslide','other'));
CREATE INDEX IF NOT EXISTS idx_hazard_incident ON hazard_reports (incident_id);
CREATE INDEX IF NOT EXISTS idx_hazard_event ON hazard_reports (event_id);

-- ============ widen responder_users: v2 roles + region + recovery ============
ALTER TABLE responder_users ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT '';
ALTER TABLE responder_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
-- bumped on password change/reset: refresh tokens carry tv and die on mismatch
ALTER TABLE responder_users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE responder_users DROP CONSTRAINT IF EXISTS responder_users_role_check;
ALTER TABLE responder_users DROP CONSTRAINT IF EXISTS responder_users_role_v2;
ALTER TABLE responder_users ADD CONSTRAINT responder_users_role_v2
  CHECK (role IN ('admin','dispatcher','viewer','field_responder','medical_responder',
                  'shelter_manager','relief_coordinator','incident_commander'));
