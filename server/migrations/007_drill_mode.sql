-- 007: demonstration mode — a persistent drill marker so fictional
-- disaster-drill records are permanently separated from real operational
-- data. Drill rows are excluded from real analytics and are never treated
-- as live emergencies.

ALTER TABLE sos_reports ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hazard_reports ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE rescue_missions ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE relief_items ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE relief_requests ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE missing_cases ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE shelters ADD COLUMN IF NOT EXISTS is_drill BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_sos_drill ON sos_reports (is_drill);
CREATE INDEX IF NOT EXISTS idx_incidents_drill ON incidents (is_drill);
