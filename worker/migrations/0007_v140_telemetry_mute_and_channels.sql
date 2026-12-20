-- QuietPulse D1 Migration (0007_v140_telemetry_mute_and_channels.sql)
-- 1. Maintenance mute window (`muted_until`): suppresses external push noise during planned maintenance
--    while keeping telemetry ingestion, cycle accounting, and audit events 100% accurate and uninterrupted.
-- 2. Decoupled channel retry backoff (`notify_retry_at`): prevents offline flapping cooldown (`last_alert_at`)
--    from delaying or blinding independent Traffic / CPU / Disk / Swap / OOM edge alerts.
-- 3. Read-only `/proc` deep telemetry: monotonic kernel/cgroup OOM kill baseline (`oom_kills = -1` uninitialized),
--    dual-stack IPv4+IPv6 TCP socket counters (`tcp_inuse`, `tcp_tw`, `tcp_orphan`), and multi-mount breakdown.

ALTER TABLE servers ADD COLUMN muted_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN notify_retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN oom_kills INTEGER NOT NULL DEFAULT -1;
ALTER TABLE servers ADD COLUMN tcp_inuse INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN tcp_tw INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN tcp_orphan INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN disk_mounts_json TEXT NOT NULL DEFAULT '[]';
