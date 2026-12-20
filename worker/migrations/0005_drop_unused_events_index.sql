-- QuietPulse D1 Migration (0005_drop_unused_events_index.sql)
-- Drops the unused `idx_events_srv_ts` secondary index on `events`.
-- All event stream queries filter by global `ts DESC` (`idx_events_ts`) or
-- `(category, ts DESC)` (`idx_events_cat_ts`), so removing `idx_events_srv_ts`
-- eliminates unnecessary index write amplification on every event insert/purge.

DROP INDEX IF EXISTS idx_events_srv_ts;
