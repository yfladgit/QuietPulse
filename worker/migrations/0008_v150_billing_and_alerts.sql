-- QuietPulse D1 Migration (0008_v150_billing_and_alerts.sql)
-- 1. Rolling N-day traffic billing cycle (e.g. strict 30-day NAT/VPS plans with anchor date).
-- 2. Optional automatic expiry date extension on renewal day.
-- 3. Sustained TCP connection anomaly streak counter (paired with resource_alert_mask bits 8 & 16).

ALTER TABLE servers ADD COLUMN billing_cycle_type TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE servers ADD COLUMN billing_cycle_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE servers ADD COLUMN billing_anchor_date TEXT NOT NULL DEFAULT '';
ALTER TABLE servers ADD COLUMN auto_renew INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN auto_renew_months INTEGER NOT NULL DEFAULT 1;
ALTER TABLE servers ADD COLUMN tcp_high_streak INTEGER NOT NULL DEFAULT 0;
