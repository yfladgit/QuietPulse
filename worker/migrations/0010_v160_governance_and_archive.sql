-- QuietPulse D1 Migration (0010_v160_governance_and_archive.sql)
-- 1. Node tags/groups & per-node alert threshold overrides (bounded JSON columns on servers).
-- 2. Zero-extra-write read-only telemetry: CPU iowait%, tightest mount inode%, read-only mount list, optional hardware temperature.
-- 3. Monthly/rolling billing cycle archive table (WITHOUT ROWID, 1 write/node/cycle).

ALTER TABLE servers ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE servers ADD COLUMN alert_overrides_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE servers ADD COLUMN cpu_iowait_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN disk_inode_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN disk_ro_mounts_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE servers ADD COLUMN temp_c REAL;

CREATE TABLE IF NOT EXISTS billing_cycle_history (
  server_id TEXT NOT NULL,
  cycle_key TEXT NOT NULL,
  cycle_type TEXT NOT NULL DEFAULT 'monthly',
  billing_mode TEXT NOT NULL DEFAULT 'bidirectional',
  unit_base INTEGER NOT NULL DEFAULT 1024,
  quota_gb REAL NOT NULL DEFAULT 0,
  rx_bytes INTEGER NOT NULL DEFAULT 0,
  tx_bytes INTEGER NOT NULL DEFAULT 0,
  billable_bytes INTEGER NOT NULL DEFAULT 0,
  price_label TEXT NOT NULL DEFAULT '',
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, cycle_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_billing_cycle_archived_at
  ON billing_cycle_history(archived_at);
