-- QuietPulse D1 Migration (0004_optimize_d1_indexes.sql)
-- Drops redundant secondary timestamp indexes on WITHOUT ROWID time-series tables.
-- All history queries, hourly rollups, and retention purges are scoped by `server_id`
-- and use the composite PRIMARY KEY (server_id, ts/hour_ts) directly, cutting
-- steady-state D1 rows_written by ~40% and table storage by ~30%.

DROP INDEX IF EXISTS idx_metrics_raw_ts;
DROP INDEX IF EXISTS idx_metrics_hourly_ts;
