-- 004: phase-2 operations — hazard observations, danger zones, official
-- alerts, rescue teams + missions, shelter operations, relief inventory.
-- Purely additive; legacy tables keep working.

-- extend the event_log type CHECK with the phase-2 alert channel
ALTER TABLE event_log DROP CONSTRAINT IF EXISTS event_log_type_check;
ALTER TABLE event_log ADD CONSTRAINT event_log_type_check
  CHECK (type IN (
    'sos.created','sos.amended','sos.cancelled','hazard.created',
    'checkin.created','chat.message','status.changed','shelter.created','alert.published'));

-- ============ advanced hazard observations ============
CREATE TABLE IF NOT EXISTS hazard_observations (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN (
                 'flooded_road','fire','building_collapse','blocked_road','fallen_tree',
                 'landslide','damaged_bridge','electrical','flood','rubble','other')),
  geometry     JSONB NOT NULL,
  severity     TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  observed_at  BIGINT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  evidence_count INTEGER NOT NULL DEFAULT 0,
  incident_id  TEXT,
  first_author TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  verification TEXT NOT NULL DEFAULT 'reported'
               CHECK (verification IN ('reported','corroborated','responder_verified','cleared','expired')),
  verified_by  TEXT,
  verified_at  BIGINT
);
CREATE INDEX IF NOT EXISTS idx_hazobs_hazard ON hazard_observations (id);
CREATE INDEX IF NOT EXISTS idx_hazobs_verification ON hazard_observations (verification);
CREATE INDEX IF NOT EXISTS idx_hazobs_incident ON hazard_observations (incident_id);

-- independent observations: each corroborating author links to a hazard
CREATE TABLE IF NOT EXISTS hazard_corroborations (
  id          BIGSERIAL PRIMARY KEY,
  hazard_id   TEXT NOT NULL,
  author_device TEXT NOT NULL,
  author_key  TEXT NOT NULL,
  ts          BIGINT NOT NULL,
  UNIQUE (hazard_id, author_device)
);

-- ============ official danger zones ============
CREATE TABLE IF NOT EXISTS danger_zones (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('official_danger','restricted_area','evacuation_boundary')),
  name        TEXT NOT NULL,
  incident_id TEXT,
  points      JSONB NOT NULL,
  authority   TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  created_by  TEXT,
  created_at  BIGINT NOT NULL,
  active      BOOLEAN NOT NULL DEFAULT true
);

-- ============ official alerts ============
CREATE TABLE IF NOT EXISTS alerts (
  alert_id    TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN (
                'flood_warning','earthquake_info','evacuation_instruction','fire_warning',
                'severe_weather','dangerous_road','shelter_closure','all_clear')),
  title       TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  severity    TEXT NOT NULL CHECK (severity IN ('extreme','severe','moderate','minor')),
  urgency     TEXT NOT NULL CHECK (urgency IN ('immediate','expected','future')),
  certainty   TEXT NOT NULL CHECK (certainty IN ('observed','likely','possible')),
  target      JSONB NOT NULL,
  authority   TEXT NOT NULL DEFAULT '',
  incident_id TEXT,
  language    TEXT NOT NULL DEFAULT 'en',
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','review','approved','published','cancelled','expired')),
  version     INTEGER NOT NULL DEFAULT 1,
  published_at BIGINT,
  expires_at  BIGINT,
  sig         TEXT,
  created_by  TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status);

-- ============ rescue teams + missions ============
CREATE TABLE IF NOT EXISTS rescue_teams (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  capabilities  TEXT[] NOT NULL DEFAULT '{}',
  leader_user_id TEXT,
  member_count  INTEGER NOT NULL DEFAULT 1,
  on_duty       BOOLEAN NOT NULL DEFAULT false,
  staging_lat   DOUBLE PRECISION,
  staging_lng   DOUBLE PRECISION,
  incident_id   TEXT,
  created_by    TEXT,
  created_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS rescue_missions (
  id           TEXT PRIMARY KEY,
  incident_id  TEXT,
  sos_id       TEXT,
  title        TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN (
                 'medical','evacuation','transport','search_rescue','logistics','shelter_assistance')),
  priority     TEXT NOT NULL DEFAULT 'p1' CHECK (priority IN ('p0','p1','p2')),
  status       TEXT NOT NULL DEFAULT 'unassigned'
               CHECK (status IN ('unassigned','assigned','accepted','en_route','arrived',
                                 'assistance_in_progress','completed','blocked','reassigned',
                                 'cancelled','unsuccessful')),
  team_id      TEXT REFERENCES rescue_teams(id),
  target_lat   DOUBLE PRECISION NOT NULL,
  target_lng   DOUBLE PRECISION NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  outcome_note TEXT NOT NULL DEFAULT '',
  created_by   TEXT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_team ON rescue_missions (team_id);
CREATE INDEX IF NOT EXISTS idx_missions_status ON rescue_missions (status);
CREATE INDEX IF NOT EXISTS idx_missions_sos ON rescue_missions (sos_id);

-- conflict prevention: a team holds at most ONE active mission
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_single_active_mission
  ON rescue_missions (team_id)
  WHERE team_id IS NOT NULL
    AND status IN ('assigned','accepted','en_route','arrived','assistance_in_progress');

CREATE TABLE IF NOT EXISTS mission_events (
  id          BIGSERIAL PRIMARY KEY,
  mission_id  TEXT NOT NULL,
  actor       TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status   TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events (mission_id);

-- ============ shelter operations ============
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS occupancy INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS operational_status TEXT NOT NULL DEFAULT 'open'
  CHECK (operational_status IN ('open','full','closing','closed'));
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS services JSONB NOT NULL DEFAULT '{}';
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS manager_ids TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS incident_id TEXT;
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS updated_at BIGINT;

CREATE TABLE IF NOT EXISTS shelter_events (
  id          TEXT PRIMARY KEY,
  shelter_id  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('check_in','check_out','occupancy_adjust','status_change')),
  delta       INTEGER NOT NULL DEFAULT 0,
  occupancy_after INTEGER NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL,
  ts          BIGINT NOT NULL,
  offline     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_shelter_events_shelter ON shelter_events (shelter_id, ts);

-- ============ facilities (hospitals, evacuation points, relief centres) ============
CREATE TABLE IF NOT EXISTS facilities (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('hospital','evacuation_point','relief_centre')),
  name        TEXT NOT NULL,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  contact     TEXT NOT NULL DEFAULT '',
  capacity    INTEGER,
  incident_id TEXT,
  created_by  TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facilities_kind ON facilities (kind);

-- ============ relief inventory ============
CREATE TABLE IF NOT EXISTS relief_items (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL CHECK (category IN ('food','water','medicine','clothing','blankets','hygiene','other')),
  unit        TEXT NOT NULL DEFAULT 'units',
  incident_id TEXT,
  created_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS relief_transactions (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES relief_items(id),
  kind        TEXT NOT NULL CHECK (kind IN (
                'stock_in','consume','transfer_out','transfer_in','reserve','release','damage','expire')),
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  actor       TEXT NOT NULL,
  counterparty TEXT NOT NULL DEFAULT '',
  request_id  TEXT,
  expires_at  BIGINT,
  note        TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relief_tx_item ON relief_transactions (item_id, ts);

CREATE TABLE IF NOT EXISTS relief_requests (
  id            TEXT PRIMARY KEY,
  category      TEXT NOT NULL CHECK (category IN ('food','water','medicine','clothing','blankets','hygiene','other')),
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  urgency       TEXT NOT NULL DEFAULT 'p1' CHECK (urgency IN ('p0','p1','p2')),
  affected_population INTEGER NOT NULL DEFAULT 0,
  delivery_lat  DOUBLE PRECISION NOT NULL,
  delivery_lng  DOUBLE PRECISION NOT NULL,
  delivery_note TEXT NOT NULL DEFAULT '',
  incident_id   TEXT,
  requested_by  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','allocated','preparing','dispatched','delivered','cancelled')),
  item_id       TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relief_requests_status ON relief_requests (status);
