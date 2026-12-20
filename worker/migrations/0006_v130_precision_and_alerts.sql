-- QuietPulse D1 Migration (0006_v130_precision_and_alerts.sql)
-- 1. Vendor-accurate billing: decimal (1000) vs binary (1024) GB base, per-node billing timezone offset,
--    and exclude_from_total flag (prevents relay + exit double-counting in top KPI pool).
-- 2. Live CPU steal% telemetry (exposes oversold KVM hypervisors).
-- 3. Edge-triggered sustained resource anomaly tracking (zero extra D1 tables or steady-state reads).

ALTER TABLE servers ADD COLUMN traffic_unit_base INTEGER NOT NULL DEFAULT 1024;
ALTER TABLE servers ADD COLUMN billing_tz_offset_min INTEGER NOT NULL DEFAULT 480;
ALTER TABLE servers ADD COLUMN exclude_from_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN cpu_steal_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN cpu_high_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN resource_alert_mask INTEGER NOT NULL DEFAULT 0;
