-- QuietPulse D1 Schema (0001_init.sql)
-- Optimized to minimize D1 rows_read & rows_written under Free Tier hard limits.

CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region_code TEXT NOT NULL DEFAULT 'JP',
  region_label TEXT NOT NULL DEFAULT '',
  is_domestic INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  primary_nic TEXT NOT NULL DEFAULT '',

  -- Monthly traffic accounting & billing cycle
  billing_mode TEXT NOT NULL DEFAULT 'bidirectional', -- bidirectional | tx_only | max_dir
  billing_reset_day INTEGER NOT NULL DEFAULT 1,       -- 1..31 (Asia/Shanghai)
  monthly_quota_gb REAL NOT NULL DEFAULT 1000,
  current_cycle_key TEXT NOT NULL DEFAULT '',
  cycle_rx_bytes INTEGER NOT NULL DEFAULT 0,
  cycle_tx_bytes INTEGER NOT NULL DEFAULT 0,
  traffic_alert_level INTEGER NOT NULL DEFAULT 0,     -- 0 | 80 | 95

  -- Renewal & expiry reminder
  expiry_date TEXT NOT NULL DEFAULT '',               -- YYYY-MM-DD or empty
  price_label TEXT NOT NULL DEFAULT '',
  expiry_alert_level INTEGER NOT NULL DEFAULT 0,      -- 0 | 7 | 1

  -- Heartbeat & anti-jitter policy
  offline_threshold_sec INTEGER NOT NULL DEFAULT 180, -- 180s overseas, 720s domestic
  report_interval_sec INTEGER NOT NULL DEFAULT 60,
  notes TEXT NOT NULL DEFAULT '',

  -- Hot live telemetry snapshot (keeps Overview & 1m Cron at O(N=6) row scans)
  status TEXT NOT NULL DEFAULT 'pending',             -- pending | online | offline
  os_info TEXT NOT NULL DEFAULT '',
  kernel_info TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  cpu_cores INTEGER NOT NULL DEFAULT 1,
  boot_id TEXT NOT NULL DEFAULT '',
  uptime_sec INTEGER NOT NULL DEFAULT 0,
  cpu_pct REAL NOT NULL DEFAULT 0,
  load_1 REAL NOT NULL DEFAULT 0,
  load_5 REAL NOT NULL DEFAULT 0,
  mem_used_bytes INTEGER NOT NULL DEFAULT 0,
  mem_total_bytes INTEGER NOT NULL DEFAULT 0,
  swap_used_bytes INTEGER NOT NULL DEFAULT 0,
  swap_total_bytes INTEGER NOT NULL DEFAULT 0,
  disk_used_bytes INTEGER NOT NULL DEFAULT 0,
  disk_total_bytes INTEGER NOT NULL DEFAULT 0,
  rx_rate_bps INTEGER NOT NULL DEFAULT 0,
  tx_rate_bps INTEGER NOT NULL DEFAULT 0,
  last_raw_rx_bytes INTEGER NOT NULL DEFAULT 0,
  last_raw_tx_bytes INTEGER NOT NULL DEFAULT 0,
  detected_nic TEXT NOT NULL DEFAULT '',
  sparkline_json TEXT NOT NULL DEFAULT '[]',

  last_seen_at INTEGER NOT NULL DEFAULT 0,
  offline_since INTEGER NOT NULL DEFAULT 0,
  last_alert_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_raw (
  server_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  cpu_pct REAL NOT NULL,
  load_1 REAL NOT NULL,
  mem_pct REAL NOT NULL,
  swap_pct REAL NOT NULL,
  disk_pct REAL NOT NULL,
  rx_rate_bps INTEGER NOT NULL,
  tx_rate_bps INTEGER NOT NULL,
  rx_delta_bytes INTEGER NOT NULL,
  tx_delta_bytes INTEGER NOT NULL,
  PRIMARY KEY (server_id, ts)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_metrics_raw_ts ON metrics_raw (ts);

CREATE TABLE IF NOT EXISTS metrics_hourly (
  server_id TEXT NOT NULL,
  hour_ts INTEGER NOT NULL,
  samples INTEGER NOT NULL,
  cpu_avg REAL NOT NULL,
  cpu_max REAL NOT NULL,
  mem_avg REAL NOT NULL,
  mem_max REAL NOT NULL,
  disk_max REAL NOT NULL,
  rx_rate_max INTEGER NOT NULL,
  tx_rate_max INTEGER NOT NULL,
  rx_bytes INTEGER NOT NULL,
  tx_bytes INTEGER NOT NULL,
  PRIMARY KEY (server_id, hour_ts)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_metrics_hourly_ts ON metrics_hourly (hour_ts);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  server_id TEXT NOT NULL,
  server_name TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  notify_channel TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_cat_ts ON events (category, ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_srv_ts ON events (server_id, ts DESC);

CREATE TABLE IF NOT EXISTS kv_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
