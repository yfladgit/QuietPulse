-- QuietPulse D1 Migration (0011_v170_alert_context.sql)
-- Stores active per-bit resource alert onset timestamp and peak metric value on `servers`
-- so recovery notifications report duration & peak with 0 extra D1 row writes.
ALTER TABLE servers ADD COLUMN resource_alert_state_json TEXT NOT NULL DEFAULT '{}';
