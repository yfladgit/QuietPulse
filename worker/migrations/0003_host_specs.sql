-- QuietPulse D1 Migration (0003_host_specs.sql)
-- Adds static host hardware metadata & agent runtime visibility to hot `servers` snapshot row
-- (zero extra D1 row reads or writes).

ALTER TABLE servers ADD COLUMN cpu_model TEXT NOT NULL DEFAULT '';
ALTER TABLE servers ADD COLUMN virt_type TEXT NOT NULL DEFAULT '';
ALTER TABLE servers ADD COLUMN agent_version TEXT NOT NULL DEFAULT '';
ALTER TABLE servers ADD COLUMN load_15 REAL NOT NULL DEFAULT 0;
