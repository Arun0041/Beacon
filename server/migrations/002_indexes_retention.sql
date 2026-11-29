-- 002: operational indexes and retention support.
-- hazard_reports is read newest-first by GET /api/hazards (ORDER BY reported_at
-- DESC LIMIT 500); sync_log is queried for the last sync time and pruned by age.

CREATE INDEX IF NOT EXISTS idx_hazard_reported_at ON hazard_reports (reported_at);
CREATE INDEX IF NOT EXISTS idx_sync_log_received_at ON sync_log (received_at);
