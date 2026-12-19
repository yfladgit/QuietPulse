-- QuietPulse D1 Migration (0002_reliability.sql)
-- 1. Separates agent sample dedup cursor (`last_sample_ts`) from Worker receipt liveness (`last_seen_at`)
--    so VPS clock skew never triggers offline/recovery flapping.
-- 2. Tracks `offline_notified` so recovery emails are only sent when an offline alert was actually dispatched.

ALTER TABLE servers ADD COLUMN last_sample_ts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN offline_notified INTEGER NOT NULL DEFAULT 0;
