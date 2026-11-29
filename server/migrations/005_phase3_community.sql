-- 005: phase-3 community — chat moderation + citizen key directory, family
-- groups, missing persons, medical field reports, volunteers, recovery.
-- All purely additive.

-- ============ citizen encryption-key directory (E2E DMs/family) ============
CREATE TABLE IF NOT EXISTS citizen_keys (
  device_id   TEXT PRIMARY KEY,
  encryption_public_key TEXT NOT NULL,
  registered_at BIGINT NOT NULL
);

-- ============ chat moderation ============
CREATE TABLE IF NOT EXISTS chat_reports (
  id          BIGSERIAL PRIMARY KEY,
  message_event_id TEXT NOT NULL,
  channel     TEXT NOT NULL DEFAULT '',
  reporter_device TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_reports_msg ON chat_reports (message_event_id);

-- ============ family groups ============
CREATE TABLE IF NOT EXISTS family_groups (
  group_id    TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  meeting_point TEXT NOT NULL DEFAULT '',
  meeting_lat DOUBLE PRECISION,
  meeting_lng DOUBLE PRECISION
);

CREATE TABLE IF NOT EXISTS family_members (
  group_id    TEXT NOT NULL REFERENCES family_groups(group_id) ON DELETE CASCADE,
  device_id   TEXT NOT NULL,
  display_name TEXT NOT NULL,
  encryption_public_key TEXT NOT NULL,
  joined_at   BIGINT NOT NULL,
  revoked     BOOLEAN NOT NULL DEFAULT false,
  share_location BOOLEAN NOT NULL DEFAULT false,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('creator','member')),
  PRIMARY KEY (group_id, device_id)
);

CREATE TABLE IF NOT EXISTS family_invites (
  token       TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES family_groups(group_id) ON DELETE CASCADE,
  created_by  TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL,
  used_by     TEXT
);

CREATE TABLE IF NOT EXISTS family_shares (
  id          BIGSERIAL PRIMARY KEY,
  group_id    TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  shelter_name TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL,
  revoked     BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_family_shares ON family_shares (group_id, device_id, ts DESC);

-- ============ missing persons ============
CREATE TABLE IF NOT EXISTS missing_cases (
  case_id     TEXT PRIMARY KEY,
  person_name TEXT NOT NULL,
  approximate_age INTEGER,
  description TEXT NOT NULL DEFAULT '',
  assistance_requirements TEXT NOT NULL DEFAULT '',
  last_seen_lat DOUBLE PRECISION,
  last_seen_lng DOUBLE PRECISION,
  last_seen_time BIGINT,
  photo_data_b64 TEXT,
  vulnerable  BOOLEAN NOT NULL DEFAULT false,
  reporter_device TEXT NOT NULL,
  reported_by_user_id TEXT,
  incident_id TEXT,
  state       TEXT NOT NULL DEFAULT 'reported'
              CHECK (state IN ('reported','under_review','verified','potential_match','contacted','reunited','closed','withdrawn')),
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missing_state ON missing_cases (state);

CREATE TABLE IF NOT EXISTS case_sightings (
  sighting_id TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES missing_cases(case_id) ON DELETE CASCADE,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  seen_at     BIGINT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  reported_by TEXT NOT NULL,
  reviewed    BOOLEAN NOT NULL DEFAULT false,
  reviewed_by TEXT,
  ts          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sightings_case ON case_sightings (case_id);

-- ============ medical field assistance ============
CREATE TABLE IF NOT EXISTS medical_field_reports (
  report_id   TEXT PRIMARY KEY,
  sos_id      TEXT,
  patient_ref TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('first_aid','referral','transport_arranged','transfer_handover')),
  notes       TEXT NOT NULL DEFAULT '',
  referral_target TEXT,
  transfer_status TEXT CHECK (transfer_status IN ('stable','monitoring','urgent','critical')),
  responder_user_id TEXT NOT NULL,
  ts          BIGINT NOT NULL
);

-- ============ volunteers ============
CREATE TABLE IF NOT EXISTS volunteers (
  volunteer_id TEXT PRIMARY KEY,
  device_id    TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  skills       TEXT[] NOT NULL DEFAULT '{}',
  languages    TEXT[] NOT NULL DEFAULT '{}',
  region       TEXT NOT NULL DEFAULT '',
  qualifications TEXT NOT NULL DEFAULT 'none'
               CHECK (qualifications IN ('medical','search_rescue','heavy_vehicle','none')),
  verified     BOOLEAN NOT NULL DEFAULT false,
  available    BOOLEAN NOT NULL DEFAULT true,
  registered_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volunteer_tasks (
  task_id     TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN (
                'shelter_assistance','food_distribution','resource_transport','translation',
                'community_checkins','information_verification','administrative_support')),
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  region      TEXT NOT NULL DEFAULT '',
  incident_id TEXT,
  required_qualification TEXT NOT NULL DEFAULT 'none'
              CHECK (required_qualification IN ('medical','search_rescue','heavy_vehicle','none')),
  hazardous   BOOLEAN NOT NULL DEFAULT false,
  assigned_volunteer_id TEXT,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open','assigned','in_progress','completed','cancelled')),
  created_by  TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS volunteer_applications (
  id          BIGSERIAL PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES volunteer_tasks(task_id) ON DELETE CASCADE,
  volunteer_id TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'applied'
              CHECK (state IN ('applied','assigned','completed','withdrawn')),
  ts          BIGINT NOT NULL,
  UNIQUE (task_id, volunteer_id)
);

-- ============ disaster recovery ============
CREATE TABLE IF NOT EXISTS recovery_assessments (
  assessment_id TEXT PRIMARY KEY,
  incident_id TEXT,
  location_lat DOUBLE PRECISION NOT NULL,
  location_lng DOUBLE PRECISION NOT NULL,
  category    TEXT NOT NULL CHECK (category IN ('building','infrastructure','lifeline','agriculture','other')),
  damage_level TEXT NOT NULL CHECK (damage_level IN ('none','minor','major','destroyed')),
  verified    BOOLEAN NOT NULL DEFAULT false,
  assessed_by TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  ts          BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_needs (
  need_id     TEXT PRIMARY KEY,
  incident_id TEXT,
  category    TEXT NOT NULL CHECK (category IN ('shelter','food','water','medical','transport','power','other')),
  description TEXT NOT NULL,
  household_ref TEXT,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open','assigned','addressed','closed')),
  priority    TEXT NOT NULL DEFAULT 'p1' CHECK (priority IN ('p0','p1','p2')),
  reported_by TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_milestones (
  milestone_id TEXT PRIMARY KEY,
  incident_id TEXT,
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  done        BOOLEAN NOT NULL DEFAULT false,
  due_at      BIGINT,
  completed_at BIGINT,
  created_by  TEXT NOT NULL,
  created_at  BIGINT NOT NULL
);
