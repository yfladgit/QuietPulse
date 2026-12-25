-- Separate the last valid NIC baseline from the latest heartbeat cursor.
ALTER TABLE servers ADD COLUMN nic_sample_ts INTEGER;
ALTER TABLE servers ADD COLUMN nic_boot_id TEXT NOT NULL DEFAULT '';
ALTER TABLE servers ADD COLUMN nic_uptime_sec INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN report_boot_cursors_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE servers ADD COLUMN report_revision INTEGER NOT NULL DEFAULT 0;

-- A stale report must roll back its entire D1 batch, including historical deltas.
CREATE TRIGGER servers_report_revision_guard
BEFORE UPDATE OF report_revision ON servers
WHEN NEW.report_revision != OLD.report_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'stale report snapshot');
END;
