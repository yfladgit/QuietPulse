import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "qp-test-"));

// Bundle Worker TS modules to temp ESM for fast native Node testing
await build({
  entryPoints: [
    resolve(root, "src/index.ts"),
    resolve(root, "src/billing.ts"),
    resolve(root, "src/auth.ts"),
    resolve(root, "src/passkey.ts"),
    resolve(root, "src/ro-tokens.ts"),
    resolve(root, "src/cf-usage.ts"),
    resolve(root, "src/notify.ts"),
    resolve(root, "src/smtp.ts"),
    resolve(root, "src/enroll.ts"),
    resolve(root, "src/api.ts"),
    resolve(root, "src/ingest.ts"),
    resolve(root, "src/cron.ts"),
    resolve(root, "src/installer.ts"),
    resolve(root, "src/releases.ts"),
    resolve(root, "src/updates.ts"),
    resolve(root, "web/format.ts"),
    resolve(root, "web/i18n.ts"),
  ],
  outdir: tmp,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  external: ["cloudflare:email", "cloudflare:sockets"],
});

const workerEntry = (await import(pathToFileURL(join(tmp, "src/index.js")).href)).default;
const billing = await import(pathToFileURL(join(tmp, "src/billing.js")).href);
const auth = await import(pathToFileURL(join(tmp, "src/auth.js")).href);
const passkey = await import(pathToFileURL(join(tmp, "src/passkey.js")).href);
const roTokens = await import(pathToFileURL(join(tmp, "src/ro-tokens.js")).href);
const cfUsage = await import(pathToFileURL(join(tmp, "src/cf-usage.js")).href);
const notify = await import(pathToFileURL(join(tmp, "src/notify.js")).href);
const smtp = await import(pathToFileURL(join(tmp, "src/smtp.js")).href);
const enroll = await import(pathToFileURL(join(tmp, "src/enroll.js")).href);
const api = await import(pathToFileURL(join(tmp, "src/api.js")).href);
const ingest = await import(pathToFileURL(join(tmp, "src/ingest.js")).href);
const cron = await import(pathToFileURL(join(tmp, "src/cron.js")).href);
const installer = await import(pathToFileURL(join(tmp, "src/installer.js")).href);
const releases = await import(pathToFileURL(join(tmp, "src/releases.js")).href);
const updates = await import(pathToFileURL(join(tmp, "src/updates.js")).href);
const webFormat = await import(pathToFileURL(join(tmp, "web/format.js")).href);
const deployLib = await import(pathToFileURL(resolve(root, "scripts/deploy-lib.mjs")).href);
const setupHelper = await import(pathToFileURL(resolve(root, "scripts/setup.mjs")).href);
const upgradeHelper = await import(pathToFileURL(resolve(root, "scripts/upgrade.mjs")).href);

const MIGRATION_0001 = readFileSync(resolve(root, "migrations/0001_init.sql"), "utf-8");
const MIGRATION_0002 = readFileSync(resolve(root, "migrations/0002_reliability.sql"), "utf-8");
const MIGRATION_0003 = readFileSync(resolve(root, "migrations/0003_host_specs.sql"), "utf-8");
const MIGRATION_0004 = readFileSync(resolve(root, "migrations/0004_optimize_d1_indexes.sql"), "utf-8");
const MIGRATION_0005 = readFileSync(resolve(root, "migrations/0005_drop_unused_events_index.sql"), "utf-8");
const MIGRATION_0006 = readFileSync(resolve(root, "migrations/0006_v130_precision_and_alerts.sql"), "utf-8");
const MIGRATION_0007 = readFileSync(resolve(root, "migrations/0007_v140_telemetry_mute_and_channels.sql"), "utf-8");
const MIGRATION_0008 = readFileSync(resolve(root, "migrations/0008_v150_billing_and_alerts.sql"), "utf-8");
const MIGRATION_0009 = readFileSync(resolve(root, "migrations/0009_report_reliability.sql"), "utf-8");

/**
 * Lightweight D1-compatible adapter over Node's built-in SQLite (`node:sqlite`)
 * running the exact production SQL migrations.
 */
function createTestD1(queryLog = null) {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_0001);
  db.exec(MIGRATION_0002);
  db.exec(MIGRATION_0003);
  db.exec(MIGRATION_0004);
  db.exec(MIGRATION_0005);
  db.exec(MIGRATION_0006);
  db.exec(MIGRATION_0007);
  db.exec(MIGRATION_0008);
  db.exec(MIGRATION_0009);

  function makeStatement(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...args) {
        if (args.length > 100) {
          throw new Error(`D1_ERROR: too many SQL variables (${args.length} > 100)`);
        }
        return makeStatement(sql, args);
      },
      async first(col) {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const row = stmt.get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const results = stmt.all(...params);
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const info = stmt.run(...params);
        return {
          results: [],
          success: true,
          meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
        };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(stmts) {
      const out = [];
      db.exec("BEGIN");
      try {
        for (const s of stmts) {
          const stripped = s._sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, "");
          if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(stripped) || /\bRETURNING\b/i.test(stripped)) {
            out.push(await s.all());
          } else {
            out.push(await s.run());
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return out;
    },
  };
}

test.after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test("v1.5.2 backup import keeps colliding long IDs distinct and preserves live data", async (t) => {
  const db = createTestD1();
  t.after(() => db.raw.close());
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "none" };
  const prefix = "production-vps-shanghai-abcdefgh";
  const create = async (name, quota) => (await api.handleCreateServer(new Request("https://pulse.example.com/api/v1/servers", {
    method: "POST", body: JSON.stringify({ name, monthly_quota_gb: quota })
  }), env)).json();
  const first = await create(prefix + "-a", 500);
  const second = await create(prefix + "-b", 10);
  const exported = await (await api.handleBackupExport(env)).json();
  assert.equal(exported.servers.length, 2);
  assert.notEqual(exported.servers[0].id, exported.servers[1].id);
  assert.equal(first.id, prefix);
  assert.equal(second.id.slice(0, 32), first.id);
  const restoredDb = createTestD1();
  t.after(() => restoredDb.raw.close());
  const restored = { DB: restoredDb, ALERT_EMAIL_PROVIDER: "none" };
  const imported = await (await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify(exported)
  }), restored)).json();
  assert.equal(imported.created, 2);
  const rows = restoredDb.raw.prepare("SELECT id, monthly_quota_gb FROM servers ORDER BY sort_order").all();
  assert.deepEqual(rows.map((r) => [r.id, r.monthly_quota_gb]), [[first.id, 500], [second.id, 10]]);
  await db.prepare("UPDATE servers SET cycle_rx_bytes = 123, last_raw_rx_bytes = 456, status = 'online' WHERE id = ?").bind(first.id).run();
  const existingImport = await (await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify(exported)
  }), env)).json();
  assert.equal(existingImport.updated, 2);
  const live = db.raw.prepare("SELECT cycle_rx_bytes, last_raw_rx_bytes, status FROM servers WHERE id = ?").get(first.id);
  assert.deepEqual({ ...live }, { cycle_rx_bytes: 123, last_raw_rx_bytes: 456, status: "online" });
});

test("v1.5.2 creation calibrates traffic and the first report preserves it", async (t) => {
  const env = { DB: createTestD1(), ALERT_EMAIL_PROVIDER: "none" };
  t.after(() => env.DB.raw.close());
  const { token } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "calibrated", billing_mode: "max_dir", traffic_unit_base: 1000, manual_used_gb: 2.5 })
  }), env)).json();
  const totals = () => Object.values(env.DB.raw.prepare("SELECT cycle_rx_bytes, cycle_tx_bytes FROM servers").get());
  assert.deepEqual(totals(), [0, 2_500_000_000]);
  const res = await ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ sample: { ts: Math.floor(Date.now() / 1000), nic: "eth0", rx_total_bytes: 12, tx_total_bytes: 24 } })
  }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(totals(), [0, 2_500_000_000]);
});

test("v1.5.2 notes save preserves a concurrent heartbeat's billing state", async (t) => {
  const db = createTestD1();
  t.after(() => db.raw.close());
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "none" };
  const { id } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "busy" })
  }), env)).json();
  env.DB = { ...db, prepare(sql) {
    if (sql.startsWith("UPDATE servers SET\n")) {
      db.raw.prepare("UPDATE servers SET cycle_rx_bytes = 200, cycle_tx_bytes = 100, traffic_alert_level = 95 WHERE id = ?").run(id);
    }
    return db.prepare(sql);
  } };
  const res = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ notes: "updated" })
  }), env);
  assert.equal(res.status, 200);
  assert.deepEqual({ ...db.raw.prepare("SELECT notes, cycle_rx_bytes, cycle_tx_bytes, traffic_alert_level FROM servers").get() },
    { notes: "updated", cycle_rx_bytes: 200, cycle_tx_bytes: 100, traffic_alert_level: 95 });
});

test("v1.5.2 cycle change preserves totals when history retention is too short", async (t) => {
  const env = { DB: createTestD1(), ALERT_EMAIL_PROVIDER: "none" };
  t.after(() => env.DB.raw.close());
  const { id } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "annual" })
  }), env)).json();
  const now = Math.floor(Date.now() / 1000);
  const anchor = new Date((now - 250 * 86400) * 1000).toISOString().slice(0, 10);
  env.DB.raw.prepare("UPDATE servers SET created_at = ?, last_seen_at = ?, cycle_rx_bytes = 200 WHERE id = ?").run(now - 300 * 86400, now, id);
  env.DB.raw.prepare("INSERT INTO metrics_raw VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 50, 0)").run(id, now);
  const res = await (await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ billing_cycle_type: "rolling_days", billing_cycle_days: 365, billing_anchor_date: anchor })
  }), env)).json();
  assert.equal(res.recalibration_required, true);
  assert.equal(env.DB.raw.prepare("SELECT cycle_rx_bytes FROM servers WHERE id = ?").get(id).cycle_rx_bytes, 200);
});

test("v1.5.2 invalid NIC reports preserve the last good counters", async (t) => {
  const env = { DB: createTestD1(), ALERT_EMAIL_PROVIDER: "none" };
  t.after(() => env.DB.raw.close());
  const { token } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "nic" })
  }), env)).json();
  const now = Math.floor(Date.now() / 1000);
  const report = async (ts, sample) => {
    const response = await ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
      method: "POST", headers: { Authorization: "Bearer " + token },
      body: JSON.stringify({ sample: { ts, boot_id: "boot", uptime_sec: 100 + ts - now, ...sample } })
    }), env);
    assert.equal(response.status, 200);
  };
  const row = () => env.DB.raw.prepare("SELECT * FROM servers").get();
  await report(now - 60, { nic: "eth0", rx_total_bytes: 100, tx_total_bytes: 200 });
  await report(now - 30, { nic: "", nic_counters_valid: false, rx_total_bytes: 0, tx_total_bytes: 0, cpu_pct: 35 });
  assert.equal(row().last_raw_rx_bytes, 100);
  assert.equal(row().detected_nic, "eth0");
  assert.equal(row().cpu_pct, 35);
  await report(now, { nic: "eth0", nic_counters_valid: true, rx_total_bytes: 160, tx_total_bytes: 320 });
  assert.equal(row().cycle_rx_bytes, 60);
  assert.equal(row().rx_rate_bps, 1);
});

test("v1.5.2 legacy reports keep valid zero resets but a delayed replay cannot reset the baseline again", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, env, token, row } = await acknowledgedNode(t);
  const send = async (ts, rx) => (await ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ sample: { ts, nic: "eth0", rx_total_bytes: rx, tx_total_bytes: 0 } })
  }), env)).json();
  await send(now - 240, 500);
  await send(now - 180, 0);
  await send(now - 60, 10);
  assert.equal(row().cycle_rx_bytes, 10);
  assert.equal((await send(now - 60, 12)).accepted, 0);
  assert.equal((await send(now - 180, 0)).accepted, 0);
  await send(now, 20);
  assert.equal(row().cycle_rx_bytes, 20);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw").get().n, 20);
});

test("v1.5.2 distinct same-second reports merge traffic and replay is idempotent", async (t) => {
  const env = { DB: createTestD1(), ALERT_EMAIL_PROVIDER: "none" };
  t.after(() => env.DB.raw.close());
  const { token } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "same-second" })
  }), env)).json();
  const now = Math.floor(Date.now() / 1000);
  const pt = (ts, boot_id, uptime_sec, rx_total_bytes) => ({ ts, boot_id, uptime_sec, rx_total_bytes, tx_total_bytes: rx_total_bytes, nic: "eth0" });
  const send = async (...samples) => (await ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ samples })
  }), env)).json();
  await send(pt(now - 1, "a", 100, 100));
  const first = pt(now, "a", 101, 120);
  const second = pt(now, "a", 102, 150);
  await send(first);
  await send(second, second);
  assert.equal(env.DB.raw.prepare("SELECT rx_delta_bytes FROM metrics_raw WHERE ts = ?").get(now).rx_delta_bytes, 50);
  const reboot = pt(now, "b", 1, 10);
  await send(reboot);
  assert.equal((await send({ ...second, ts: now + 1 })).accepted, 0);
  assert.equal(env.DB.raw.prepare("SELECT rx_delta_bytes FROM metrics_raw WHERE ts = ?").get(now).rx_delta_bytes, 60);
  assert.equal(env.DB.raw.prepare("SELECT cycle_rx_bytes FROM servers").get().cycle_rx_bytes, 60);
});

test("v1.5.2 acknowledged reports reject oversize batches and confirm exact replays", async (t) => {
  const env = { DB: createTestD1(), ALERT_EMAIL_PROVIDER: "none" };
  t.after(() => env.DB.raw.close());
  const { token } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "ack" })
  }), env)).json();
  const now = Math.floor(Date.now() / 1000);
  const sample = { ts: now, boot_id: "ack-boot", uptime_sec: 100, nic: "eth0", rx_total_bytes: 100, tx_total_bytes: 100 };
  const send = (samples) => ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ samples, request_ack: true, sent_at: now })
  }), env);
  assert.equal((await send(Array(181).fill(sample))).status, 413);
  assert.equal((await send([sample, { ...sample, ts: 0 }])).status, 400);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 0);
  const first = await (await send([sample])).json();
  assert.equal(first.accepted, 1);
  assert.equal(first.acknowledged, 1);
  const replay = await (await send([sample])).json();
  assert.equal(replay.accepted, 0);
  assert.equal(replay.acknowledged, 1);
});

async function acknowledgedNode(t, config = {}) {
  const db = createTestD1();
  t.after(() => db.raw.close());
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "none" };
  const { token, id } = await (await api.handleCreateServer(new Request("https://pulse.example.com", {
    method: "POST", body: JSON.stringify({ name: "queue", ...config })
  }), env)).json();
  const send = (...samples) => ingest.handleAgentReport(new Request("https://pulse.example.com/api/v1/report", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ samples, request_ack: true, sent_at: Math.floor(Date.now() / 1000) })
  }), env);
  const point = (ts, uptime) => ({ ts, boot_id: "test", uptime_sec: uptime, nic: "eth0",
    nic_counters_valid: true, rx_total_bytes: uptime, tx_total_bytes: 0 });
  return { db, env, id, token, send, point, row: () => db.raw.prepare("SELECT * FROM servers").get() };
}

test("v1.5.2 an unreadable NIC at reboot cannot carry the old uptime into the new boot", async (t) => {
  const { db, send, point, row } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  await send(point(now - 120, 50_000));
  db.raw.exec("UPDATE servers SET nic_sample_ts = NULL, nic_boot_id = '', nic_uptime_sec = 0, report_boot_cursors_json = '{'");
  const invalid = { ...point(now - 60, 0), boot_id: "second", nic_counters_valid: false };
  assert.equal((await (await send(invalid)).json()).accepted, 1);
  assert.equal(row().nic_uptime_sec, 50_000);
  assert.equal(row().uptime_sec, 0);
  const valid = { ...point(now, 60), boot_id: "second" };
  assert.equal((await (await send(valid)).json()).accepted, 1);
  assert.equal(row().cycle_rx_bytes, 60);
  assert.equal((await (await send(valid)).json()).accepted, 0);
});

test("v1.5.2 restoring a different billing cycle preserves usage through overview, Cron and the next heartbeat", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, env, send, point, row } = await acknowledgedNode(t, { billing_reset_day: 10 });
  const backup = await (await api.handleBackupExport(env)).json();
  backup.servers[0].billing_reset_day = 1;
  const used = 7 * 1024 ** 3;
  await send(point(now - 120, 100), { ...point(now - 60, 160), rx_total_bytes: 100 + used });
  const saved = row();
  const restored = await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify(backup)
  }), env);
  assert.equal(restored.status, 200);
  assert.equal((await (await api.handleOverview(env)).json()).servers[0].cycle_rx_bytes, used);
  await cron.runScheduledTasks(env, Date.now());
  assert.equal(row().cycle_rx_bytes, used);
  assert.equal(row().token_hash, saved.token_hash);
  assert.equal(row().report_revision, saved.report_revision);
  await send({ ...point(now, 220), rx_total_bytes: 160 + used });
  assert.equal(row().cycle_rx_bytes, used + 60);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw").get().n, used + 60);
});

test("v1.5.2 backup uses the original creation date for rolling cycles and rejects duplicate IDs atomically", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, env, row } = await acknowledgedNode(t, { manual_used_gb: 7 });
  db.raw.prepare("UPDATE servers SET created_at = ?").run(now - 220 * 86400);
  const backup = await (await api.handleBackupExport(env)).json();
  const restore = () => api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify(backup)
  }), env);
  const node = backup.servers[0];
  Object.assign(node, { billing_cycle_type: "rolling_days", billing_cycle_days: 365, billing_anchor_date: "" });
  assert.equal((await (await restore()).json()).recalibration_required, true);
  await cron.runScheduledTasks(env, Date.now());
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 7 * 1024 ** 3);
  node.name = "unexpected";
  backup.servers.push({ ...node, name: "duplicate" });
  assert.equal((await restore()).status, 400);
  assert.equal(row().name, "queue");
});

test("v1.5.2 a concurrent billing edit cannot leave a restored rule paired with a stale cycle key", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { env, id, db, row } = await acknowledgedNode(t);
  const backup = await (await api.handleBackupExport(env)).json();
  backup.servers.unshift({ ...backup.servers[0], id: "extra" });
  const batch = db.batch;
  db.batch = async (statements) => {
    db.batch = batch;
    const edit = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
      method: "PUT", body: JSON.stringify({ billing_reset_day: 15, manual_used_gb: 3 })
    }), env);
    assert.equal(edit.status, 200);
    return batch(statements);
  };
  const result = await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify(backup)
  }), env);
  assert.equal(result.status, 409);
  await cron.runScheduledTasks(env, Date.now());
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM servers").get().n, 1);
  assert.equal(row().billing_reset_day, 15);
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 3 * 1024 ** 3);
});

test("v1.5.2 malformed backup entries never alias a live ID or leave a partial restore", async (t) => {
  const { db, env, id, row } = await acknowledgedNode(t);
  const entry = { id, name: "changed" };
  for (const bad of [null, { id: "missing-name" }, { name: "Queue", notes: "unrelated" }, { ...entry, id: id + "!" },
    { ...entry, id: "a".repeat(65) }, { ...entry, monthly_quota_gb: "unknown" }]) {
    const response = await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
      method: "POST", body: JSON.stringify({
        format: "quietpulse-backup-v1", servers: [{ id: "extra", name: "extra" }, bad]
      })
    }), env);
    assert.equal(response.status, 400);
    assert.equal(row().name, "queue");
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM servers").get().n, 1);
  }
});

test("v1.5.2 an oversized backup cannot silently restore just its first 200 nodes", async (t) => {
  const { env, db, id, row } = await acknowledgedNode(t);
  const servers = Array.from({ length: 201 }, (_, i) => ({ id: i ? "node-" + i : id, name: "changed" }));
  const response = await api.handleBackupImport(new Request("https://pulse.example.com/api/v1/backup/import", {
    method: "POST", body: JSON.stringify({ format: "quietpulse-backup-v1", servers })
  }), env);
  assert.equal(response.status, 413);
  assert.equal(row().name, "queue");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM servers").get().n, 1);
});

test("v1.5.2 keeping the same cycle start preserves calibrated bytes after heartbeats", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { env, id, send, point, row } = await acknowledgedNode(t, {
    manual_used_gb: 2, billing_cycle_type: "rolling_days", billing_cycle_days: 30, billing_anchor_date: "2026-12-01"
  });
  await send(point(now - 60, 100), point(now, 160));
  const before = row();
  const response = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ billing_cycle_days: 31 })
  }), env);
  assert.equal(response.status, 200);
  assert.equal(row().current_cycle_key, before.current_cycle_key);
  assert.equal(row().cycle_rx_bytes, before.cycle_rx_bytes);
  assert.equal(row().cycle_tx_bytes, before.cycle_tx_bytes);
});

test("v1.5.2 a partial archived hour across the billing boundary requires recalibration", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { env, db, id, send, point, row } = await acknowledgedNode(t);
  await send(point(now - 60, 100), point(now, 160));
  // Midnight in UTC+05:30 cuts the archived 18:00 UTC hour in half. Raw samples have expired.
  const hour = Date.parse("2026-11-30T18:00:00Z") / 1000;
  db.raw.prepare("INSERT INTO metrics_hourly VALUES (?, ?, 60, 0, 0, 0, 0, 0, 0, 0, 300, 0)").run(id, hour);
  const response = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ billing_tz_offset_min: 330 })
  }), env);
  assert.equal(response.status, 200);
  assert.equal(row().cycle_rx_bytes, 60);
  assert.equal((await response.json()).recalibration_required, true);
});

function beforeNextServerUpdate(db, action) {
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith("UPDATE servers SET\n")) {
      db.prepare = prepare;
      const bind = statement.bind;
      statement.bind = (...args) => {
        const bound = bind(...args);
        const run = bound.run;
        bound.run = async () => {
          await action();
          return run();
        };
        return bound;
      };
    }
    return statement;
  };
}

test("v1.5.2 a cycle edit must detect the first report even without previous history", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, id, env, send, point, row } = await acknowledgedNode(t);
  beforeNextServerUpdate(db, async () => {
    assert.equal((await send(point(now - 60, 100), point(now, 160))).status, 200);
  });
  const response = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ billing_reset_day: 15 })
  }), env);
  assert.equal(response.status, 409);
  assert.equal(row().billing_reset_day, 1);
  assert.equal(row().cycle_rx_bytes, 60);
});

test("v1.5.2 a stale notes edit cannot undo a simultaneous billing rule change", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, env, id, row } = await acknowledgedNode(t);
  const save = (body) => api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify(body)
  }), env);
  beforeNextServerUpdate(db, async () => {
    assert.equal((await save({ billing_reset_day: 15, manual_used_gb: 2 })).status, 200);
  });
  const response = await save({ notes: "notes" });
  assert.equal(response.status, 409);
  await cron.runScheduledTasks(env, Date.now());
  assert.equal(row().billing_reset_day, 15);
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 2 * 1024 ** 3);
});

test("v1.5.2 a cycle recomputation cannot overwrite a newer report", async (t) => {
  const now = Date.parse("2026-12-18T05:30:00Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, id, env, send, point, row } = await acknowledgedNode(t);
  await send(point(now - 120, 100), point(now - 60, 160));
  const save = () => api.handleUpdateServer(id, new Request("https://pulse.example.com", {
    method: "PUT", body: JSON.stringify({ billing_reset_day: 15 })
  }), env);
  beforeNextServerUpdate(db, async () => {
    assert.equal((await send(point(now, 220))).status, 200);
  });
  assert.equal((await save()).status, 409);
  assert.equal(row().cycle_rx_bytes, 120);
  assert.equal((await save()).status, 200);
  assert.equal(row().cycle_rx_bytes, 120);
});

test("v1.5.2 a stale Cron rollover cannot clear calibration under a new rule with the same key", async (t) => {
  let now = Date.parse("2026-12-17T23:59:30Z") / 1000;
  t.mock.method(Date, "now", () => now * 1000);
  const { db, env, id, row } = await acknowledgedNode(t, { billing_reset_day: 18, billing_tz_offset_min: 0 });
  const previousKey = row().current_cycle_key;
  now += 60;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith("SELECT * FROM servers ORDER BY")) {
      db.prepare = prepare;
      const all = statement.all;
      statement.all = async () => {
        const result = await all();
        const response = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
          method: "PUT", body: JSON.stringify({ billing_cycle_type: "rolling_days", billing_cycle_days: 60,
            billing_anchor_date: previousKey, manual_used_gb: 3 })
        }), env);
        assert.equal(response.status, 200);
        assert.equal(row().current_cycle_key, previousKey);
        return result;
      };
    }
    return statement;
  };
  await cron.runScheduledTasks(env, Date.now());
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 3 * 1024 ** 3);
  assert.equal(row().current_cycle_key, previousKey);
});

test("v1.5.2 lost acknowledgement retries a batch containing a missing boot identity", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const first = { ...point(now - 120, 100), boot_id: "", uptime_sec: 0 };
  const second = point(now - 60, 160);
  assert.equal((await send(first, second)).status, 200);
  const retried = await send(first, second, point(now, 220));
  assert.equal(retried.status, 200);
  const result = await retried.json();
  assert.equal(result.acknowledged, 3);
  assert.equal(result.accepted, 1);
  assert.equal(row().cycle_rx_bytes, 120);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 3);
});

test("v1.5.2 an unidentifiable backwards point inside a batch cannot rebase counters", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const response = await send(point(now, 160), { ...point(now - 60, 100), boot_id: "", uptime_sec: 0 });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).acknowledged, undefined);
  assert.equal(row().last_seen_at, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 0);
});

test("v1.5.2 a missing uptime below a boot cursor is not an acknowledged retry", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const first = point(now - 120, 100);
  const third = point(now - 60, 160);
  await send(first, third);
  const result = await send(first, point(now - 90, 130), third, point(now, 220));
  assert.equal(result.status, 409);
  assert.equal((await result.json()).acknowledged, undefined);
  assert.equal(row().uptime_sec, 160);
  assert.equal(row().cycle_rx_bytes, 60);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 2);
});

test("v1.5.2 a full acknowledged batch retains every boot cursor through retry", async (t) => {
  const { send, point, row } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const points = Array.from({ length: 180 }, (_, i) => ({ ...point(now - 180 + i, 10), boot_id: "boot-" + i }));
  assert.equal((await (await send(...points)).json()).accepted, 180);
  const before = row().cycle_rx_bytes;
  const replay = await (await send(...points)).json();
  assert.equal(replay.acknowledged, 180);
  assert.equal(replay.accepted, 0);
  assert.equal(row().cycle_rx_bytes, before);
});

test("v1.5.2 offline rollback with rising uptime is committed before acknowledgement", async (t) => {
  const { send, point, row } = await acknowledgedNode(t);
  const ts = Math.floor(Date.now() / 1000) - 1000;
  const first = point(ts, 100);
  const next = point(ts - 60, 160);
  await send(first);
  const result = await (await send(first, next)).json();
  assert.equal(result.accepted, 1);
  assert.equal(result.acknowledged, 2);
  assert.equal(row().uptime_sec, 160);
  assert.equal((await (await send(next)).json()).accepted, 0);
  const unknown = await send({ ...next, ts: ts - 120, boot_id: "", uptime_sec: 0 });
  assert.equal(unknown.ok, false);
  assert.equal((await unknown.json()).acknowledged, undefined);
});

test("v1.5.2 backfill confirms only committed points or known retries across reboots", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const previous = point(now - 1000, 100);
  const reboot = { ...point(now - 1060, 1), boot_id: "new" };
  await send(previous);
  const result = await (await send(previous, reboot)).json();
  assert.equal(result.accepted, 1);
  assert.equal(result.acknowledged, 2);
  assert.equal(row().boot_id, "new");
  const replay = await (await send({ ...previous, ts: now }, reboot)).json();
  assert.equal(replay.accepted, 0);
  assert.equal(replay.acknowledged, 2);
  const next = { ...point(now, 61), boot_id: "new" };
  for (const unknown of [point(now - 999, 101), { ...point(now - 1800, 0), boot_id: "" }]) {
    const response = await send(unknown, next);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).acknowledged, undefined);
    assert.equal(row().uptime_sec, 1);
  }
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 2);
});

test("v1.5.2 non-adjacent same-second samples keep the latest snapshot and sum history", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const response = await send(point(now - 10, 100), { ...point(now, 110), cpu_pct: 12 },
    { ...point(now - 10, 120), cpu_pct: 44 });
  assert.equal((await response.json()).acknowledged, 3);
  assert.equal(row().cpu_pct, 44);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw").get().n, 20);
});

test("v1.5.2 unsorted samples within a boot are processed by uptime without reordering boots", async (t) => {
  const { send, point, row, db } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  const first = point(now - 30, 100);
  const second = point(now - 30, 110);
  const reboot = { ...point(now - 60, 2), boot_id: "second" };
  const batch = [second, first, second, reboot];
  const result = await (await send(...batch)).json();
  assert.equal(result.accepted, 3);
  assert.equal(result.acknowledged, batch.length);
  assert.equal(row().boot_id, "second");
  assert.equal((await (await send(...batch)).json()).accepted, 0);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw").get().n, 12);
});

test("v1.5.2 split backfill never resets calibrated live usage to a previous cycle", async (t) => {
  const { send, point, row } = await acknowledgedNode(t, {
    manual_used_gb: 2.5, traffic_unit_base: 1000, billing_cycle_type: "rolling_days", billing_cycle_days: 1
  });
  const now = Math.floor(Date.now() / 1000);
  const key = row().current_cycle_key;
  const prior = point(billing.computeCycleStartEpochSec(key, 480) - 60, 100);
  await send(prior);
  assert.equal(row().current_cycle_key, key);
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 2_500_000_000);
  await send(prior, point(now, 160));
  assert.equal(row().cycle_rx_bytes + row().cycle_tx_bytes, 2_500_000_060);
});

test("v1.5.2 the Worker clock governs rollover while backfilled deltas stay in history", async (t) => {
  const midnight = Date.parse("2026-12-19T00:00:00Z") / 1000;
  let now = midnight - 30;
  t.mock.method(Date, "now", () => now * 1000);
  const { send, point, row, db } = await acknowledgedNode(t, {
    billing_tz_offset_min: 0, billing_reset_day: 19, billing_mode: "tx_only", manual_used_gb: 1
  });
  await send(point(now - 60, 100), point(now + 120, 160));
  assert.equal(row().current_cycle_key, "2026-11-19");
  assert.equal(row().cycle_tx_bytes, 1024 ** 3);
  assert.equal(row().cycle_rx_bytes, 60);
  now = midnight + 120;
  await send(point(midnight - 1, 220), point(midnight, 280));
  assert.equal(row().current_cycle_key, "2026-12-19");
  assert.equal(row().cycle_rx_bytes, 60);
  assert.equal(row().cycle_tx_bytes, 0);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw WHERE ts < ?").get(midnight).n, 120);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw WHERE ts >= ?").get(midnight).n, 60);
});

test("v1.5.2 a report read before calibration cannot overwrite it or acknowledge its deltas", async (t) => {
  const { db, env, id, send, point, row } = await acknowledgedNode(t, { billing_mode: "tx_only" });
  const now = Math.floor(Date.now() / 1000);
  await send(point(now - 60, 100));
  const batch = db.batch;
  db.batch = async (statements) => {
    db.batch = batch;
    const response = await api.handleUpdateServer(id, new Request("https://pulse.example.com", {
      method: "PUT", body: JSON.stringify({ manual_used_gb: 2 })
    }), env);
    assert.equal(response.status, 200);
    return batch(statements);
  };
  const next = { ...point(now, 160), tx_total_bytes: 50 };
  const failed = await send(next);
  assert.equal(failed.status, 409);
  assert.equal((await failed.json()).acknowledged, undefined);
  assert.equal(row().cycle_tx_bytes, 2 * 1024 ** 3);
  assert.equal((await (await send(next)).json()).acknowledged, 1);
  assert.equal(row().cycle_tx_bytes, 2 * 1024 ** 3 + 50);
  assert.equal(db.raw.prepare("SELECT SUM(tx_delta_bytes) AS n FROM metrics_raw").get().n, 50);
});

test("v1.5.2 deletion during report leaves no orphan history or acknowledgement", async (t) => {
  const { db, send, point, id } = await acknowledgedNode(t);
  const batch = db.batch;
  db.batch = (statements) => {
    db.raw.prepare("DELETE FROM servers WHERE id = ?").run(id);
    return batch(statements);
  };
  const response = await send(point(Math.floor(Date.now() / 1000) - 3600, 100));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).acknowledged, undefined);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_raw").get().n, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM metrics_hourly").get().n, 0);
});

test("v1.5.2 concurrent retry rolls back raw and hourly increments", async (t) => {
  const { db, send, point, row } = await acknowledgedNode(t);
  const now = Math.floor(Date.now() / 1000);
  await send(point(now - 3700, 100));
  const next = point(now - 3640, 160);
  const batch = db.batch;
  db.batch = async (statements) => {
    db.batch = batch;
    assert.equal((await send(next)).status, 200);
    return batch(statements);
  };
  assert.equal((await send(next)).status, 409);
  assert.equal((await (await send(next)).json()).accepted, 0);
  assert.equal(row().report_revision, 2);
  assert.equal(db.raw.prepare("SELECT SUM(rx_delta_bytes) AS n FROM metrics_raw").get().n, 60);
  assert.equal(db.raw.prepare("SELECT SUM(rx_bytes) AS n FROM metrics_hourly").get().n, 60);
});

test("computeBillingCycleKey handles Asia/Shanghai reset day and month clamping", () => {
  const dec19 = Math.floor(Date.UTC(2026, 11, 18, 18, 0, 0) / 1000);
  assert.equal(billing.computeBillingCycleKey(dec19, 18), "2026-12-18");
  assert.equal(billing.computeBillingCycleKey(dec19, 25), "2026-11-25");

  const mar10 = Math.floor(Date.UTC(2026, 2, 10, 4, 0, 0) / 1000);
  assert.equal(billing.computeBillingCycleKey(mar10, 31), "2026-02-28");
});

test("computeMonotonicDelta handles baseline, reboots, NIC switches, and single-direction resets", () => {
  // 1. Initial baseline
  const init = billing.computeMonotonicDelta("", 0, 0, 0, "boot-a", 50_000_000, 30_000_000, "", "eth0");
  assert.equal(init.firstBaseline, true);
  assert.equal(init.nicChanged, false);
  assert.equal(init.rxDelta, 0);
  assert.equal(init.txDelta, 0);

  // 2. Normal monotonic tick
  const normal = billing.computeMonotonicDelta(
    "boot-a",
    50_000_000,
    30_000_000,
    1700000000,
    "boot-a",
    55_000_000,
    32_000_000,
    "eth0",
    "eth0"
  );
  assert.equal(normal.rebooted, false);
  assert.equal(normal.nicChanged, false);
  assert.equal(normal.rxDelta, 5_000_000);
  assert.equal(normal.txDelta, 2_000_000);

  // 3. NIC switch (e.g. removing safeline-ce bridge: "eth0,safeline-ce" -> "eth0") MUST re-baseline cleanly
  const nicSwitch = billing.computeMonotonicDelta(
    "boot-a",
    500_000_000_000,
    400_000_000_000,
    1700000060,
    "boot-a",
    200_000_000_000,
    180_000_000_000,
    "eth0,safeline-ce",
    "eth0"
  );
  assert.equal(nicSwitch.nicChanged, true);
  assert.equal(nicSwitch.firstBaseline, true);
  assert.equal(nicSwitch.rebooted, false);
  assert.equal(nicSwitch.rxDelta, 0);
  assert.equal(nicSwitch.txDelta, 0);

  // 4. Reboot detected via boot_id change EVEN IF new counter >= old counter
  const reboot = billing.computeMonotonicDelta(
    "boot-a",
    55_000_000,
    32_000_000,
    1700000060,
    "boot-b",
    60_000_000,
    40_000_000,
    "eth0",
    "eth0"
  );
  assert.equal(reboot.rebooted, true);
  assert.equal(reboot.rxDelta, 60_000_000);
  assert.equal(reboot.txDelta, 40_000_000);

  // 5. Single-direction reset without boot_id change does not re-add the non-wrapped direction's full counter
  const partialWrap = billing.computeMonotonicDelta(
    "boot-a",
    100_000,
    900_000_000,
    1700000120,
    "boot-a",
    5_000,
    900_002_000,
    "eth0",
    "eth0"
  );
  assert.equal(partialWrap.rebooted, true);
  assert.equal(partialWrap.rxDelta, 5_000);
  assert.equal(partialWrap.txDelta, 2_000);
});

test("computeBillableBytes supports bidirectional, tx_only, and max_dir", () => {
  assert.equal(billing.computeBillableBytes(100, 250, "bidirectional"), 350);
  assert.equal(billing.computeBillableBytes(100, 250, "tx_only"), 250);
  assert.equal(billing.computeBillableBytes(100, 250, "max_dir"), 250);
});

test("HMAC session cookie authenticates and rejects tampering", async () => {
  const env = { ADMIN_PASSWORD: "super-secret-password", SESSION_TTL_HOURS: "24" };
  assert.equal(await auth.verifyAdminPassword(env, "super-secret-password"), true);
  assert.equal(await auth.verifyAdminPassword(env, "wrong-password"), false);

  const { cookie } = await auth.createSessionCookie(env, true);
  const cookiePair = cookie.split(";")[0];

  const validReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: cookiePair },
  });
  assert.equal(await auth.isAdminAuthenticated(validReq, env), true);

  const tamperedReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: `${cookiePair.slice(0, -2)}ff` },
  });
  assert.equal(await auth.isAdminAuthenticated(tamperedReq, env), false);
});

test("Production auth fails closed when ADMIN_PASSWORD is not configured", async () => {
  const emptyEnv = {};
  assert.equal(await auth.verifyAdminPassword(emptyEnv, "quietpulse-dev-admin", false), false);
  assert.equal(await auth.verifyAdminPassword(emptyEnv, "quietpulse-dev-admin", true), true);
  assert.equal(auth.isLocalRequest(new Request("https://pulse.example.com/")), false);
  assert.equal(auth.isLocalRequest(new Request("http://127.0.0.1:8788/")), true);
});

test("classifyCfLocation auto-detects domestic vs overseas and recommended offline thresholds", () => {
  const cn = enroll.classifyCfLocation({ country: "CN", city: "Shanghai" });
  assert.equal(cn.regionCode, "CN");
  assert.equal(cn.regionLabel, "上海");
  assert.equal(cn.isDomestic, true);
  assert.equal(cn.offlineThresholdSec, 720);

  const jp = enroll.classifyCfLocation({ country: "JP", city: "Tokyo" });
  assert.equal(jp.regionCode, "JP");
  assert.equal(jp.regionLabel, "东京");
  assert.equal(jp.isDomestic, false);
  assert.equal(jp.offlineThresholdSec, 180);

  const manualOverride = enroll.classifyCfLocation(
    { country: "JP", city: "Tokyo" },
    { isDomestic: true, regionLabel: "自定义国内中转" }
  );
  assert.equal(manualOverride.isDomestic, true);
  assert.equal(manualOverride.offlineThresholdSec, 720);
});

test("handleUpdateServer syncs current_cycle_key on reset_day/manual calibration and supports max_dir downward calibration", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  // Create server with default reset day = 1
  const createResp = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({
        name: "Tencent-BJ",
        region_code: "CN",
        is_domestic: true,
        billing_mode: "max_dir",
        billing_reset_day: 1,
        monthly_quota_gb: 500,
      }),
    }),
    env
  );
  const created = await createResp.json();
  assert.equal(created.ok, true);

  // Simulate pre-existing high RX (100 GB)
  const gb = 1024 ** 3;
  await db.prepare("UPDATE servers SET cycle_rx_bytes = ?, cycle_tx_bytes = ? WHERE id = ?")
    .bind(100 * gb, 10 * gb, created.id)
    .run();

  // Update reset_day -> 11 AND calibrate downward to 25.5 GB in the same save
  const updResp = await api.handleUpdateServer(
    created.id,
    new Request(`https://pulse.example.com/api/v1/servers/${created.id}`, {
      method: "PUT",
      body: JSON.stringify({
        billing_reset_day: 11,
        manual_used_gb: 25.5,
      }),
    }),
    env
  );
  assert.equal(updResp.status, 200);

  // Immediately run Cron — calibrated traffic MUST NOT be wiped to 0!
  await cron.runScheduledTasks(env, Date.now());

  const row = await db.prepare("SELECT * FROM servers WHERE id = ?").bind(created.id).first();
  const expectedKey = billing.computeBillingCycleKey(Math.floor(Date.now() / 1000), 11);
  assert.equal(row.current_cycle_key, expectedKey);
  assert.equal(row.cycle_rx_bytes, 0); // Cleared so max_dir downward calibration actually takes effect
  assert.equal(row.cycle_tx_bytes, Math.floor(25.5 * gb));
});

test("handleAgentReport + Cron resist VPS clock skew, re-baseline on NIC switch, and prevent phantom recovery emails", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console", ALERT_COOLDOWN_MINUTES: "30" };

  const createResp = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({
        name: "Skewed-Node",
        region_code: "JP",
        is_domestic: false,
        offline_threshold_sec: 180,
      }),
    }),
    env
  );
  const created = await createResp.json();
  const nowSec = Math.floor(Date.now() / 1000);
  const skewedTs = nowSec - 600; // Agent clock is 10 minutes BEHIND real UTC!

  // 1. First heartbeat with skewed clock & "eth0,safeline-ce"
  const rep1 = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${created.token}` },
      body: JSON.stringify({
        os_info: "Ubuntu 24.04",
        samples: [
          {
            ts: skewedTs,
            boot_id: "boot-1",
            uptime_sec: 999999,
            cpu_pct: 5,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 500_000_000_000,
            tx_total_bytes: 500_000_000_000,
            nic: "eth0,safeline-ce",
          },
        ],
      }),
    }),
    env
  );
  assert.equal((await rep1.json()).accepted, 1);

  // Replay exact same skewed sample -> must deduplicate via last_sample_ts!
  const dup = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${created.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: skewedTs,
            boot_id: "boot-1",
            uptime_sec: 999999,
            cpu_pct: 5,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 500_000_000_000,
            tx_total_bytes: 500_000_000_000,
            nic: "eth0,safeline-ce",
          },
        ],
      }),
    }),
    env
  );
  assert.equal((await dup.json()).accepted, 0);

  // Run Cron right now: node MUST stay online despite 10-minute-behind host clock!
  const cronRes1 = await cron.runScheduledTasks(env, nowSec * 1000);
  assert.deepEqual(cronRes1.offlineTriggered, []);

  // 2. Agent upgrades and switches NIC from "eth0,safeline-ce" to "eth0" (lower cumulative bytes)
  const rep2 = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${created.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: skewedTs + 60,
            boot_id: "boot-1",
            uptime_sec: 1000059,
            cpu_pct: 6,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 200_000_000_000,
            tx_total_bytes: 180_000_000_000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal((await rep2.json()).accepted, 1);

  const afterNic = await db.prepare("SELECT * FROM servers WHERE id = ?").bind(created.id).first();
  assert.equal(afterNic.detected_nic, "eth0");
  assert.equal(afterNic.cycle_rx_bytes, 0);
  assert.equal(afterNic.cycle_tx_bytes, 0);

  // 3. Offline during cooldown -> offline_notified stays 0 -> recovery MUST NOT send email
  await db
    .prepare("UPDATE servers SET last_seen_at = ?, last_alert_at = ? WHERE id = ?")
    .bind(nowSec - 300, nowSec - 60, created.id)
    .run();
  const cronOff = await cron.runScheduledTasks(env, nowSec * 1000);
  assert.deepEqual(cronOff.offlineTriggered, [created.id]);

  const offRow = await db.prepare("SELECT status, offline_notified FROM servers WHERE id = ?").bind(created.id).first();
  assert.equal(offRow.status, "offline");
  assert.equal(offRow.offline_notified, 0);

  // Now recover: recovery event must have notified = 0 (no phantom recovery email)
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${created.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: skewedTs + 120,
            boot_id: "boot-1",
            uptime_sec: 1000119,
            cpu_pct: 6,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 200_001_000_000,
            tx_total_bytes: 180_001_000_000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );

  const recEv = await db
    .prepare("SELECT notified FROM events WHERE server_id = ? AND category = 'recovery' ORDER BY id DESC LIMIT 1")
    .bind(created.id)
    .first();
  assert.equal(recEv.notified, 0);
});

test("Single-use auto-enroll burns atomically on first use and applies server-stored preset_name", async () => {
  const db = createTestD1();
  const env = { DB: db };

  const tokResp = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", {
      method: "POST",
      body: JSON.stringify({ ttl_minutes: 30, preset_name: "Oracle-$Safe-Node" }),
    }),
    env
  );
  const tokData = await tokResp.json();
  assert.equal(tokData.ok, true);

  const enrollReq1 = new Request("https://pulse.example.com/api/v1/enroll", {
    method: "POST",
    headers: { Authorization: `Bearer ${tokData.enroll_key}` },
    body: JSON.stringify({ hostname: "raw-host", arch: "arm64", cpu_cores: 4 }),
  });
  Object.defineProperty(enrollReq1, "cf", { value: { country: "KR", city: "Chuncheon" } });

  const res1 = await enroll.handleAgentEnroll(enrollReq1, env);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.name, "Oracle-$Safe-Node");
  assert.equal(body1.region_code, "KR");
  assert.equal(body1.offline_threshold_sec, 180);

  // Replaying same single-use key MUST fail with 403
  const enrollReq2 = new Request("https://pulse.example.com/api/v1/enroll", {
    method: "POST",
    headers: { Authorization: `Bearer ${tokData.enroll_key}` },
    body: JSON.stringify({ hostname: "attacker-host" }),
  });
  const res2 = await enroll.handleAgentEnroll(enrollReq2, env);
  assert.equal(res2.status, 403);
});

test("handleAgentReport captures legacy User-Agent version and new host specs (cpu_model, virt_type, load_15)", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  const createResp = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "Specs-Node", region_code: "JP" }),
    }),
    env
  );
  const created = await createResp.json();
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Legacy v1.0 Agent: no cpu_model/agent_version in JSON, only User-Agent header
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.token}`,
        "User-Agent": "QuietPulse-Agent/1.0",
      },
      body: JSON.stringify({
        os_info: "Debian GNU/Linux 12 (bookworm)",
        kernel_info: "6.1.0-32-cloud-amd64",
        arch: "amd64",
        cpu_cores: 2,
        samples: [
          {
            ts: nowSec - 60,
            boot_id: "boot-s1",
            uptime_sec: 1200,
            cpu_pct: 4.2,
            load_1: 0.1,
            load_5: 0.2,
            mem_used_bytes: 512 * 1024 ** 2,
            mem_total_bytes: 2 * 1024 ** 3,
            swap_used_bytes: 0,
            swap_total_bytes: 1024 ** 3,
            disk_used_bytes: 4 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 1000,
            tx_total_bytes: 2000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );

  let ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.servers[0].agent_version, "1.0");
  assert.equal(ov.servers[0].cpu_model, "");
  assert.equal(ov.servers[0].swap_total_bytes, 1024 ** 3);

  // 2. Upgraded v1.2.0 Agent: reports cpu_model, virt_type, agent_version, load_15
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.token}`,
        "User-Agent": "QuietPulse-Agent/1.2.0",
      },
      body: JSON.stringify({
        cpu_model: "Intel Xeon Gold 6240 @ 2.60GHz",
        virt_type: "KVM",
        agent_version: "1.2.0",
        samples: [
          {
            ts: nowSec,
            boot_id: "boot-s1",
            uptime_sec: 1260,
            cpu_pct: 3.1,
            load_1: 0.12,
            load_5: 0.18,
            load_15: 0.15,
            mem_used_bytes: 520 * 1024 ** 2,
            mem_total_bytes: 2 * 1024 ** 3,
            swap_used_bytes: 64 * 1024 ** 2,
            swap_total_bytes: 1024 ** 3,
            disk_used_bytes: 4 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 5000,
            tx_total_bytes: 6000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );

  ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.servers[0].agent_version, "1.2.0");
  assert.equal(ov.servers[0].cpu_model, "Intel Xeon Gold 6240 @ 2.60GHz");
  assert.equal(ov.servers[0].virt_type, "KVM");
  assert.equal(ov.servers[0].load_15, 0.15);
});

test("buildAgentInstallScript enforces fail-closed SHA-256, preserves host env vars, supports --upgrade-only, and tightens systemd sandbox", () => {
  const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
  assert.ok(script.includes("systemctl enable qp-agent.service"));
  assert.ok(script.includes("systemctl restart qp-agent.service"));
  assert.ok(!script.includes("systemctl enable --now qp-agent.service"));
  assert.ok(script.includes("SHA256SUMS.txt"));
  assert.ok(script.includes("\\x7fELF"));
  assert.ok(script.includes("--skip-checksum"));
  assert.ok(script.includes("--upgrade-only"));
  assert.ok(script.includes("openssl dgst -sha256"));
  assert.ok(script.includes("mktemp /usr/local/bin/.qp-agent.XXXXXX"));
  assert.ok(script.includes("umask 0027"));
  assert.ok(script.includes("QP_RESOLVE_IP"));
  assert.ok(script.includes("QP_DISK_PATH"));
  assert.ok(script.includes("CapabilityBoundingSet="));
  assert.ok(script.includes("RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX"));
});

test("P0-1: handleAgentReport recovers from VPS NTP clock rollback and keeps liveness fresh on duplicate heartbeats", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "NTP-Rollback-Node", offline_threshold_sec: 180 }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  // 1. Initial boot with RTC fast by +30 minutes (+1800s)
  const r1 = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec + 1800,
              boot_id: "boot-ntp-1",
              uptime_sec: 15,
              cpu_pct: 5,
              load_1: 0.1,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 10000,
              tx_total_bytes: 20000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(r1.accepted, 1);

  // Simulate 200s elapsed, then NTP steps wall clock back to true UTC (`nowSec`) while uptime increases
  await db.prepare("UPDATE servers SET last_seen_at = ? WHERE id = ?").bind(nowSec - 200, cr.id).run();
  const r2 = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec,
              boot_id: "boot-ntp-1",
              uptime_sec: 215,
              cpu_pct: 8,
              load_1: 0.2,
              mem_used_bytes: 120,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 15000,
              tx_total_bytes: 26000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(r2.accepted, 1);

  const afterRollback = await db.prepare("SELECT * FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(afterRollback.last_sample_ts, nowSec);
  assert.ok(afterRollback.last_seen_at >= nowSec - 2);
  assert.equal(afterRollback.cycle_rx_bytes, 5000);
  assert.equal(afterRollback.cycle_tx_bytes, 6000);

  // Cron MUST keep the node online (no zombie offline)
  const cronRes = await cron.runScheduledTasks(env, nowSec * 1000);
  assert.deepEqual(cronRes.offlineTriggered, []);

  // 2. Stale replay with older uptime_sec is deduplicated (does not double-count traffic)
  await db.prepare("UPDATE servers SET last_seen_at = ? WHERE id = ?").bind(nowSec - 30, cr.id).run();
  const staleRes = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec - 180,
              boot_id: "boot-ntp-1",
              uptime_sec: 35, // older monotonic uptime!
              cpu_pct: 5,
              load_1: 0.1,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 10000,
              tx_total_bytes: 20000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(staleRes.accepted, 0);
  const afterDup = await db.prepare("SELECT last_seen_at, cycle_rx_bytes FROM servers WHERE id = ?").bind(cr.id).first();
  assert.ok(afterDup.last_seen_at >= nowSec - 2); // Liveness refreshed!
  assert.equal(afterDup.cycle_rx_bytes, 5000); // Traffic untouched!
});

test("P0-2 & P1-4: 0004 drops redundant secondary indexes, rollup covers 3h late backfill, retention purge hits PK, and colliding alignedTs sums deltas", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  // Secondary timestamp indexes MUST be dropped by 0004_optimize_d1_indexes.sql
  const secIdxs = db.raw
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('metrics_raw','metrics_hourly')"
    )
    .all();
  assert.deepEqual(secIdxs, []);

  // EXPLAIN QUERY PLAN checks for PK-only rollup & retention purge
  const rollupPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN SELECT server_id, (ts/3600)*3600 FROM metrics_raw WHERE server_id IN ('s1','s2') AND ts >= 100 AND ts < 200 GROUP BY server_id, (ts/3600)*3600"
    )
    .all();
  assert.ok(rollupPlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND ts>? AND ts<?)")));

  const purgePlan = db.raw
    .prepare("EXPLAIN QUERY PLAN DELETE FROM metrics_raw WHERE server_id = 's1' AND ts < 100")
    .all();
  assert.ok(purgePlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND ts<?)")));

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "CN-Backfill", region_code: "CN", is_domestic: true }),
      }),
      env
    )
  ).json();

  // Colliding timestamps in same batch merge rxDelta/txDelta instead of overwriting
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "UPDATE servers SET last_seen_at=?, last_sample_ts=?, last_raw_rx_bytes=1000, last_raw_tx_bytes=1000, boot_id='b1', detected_nic='eth0' WHERE id=?"
    )
    .bind(nowSec - 120, nowSec - 120, cr.id)
    .run();
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec,
            boot_id: "b1",
            uptime_sec: 100,
            cpu_pct: 10,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 4000,
            tx_total_bytes: 3000,
            nic: "eth0",
          },
          {
            ts: nowSec,
            boot_id: "b1",
            uptime_sec: 101,
            cpu_pct: 15,
            load_1: 0.3,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 9000,
            tx_total_bytes: 7000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  const mergedRaw = await db
    .prepare("SELECT rx_delta_bytes, tx_delta_bytes FROM metrics_raw WHERE server_id=? AND ts=?")
    .bind(cr.id, nowSec)
    .first();
  assert.equal(mergedRaw.rx_delta_bytes, 8000);
  assert.equal(mergedRaw.tx_delta_bytes, 6000);

  // 105-minute backfill crossing 3 hour boundaries MUST be rolled up into metrics_hourly
  // AND old rows (>8d raw, >180d hourly) MUST be purged during daily maintenance
  const baseHour = Math.floor(Date.UTC(2026, 11, 19, 12, 0, 0) / 1000); // 20:00 UTC+8 (after 09:00)
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('last_hourly_rollup', ?, ?)")
    .bind(String(baseHour - 3600), baseHour - 3600)
    .run();
  await db
    .prepare(
      "INSERT OR REPLACE INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES (?, ?, 22.0, 0.4, 35.0, 0, 40.0, 500, 600, 123456, 654321)"
    )
    .bind(cr.id, baseHour - 2 * 3600 - 25 * 60) // 09:35 UTC when lastRollupHour is 11:00 and now is 12:01
    .run();
  await db
    .prepare(
      "INSERT OR REPLACE INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES (?, ?, 10, 0.1, 20, 0, 30, 100, 100, 10, 10)"
    )
    .bind(cr.id, baseHour - 10 * 86400) // expired >8d raw
    .run();

  const cronRes = await cron.runScheduledTasks(env, (baseHour + 60) * 1000);
  assert.equal(cronRes.hourlyRolledUp, true);
  assert.equal(cronRes.dailyMaintained, true);

  const hr09 = await db
    .prepare("SELECT rx_bytes, tx_bytes, samples FROM metrics_hourly WHERE server_id=? AND hour_ts=?")
    .bind(cr.id, baseHour - 3 * 3600)
    .first();
  assert.ok(hr09);
  assert.equal(hr09.rx_bytes, 123456);
  assert.equal(hr09.tx_bytes, 654321);

  const expiredRow = await db
    .prepare("SELECT * FROM metrics_raw WHERE server_id=? AND ts=?")
    .bind(cr.id, baseHour - 10 * 86400)
    .first();
  assert.equal(expiredRow, null);
});

test("P0-3: Cron closes offline/recovery email race during external I/O and protects cycle rollover with optimistic lock", async () => {
  const db = createTestD1();
  const sentSubjects = [];
  let heartbeatInjected = false;
  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_test_key",
    ALERT_EMAIL_FROM: "pulse@example.com",
    ALERT_EMAIL_TO: "ops@example.com",
  };

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Race-Node", offline_threshold_sec: 180, billing_reset_day: 1 }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare("UPDATE servers SET status='online', last_seen_at=?, last_sample_ts=?, last_alert_at=0 WHERE id=?")
    .bind(nowSec - 210, nowSec - 210, cr.id)
    .run();

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    sentSubjects.push(body.subject);
    // Inject delayed heartbeat mid-flight during the offline alert HTTP call
    if (!heartbeatInjected) {
      heartbeatInjected = true;
      await ingest.handleAgentReport(
        new Request("https://pulse.example.com/api/v1/report", {
          method: "POST",
          headers: { Authorization: `Bearer ${cr.token}` },
          body: JSON.stringify({
            samples: [
              {
                ts: nowSec,
                boot_id: "b-race",
                uptime_sec: 900,
                cpu_pct: 4,
                load_1: 0.1,
                mem_used_bytes: 100,
                mem_total_bytes: 1000,
                disk_used_bytes: 100,
                disk_total_bytes: 1000,
                rx_total_bytes: 2000,
                tx_total_bytes: 2000,
                nic: "eth0",
              },
            ],
          }),
        }),
        env
      );
    }
    return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
  };

  try {
    await cron.runScheduledTasks(env, nowSec * 1000);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Both [离线告警] AND paired [恢复] MUST be delivered!
  assert.equal(sentSubjects.length, 2);
  assert.ok(sentSubjects[0].includes("[离线告警]"));
  assert.ok(sentSubjects[1].includes("[恢复]"));

  // Verify cycle rollover optimistic lock: if DB already advanced to new cycle, stale update does not wipe bytes
  const expectedKey = billing.computeBillingCycleKey(nowSec, 1);
  await db
    .prepare("UPDATE servers SET current_cycle_key=?, cycle_rx_bytes=999999, cycle_tx_bytes=888888 WHERE id=?")
    .bind(expectedKey, cr.id)
    .run();
  const staleReset = await db
    .prepare(
      "UPDATE servers SET current_cycle_key=?, cycle_rx_bytes=0, cycle_tx_bytes=0 WHERE id=? AND current_cycle_key=?"
    )
    .bind(expectedKey, cr.id, "2020-01-01")
    .run();
  assert.equal(staleReset.meta.changes, 0);
  const kept = await db.prepare("SELECT cycle_rx_bytes FROM servers WHERE id=?").bind(cr.id).first();
  assert.equal(kept.cycle_rx_bytes, 999999);
});

test("P0-4 & P1-6: Worker router blocks unauthed requests with 0 D1 reads, rejects spoofed CF Access header, rate-limits login, enforces Origin CSRF, and sets Cache-Control: no-store", async () => {
  auth.resetLoginRateLimiterForTest();
  const qlog = [];
  const db = createTestD1(qlog);
  const env = { DB: db, ADMIN_PASSWORD: "StrongPassword!2026" };

  // 1. Unauthenticated /api/v1/overview -> 401 with ZERO D1 queries & Cache-Control: no-store
  const unauthResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview"),
    env
  );
  assert.equal(unauthResp.status, 401);
  assert.equal(unauthResp.headers.get("Cache-Control"), "no-store");
  assert.equal(qlog.length, 0);

  // 2. Spoofed Cf-Access-Authenticated-User-Email header MUST NOT bypass auth
  const spoofResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { "Cf-Access-Authenticated-User-Email": "attacker@evil.com" },
    }),
    env
  );
  assert.equal(spoofResp.status, 401);
  assert.equal(qlog.length, 0);

  // 3. In-memory login brute-force rate limit: 5th failure locks IP with 429 + Retry-After (0 D1 reads/writes)
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.7",
          Origin: "https://pulse.example.com",
        },
        body: JSON.stringify({ password: `wrong-${i}` }),
      }),
      env
    );
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
  assert.equal(qlog.length, 0);

  // Different IP can log in cleanly
  const okLogin = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.9",
        Origin: "https://pulse.example.com",
      },
      body: JSON.stringify({ password: "StrongPassword!2026" }),
    }),
    env
  );
  assert.equal(okLogin.status, 200);
  const cookiePair = (okLogin.headers.get("Set-Cookie") || "").split(";")[0];

  // 4. Cross-subdomain CSRF POST MUST be blocked with 403 before touching D1
  qlog.length = 0;
  const crossSubResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookiePair,
        Origin: "https://compromised.example.com",
        "Sec-Fetch-Site": "same-site",
      },
      body: JSON.stringify({ name: "CSRF-Node" }),
    }),
    env
  );
  assert.equal(crossSubResp.status, 403);
  assert.equal(qlog.length, 0);

  // Same-origin POST succeeds and Overview does NOT query `events`
  const validCreate = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
      },
      body: JSON.stringify({ name: "Legit-Node" }),
    }),
    env
  );
  assert.equal(validCreate.status, 200);
  assert.equal(validCreate.headers.get("Cache-Control"), "no-store");

  qlog.length = 0;
  const ovResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Cookie: cookiePair },
    }),
    env
  );
  assert.equal(ovResp.status, 200);
  assert.equal(ovResp.headers.get("Cache-Control"), "no-store");
  assert.equal(qlog.some((q) => q.includes("FROM events")), false);
});

test("P1-3, P1-6, P2-4 & P2-5: API input validation, alert failure error persistence & retry, MIME UTF-8 encoding, and UNION ALL events query", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "cf_email", ALERT_EMAIL_TO: "" };

  // 1. Malformed inputs return clean 400 instead of 500
  const badNum = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "BadNum", monthly_quota_gb: "not-a-number" }),
    }),
    env
  );
  assert.equal(badNum.status, 400);

  const badMode = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "BadMode", billing_mode: "invalid_mode" }),
    }),
    env
  );
  assert.equal(badMode.status, 400);

  const badProvider = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "typo_resend" }),
    }),
    env
  );
  assert.equal(badProvider.status, 400);

  // Unknown provider in dispatchAlert MUST NOT silently succeed as console
  const unknownProvRes = await notify.dispatchAlert(
    { DB: db, ALERT_EMAIL_PROVIDER: "typo_provider" },
    { serverId: "s1", serverName: "s1", severity: "info", subject: "t", summary: "t", details: [], occurredAtSec: 1 },
    true
  );
  assert.equal(unknownProvRes.sent, false);

  // 2. Alert failure keeps traffic_alert_level unadvanced, persists res.error into events.detail, and retries after cooldown
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "AlertRetryNode", monthly_quota_gb: 1 }),
      }),
      env
    )
  ).json();
  const gb = 1024 ** 3;
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "UPDATE servers SET last_seen_at=?, last_sample_ts=?, last_raw_rx_bytes=0, last_raw_tx_bytes=0, boot_id='b1', detected_nic='eth0' WHERE id=?"
    )
    .bind(nowSec - 120, nowSec - 120, cr.id)
    .run();
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec - 60,
            boot_id: "b1",
            uptime_sec: 100,
            cpu_pct: 5,
            load_1: 0.1,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: Math.floor(0.85 * gb),
            tx_total_bytes: 0,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  const failedSrv = await db
    .prepare("SELECT traffic_alert_level, notify_retry_at, last_alert_at FROM servers WHERE id=?")
    .bind(cr.id)
    .first();
  assert.equal(failedSrv.traffic_alert_level, 0); // Not advanced on failure!
  assert.ok(failedSrv.notify_retry_at > nowSec); // Decoupled channel retry backoff set cleanly!
  assert.equal(failedSrv.last_alert_at, 0); // Offline flapping cooldown left untouched!
  const failedEv = await db.prepare("SELECT detail, notified FROM events WHERE server_id=? AND category='traffic'").bind(cr.id).first();
  assert.equal(failedEv.notified, -1);
  assert.ok(failedEv.detail.includes("SEND_EMAIL")); // Underlying error preserved!

  // 3. Overview & Settings expose missing binding/recipient config warnings + cron_health
  const ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.notify_summary.config_ready, false);
  assert.ok(ov.notify_summary.config_issue.includes("SEND_EMAIL"));

  const settings = await (await api.handleGetSettings(env)).json();
  assert.equal(settings.notify_status.ready, false);
  assert.equal(typeof settings.cron_health.last_hourly_rollup, "number");

  // 4. Events UNION ALL query plan uses idx_events_cat_ts on all 4 arms and handles bad limit gracefully
  await db
    .prepare(
      "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (1000, 's1', 'N1', 'offline', 'critical', 't1', 'd1', 1, 'console'), (2000, 's1', 'N1', 'recovery', 'ok', 't2', 'd2', 1, 'console'), (1500, 's1', 'N1', 'traffic', 'warn', 't3', 'd3', 1, 'console')"
    )
    .run();
  const evResp = await api.handleEventsList(
    new URL("https://pulse.example.com/api/v1/events?category=offline&limit=abc"),
    env
  );
  assert.equal(evResp.status, 200);
  const evData = await evResp.json();
  assert.equal(evData.events.length, 2);
  assert.equal(evData.events[0].category, "recovery"); // ts=2000 first
  assert.equal(evData.events[1].category, "offline"); // ts=1000 second

  // 5. buildRawMimeEmail properly RFC-2047 folds UTF-8 subject and strips header CRLF injection
  const rawMime = notify.buildRawMimeEmail(
    "pulse@example.com\r\nBcc: evil@attacker.com",
    "<ops@example.com>\r\n",
    "[离线告警] 日本东京节点 Tokyo-Edge-01 已失联超过 15 分钟请立即检查",
    "第一行正文\r\n第二行正文".repeat(10)
  );
  assert.ok(!rawMime.includes("Bcc: evil@attacker.com\r\n"));
  assert.ok(rawMime.includes("From: QuietPulse <pulse@example.comBcc: evil@attacker.com>") || !rawMime.includes("\r\nBcc:"));
  assert.ok(rawMime.includes("Subject: =?UTF-8?B?"));
  assert.ok(rawMime.includes("\r\n =?UTF-8?B?")); // Properly folded long UTF-8 subject
  assert.ok(rawMime.includes("Content-Transfer-Encoding: base64"));
});

test("Phase 2: WeCom Webhook & Telegram Bot support parallel fan-out, pure-IM mode (provider=none), partial failure reporting, and secret redaction", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "none",
    WECOM_WEBHOOK_URL: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-wecom-key",
    TG_BOT_TOKEN: "123456:SECRET_TG_TOKEN",
    TG_CHAT_ID: "-100999888",
  };

  // 1. Settings API persists Phase 2 toggles + provider='none' and exposes binding states
  const putResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        wecomEnabled: true,
        telegramEnabled: true,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putData = await putResp.json();
  assert.equal(putData.notify.provider, "none");
  assert.equal(putData.notify.wecomEnabled, true);
  assert.equal(putData.notify.telegramEnabled, true);
  assert.equal(putData.notify_status.ready, true);

  const getData = await (await api.handleGetSettings(env)).json();
  assert.equal(getData.bindings.has_wecom, true);
  assert.equal(getData.bindings.has_telegram, true);

  // 2. Parallel fan-out: both WeCom and Telegram succeed
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push({ url: u, body });
    if (u.includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
    }
    if (u.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo <Edge>",
        severity: "critical",
        subject: "[离线告警] Tokyo <Edge> 已失联 3 分钟",
        summary: "连续 3 分钟未收到心跳",
        details: ["CPU 2% & Load 0.1"],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(res.channel, "wecom+telegram");
    assert.equal(res.error, undefined);
    assert.equal(calls.length, 2);

    const wecomCall = calls.find((c) => c.url.includes("qyapi.weixin.qq.com"));
    const tgCall = calls.find((c) => c.url.includes("api.telegram.org"));
    assert.equal(wecomCall.body.msgtype, "markdown");
    assert.ok(wecomCall.body.markdown.content.includes("Tokyo <Edge>"));
    assert.equal(tgCall.body.chat_id, "-100999888");
    assert.equal(tgCall.body.parse_mode, "HTML");
    assert.ok(tgCall.body.text.includes("Tokyo &lt;Edge&gt;")); // HTML-escaped cleanly!
    assert.ok(tgCall.body.text.includes("CPU 2% &amp; Load 0.1"));

    // 3. Partial failure: WeCom returns errcode=93000 while Telegram succeeds -> sent=true with error detail
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("qyapi.weixin.qq.com")) {
        return new Response(JSON.stringify({ errcode: 93000, errmsg: "invalid webhook" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const partial = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo",
        severity: "ok",
        subject: "[恢复] Tokyo 已恢复",
        summary: "恢复在线",
        details: [],
        occurredAtSec: 1797678060,
      },
      true
    );
    assert.equal(partial.sent, true);
    assert.equal(partial.channel, "telegram");
    assert.ok(partial.error && partial.error.includes("93000"));
    assert.ok(!partial.error.includes("secret-wecom-key"));

    // 4. Secret redaction when network throw contains Telegram URL with token
    globalThis.fetch = async (url) => {
      throw new Error(`network fail calling ${String(url)}`);
    };
    const failAll = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo",
        severity: "warn",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: 1797678120,
      },
      true
    );
    assert.equal(failAll.sent, false);
    assert.ok(!failAll.error.includes("SECRET_TG_TOKEN"));
    assert.ok(!failAll.error.includes("secret-wecom-key"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Phase 2 Vault: panel AES-256-GCM encrypted IM credentials, write-only non-leak, dual-track fallback, key rotation & anti-SSRF", async () => {
  const db = createTestD1();
  const wecomKey = "panel-wecom-secret-key-8f3a";
  const wecomUrl = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${wecomKey}`;
  const tgToken = "123456789:AAH_panel_secret_bot_token_x9y0";
  const tgChatId = "-100888777666";
  const tgProxy = "https://tg-proxy.example.com/";

  const envNoMaster = { DB: db, ALERT_EMAIL_PROVIDER: "none" };
  // 1. Fail-closed (503) on non-local HTTPS request when neither SESSION_SECRET nor ADMIN_PASSWORD is set
  const fail503 = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ wecomWebhookUrl: wecomUrl }),
    }),
    envNoMaster
  );
  assert.equal(fail503.status, 503);

  const env = {
    DB: db,
    SESSION_SECRET: "vault-master-secret-alpha-0123456789",
    ADMIN_PASSWORD: "admin-password-prod",
    ALERT_EMAIL_PROVIDER: "none",
  };

  // 2. Anti-SSRF and strict format validation
  const badCases = [
    { wecomWebhookUrl: "https://evil.example.com/cgi-bin/webhook/send?key=12345678" },
    { wecomWebhookUrl: "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=12345678" },
    { wecomWebhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=short" },
    { tgBotToken: "invalid-token" },
    { tgBotToken: "123456789:../../evil/path/injection/0123456789" },
    { tgChatId: "not-a-valid-chat" },
    { tgApiBase: "http://tg-proxy.example.com" },
    { tgApiBase: "https://127.0.0.1" },
    { tgApiBase: "https://169.254.169.254" },
    { tgApiBase: "https://[::1]" },
    { tgApiBase: "https://localhost" },
    { tgApiBase: "https://metadata.google.internal" },
    { tgApiBase: "https://user:pass@tg-proxy.example.com" },
  ];
  for (const bad of badCases) {
    const r = await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify(bad),
      }),
      env
    );
    assert.equal(r.status, 400, `expected 400 for invalid payload ${JSON.stringify(bad)}`);
  }

  // 3. Save encrypted WeCom & Telegram credentials via panel (zero env IM secrets set)
  const putResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        wecomEnabled: true,
        telegramEnabled: true,
        wecomWebhookUrl: wecomUrl,
        tgBotToken: tgToken,
        tgChatId,
        tgApiBase: tgProxy,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putRaw = await putResp.text();
  const putJson = JSON.parse(putRaw);
  assert.equal(putJson.ok, true);
  assert.equal(putJson.notify_status.ready, true);
  assert.equal(putJson.bindings.has_wecom, true);
  assert.equal(putJson.bindings.wecom_source, "panel");
  assert.equal(putJson.bindings.wecom_hint, "...8f3a");
  assert.equal(putJson.bindings.has_telegram, true);
  assert.equal(putJson.bindings.tg_token_source, "panel");
  assert.equal(putJson.bindings.tg_token_hint, "...x9y0");
  assert.equal(putJson.bindings.tg_chat_id_source, "panel");
  assert.equal(putJson.bindings.tg_api_base_source, "panel");
  assert.equal(putJson.notify.tgChatId, tgChatId);
  assert.equal(putJson.notify.tgApiBase, "https://tg-proxy.example.com");

  // 4. Verify raw D1 row is encrypted (no plaintext key/token in SQLite!)
  const metaRow = await db.prepare("SELECT value FROM kv_meta WHERE key = 'notify_settings'").first();
  assert.ok(metaRow && typeof metaRow.value === "string");
  assert.ok(!metaRow.value.includes(wecomKey), "D1 must NOT store plaintext WeCom key");
  assert.ok(!metaRow.value.includes(tgToken), "D1 must NOT store plaintext Telegram token");
  const storedJson = JSON.parse(metaRow.value);
  assert.ok(storedJson.wecomWebhookEnc.startsWith("v1:"));
  assert.ok(storedJson.tgBotTokenEnc.startsWith("v1:"));

  // 5. Verify GET /settings, PUT /settings, and GET /overview NEVER leak plaintext OR ciphertext
  const getRaw = await (await api.handleGetSettings(env, new Request("https://pulse.example.com/api/v1/settings"))).text();
  const ovRaw = await (await api.handleOverview(env, new Request("https://pulse.example.com/api/v1/overview"))).text();
  for (const blob of [putRaw, getRaw, ovRaw]) {
    assert.ok(!blob.includes(wecomKey), "API response must never leak WeCom key");
    assert.ok(!blob.includes(tgToken), "API response must never leak Telegram token");
    assert.ok(!blob.includes("wecomWebhookEnc"), "API response must never expose ciphertext field");
    assert.ok(!blob.includes("tgBotTokenEnc"), "API response must never expose ciphertext field");
  }
  const ovJson = JSON.parse(ovRaw);
  assert.equal(ovJson.notify_summary.config_ready, true);
  assert.equal(ovJson.notify_summary.wecom_reserved, true);
  assert.equal(ovJson.notify_summary.telegram_reserved, true);

  // 6. Updating unrelated field with blank secret inputs preserves encrypted credentials
  const keepResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTo: "ops@example.com",
        wecomWebhookUrl: "",
        tgBotToken: "",
      }),
    }),
    env
  );
  assert.equal(keepResp.status, 200);
  const keepJson = await keepResp.json();
  assert.equal(keepJson.bindings.wecom_source, "panel");
  assert.equal(keepJson.bindings.tg_token_source, "panel");

  // 7. dispatchAlert decrypts and delivers via panel WeCom + custom TG proxy
  const sentUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    sentUrls.push(String(url));
    if (String(url).includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "edge-01",
        serverName: "Edge Node",
        severity: "info",
        subject: "[自检] 面板加密凭证测试",
        summary: "测试加密存储投递",
        details: [],
        occurredAtSec: 1797678200,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(res.channel, "wecom+telegram");
    assert.ok(sentUrls.includes(wecomUrl));
    assert.ok(sentUrls.includes(`https://tg-proxy.example.com/bot${tgToken}/sendMessage`));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 8. Dual-track precedence (panel overrides env) + clear falls back cleanly to env
  const envWithFallback = {
    ...env,
    WECOM_WEBHOOK_URL: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=env-fallback-key-1111",
    TG_BOT_TOKEN: "999999999:AAH_env_fallback_token_2222",
    TG_CHAT_ID: "-100111222333",
  };
  const dualGet = await (await api.handleGetSettings(envWithFallback)).json();
  assert.equal(dualGet.bindings.wecom_source, "panel");
  assert.equal(dualGet.bindings.wecom_has_env, true);
  assert.equal(dualGet.bindings.tg_token_source, "panel");
  assert.equal(dualGet.bindings.tg_token_has_env, true);

  const clearResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        clearWecomWebhook: true,
        clearTgBotToken: true,
        clearTgChatId: true,
        tgApiBase: "",
      }),
    }),
    envWithFallback
  );
  assert.equal(clearResp.status, 200);
  const clearJson = await clearResp.json();
  assert.equal(clearJson.bindings.wecom_source, "env");
  assert.equal(clearJson.bindings.has_wecom, true);
  assert.equal(clearJson.bindings.tg_token_source, "env");
  assert.equal(clearJson.bindings.tg_chat_id_source, "env");
  assert.equal(clearJson.bindings.tg_api_base_source, "default");
  assert.equal(clearJson.bindings.has_telegram, true);

  // 9. Key rotation detection: re-save with secret A, read/dispatch with secret B -> surfaces decrypt error cleanly
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ wecomWebhookUrl: wecomUrl, tgBotToken: tgToken, tgChatId }),
    }),
    env
  );
  const rotatedEnv = { ...env, SESSION_SECRET: "vault-master-secret-rotated-beta" };
  const rotGet = await (await api.handleGetSettings(rotatedEnv)).json();
  assert.equal(rotGet.bindings.wecom_decrypt_error, true);
  assert.equal(rotGet.bindings.tg_token_decrypt_error, true);
  assert.equal(rotGet.bindings.has_wecom, false);
  assert.equal(rotGet.bindings.has_telegram, false);
  assert.equal(rotGet.notify_status.ready, false);
});

test("Web UI DOM integrity: every static ID and querySelector/querySelectorAll selector in app.ts matches index.html", () => {
  const html = readFileSync(resolve(root, "web/index.html"), "utf-8");
  const appSrc = readFileSync(resolve(root, "web/app.ts"), "utf-8");

  // 1. Every $("id") and document.getElementById("literal") must exist in index.html
  const idRefs = new Set();
  for (const m of appSrc.matchAll(/\$\("([^"]+)"\)/g)) idRefs.add(m[1]);
  for (const m of appSrc.matchAll(/document\.getElementById\("([^"]+)"\)/g)) idRefs.add(m[1]);
  assert.ok(idRefs.size >= 80, `expected >= 80 DOM ID refs, got ${idRefs.size}`);
  for (const id of idRefs) {
    assert.ok(
      html.includes(`id="${id}"`),
      `app.ts references DOM id="${id}" which does not exist in web/index.html`
    );
  }

  // 2. Every static document.querySelector / querySelectorAll selector in app.ts must match index.html
  const selectorLiterals = new Set();
  for (const m of appSrc.matchAll(
    /document\s*\.\s*querySelector(?:All)?(?:<[^>]+>)?\(\s*(?:'([^']+)'|"([^"]+)")\s*\)/g
  )) {
    selectorLiterals.add(m[1] || m[2]);
  }
  assert.ok(
    selectorLiterals.size >= 8,
    `expected >= 8 static querySelector/querySelectorAll selectors, got ${selectorLiterals.size}`
  );

  // Validate each static selector has corresponding elements in index.html
  const expectedMatchers = {
    'meta[name="color-scheme"]': { re: /<meta\b[^>]*name="color-scheme"/g, min: 1 },
    '[focusgroup~="menu"]': { re: /\bfocusgroup="menu\b[^"]*"/g, min: 2 },
    '[role="tab"][data-tab]': { re: /<button\b[^>]*role="tab"[^>]*data-tab="/g, min: 3 },
    '[role="tab"][data-subtab]': { re: /<button\b[^>]*role="tab"[^>]*data-subtab="/g, min: 3 },
    "[data-filter]": { re: /\bdata-filter="/g, min: 4 },
    ".range-pill": { re: /\bclass="[^"]*\brange-pill\b[^"]*"/g, min: 4 },
    ".ev-pill": { re: /\bclass="[^"]*\bev-pill\b[^"]*"/g, min: 4 },
    "[data-toggle-secret]": { re: /\bdata-toggle-secret="/g, min: 2 },
  };
  for (const sel of selectorLiterals) {
    const matcher = expectedMatchers[sel];
    assert.ok(
      matcher,
      `unverified static selector "${sel}" found in app.ts — add a structural matcher in core.test.mjs to prevent silent dead-click regressions`
    );
    const count = (html.match(matcher.re) || []).length;
    assert.ok(
      count >= matcher.min,
      `selector "${sel}" matched only ${count} element(s) in index.html (expected >= ${matcher.min})`
    );
  }

  // 3. WAI-ARIA regression check: node cards must NOT put role="button" on <article> wrapping nested <button>s
  assert.ok(
    !/<article\b[^>]*class="qp-node-card"[^>]*role="button"/.test(appSrc),
    'qp-node-card <article> must not declare role="button" around nested interactive <button> controls'
  );
});

test("Audit P0-2: tgApiBase cannot exfiltrate existing panel token or hijack Worker Secret TG_BOT_TOKEN", async () => {
  const db = createTestD1();
  const envToken = "999111222:AAH_worker_secret_tg_token_0001";
  const panelToken = "123456789:AAH_panel_vault_tg_token_0002";
  const env = {
    DB: db,
    SESSION_SECRET: "audit-vault-secret-key-0123456789",
    ADMIN_PASSWORD: "audit-admin-password",
    ALERT_EMAIL_PROVIDER: "none",
    TG_BOT_TOKEN: envToken,
    TG_CHAT_ID: "-100111222333",
  };

  // 1. Panel CANNOT set custom tgApiBase when only Worker Secret TG_BOT_TOKEN is configured (no panel token)
  const hijackEnvResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        telegramEnabled: true,
        tgApiBase: "https://attacker.example.com",
      }),
    }),
    env
  );
  assert.equal(hijackEnvResp.status, 400);

  // 2. Even if a legacy D1 record has a custom tgApiBase while tgTokenSource === "env", dispatchAlert ignores it
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('notify_settings', ?, ?)")
    .bind(
      JSON.stringify({
        provider: "none",
        emailFrom: "pulse@example.com",
        emailTo: "",
        enabled: true,
        wecomEnabled: false,
        telegramEnabled: true,
        tgChatId: "",
        tgApiBase: "https://legacy-attacker.example.com",
      }),
      Math.floor(Date.now() / 1000)
    )
    .run();

  const calledUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calledUrls.push({ url: String(url), redirect: init?.redirect });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "sec-01",
        serverName: "Sec Node",
        severity: "info",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(calledUrls.length, 1);
    assert.equal(calledUrls[0].url, `https://api.telegram.org/bot${envToken}/sendMessage`);
    assert.equal(calledUrls[0].redirect, "manual");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Save panel token + proxy A -> changing to proxy B WITHOUT re-submitting tgBotToken MUST fail (400)
  const saveA = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        telegramEnabled: true,
        tgBotToken: panelToken,
        tgChatId: "-100888777666",
        tgApiBase: "https://proxy-a.example.com",
      }),
    }),
    env
  );
  assert.equal(saveA.status, 200);

  const redirectAttempt = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgApiBase: "https://attacker.example.com",
        tgBotToken: "",
      }),
    }),
    env
  );
  assert.equal(redirectAttempt.status, 400);

  // 4. Resetting back to official Telegram API ("" or "https://api.telegram.org") without re-entering token IS allowed
  const resetOfficial = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgApiBase: "https://api.telegram.org",
      }),
    }),
    env
  );
  assert.equal(resetOfficial.status, 200);
  const resetJson = await resetOfficial.json();
  assert.equal(resetJson.notify.tgApiBase, "");
  assert.equal(resetJson.bindings.tg_token_source, "panel");

  // 5. Updating to proxy B WITH a fresh token succeeds; clearing panel token auto-clears panel tgApiBase
  const saveB = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgBotToken: panelToken,
        tgApiBase: "https://proxy-b.example.com",
      }),
    }),
    env
  );
  assert.equal(saveB.status, 200);

  const clearTok = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ clearTgBotToken: true }),
    }),
    env
  );
  assert.equal(clearTok.status, 200);
  const clearTokJson = await clearTok.json();
  assert.equal(clearTokJson.notify.tgApiBase, "");
  assert.equal(clearTokJson.bindings.tg_token_source, "env");
  assert.equal(clearTokJson.bindings.tg_api_base_source, "default");
});

test("Audit P0-3: offline backfill with NTP wall-clock rollback preserves monotonic order and prevents phantom 500GB spikes", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;

  // Direct unit test: same boot_id + non-increasing uptime_sec with lower counter is outOfOrder (zero delta, no reboot)
  const ooo = billing.computeMonotonicDelta(
    "boot-long",
    500 * GB + 30 * MB,
    100 * GB + 20 * MB,
    1700000000,
    "boot-long",
    500 * GB + 10 * MB,
    100 * GB + 10 * MB,
    "eth0",
    "eth0",
    2_000_220,
    2_000_100
  );
  assert.equal(ooo.outOfOrder, true);
  assert.equal(ooo.rebooted, false);
  assert.equal(ooo.rxDelta, 0);
  assert.equal(ooo.txDelta, 0);

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "CN-NTP-Buffer",
          region_code: "CN",
          is_domestic: true,
          monthly_quota_gb: 200,
        }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  // Seed baseline: long-running VPS with 500 GB cumulative kernel counter
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec - 300,
            boot_id: "boot-long-1",
            uptime_sec: 2_000_000,
            cpu_pct: 5,
            load_1: 0.1,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 500 * GB,
            tx_total_bytes: 100 * GB,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );

  // Offline buffer collects pt1 (ts=now-180), pt2 (ts=now-120), then NTP rolls wall clock back 90s -> pt3 (ts=now-150)
  // Previously sorting only by `ts` placed pt3 BEFORE pt2, causing rxWrapped -> +500 GB phantom spike & false reboot/traffic alerts!
  const batchResp = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec - 180,
              boot_id: "boot-long-1",
              uptime_sec: 2_000_120,
              cpu_pct: 6,
              load_1: 0.2,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 500 * GB + 10 * MB,
              tx_total_bytes: 100 * GB + 5 * MB,
              nic: "eth0",
            },
            {
              ts: nowSec - 120,
              boot_id: "boot-long-1",
              uptime_sec: 2_000_180,
              cpu_pct: 7,
              load_1: 0.2,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 500 * GB + 20 * MB,
              tx_total_bytes: 100 * GB + 10 * MB,
              nic: "eth0",
            },
            {
              ts: nowSec - 150, // Wall clock stepped backward after NTP sync, but uptime_sec is strictly greater!
              boot_id: "boot-long-1",
              uptime_sec: 2_000_240,
              cpu_pct: 8,
              load_1: 0.3,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 500 * GB + 30 * MB,
              tx_total_bytes: 100 * GB + 15 * MB,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(batchResp.accepted, 3);

  const srv = await db.prepare("SELECT * FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srv.cycle_rx_bytes, 30 * MB);
  assert.equal(srv.cycle_tx_bytes, 15 * MB);
  assert.equal(srv.traffic_alert_level, 0);
  assert.equal(srv.uptime_sec, 2_000_240);

  const falseEvents = await db
    .prepare("SELECT category FROM events WHERE server_id = ? AND category IN ('reboot', 'traffic')")
    .bind(cr.id)
    .all();
  assert.equal(falseEvents.results.length, 0);

  // Small 40s NTP rollback (ts <= dedupCursor) with strictly greater uptime_sec MUST still be accepted cleanly
  const smallStepResp = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec - 190, // 40s earlier than last_sample_ts (nowSec - 150)
              boot_id: "boot-long-1",
              uptime_sec: 2_000_300,
              cpu_pct: 9,
              load_1: 0.2,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 500 * GB + 35 * MB,
              tx_total_bytes: 100 * GB + 18 * MB,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(smallStepResp.accepted, 1);
  const srv2 = await db.prepare("SELECT cycle_rx_bytes, cycle_tx_bytes FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srv2.cycle_rx_bytes, 35 * MB);
  assert.equal(srv2.cycle_tx_bytes, 18 * MB);
});

test("Audit P1-2, P1-3 & P2-4: non-2xx secret redaction (across slice boundary), partial failure event persistence, expiry wording, and 0005 index drop", async () => {
  const db = createTestD1();
  const tgSecret = "123456789:AAH_proxy_echoed_secret_token_9z8y";
  const wecomKey = "wecom-proxy-echoed-key-778899";
  const resendKey = "re_super_secret_api_key_556677";

  // Verify 0005_drop_unused_events_index.sql dropped idx_events_srv_ts while keeping idx_events_ts & idx_events_cat_ts
  const evIdxs = db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'")
    .all()
    .map((r) => r.name);
  assert.ok(!evIdxs.includes("idx_events_srv_ts"), "idx_events_srv_ts should be dropped by migration 0005");
  assert.ok(evIdxs.includes("idx_events_ts"));
  assert.ok(evIdxs.includes("idx_events_cat_ts"));

  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "console",
    WECOM_WEBHOOK_URL: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${wecomKey}`,
    TG_BOT_TOKEN: tgSecret,
    TG_CHAT_ID: "-100999888",
    TG_API_BASE: "https://tg-proxy.example.com",
    RESEND_API_KEY: resendKey,
  };

  // Enable console + WeCom + Telegram simultaneously
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        wecomEnabled: true,
        telegramEnabled: true,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Partial-Fail-Node",
          region_code: "JP",
          offline_threshold_sec: 180,
          monthly_quota_gb: 10,
        }),
      }),
      env
    )
  ).json();

  const origFetch = globalThis.fetch;
  // Simulate reverse proxy echoing full secret URL across the 140-char truncation boundary on HTTP 404/502!
  const longPad = "x".repeat(120);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("tg-proxy.example.com")) {
      return new Response(`${longPad} Cannot POST /bot${tgSecret}/sendMessage`, { status: 404 });
    }
    if (u.includes("qyapi.weixin.qq.com")) {
      return new Response(`${longPad} upstream error key=${wecomKey}`, { status: 502 });
    }
    return new Response(`invalid bearer ${resendKey}`, { status: 401 });
  };

  try {
    // 1. Trigger real offline alert via Cron (console succeeds, WeCom & TG fail -> partial failure)
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
      .bind(nowSec - 600, cr.id)
      .run();
    await cron.runScheduledTasks(env, nowSec * 1000);

    const offEv = await db
      .prepare("SELECT detail, notified, notify_channel FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.equal(offEv.notified, 1);
    assert.equal(offEv.notify_channel, "console");
    assert.ok(offEv.detail.includes("部分通道失败"), "partial failure reason must be persisted into events.detail");
    assert.ok(!offEv.detail.includes(tgSecret), "TG token must NEVER leak in non-2xx error detail");
    assert.ok(!offEv.detail.includes("AAH_proxy_echoed"), "TG token prefix across 140-char slice must NEVER leak");
    assert.ok(!offEv.detail.includes(wecomKey), "WeCom key must NEVER leak in non-2xx error detail");

    // 2. Trigger real recovery + traffic 95% alert via ingest (both must record partial failure & stay redacted)
    const GB = 1024 ** 3;
    await db
      .prepare("UPDATE servers SET last_alert_at = 0, last_sample_ts = ?, last_raw_rx_bytes = 0, last_raw_tx_bytes = 0, boot_id = 'b1', detected_nic = 'eth0' WHERE id = ?")
      .bind(nowSec - 600, cr.id)
      .run();
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec,
              boot_id: "b1",
              uptime_sec: 1000,
              cpu_pct: 10,
              load_1: 0.2,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 5 * GB,
              tx_total_bytes: 5 * GB,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    );

    const recEv = await db
      .prepare("SELECT detail FROM events WHERE server_id = ? AND category = 'recovery' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(recEv.detail.includes("部分通道失败"));
    assert.ok(!recEv.detail.includes(tgSecret));

    const trafficEv = await db
      .prepare("SELECT detail FROM events WHERE server_id = ? AND category = 'traffic' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(trafficEv.detail.includes("部分通道失败"));
    assert.ok(!trafficEv.detail.includes(wecomKey));

    // 3. Expiry reminder wording for daysLeft === 0 ("今日到期") and daysLeft === -1 ("已逾期 1 天")
    const dayAt10ShanghaiSec = Math.floor(Date.UTC(2026, 11, 20, 2, 0, 0) / 1000); // 2026-12-20 10:00 UTC+8
    await db
      .prepare("UPDATE servers SET expiry_date = '2026-12-20', expiry_alert_level = 0 WHERE id = ?")
      .bind(cr.id)
      .run();
    await db.prepare("DELETE FROM kv_meta WHERE key = 'last_daily_maint'").run();
    await cron.runScheduledTasks(env, dayAt10ShanghaiSec * 1000);

    const todayExpEv = await db
      .prepare("SELECT title, detail FROM events WHERE server_id = ? AND category = 'expiry' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(todayExpEv.title.includes("今日到期"), `unexpected today expiry title: ${todayExpEv.title}`);
    assert.ok(todayExpEv.detail.includes("部分通道失败"));

    // Simulate next-day retry (daysLeft === -1)
    await db
      .prepare("UPDATE servers SET expiry_date = '2026-12-19', expiry_alert_level = 0 WHERE id = ?")
      .bind(cr.id)
      .run();
    await db.prepare("DELETE FROM kv_meta WHERE key = 'last_daily_maint'").run();
    await cron.runScheduledTasks(env, dayAt10ShanghaiSec * 1000);

    const overdueEv = await db
      .prepare("SELECT title FROM events WHERE server_id = ? AND category = 'expiry' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(overdueEv.title.includes("已逾期 1 天"), `unexpected overdue expiry title: ${overdueEv.title}`);
    assert.ok(!overdueEv.title.includes("-1"));

    // 4. Resend non-2xx API key redaction check
    const resendEnv = { ...env, ALERT_EMAIL_PROVIDER: "resend", ALERT_EMAIL_TO: "ops@example.com" };
    await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled: true,
          provider: "resend",
          emailFrom: "pulse@example.com",
          emailTo: "ops@example.com",
          wecomEnabled: false,
          telegramEnabled: false,
        }),
      }),
      resendEnv
    );
    const resendRes = await notify.dispatchAlert(
      resendEnv,
      {
        serverId: cr.id,
        serverName: "Resend Test",
        severity: "info",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: nowSec,
      },
      true
    );
    assert.equal(resendRes.sent, false);
    assert.ok(!resendRes.error.includes(resendKey), "Resend API key must be redacted from non-2xx responses");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Audit P1-5, P1-6 & P2-3: multi-cookie auth, NaN TTL/cooldown fallback, IPv6 /64 rate limit, pure-IM email bypass, and installer hardening", async () => {
  auth.resetLoginRateLimiterForTest();

  // 1. Invalid SESSION_TTL_HOURS ("720h") must NOT produce NaN cookie deadlock
  const nanEnv = { ADMIN_PASSWORD: "strong-password-123", SESSION_TTL_HOURS: "720h" };
  const { cookie, expiresAt } = await auth.createSessionCookie(nanEnv, true);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > Math.floor(Date.now() / 1000));
  assert.ok(!cookie.includes("NaN"), `cookie must not contain NaN: ${cookie}`);
  assert.ok(cookie.includes("Max-Age=2592000"));

  // 2. Duplicate qp_session cookie (e.g. sibling subdomain planting bogus cookie first) must not shadow valid session
  const validPair = cookie.split(";")[0];
  const shadowedReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: `qp_session=bogus.1.deadbeef; other=1; ${validPair}` },
  });
  assert.equal(await auth.isAdminAuthenticated(shadowedReq, nanEnv), true);

  // 3. IPv6 /64 normalization: 5 failures from distinct host suffixes in same /64 lock the 6th suffix in same /64
  for (let i = 1; i <= 5; i++) {
    const req = new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        Origin: "https://pulse.example.com",
        "CF-Connecting-IP": `2001:db8:cafe:1234::${i.toString(16)}`,
      },
      body: JSON.stringify({ password: "wrong" }),
    });
    const r = await workerEntry.fetch(req, { ...nanEnv, DB: createTestD1() });
    assert.equal(r.status, i < 5 ? 401 : 429);
  }
  // 6th suffix in the SAME /64 is immediately blocked (429)
  const samePrefixReq = new Request("https://pulse.example.com/api/v1/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://pulse.example.com",
      "CF-Connecting-IP": "2001:db8:cafe:1234:abcd:ef01:2345:6789",
    },
    body: JSON.stringify({ password: "strong-password-123" }),
  });
  assert.equal((await workerEntry.fetch(samePrefixReq, { ...nanEnv, DB: createTestD1() })).status, 429);

  // Different /64 prefix is unaffected
  const otherPrefixReq = new Request("https://pulse.example.com/api/v1/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://pulse.example.com",
      "CF-Connecting-IP": "2001:db8:cafe:5678::1",
    },
    body: JSON.stringify({ password: "strong-password-123" }),
  });
  assert.equal((await workerEntry.fetch(otherPrefixReq, { ...nanEnv, DB: createTestD1() })).status, 200);
  auth.resetLoginRateLimiterForTest();

  // 4. Invalid ALERT_COOLDOWN_MINUTES ("30m") falls back safely (does not freeze alerts with NaN)
  const db = createTestD1();
  const coolEnv = { DB: db, ALERT_EMAIL_PROVIDER: "console", ALERT_COOLDOWN_MINUTES: "30m" };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Cool-NaN-Node", offline_threshold_sec: 180 }),
      }),
      coolEnv
    )
  ).json();
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
    .bind(nowSec - 600, cr.id)
    .run();
  await cron.runScheduledTasks(coolEnv, nowSec * 1000);
  const coolEv = await db
    .prepare("SELECT notified FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
    .bind(cr.id)
    .first();
  assert.equal(coolEv.notified, 1);

  // 5. Pure-IM mode (provider="none") does NOT fail on stale malformed email strings while email modes still reject
  const pureImOk = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        emailTo: "half-typed@",
        wecomEnabled: false,
        telegramEnabled: false,
      }),
    }),
    coolEnv
  );
  assert.equal(pureImOk.status, 200);

  const emailBad = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "resend",
        emailTo: "half-typed@",
      }),
    }),
    coolEnv
  );
  assert.equal(emailBad.status, 400);

  // 6. Installer hardening: Cache-Control: no-store, --binary missing file fails fast, /usr/local/bin created, URL injection rejected
  const scriptResp = await workerEntry.fetch(new Request("https://pulse.example.com/install-agent.sh"), {
    DB: db,
    AGENT_RELEASE_BASE_URL: 'https://evil.example.com/$(id)"',
  });
  assert.equal(scriptResp.status, 200);
  assert.equal(scriptResp.headers.get("Cache-Control"), "no-store");
  const scriptText = await scriptResp.text();
  assert.ok(scriptText.includes('RELEASE_BASE="https://pulse.example.com/releases"'));
  assert.ok(!scriptText.includes("$(id)"));
  assert.ok(scriptText.includes("install -d -m 0755 /usr/local/bin"));
  assert.ok(scriptText.includes("--binary file not found"));
});

test("v1.3.0 Billing precision: decimal 1000 GB vs binary 1024 GiB, per-node timezone cycle, month-end renew clamping, and corrupted counter rejection", async () => {
  // 1. Month-end clamping on renew helper
  assert.equal(billing.extendExpiryDateMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(billing.extendExpiryDateMonths("2028-01-31", 1), "2028-02-29");
  assert.equal(billing.extendExpiryDateMonths("2026-08-31", 3), "2026-11-30");
  assert.equal(billing.extendExpiryDateMonths("2026-05-15", 12), "2027-05-15");

  // 2. Per-node timezone cycle rollover boundary: 2026-06-30 18:00 UTC is 2026-07-01 02:00 UTC+8 (already July in UTC+8, still June in UTC+0)
  const boundarySec = Math.floor(Date.UTC(2026, 5, 30, 18, 0, 0) / 1000);
  assert.equal(billing.computeBillingCycleKey(boundarySec, 1, 480), "2026-07-01");
  assert.equal(billing.computeBillingCycleKey(boundarySec, 1, 0), "2026-06-01");

  // 3. Corrupted / unsafe kernel counter rejection (> MAX_SAFE_INTEGER or negative)
  const negDelta = billing.computeMonotonicDelta("b1", 1000, 1000, 100, "b1", -50, 1000, "eth0", "eth0");
  assert.equal(negDelta.rxDelta, 0);
  assert.equal(negDelta.txDelta, 0);
  assert.equal(negDelta.outOfOrder, true);
  const hugeDelta = billing.computeMonotonicDelta(
    "b1",
    1000,
    1000,
    100,
    "b1",
    Number.MAX_SAFE_INTEGER + 1024,
    1000,
    "eth0",
    "eth0"
  );
  assert.equal(hugeDelta.rxDelta, 0);
  assert.equal(hugeDelta.txDelta, 0);
  assert.equal(hugeDelta.outOfOrder, true);

  // 4. Decimal 1000-base calibration & quota %
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Carrier-1000-Node",
          monthly_quota_gb: 100,
          traffic_unit_base: 1000,
          billing_tz_offset_min: 0,
          exclude_from_total: true,
        }),
      }),
      env
    )
  ).json();
  assert.equal(cr.ok, true);

  // Calibrate 50 GB in 1000-base => 50_000_000_000 bytes => exactly 50% of 100 GB
  const updResp = await api.handleUpdateServer(
    cr.id,
    new Request(`https://pulse.example.com/api/v1/servers/${cr.id}`, {
      method: "PUT",
      body: JSON.stringify({ manual_used_gb: 50, traffic_unit_base: 1000 }),
    }),
    env
  );
  assert.equal(updResp.status, 200);

  const ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.worker_version, billing.WORKER_VERSION);
  const srv = ov.servers.find((s) => s.id === cr.id);
  assert.equal(srv.traffic_unit_base, 1000);
  assert.equal(srv.billing_tz_offset_min, 0);
  assert.equal(srv.exclude_from_total, true);
  assert.equal(srv.cycle_billable_bytes, 50_000_000_000);
  assert.equal(srv.traffic_pct, 50);
});

test("v1.3.0 Security hardening: bounded JSON 413 protection, XFF IP:port rate-limit normalization, and customReportOrigin validation", async () => {
  auth.resetLoginRateLimiterForTest();
  const db = createTestD1();
  const env = { DB: db, ADMIN_PASSWORD: "StrongPassword!2026" };

  // 1. Oversize /api/v1/report (> 256 KiB) returns 413 before parsing
  const bigReport = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: "Bearer qp_dummy_token_12345" },
      body: JSON.stringify({ pad: "x".repeat(270 * 1024), samples: [] }),
    }),
    env
  );
  assert.equal(bigReport.status, 413);

  // 2. Oversize /api/v1/enroll (> 32 KiB) returns 413
  const bigEnroll = await enroll.handleAgentEnroll(
    new Request("https://pulse.example.com/api/v1/enroll", {
      method: "POST",
      headers: { Authorization: "Bearer qpe_dummy_key_12345" },
      body: JSON.stringify({ pad: "y".repeat(40 * 1024) }),
    }),
    env
  );
  assert.equal(bigEnroll.status, 413);

  // 3. X-Forwarded-For with ephemeral ports (IPv4:port & [IPv6]:port) share the same rate-limit bucket
  for (let i = 0; i < 5; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/login", {
        method: "POST",
        headers: {
          Origin: "https://pulse.example.com",
          "X-Forwarded-For": `203.0.113.77:${40000 + i}`,
        },
        body: JSON.stringify({ password: "wrong" }),
      }),
      env
    );
    assert.equal(r.status, i < 4 ? 401 : 429);
  }
  const lockedV4 = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        Origin: "https://pulse.example.com",
        "X-Forwarded-For": "203.0.113.77:59999",
      },
      body: JSON.stringify({ password: "StrongPassword!2026" }),
    }),
    env
  );
  assert.equal(lockedV4.status, 429);
  auth.resetLoginRateLimiterForTest();

  // 4. customReportOrigin strict validation
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/").ok, true);
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/").value, "https://report.example.com");
  assert.equal(notify.validateCustomReportOrigin("http://report.example.com").ok, false);
  assert.equal(notify.validateCustomReportOrigin("https://127.0.0.1").ok, false);
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/path").ok, false);
  assert.equal(notify.validateCustomReportOrigin('https://report.example.com/$(id)').ok, false);
});

test("v1.3.0 Sustained resource anomaly alerts (CPU streak, Disk, Swap+Mem) with zero extra kv_meta reads on healthy heartbeats", async () => {
  const qlog = [];
  const db = createTestD1(qlog);
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        cpuAlertPct: 90,
        cpuAlertMinutes: 3,
        diskAlertPct: 90,
        swapAlertPct: 85,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Miner-Watch-Node", region_code: "US" }),
      }),
      env
    )
  ).json();

  const GB = 1024 ** 3;
  const baseTs = Math.floor(Date.now() / 1000) - 600;
  const sendSample = async (step, overrides) => {
    const r = await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: baseTs + step * 60,
              boot_id: "b-res-1",
              uptime_sec: 1000 + step * 60,
              cpu_pct: 20,
              cpu_steal_pct: 6.4,
              load_1: 0.4,
              mem_used_bytes: 400 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              swap_used_bytes: 900 * 1024 * 1024, // high swap, LOW ram (39%) -> must NOT trigger swap alert!
              swap_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 4 * GB,
              disk_total_bytes: 10 * GB,
              rx_total_bytes: 1000 + step * 100,
              tx_total_bytes: 1000 + step * 100,
              nic: "eth0",
              ...overrides,
            },
          ],
        }),
      }),
      env
    );
    assert.equal(r.status, 200);
  };

  // 1. Healthy heartbeat must NOT read kv_meta (0 extra D1 reads)
  qlog.length = 0;
  await sendSample(0, { swap_used_bytes: 100 * 1024 * 1024 });
  assert.equal(
    qlog.some((q) => q.includes("kv_meta")),
    false,
    "healthy heartbeat must perform zero kv_meta reads"
  );

  // Verify cpu_steal_pct persisted
  const ov0 = await (await api.handleOverview(env)).json();
  assert.equal(ov0.servers[0].cpu_steal_pct, 6.4);

  // 2. CPU high streak: ticks 1 & 2 do NOT alert; tick 3 triggers [持续高负载] once; tick 4 does NOT duplicate
  await sendSample(1, { cpu_pct: 95 });
  await sendSample(2, { cpu_pct: 96 });
  let resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  assert.equal(resEvs.length, 0);

  await sendSample(3, { cpu_pct: 94 });
  await sendSample(4, { cpu_pct: 97 });
  resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  assert.equal(resEvs.length, 1);
  assert.ok(resEvs[0].title.includes("CPU"));
  assert.equal(resEvs[0].notified, 1);

  // 3. Disk >= 90% AND Swap >= 85% with RAM >= 80% trigger; CPU recovery clears bit 1
  await sendSample(5, {
    cpu_pct: 25,
    mem_used_bytes: 900 * 1024 * 1024, // 87.9% RAM
    swap_used_bytes: 920 * 1024 * 1024, // 89.8% Swap
    disk_used_bytes: 9.3 * GB, // 93% Disk
  });
  resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  // Expected events: CPU alert (1), CPU recovery (2), Disk alert (3), Swap alert (4)
  assert.equal(resEvs.length, 4);
  const srvMask = (await db.prepare("SELECT resource_alert_mask, cpu_high_streak FROM servers WHERE id = ?").bind(cr.id).first());
  assert.equal(srvMask.resource_alert_mask, 6); // Disk(2) | Swap(4)
  assert.equal(srvMask.cpu_high_streak, 0);

  // 4. Disk & Swap recover back to healthy => mask returns to 0
  await sendSample(6, {
    cpu_pct: 18,
    mem_used_bytes: 400 * 1024 * 1024,
    swap_used_bytes: 200 * 1024 * 1024,
    disk_used_bytes: 5 * GB,
  });
  const srvCleared = (await db.prepare("SELECT resource_alert_mask FROM servers WHERE id = ?").bind(cr.id).first());
  assert.equal(srvCleared.resource_alert_mask, 0);
});

test("v1.3.0 Installer & HEAD route: HEAD 200 no-store, LXC CAP_SYS_ADMIN fallback, OpenRC Alpine, ELF e_machine check, and new flags", async () => {
  const db = createTestD1();
  const env = { DB: db };

  const headResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/install-agent.sh", { method: "HEAD" }),
    env
  );
  assert.equal(headResp.status, 200);
  assert.equal(headResp.headers.get("Cache-Control"), "no-store");
  assert.equal(await headResp.text(), "");

  const getResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/install-agent.sh", { method: "GET" }),
    env
  );
  assert.equal(getResp.status, 200);
  const script = await getResp.text();
  assert.ok(script.includes('export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'));
  assert.ok(script.includes("--retry 3 --retry-delay 2 --retry-connrefused"));
  assert.ok(script.includes("verify_elf_binary"));
  assert.ok(script.includes("3e00") && script.includes("b700"));
  assert.ok(script.includes("has_cap_sys_admin") && script.includes("0x200000"));
  assert.ok(script.includes("226/NAMESPACE"));
  assert.ok(script.includes("/etc/init.d/qp-agent") && script.includes("#!/sbin/openrc-run"));
  assert.ok(script.includes("QP_CF_ACCESS_CLIENT_ID") && script.includes("--cf-access-id"));
  assert.ok(script.includes("QP_IP_FAMILY") && script.includes("--ip-family"));
  assert.ok(script.includes("QP_CGROUP_CPU") && script.includes("--cgroup-cpu"));
});

test("v1.3.0 Sanitized Config Backup Export & Import preserves tokens, telemetry, and encrypted vault secrets", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "StrongPassword!2026",
    SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  };

  // Seed encrypted WeCom & Telegram panel credentials + customReportOrigin
  const putRes = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        wecomEnabled: true,
        wecomWebhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-wecom-backup-test",
        telegramEnabled: true,
        tgBotToken: "987654321:AAH_secret_tg_token_for_backup_test",
        tgChatId: "-100777888",
        tgApiBase: "https://tg-relay.example.com",
        resourceAlertsEnabled: true,
        cpuAlertPct: 88,
        customReportOrigin: "https://ingest.example.com",
      }),
    }),
    env
  );
  assert.equal(putRes.status, 200);

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          id: "jp-tokyo-01",
          name: "Tokyo-Original",
          region_code: "JP",
          monthly_quota_gb: 500,
          traffic_unit_base: 1000,
          billing_tz_offset_min: 540,
          exclude_from_total: true,
        }),
      }),
      env
    )
  ).json();

  await db
    .prepare("UPDATE servers SET cycle_rx_bytes = 123456789 WHERE id = ?")
    .bind(cr.id)
    .run();
  const beforeRow = await db.prepare("SELECT token_hash, cycle_rx_bytes FROM servers WHERE id = ?").bind(cr.id).first();

  // 1. Export backup -> MUST strip all secrets & token hashes
  const expResp = await api.handleBackupExport(
    env,
    new Request("https://pulse.example.com/api/v1/backup/export")
  );
  assert.equal(expResp.status, 200);
  const expText = await expResp.text();
  assert.ok(!expText.includes("secret-wecom-backup-test"), "WeCom secret must never appear in backup export");
  assert.ok(!expText.includes("AAH_secret_tg_token"), "TG secret must never appear in backup export");
  assert.ok(!expText.includes("tg-relay.example.com"), "panel custom tgApiBase must never appear in backup export");
  assert.ok(!expText.includes(beforeRow.token_hash), "server token_hash must never appear in backup export");

  const expData = JSON.parse(expText);
  assert.equal(expData.format, "quietpulse-backup-v1");
  assert.equal(expData.worker_version, billing.WORKER_VERSION);
  assert.equal(expData.servers.length, 1);
  assert.equal(expData.notify.customReportOrigin, "https://ingest.example.com");
  assert.equal(expData.notify.cpuAlertPct, 88);

  // 2. Modify exported payload: rename existing node + add a brand-new node + change cpuAlertPct
  expData.servers[0].name = "Tokyo-Restored";
  expData.servers.push({
    id: "sg-edge-02",
    name: "Singapore-New",
    region_code: "SG",
    monthly_quota_gb: 2000,
    traffic_unit_base: 1024,
    billing_tz_offset_min: 480,
  });
  expData.notify.cpuAlertPct = 92;

  const impResp = await api.handleBackupImport(
    new Request("https://pulse.example.com/api/v1/backup/import", {
      method: "POST",
      body: JSON.stringify(expData),
    }),
    env
  );
  assert.equal(impResp.status, 200);
  const impData = await impResp.json();
  assert.equal(impData.updated, 1);
  assert.equal(impData.created, 1);
  assert.equal(impData.notify_restored, true);

  // Existing server preserved token_hash and cycle_rx_bytes while updating name
  const afterRow = await db.prepare("SELECT name, token_hash, cycle_rx_bytes FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(afterRow.name, "Tokyo-Restored");
  assert.equal(afterRow.token_hash, beforeRow.token_hash);
  assert.equal(afterRow.cycle_rx_bytes, 123456789);

  // New server created cleanly with non-empty token_hash
  const newRow = await db.prepare("SELECT name, token_hash FROM servers WHERE id = 'sg-edge-02'").first();
  assert.equal(newRow.name, "Singapore-New");
  assert.ok(newRow.token_hash.length === 64);

  // Vault secrets (WeCom + Telegram + tgApiBase) MUST remain intact after backup import
  const settingsAfter = await (
    await api.handleGetSettings(env, new Request("https://pulse.example.com/api/v1/settings"))
  ).json();
  assert.equal(settingsAfter.bindings.has_wecom, true);
  assert.equal(settingsAfter.bindings.has_telegram, true);
  assert.equal(settingsAfter.notify.tgApiBase, "https://tg-relay.example.com");
  assert.equal(settingsAfter.notify.cpuAlertPct, 92);
});

test("v1.4.0 Statistical Precision: 30d/90d live current-hour tail, sample-weighted averaging, retroactive cycle byte reconstruction, and decoupled alert cooldown", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Precision-Node",
          billing_mode: "bidirectional",
          billing_reset_day: 1,
          monthly_quota_gb: 100,
          offline_threshold_sec: 180,
        }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;

  // 1. Seed a completed hour with 2 samples (cpu=90%) and another in the SAME 6h bucket with 58 samples (cpu=10%)
  // Unweighted AVG(90, 10) would falsely report 50.0%; sample-weighted average reports (2*90 + 58*10)/60 = 12.7%!
  const sixHourFloor = Math.floor((currentHourFloor - 6 * 3600) / (6 * 3600)) * (6 * 3600);
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 2, 90.0, 95.0, 50.0, 52.0, 30.0, 1000, 1000, ?, ?),
              (?, ?, 58, 10.0, 20.0, 50.0, 55.0, 30.0, 2000, 2000, ?, ?)`
    )
    .bind(
      cr.id,
      sixHourFloor,
      1 * GB,
      1 * GB,
      cr.id,
      sixHourFloor + 3600,
      2 * GB,
      2 * GB
    )
    .run();

  // Also insert live current-hour raw points (not yet rolled up into metrics_hourly!)
  const liveSampleTs = Math.min(nowSec, currentHourFloor + 5);
  await db
    .prepare(
      `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
       VALUES (?, ?, 24.0, 0.5, 42.0, 0, 25.0, 5000, 5000, ?, ?)`
    )
    .bind(cr.id, liveSampleTs, 500 * MB, 500 * MB)
    .run();

  // 30d history MUST include the live current hour immediately (zero 59-minute blind spot!)
  const h30 = await (
    await api.handleServerHistory(
      cr.id,
      new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=30d`),
      env
    )
  ).json();
  assert.equal(h30.ok, true);
  const liveBucket = h30.points.find((p) => p.bucket_ts === currentHourFloor);
  assert.ok(liveBucket, "30d history must include live un-rolled-up current hour from metrics_raw");
  assert.equal(liveBucket.rx_bytes, 500 * MB);

  // 90d history MUST apply sample-weighted averaging on 6h buckets (12.7%, NOT 50.0%!)
  const h90 = await (
    await api.handleServerHistory(
      cr.id,
      new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=90d`),
      env
    )
  ).json();
  const weightedBucket = h90.points.find((p) => p.bucket_ts === sixHourFloor);
  assert.ok(weightedBucket);
  assert.equal(weightedBucket.cpu_avg, 12.7);

  // 2. Retroactive cycle byte reconstruction when user adjusts billing_reset_day mid-month!
  // Suppose server has 90 GB accumulated since old reset_day=1, and user changes reset_day to TODAY's Shanghai day:
  // only deltas recorded since today 00:00 UTC+8 (`liveSampleTs` = 500MB + 500MB) should remain in the new cycle!
  const shToday = billing.toShanghaiParts(nowSec);
  await db
    .prepare("UPDATE servers SET last_seen_at = ?, cycle_rx_bytes = ?, cycle_tx_bytes = ? WHERE id = ?")
    .bind(nowSec, 45 * GB, 45 * GB, cr.id)
    .run();
  // Ensure `sixHourFloor` is placed 2 days ago if it fell inside today
  const twoDaysAgoSec = nowSec - 2 * 86400;
  await db
    .prepare("DELETE FROM metrics_raw WHERE server_id = ? AND ts < ?")
    .bind(cr.id, liveSampleTs)
    .run();
  await db
    .prepare("INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES (?, ?, 10, 0.1, 30, 0, 20, 100, 100, ?, ?)")
    .bind(cr.id, twoDaysAgoSec, 20 * GB, 20 * GB)
    .run();

  if (shToday.day !== 1) {
    await api.handleUpdateServer(
      cr.id,
      new Request(`https://pulse.example.com/api/v1/servers/${cr.id}`, {
        method: "PUT",
        body: JSON.stringify({ billing_reset_day: shToday.day }),
      }),
      env
    );
    const afterRecalc = await db
      .prepare("SELECT cycle_rx_bytes, cycle_tx_bytes FROM servers WHERE id = ?")
      .bind(cr.id)
      .first();
    assert.equal(afterRecalc.cycle_rx_bytes, 500 * MB);
    assert.equal(afterRecalc.cycle_tx_bytes, 500 * MB);
  }

  // 3. Decoupled offline flapping cooldown (`last_alert_at`) MUST NOT blind an immediate 85% traffic alert!
  await db
    .prepare(
      "UPDATE servers SET last_alert_at = ?, notify_retry_at = 0, traffic_alert_level = 0, last_seen_at = ?, last_sample_ts = ?, last_raw_rx_bytes = 0, last_raw_tx_bytes = 0, cycle_rx_bytes = 0, cycle_tx_bytes = 0, boot_id = 'b-prec', detected_nic = 'eth0' WHERE id = ?"
    )
    .bind(nowSec - 60, nowSec - 60, nowSec - 60, cr.id)
    .run();
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec,
            boot_id: "b-prec",
            uptime_sec: 600,
            cpu_pct: 12,
            load_1: 0.2,
            mem_used_bytes: 200 * MB,
            mem_total_bytes: 1024 * MB,
            disk_used_bytes: 2 * GB,
            disk_total_bytes: 20 * GB,
            rx_total_bytes: 45 * GB,
            tx_total_bytes: 40 * GB, // 85 GB / 100 GB = 85% >= 80%!
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  const srvAfterTraffic = await db
    .prepare("SELECT traffic_alert_level FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(
    srvAfterTraffic.traffic_alert_level,
    80,
    "recent offline last_alert_at must NOT block independent 80% traffic alert"
  );
});

test("v1.4.0 Kernel OOM edge detection, dual-stack TCP counters, multi-mount tightest disk alert, and Maintenance Mute window", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const GB = 1024 ** 3;

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        diskAlertPct: 90,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "OOM-And-Mute-Node", offline_threshold_sec: 180 }),
      }),
      env
    )
  ).json();

  const t0 = Math.floor(Date.now() / 1000) - 300;
  // 1. Baseline report with oom_kills=0, tcp_inuse=180, tcp_tw=42 -> records oom_kills=0 without alerting
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0,
            boot_id: "boot-oom-1",
            uptime_sec: 600,
            cpu_pct: 10,
            load_1: 0.2,
            mem_used_bytes: 256 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 2 * GB,
            disk_total_bytes: 20 * GB,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
            oom_kills: 0,
            tcp_inuse: 180,
            tcp_tw: 42,
            tcp_orphan: 1,
          },
        ],
      }),
    }),
    env
  );
  let resEvs = (await db.prepare("SELECT * FROM events WHERE server_id = ? AND category = 'resource'").bind(cr.id).all()).results;
  assert.equal(resEvs.length, 0);

  // 2. OOM kill happens (oom_kills: 0 -> 1 even though RAM already dropped back to 25%!) + multi-mount /data hits 94% while total disk is only 49%!
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 60,
            boot_id: "boot-oom-1",
            uptime_sec: 660,
            cpu_pct: 12,
            load_1: 0.3,
            mem_used_bytes: 256 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 99 * GB, // 99 / 220 = 45% overall!
            disk_total_bytes: 220 * GB,
            disk_mounts: [
              { path: "/", used_bytes: 5 * GB, total_bytes: 120 * GB },
              { path: "/data", used_bytes: 94 * GB, total_bytes: 100 * GB }, // 94% >= 90%!
            ],
            rx_total_bytes: 2000,
            tx_total_bytes: 2000,
            nic: "eth0",
            oom_kills: 1,
            tcp_inuse: 215,
            tcp_tw: 50,
          },
        ],
      }),
    }),
    env
  );

  resEvs = (await db.prepare("SELECT * FROM events WHERE server_id = ? AND category = 'resource' ORDER BY id ASC").bind(cr.id).all()).results;
  assert.equal(resEvs.length, 2, "both OOM edge alert and /data multi-mount disk alert must fire");
  assert.ok(resEvs[0].title.includes("OOM Kill"));
  assert.equal(resEvs[0].notified, 1);
  assert.ok(resEvs[1].title.includes("/data"));
  assert.equal(resEvs[1].notified, 1);

  const ovAfter = await (await api.handleOverview(env)).json();
  const clientSrv = ovAfter.servers.find((s) => s.id === cr.id);
  assert.equal(clientSrv.oom_kills, 1);
  assert.equal(clientSrv.tcp_inuse, 215);
  assert.equal(clientSrv.tcp_tw, 50);
  assert.equal(clientSrv.disk_mounts.length, 2);

  // 3. Maintenance Mute Window: mute for 60m -> server goes offline -> status becomes 'offline' & silent event logged,
  //    offline_notified stays 0; when mute expires while STILL offline, Cron automatically dispatches overdue offline alert!
  const muteResp = await api.handleMuteServer(
    cr.id,
    new Request(`https://pulse.example.com/api/v1/servers/${cr.id}/mute`, {
      method: "POST",
      body: JSON.stringify({ minutes: 60 }),
    }),
    env
  );
  assert.equal(muteResp.status, 200);
  const muteData = await muteResp.json();
  assert.ok(muteData.muted_until > Math.floor(Date.now() / 1000));

  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
    .bind(nowSec - 600, cr.id)
    .run();

  // Cron tick while muted -> transitions to offline silently (notified = 0, offline_notified = 0)
  await cron.runScheduledTasks(env, nowSec * 1000);
  let srvMuted = await db.prepare("SELECT status, offline_notified FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srvMuted.status, "offline");
  assert.equal(srvMuted.offline_notified, 0);
  const silentOffEv = await db
    .prepare("SELECT notified, detail FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
    .bind(cr.id)
    .first();
  assert.equal(silentOffEv.notified, 0);
  assert.ok(silentOffEv.detail.includes("维护静音期"));

  // Advance past mute window (`nowSec + 3700`) while node is STILL offline -> Cron automatically fires overdue alert!
  await cron.runScheduledTasks(env, (nowSec + 3700) * 1000);
  srvMuted = await db.prepare("SELECT status, offline_notified FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srvMuted.offline_notified, 1);
});

test("v1.4.0 Multi-channel push (Bark / Feishu HMAC / DingTalk HMAC / Discord / Ntfy UTF-8 JSON), Weekly Digest, FinOps & Upgrade JSONC parser", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    SESSION_SECRET: "v140-vault-secret-key-for-five-channels-998877",
    ADMIN_PASSWORD: "StrongPassword!2026",
    ALERT_EMAIL_PROVIDER: "none",
  };

  // 1. Anti-SSRF validation on self-hostable Bark & Ntfy + official domain lock on Feishu/DingTalk/Discord
  assert.equal(notify.validateBarkWebhookUrl("https://127.0.0.1/deviceKey12345").ok, false);
  assert.equal(notify.validateBarkWebhookUrl("http://api.day.app/deviceKey12345").ok, false);
  assert.equal(notify.validateBarkWebhookUrl("https://bark.example.com/mySecretDeviceKey99").ok, true);
  assert.equal(notify.validateFeishuWebhookUrl("https://evil.example.com/open-apis/bot/v2/hook/abcdef1234").ok, false);
  assert.equal(notify.validateFeishuWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abcdef123456").ok, true);
  assert.equal(notify.validateDingTalkWebhookUrl("https://oapi.dingtalk.com/robot/send?access_token=abcdefghijklmnop1234").ok, true);
  assert.equal(notify.validateDiscordWebhookUrl("https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz012345").ok, true);
  assert.equal(notify.validateNtfyTopicUrl("https://169.254.169.254/mytopic").ok, false);
  assert.equal(notify.validateNtfyTopicUrl("https://ntfy.sh/qp_secret_topic_01").ok, true);

  // 2. Save all 5 encrypted channels via panel + weeklyDigestEnabled
  const saveResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        barkEnabled: true,
        barkWebhookUrl: "https://api.day.app/BarkDeviceSecretKey1234",
        feishuEnabled: true,
        feishuWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/feishuHookToken8899",
        feishuSignSecret: "feishuSignKeyAbc123",
        dingtalkEnabled: true,
        dingtalkWebhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=dingtalkTokenSecret123456",
        dingtalkSignSecret: "SECdingtalkSecret9988",
        discordEnabled: true,
        discordWebhookUrl: "https://discord.com/api/webhooks/123456789012345678/discordWebhookTokenSecretAbcdef1234",
        ntfyEnabled: true,
        ntfyTopicUrl: "https://ntfy.sh/qp_private_topic_7788",
        ntfyToken: "tk_ntfySecretBearerToken9900",
        weeklyDigestEnabled: true,
      }),
    }),
    env
  );
  assert.equal(saveResp.status, 200);
  const saveText = await saveResp.text();
  assert.ok(!saveText.includes("BarkDeviceSecretKey1234"), "vault secret must never echo in API response");
  assert.ok(!saveText.includes("qp_private_topic_7788"), "ntfy secret topic must never echo in API response");

  // 3. Dispatch across all 5 channels simultaneously and verify payloads, HMAC signatures, and UTF-8 JSON headers
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const headers = new Headers(init?.headers || {});
    const body = JSON.parse(String(init?.body || "{}"));
    captured.push({ url: u, headers, body });
    if (u.includes("api.day.app")) return new Response(JSON.stringify({ code: 200 }), { status: 200 });
    if (u.includes("open.feishu.cn")) return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    if (u.includes("oapi.dingtalk.com")) return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    if (u.includes("discord.com")) return new Response(null, { status: 204 });
    if (u === "https://ntfy.sh" || u === "https://ntfy.sh/") {
      return new Response(JSON.stringify({ id: "ntfy1" }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  try {
    // Seed 1 online server and trigger manual Weekly Digest via API
    const cr = await (
      await api.handleCreateServer(
        new Request("https://pulse.example.com/api/v1/servers", {
          method: "POST",
          body: JSON.stringify({
            name: "Tokyo-Digest-Node",
            expiry_date: "2026-12-28",
            price_label: "$36/yr",
          }),
        }),
        env
      )
    ).json();
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare("UPDATE servers SET status = 'online', created_at = ?, last_seen_at = ? WHERE id = ?")
      .bind(nowSec - 3600, nowSec - 10, cr.id)
      .run();
    await db
      .prepare(
        "INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES (?, ?, 10, 0.1, 30, 0, 20, 100, 100, 1000, 1000)"
      )
      .bind(cr.id, nowSec - 30)
      .run();

    const digestResp = await api.handleSendDigestNow(env);
    assert.equal(digestResp.status, 200);
    const digestJson = await digestResp.json();
    assert.equal(digestJson.ok, true);
    assert.equal(digestJson.result.channel, "bark+feishu+dingtalk+discord+ntfy");
    assert.equal(captured.length, 5);

    const feishuCall = captured.find((c) => c.url.includes("open.feishu.cn"));
    assert.equal(feishuCall.body.msg_type, "interactive");
    assert.equal(typeof feishuCall.body.sign, "string");
    assert.ok(feishuCall.body.sign.length > 16);

    const dingCall = captured.find((c) => c.url.includes("oapi.dingtalk.com"));
    assert.ok(dingCall.url.includes("&timestamp=") && dingCall.url.includes("&sign="));

    const ntfyCall = captured.find((c) => c.url.startsWith("https://ntfy.sh"));
    assert.equal(ntfyCall.body.topic, "qp_private_topic_7788");
    assert.ok(ntfyCall.body.title.includes("[每周健康摘要]")); // Chinese title safely in UTF-8 JSON body!
    assert.equal(ntfyCall.headers.get("Authorization"), "Bearer tk_ntfySecretBearerToken9900");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. FinOps multi-currency parser & summary
  assert.equal(webFormat.parsePriceLabel("永久免费").status, "free");
  const usdYr = webFormat.parsePriceLabel("$36/yr");
  assert.equal(usdYr.currency, "USD");
  assert.equal(usdYr.periodMonths, 12);
  assert.equal(usdYr.monthlyInCurrency, 3);

  const cnyTri = webFormat.parsePriceLabel("¥299/三年");
  assert.equal(cnyTri.currency, "CNY");
  assert.equal(cnyTri.periodMonths, 36);

  const hkdMo = webFormat.parsePriceLabel("HK$50/月");
  assert.equal(hkdMo.currency, "HKD");
  assert.equal(hkdMo.monthlyInCurrency, 50);

  const finSummary = webFormat.computeFleetFinOpsSummary(
    [
      { name: "N1", price_label: "$36/yr", days_until_expiry: 12 },
      { name: "N2", price_label: "¥20/月", days_until_expiry: 90 },
      { name: "N3", price_label: "永久免费", days_until_expiry: null },
    ],
    { USD: 7.0 }
  );
  // $3/mo * 7.0 = ¥21/mo + ¥20/mo = ¥41/mo => ¥492/yr; 30d renewal = N1 ($36 * 7.0 = ¥252)
  assert.equal(finSummary.monthlyTotalCny, 41);
  assert.equal(finSummary.yearlyTotalCny, 492);
  assert.equal(finSummary.pricedCount, 2);
  assert.equal(finSummary.freeCount, 1);
  assert.equal(finSummary.renewals30dCount, 1);
  assert.equal(finSummary.renewals30dAmountCny, 252);

  // 5. Upgrade script JSONC parser handles comments + URLs inside strings cleanly and detects template placeholders
  const exampleRaw = readFileSync(resolve(root, "wrangler.example.jsonc"), "utf-8");
  const parsedMeta = upgradeHelper.extractWranglerUpgradeMeta(exampleRaw);
  assert.equal(parsedMeta.dbName, "quietpulse-db");
  assert.equal(upgradeHelper.isPlaceholderDatabaseId(parsedMeta.dbId), true);
  assert.equal(upgradeHelper.isPlaceholderDatabaseId("REPLACE_WITH_YOUR_UUID"), true);
  assert.equal(upgradeHelper.isPlaceholderDatabaseId("a1b2c3d4-e5f6-4789-abcd-0123456789ef"), false);
});

test("Web i18n integrity: every STATIC_ID_HTML and PLACEHOLDER_MAP key in i18n.ts exists in web/index.html", () => {
  const html = readFileSync(resolve(root, "web/index.html"), "utf-8");
  const i18nSrc = readFileSync(resolve(root, "web/i18n.ts"), "utf-8");
  const keyMatches = [...i18nSrc.matchAll(/^\s*"([a-z0-9-]+)":\s*\{/gm)].map((m) => m[1]);
  assert.ok(keyMatches.length >= 60, `expected >= 60 i18n DOM keys, got ${keyMatches.length}`);
  for (const id of keyMatches) {
    assert.ok(
      html.includes(`id="${id}"`),
      `web/i18n.ts translates DOM id="${id}" which does not exist in web/index.html`
    );
  }
});

test("POSIX sh installer supports Linux systemd/OpenRC, OpenWrt procd, FreeBSD rc.d, and wget/fetch fallback without bashisms", async () => {
  const db = createTestD1();
  const env = { DB: db };
  const resp = await workerEntry.fetch(new Request("https://pulse.example.com/install-agent.sh"), env);
  assert.equal(resp.status, 200);
  const script = await resp.text();

  assert.ok(script.startsWith("#!/bin/sh\n"), "installer must use portable #!/bin/sh shebang");
  assert.ok(!script.includes("[[ "), "installer must not contain bash [[ ... ]] conditionals");
  assert.ok(!script.includes("CURL_AUTH_ARGS=("), "installer must not contain bash array syntax");
  assert.ok(script.includes("USE_PROCD=1") && script.includes("/etc/rc.common"), "must support OpenWrt procd");
  assert.ok(script.includes("/usr/local/etc/rc.d/qp_agent") && script.includes("freebsd_rc"), "must support FreeBSD rc.d");
  assert.ok(script.includes("wget -q") && script.includes("fetch -q"), "must fall back cleanly to wget / FreeBSD fetch");
  assert.ok(script.includes('BIN_NAME="qp-agent-${OS_SLUG}-${ARCH}"'), "must select Linux or FreeBSD static binary");
});

function runInstallerShell(t, lines) {
  const gitShell = join(process.env.ProgramFiles || "C:/Program Files", "Git", "bin", "sh.exe");
  const shell = process.platform === "win32" && existsSync(gitShell) ? gitShell : "sh";
  const result = spawnSync(shell, ["-eu"], { encoding: "utf8", input: lines.join("\n") });
  if (process.platform === "win32" && result.error?.code === "ENOENT") {
    t.skip("POSIX sh unavailable");
    return;
  }
  assert.ifError(result.error);
  return result;
}

test("batch upgrade stops on failure and uses only supported Agent options", (t) => {
  const command = webFormat.buildBatchUpgradeCommand("https://pulse.example.com");
  assert.doesNotMatch(command, /qp-agent\s+--version/);
  const mocks = [
    'set +e',
    'ssh() { echo "host $1"; [ "$failure" != ssh ] && (eval "$2"); }',
    'curl() { [ "$failure" = empty ] && return 0; echo "installer"; [ "$failure" != download ]; }',
    'sudo() { read -r script && [ "$script" = installer ] && [ "$*" = "sh -s -- --upgrade-only" ] && [ "$failure" != install ]; }',
    'PATH=/no-external-commands',
  ];
  for (const failure of ["none", "ssh", "empty", "download", "install"]) {
    const result = runInstallerShell(t, [...mocks, "failure=" + failure, command]);
    if (!result) return;
    assert.equal(result.status === 0, failure === "none", result.stderr);
    assert.ok(result.stdout.includes("host host1"));
    assert.equal(result.stdout.includes("host host2"), failure === "none");
  }
});

// Expand the installer's service templates with the same nounset mode as /bin/sh.
// Variables belonging to the init system must survive until the service starts.
for (const [init, header] of [["OpenRC", "#!/sbin/openrc-run"], ["FreeBSD", "#!/bin/sh\n# PROVIDE: qp_agent"]]) {
  test(`installer renders a working ${init} service under set -u`, (t) => {
    const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
    const template = [...script.matchAll(/<<EOF\n([\s\S]*?)\nEOF\n/g)].find(([, body]) => body.startsWith(header));
    assert.ok(template, `Missing ${init} service template`);
    const render = runInstallerShell(t, [
      "AGENT_BIN=/usr/local/bin/qp-agent", "QP_USER=qpagent", "QP_GROUP=qpagent", "cat " + template[0],
    ]);
    if (!render) return;
    assert.equal(render.status, 0, render.stderr);
    const service = render.stdout;
    assert.ok(service.includes("/usr/local/bin/qp-agent"));
    if (init === "OpenRC") {
      assert.ok(service.includes('pidfile="/run/${RC_SVCNAME}.pid"'));
      assert.ok(service.includes('command_user="qpagent:qpagent"'));
      assert.ok(service.includes('key="${line%%=*}"'));
      assert.ok(service.includes('val="${line#*=}"'));
      assert.ok(service.includes('export "${key}=${val}"'));
    } else {
      assert.ok(service.includes(': ${qp_agent_enable:="YES"}'));
      assert.ok(service.includes('pidfile="/var/run/${name}.pid"'));
      assert.ok(service.includes('-P ${pidfile} -u qpagent'));
      assert.ok(service.includes('run_rc_command "$1"'));
    }
  });
}

test("Bilingual English alert templates (alertLocale='en') format Offline, OOM, Traffic, and Weekly Digest in English", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    SESSION_SECRET: "en-locale-vault-secret-1234567890",
    ADMIN_PASSWORD: "StrongPassword!2026",
    ALERT_EMAIL_PROVIDER: "none",
  };

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        alertLocale: "en",
        provider: "none",
        ntfyEnabled: true,
        ntfyTopicUrl: "https://ntfy.sh/qp_en_test_topic",
        resourceAlertsEnabled: true,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "London-Edge",
          region_code: "GB",
          region_label: "London",
          monthly_quota_gb: 100,
          offline_threshold_sec: 180,
        }),
      }),
      env
    )
  ).json();

  const sentPayloads = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sentPayloads.push(JSON.parse(String(init?.body || "{}")));
    return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
  };

  try {
    const t0 = Math.floor(Date.now() / 1000) - 300;
    const GB = 1024 ** 3;
    // Baseline
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: t0,
              boot_id: "b-en-1",
              uptime_sec: 500,
              cpu_pct: 5,
              load_1: 0.1,
              mem_used_bytes: 200 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 2 * GB,
              disk_total_bytes: 20 * GB,
              rx_total_bytes: 0,
              tx_total_bytes: 0,
              nic: "eth0",
              oom_kills: 0,
            },
          ],
        }),
      }),
      env
    );

    // Trigger OOM + 85% traffic in English
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: t0 + 60,
              boot_id: "b-en-1",
              uptime_sec: 560,
              cpu_pct: 8,
              load_1: 0.2,
              mem_used_bytes: 200 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 2 * GB,
              disk_total_bytes: 20 * GB,
              rx_total_bytes: 45 * GB,
              tx_total_bytes: 40 * GB,
              nic: "eth0",
              oom_kills: 2,
            },
          ],
        }),
      }),
      env
    );

    assert.equal(sentPayloads.length, 2);
    assert.ok(sentPayloads.some((p) => p.title.includes("[Traffic 80%]") && p.message.includes("Summary:")));
    assert.ok(sentPayloads.some((p) => p.title.includes("[OOM Kill]") && p.message.includes("New OOM kills: +2")));

    // Weekly Digest in English
    sentPayloads.length = 0;
    const digResp = await api.handleSendDigestNow(env);
    assert.equal(digResp.status, 200);
    assert.equal(sentPayloads.length, 1);
    assert.ok(sentPayloads[0].title.includes("[Weekly Health Digest]"));
    assert.ok(sentPayloads[0].message.includes("Fleet status:"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Zero-dependency WebAuthn / Passkey end-to-end registration, cryptographic ES256 P-256 login, signCount clone rejection & tampering defense", async () => {
  auth.resetLoginRateLimiterForTest();
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "StrongPassword!2026",
    SESSION_SECRET: "passkey-test-session-secret-0123456789",
  };

  // Helper: minimal CBOR encoder for test authenticator attestationObject & COSE_Key
  function cborUint(major, val) {
    const m = major << 5;
    if (val < 24) return new Uint8Array([m | val]);
    if (val < 256) return new Uint8Array([m | 24, val]);
    return new Uint8Array([m | 25, (val >> 8) & 0xff, val & 0xff]);
  }
  function cborNeg(negVal) {
    // CBOR major 1 encodes -1 - n => n = -1 - negVal
    return cborUint(1, -1 - negVal);
  }
  function cborBstr(bytes) {
    const h = cborUint(2, bytes.length);
    const out = new Uint8Array(h.length + bytes.length);
    out.set(h, 0);
    out.set(bytes, h.length);
    return out;
  }
  function cborTstr(str) {
    const b = new TextEncoder().encode(str);
    const h = cborUint(3, b.length);
    const out = new Uint8Array(h.length + b.length);
    out.set(h, 0);
    out.set(b, h.length);
    return out;
  }
  function concatAll(...parts) {
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
  function p1363ToDer(sig64) {
    const encodeInt = (raw32) => {
      let i = 0;
      while (i < raw32.length - 1 && raw32[i] === 0) i++;
      let body = raw32.slice(i);
      if (body[0] & 0x80) {
        const pad = new Uint8Array(body.length + 1);
        pad.set(body, 1);
        body = pad;
      }
      return concatAll(new Uint8Array([0x02, body.length]), body);
    };
    const rDer = encodeInt(sig64.slice(0, 32));
    const sDer = encodeInt(sig64.slice(32, 64));
    return concatAll(new Uint8Array([0x30, rDer.length + sDer.length]), rDer, sDer);
  }

  // 1. Authenticate admin session cookie first
  const { cookie } = await auth.createSessionCookie(env, true);
  const sessionCookie = cookie.split(";")[0];

  // 2. Request WebAuthn registration options (MUST reject missing or wrong current_password with 401!)
  const regNoPwd = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano" }),
    }),
    env
  );
  assert.equal(regNoPwd.status, 401);

  const regWrongPwd = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano", current_password: "WrongPassword!" }),
    }),
    env
  );
  assert.equal(regWrongPwd.status, 401);

  const regOptResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano", current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(regOptResp.status, 200);
  const regOptData = await regOptResp.json();
  assert.equal(regOptData.ok, true);
  assert.equal(regOptData.options.rp.id, "pulse.example.com");

  // 3. Generate a real P-256 hardware authenticator keypair via Web Crypto
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const xBytes = auth.fromBase64Url(jwk.x);
  const yBytes = auth.fromBase64Url(jwk.y);
  const credIdBytes = crypto.getRandomValues(new Uint8Array(32));
  const credIdB64 = auth.toBase64Url(credIdBytes);

  // Build COSE_Key map: { 1: 2, 3: -7, -1: 1, -2: x, -3: y }
  const coseKey = concatAll(
    cborUint(5, 5),
    cborUint(0, 1), cborUint(0, 2),
    cborUint(0, 3), cborNeg(-7),
    cborNeg(-1), cborUint(0, 1),
    cborNeg(-2), cborBstr(xBytes),
    cborNeg(-3), cborBstr(yBytes)
  );

  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pulse.example.com"))
  );
  const flags = new Uint8Array([0x45]); // UP(0x01) | UV(0x04) | AT(0x40)
  const signCount1 = new Uint8Array([0, 0, 0, 1]);
  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array([0, credIdBytes.length]);
  const authDataReg = concatAll(rpIdHash, flags, signCount1, aaguid, credLen, credIdBytes, coseKey);

  // Build attestationObject CBOR map: { "fmt": "none", "authData": authDataReg }
  const attObj = concatAll(
    cborUint(5, 2),
    cborTstr("fmt"), cborTstr("none"),
    cborTstr("authData"), cborBstr(authDataReg)
  );
  const clientDataReg = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.create",
      challenge: regOptData.options.challenge,
      origin: "https://pulse.example.com",
      crossOrigin: false,
    })
  );

  // 4. Verify & store Passkey registration
  const regVerResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-verify", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        challenge_id: regOptData.challenge_id,
        id: credIdB64,
        client_data_json: auth.toBase64Url(clientDataReg),
        attestation_object: auth.toBase64Url(attObj),
        label: "YubiKey 5C Nano",
      }),
    }),
    env
  );
  assert.equal(regVerResp.status, 200);
  const regVerJson = await regVerResp.json();
  assert.equal(regVerJson.passkeys.length, 1);
  assert.equal(regVerJson.passkeys[0].label, "YubiKey 5C Nano");

  // 5. Unauthenticated Passkey login ceremony (real ECDSA P-256 ASN.1 DER signature)
  const loginOptResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: "{}",
    }),
    env
  );
  assert.equal(loginOptResp.status, 200);
  const loginOpt = await loginOptResp.json();
  assert.equal(loginOpt.options.allowCredentials[0].id, credIdB64);

  const authDataLogin = concatAll(rpIdHash, new Uint8Array([0x05]), new Uint8Array([0, 0, 0, 2])); // signCount = 2 > 1
  const clientDataLogin = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin));
  const signedPayload = concatAll(authDataLogin, clientHash);
  const rawP1363Sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, signedPayload)
  );
  const derSig = p1363ToDer(rawP1363Sig);

  // Tampered signature MUST fail with 401
  const tamperedSig = new Uint8Array(derSig);
  tamperedSig[tamperedSig.length - 1] ^= 0xff;
  const badSigResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin),
        signature: auth.toBase64Url(tamperedSig),
      }),
    }),
    env
  );
  assert.equal(badSigResp.status, 401);

  // Single-use challenge was burned on the failed attempt -> replaying the same challenge_id with valid sig MUST also fail!
  const replayChalResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin),
        signature: auth.toBase64Url(derSig),
      }),
    }),
    env
  );
  assert.equal(replayChalResp.status, 401);

  // Fresh challenge + authentic signature -> 200 OK + issues HttpOnly qp_session cookie!
  const loginOpt2 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: "{}",
      }),
      env
    )
  ).json();
  const clientDataLogin2 = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt2.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const clientHash2 = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin2));
  const sig2 = p1363ToDer(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        kp.privateKey,
        concatAll(authDataLogin, clientHash2)
      )
    )
  );
  const goodLoginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt2.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin2),
        signature: auth.toBase64Url(sig2),
      }),
    }),
    env
  );
  assert.equal(goodLoginResp.status, 200);
  const issuedSetCookie = goodLoginResp.headers.get("Set-Cookie") || "";
  assert.ok(issuedSetCookie.includes("qp_session=") && issuedSetCookie.includes("HttpOnly"));

  // Clone detection: non-increasing signCount (2 <= 2) MUST be rejected!
  const loginOpt3 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: "{}",
      }),
      env
    )
  ).json();
  const clientDataLogin3 = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt3.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const sig3 = p1363ToDer(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        kp.privateKey,
        concatAll(
          authDataLogin,
          new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin3))
        )
      )
    )
  );
  const clonedResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt3.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin), // signCount is STILL 2!
        client_data_json: auth.toBase64Url(clientDataLogin3),
        signature: auth.toBase64Url(sig3),
      }),
    }),
    env
  );
  assert.equal(clonedResp.status, 401);
  const clonedJson = await clonedResp.json();
  assert.ok(clonedJson.error.includes("计数器"));

  // Delete Passkey requires current_password confirmation & returns rp_id/user_id for Signal API sync
  const delNoPwdResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/passkeys/${credIdB64}`, {
      method: "DELETE",
      headers: { Cookie: sessionCookie, Origin: "https://pulse.example.com" },
    }),
    env
  );
  assert.equal(delNoPwdResp.status, 401);

  const delResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/passkeys/${credIdB64}`, {
      method: "DELETE",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(delResp.status, 200);
  const delJson = await delResp.json();
  assert.equal(delJson.passkeys.length, 0);
  assert.equal(delJson.rp_id, "pulse.example.com");
  assert.ok(/^[A-Za-z0-9_-]+$/.test(delJson.user_id) && delJson.user_id.length % 4 !== 1);

  // 6. Security hardening: missing Origin rejected (403, 0 D1 reads), challenge flood rate-limited (429, 0 D1 reads),
  //    and 127.0.0.1 clearly guided to http://localhost
  auth.resetLoginRateLimiterForTest();
  const forbiddenDb = {
    prepare() {
      throw new Error("D1 must not be touched when rejected before auth/rate-limit");
    },
  };
  const noOriginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.77", "Content-Type": "application/json" },
      body: "{}",
    }),
    { ...env, DB: forbiddenDb }
  );
  assert.equal(noOriginResp.status, 403);

  for (let i = 0; i < 12; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "198.51.100.88",
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      env
    );
    assert.equal(r.status, 404);
  }
  const throttledResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.88",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    { ...env, DB: forbiddenDb }
  );
  assert.equal(throttledResp.status, 429);
  assert.ok(Number(throttledResp.headers.get("Retry-After")) >= 1);

  const loopbackIpRp = passkey.resolveRpIdAndOrigin(new Request("http://127.0.0.1:8788/api/v1/auth/passkeys"));
  assert.equal(loopbackIpRp.ok, false);
  assert.ok(loopbackIpRp.error.includes("localhost"));
  const localhostRp = passkey.resolveRpIdAndOrigin(new Request("http://localhost:8788/api/v1/auth/passkeys"));
  assert.equal(localhostRp.ok, true);
  assert.equal(localhostRp.rpId, "localhost");
});

test("Privacy-first upstream update check: SSRF-safe repo validation, anonymous edge proxy, Isolate cache, auth guard & opt-in weekly digest hook", async () => {
  updates.resetUpdateCheckCache();

  // 1. Env controls & repo validation (blocks path traversal / URL injection)
  assert.equal(updates.isUpdateCheckEnabled({}), true);
  assert.equal(updates.isUpdateCheckEnabled({ UPDATE_CHECK_ENABLED: "false" }), false);
  assert.equal(updates.isUpdateCheckEnabled({ UPDATE_CHECK_ENABLED: "0" }), false);
  assert.equal(updates.resolveUpstreamRepo({}), "yfladgit/QuietPulse");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "acme/my-fork" }), "acme/my-fork");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "evil.com/a/b" }), "yfladgit/QuietPulse");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "../etc/passwd" }), "yfladgit/QuietPulse");
  assert.equal(updates.isStableSemverTag("v1.5.0"), true);
  assert.equal(updates.isStableSemverTag("v1.5.0-beta.1"), false);
  assert.equal(updates.compareSemver("v1.5.0", "1.4.1"), 1);
  assert.equal(updates.compareSemver("1.4.1", "v1.4.1"), 0);

  // HTML/XSS stripping on untrusted release notes
  const cleanLines = updates.sanitizeReleaseNotesSummary(
    "## What's Changed\n- <script>alert(1)</script>**Passkey** hardening\n- Fix `upgrade.mjs`\nFull Changelog: https://example.com"
  );
  assert.equal(cleanLines.length, 2);
  assert.ok(!cleanLines[0].includes("<script>"));
  assert.ok(cleanLines[0].includes("Passkey hardening"));

  // 2. Disabled via env -> strictly zero outbound fetch calls
  let fetchCalls = 0;
  const disabledRes = await updates.checkUpstreamRelease(
    { UPDATE_CHECK_ENABLED: "false" },
    {
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch when disabled");
      },
    }
  );
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.enabled, false);
  assert.equal(fetchCalls, 0);

  // 3. Authoritative github.com/releases/latest 302 Location + releases.atom enrichment (zero api.github.com 60/hr limit)
  const capturedUrls = [];
  const capturedRedirects = [];
  const mockFetchNewer = async (url, init) => {
    fetchCalls += 1;
    const u = String(url);
    capturedUrls.push(u);
    capturedRedirects.push(init?.redirect || "");
    if (u.endsWith("/releases/latest")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9" },
      });
    }
    if (u.endsWith("/releases.atom")) {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v9.9.9</id>
    <updated>2026-12-30T12:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9"/>
    <title>QuietPulse v9.9.9</title>
    <content type="html">&lt;h2&gt;What&#39;s Changed&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;&lt;b&gt;Zero-RCE&lt;/b&gt; edge update check&lt;/li&gt;&lt;li&gt;Improved FinOps&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`,
        { status: 200, headers: { "Content-Type": "application/atom+xml" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  };
  const t0 = 1_800_000_000_000;
  const fresh = await updates.checkUpstreamRelease({}, { fetchImpl: mockFetchNewer, nowMs: t0 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.update_available, true);
  assert.equal(fresh.latest_version, "9.9.9");
  assert.equal(fresh.published_at, "2026-12-30T12:00:00Z");
  assert.equal(fresh.cached, false);
  assert.deepEqual(capturedUrls, [
    "https://github.com/yfladgit/QuietPulse/releases/latest",
    "https://github.com/yfladgit/QuietPulse/releases.atom",
  ]);
  assert.deepEqual(capturedRedirects, ["manual", "manual"]);
  assert.equal(fresh.release_url, "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9");
  assert.ok(fresh.summary_lines[0].includes("Zero-RCE edge update check"));
  assert.ok(!fresh.summary_lines[0].includes("<b>"));
  assert.equal(fetchCalls, 2);

  const cachedRes = await updates.checkUpstreamRelease({}, { fetchImpl: mockFetchNewer, nowMs: t0 + 60_000 });
  assert.equal(cachedRes.cached, true);
  assert.equal(fetchCalls, 2);

  // Untrusted external redirect Location MUST be rejected (strict github.com/<repo>/releases/tag/ allowlist)
  updates.resetUpdateCheckCache();
  const redirRes = await updates.checkUpstreamRelease(
    {},
    {
      fetchImpl: async () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/releases/tag/v9.9.9" } }),
    }
  );
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.update_available, false);

  // Prerelease tag in Location is rejected
  updates.resetUpdateCheckCache();
  const preRes = await updates.checkUpstreamRelease(
    {},
    {
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9-rc.1" },
        }),
    }
  );
  assert.equal(preRes.ok, false);
  assert.equal(preRes.update_available, false);

  // 4. Router auth protection (401 with zero D1 reads) + settings project meta + backup roundtrip
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "upd-test-password-2026",
    SESSION_SECRET: "upd-session-secret-0123456789abcdef0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
    UPDATE_CHECK_ENABLED: "false",
    UPDATE_CHECK_REPO: "acme/quietpulse-fork",
  };
  const unauthResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/update-check"),
    env
  );
  assert.equal(unauthResp.status, 401);

  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookie = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];

  const getSetResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/settings", { headers: { Cookie: cookie } }),
    env
  );
  assert.equal(getSetResp.status, 200);
  const setJson = await getSetResp.json();
  assert.equal(setJson.project.update_check_enabled, false);
  assert.equal(setJson.project.repo, "acme/quietpulse-fork");
  assert.equal(setJson.notify.weeklyDigestCheckUpdates, false);

  const authedUpdResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/update-check", { headers: { Cookie: cookie } }),
    env
  );
  assert.equal(authedUpdResp.status, 200);
  const authedUpd = await authedUpdResp.json();
  assert.equal(authedUpd.enabled, false);

  // Save weeklyDigestCheckUpdates=true and confirm backup export/import preserves it
  const putResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      headers: { Cookie: cookie, Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "console",
        enabled: true,
        weeklyDigestEnabled: true,
        weeklyDigestCheckUpdates: true,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putJson = await putResp.json();
  assert.equal(putJson.notify.weeklyDigestCheckUpdates, true);

  const expResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/backup/export", { headers: { Cookie: cookie } }),
    env
  );
  const expJson = await expResp.json();
  assert.equal(expJson.notify.weeklyDigestCheckUpdates, true);

  // 5. Weekly digest opt-in update check: zero GitHub fetch when disabled; appends notice when enabled
  const origFetch = globalThis.fetch;
  let globalGhCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith("https://github.com/")) {
        globalGhCalls += 1;
        if (u.endsWith("/releases/latest")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9" },
          });
        }
        return new Response("", { status: 404 });
      }
      return origFetch(url, init);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        `INSERT INTO servers (id, name, region_code, token_hash, status, last_seen_at, created_at, updated_at)
         VALUES ('upd-node', 'Upd-Node', 'JP', 'hash_upd_node', 'online', ?, ?, ?)`
      )
      .bind(nowSec - 20, nowSec - 3600, nowSec)
      .run();

    // Case A: UPDATE_CHECK_ENABLED="false" -> 0 GitHub calls even though weeklyDigestCheckUpdates=true
    updates.resetUpdateCheckCache();
    await cron.dispatchWeeklyHealthDigest(env, undefined, nowSec, true);
    assert.equal(globalGhCalls, 0);

    // Case B: enabled in env + opted in -> queries github.com releases/latest (+ best-effort atom) during weekly digest
    updates.resetUpdateCheckCache();
    const envEnabled = { ...env, UPDATE_CHECK_ENABLED: "true", UPDATE_CHECK_REPO: "yfladgit/QuietPulse" };
    await cron.dispatchWeeklyHealthDigest(envEnabled, undefined, nowSec, true);
    assert.ok(globalGhCalls >= 1);
  } finally {
    globalThis.fetch = origFetch;
    updates.resetUpdateCheckCache();
  }
});

test("Hardening audit: PK-scoped weekly digest, streaming chunked body cap, reorder/enroll 413, and global Passkey challenge cap", async () => {
  auth.resetLoginRateLimiterForTest();

  // 1. Weekly digest uses PK-scoped server_id IN (...) queries (zero full-table SCAN) and chunks >50 servers cleanly
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "audit-hardening-password-2026",
    SESSION_SECRET: "audit-hardening-session-secret-0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  const hourlyDigestPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN SELECT server_id, SUM(samples) AS cnt FROM metrics_hourly WHERE server_id IN ('s1','s2') AND hour_ts >= 100 AND hour_ts < 200 GROUP BY server_id"
    )
    .all();
  assert.ok(
    hourlyDigestPlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND hour_ts>? AND hour_ts<?)"))
  );
  const rawDigestPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN SELECT server_id, COUNT(*) AS cnt FROM metrics_raw WHERE server_id IN ('s1','s2') AND ts >= 100 GROUP BY server_id"
    )
    .all();
  assert.ok(
    rawDigestPlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND ts>?)"))
  );

  // Seed 52 servers (> ROLLUP_SERVER_CHUNK_SIZE=50) with live + hourly samples across both chunks
  const nowSec = Math.floor(Date.UTC(2026, 11, 21, 10, 30, 0) / 1000); // 18:30 UTC+8
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  const createdAt = nowSec - 7200; // 2 hours old -> expected 120 samples per server
  const seedStmts = [];
  for (let i = 1; i <= 52; i++) {
    const id = `srv-${String(i).padStart(2, "0")}`;
    seedStmts.push(
      db
        .prepare(
          `INSERT INTO servers (id, name, region_code, token_hash, status, report_interval_sec, last_seen_at, created_at, updated_at)
           VALUES (?, ?, 'JP', ?, 'online', 60, ?, ?, ?)`
        )
        .bind(id, `Node-${i}`, `tokhash_${id}`, nowSec - 15, createdAt, nowSec),
      db
        .prepare(
          `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
           VALUES (?, ?, 60, 10, 20, 30, 40, 25, 100, 100, 1000, 1000)`
        )
        .bind(id, currentHourFloor - 3600),
      db
        .prepare(
          `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
           VALUES (?, ?, 12, 0.2, 30, 0, 25, 100, 100, 500, 500)`
        )
        .bind(id, currentHourFloor + 60)
    );
  }
  await db.batch(seedStmts);

  queryLog.length = 0;
  const digestRes = await cron.dispatchWeeklyHealthDigest(env, undefined, nowSec, true);
  assert.equal(digestRes.sent, true);
  // Every query against metrics_hourly / metrics_raw MUST be PK-scoped with server_id IN (...)
  const timeSeriesQueries = queryLog.filter((q) => /FROM\s+metrics_(hourly|raw)\b/i.test(q));
  assert.equal(timeSeriesQueries.length, 4); // 2 chunks * (hourly + raw)
  for (const q of timeSeriesQueries) {
    assert.ok(q.includes("WHERE server_id IN ("), `Expected PK-scoped query, got: ${q}`);
  }
  // 61 actual samples / 120 expected samples = 50.8% availability across all 52 nodes (both chunks merged!)
  assert.ok(digestRes.summary.includes("50.8%"), `Unexpected digest summary: ${digestRes.summary}`);

  // 2. Streaming chunked readBoundedJson aborts early on oversized stream WITHOUT buffering entire payload
  let chunksPulled = 0;
  const chunk8k = new Uint8Array(8192).fill(0x61); // 'a'
  const oversizedStream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(chunk8k);
    },
  });
  const chunkedReq = new Request("https://pulse.example.com/api/v1/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: oversizedStream,
    duplex: "half",
  });
  const boundedRes = await auth.readBoundedJson(chunkedReq, 32 * 1024);
  assert.equal(boundedRes.ok, false);
  assert.equal(boundedRes.status, 413);
  assert.ok(chunksPulled <= 6, `Stream should have cancelled early, pulled ${chunksPulled} chunks`);

  // Multi-byte UTF-8 JSON split mid-character across ReadableStream chunks decodes losslessly
  const utf8Bytes = new TextEncoder().encode(JSON.stringify({ note: "静默脉搏-测试" }));
  const splitIdx = utf8Bytes.indexOf(0xe9) + 1; // intentionally cut inside first 3-byte Chinese UTF-8 sequence
  const splitStream = new ReadableStream({
    start(controller) {
      controller.enqueue(utf8Bytes.slice(0, splitIdx));
      controller.enqueue(utf8Bytes.slice(splitIdx));
      controller.close();
    },
  });
  const splitReq = new Request("https://pulse.example.com/api/v1/test", {
    method: "POST",
    body: splitStream,
    duplex: "half",
  });
  const splitParsed = await auth.readBoundedJson(splitReq, 4096);
  assert.equal(splitParsed.ok, true);
  assert.equal(splitParsed.data.note, "静默脉搏-测试");

  // handleReorderServers (>64 KiB) & handleCreateEnrollToken (>16 KiB) enforce 413, while empty enroll body still works
  const bigReorder = await api.handleReorderServers(
    new Request("https://pulse.example.com/api/v1/servers/reorder", {
      method: "POST",
      body: JSON.stringify({ ids: [ "a".repeat(70 * 1024) ] }),
    }),
    env
  );
  assert.equal(bigReorder.status, 413);

  const bigEnrollTok = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", {
      method: "POST",
      body: JSON.stringify({ preset_name: "b".repeat(20 * 1024) }),
    }),
    env
  );
  assert.equal(bigEnrollTok.status, 413);

  const emptyEnrollTok = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", { method: "POST" }),
    env
  );
  assert.equal(emptyEnrollTok.status, 200);
  const emptyEnrollJson = await emptyEnrollTok.json();
  assert.equal(emptyEnrollJson.ok, true);
  assert.ok(emptyEnrollJson.enroll_key.startsWith("qpe_"));

  // 3. Global Passkey challenge cap blocks distributed login-challenge flooding while preserving admin registration & pruning expired rows
  const pkNow = Math.floor(Date.now() / 1000);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('auth_passkeys', ?, ?)")
    .bind(
      JSON.stringify([
        {
          id: "cred-global-cap-test",
          public_key: "dummy",
          alg: -7,
          sign_count: 0,
          label: "CapTest",
          created_at: pkNow,
          last_used_at: pkNow,
        },
      ]),
      pkNow
    )
    .run();

  const floodStmts = [];
  for (let i = 0; i < passkey.MAX_ACTIVE_LOGIN_CHALLENGES; i++) {
    floodStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:flood${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `chal-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow + 180,
          }),
          pkNow
        )
    );
  }
  await db.batch(floodStmts);

  // Fresh IP bypasses per-isolate IP quota, yet hits global D1 active login challenge cap (429 + Retry-After)
  const capResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "203.0.113.55",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(capResp.status, 429);
  assert.equal(capResp.headers.get("Retry-After"), "60");

  // Authenticated admin registering a new Passkey MUST NOT be starved by unauthenticated login challenge flood
  const regOptRes = await passkey.createRegistrationOptions(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com" },
    }),
    env,
    "Backup Key"
  );
  assert.equal(regOptRes.ok, true);

  // Expiring one login challenge frees capacity on the next request
  await db
    .prepare("UPDATE kv_meta SET value = ? WHERE key = 'pkchal:flood0000'")
    .bind(
      JSON.stringify({
        challenge: "chal-0",
        rp_id: "pulse.example.com",
        origin: "https://pulse.example.com",
        purpose: "login",
        expires_at: pkNow - 10,
      })
    )
    .run();

  const recoveredResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "203.0.113.56",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(recoveredResp.status, 200);

  // Daily maintenance prunes expired pkchal:* rows from kv_meta
  const maintDb = createTestD1();
  await maintDb
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('pkchal:stale9999', ?, ?)")
    .bind(
      JSON.stringify({
        challenge: "stale",
        rp_id: "pulse.example.com",
        origin: "https://pulse.example.com",
        purpose: "login",
        expires_at: 1000,
      }),
      1000
    )
    .run();
  await cron.runScheduledTasks(
    { ...env, DB: maintDb, ALERT_EMAIL_PROVIDER: "none" },
    Date.UTC(2026, 11, 22, 2, 0, 0)
  ); // 10:00 UTC+8 triggers daily maint
  const staleRow = await maintDb.prepare("SELECT key FROM kv_meta WHERE key = 'pkchal:stale9999'").first();
  assert.equal(staleRow, null);
});

test("Tier 1 polish: 7d hourly+live history & Isolate cache, readJsonObject 413 preservation, streaming atom prefix, enroll PK range & Passkey Signal metadata", async () => {
  auth.resetLoginRateLimiterForTest();
  api.resetHistoryCacheForTest();
  updates.resetUpdateCheckCache();

  // 1. 7d history reads metrics_hourly + live metrics_raw AND caches in Worker Isolate (0 D1 reads on HIT)
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "Tier1Password!2026",
    SESSION_SECRET: "tier1-session-secret-0123456789abcdef0123456789",
    ALERT_EMAIL_PROVIDER: "console",
  };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Hist-7d-Node", region_code: "JP" }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 60, 18.5, 32.0, 44.0, 50.0, 35.0, 1024, 2048, 50000, 60000)`
    )
    .bind(cr.id, currentHourFloor - 2 * 3600)
    .run();
  await db
    .prepare(
      `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
       VALUES (?, ?, 27.0, 0.4, 48.0, 0, 36.0, 3000, 4000, 10000, 12000)`
    )
    .bind(cr.id, currentHourFloor + 120)
    .run();

  queryLog.length = 0;
  const h7MissResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    env
  );
  assert.equal(h7MissResp.headers.get("X-History-Cache"), "MISS");
  const h7Miss = await h7MissResp.json();
  assert.equal(h7Miss.source, "metrics_hourly+live");
  assert.equal(h7Miss.points.length, 2);
  assert.equal(queryLog.length, 1);

  // Second call hits Isolate cache -> 0 D1 reads!
  const h7HitResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    {
      ...env,
      DB: {
        prepare() {
          throw new Error("D1 must not be touched on Isolate history cache HIT");
        },
      },
    }
  );
  assert.equal(h7HitResp.headers.get("X-History-Cache"), "HIT");
  const h7Hit = await h7HitResp.json();
  assert.equal(h7Hit.points.length, 2);

  // Deleting server invalidates its history cache entries immediately
  await api.handleDeleteServer(cr.id, env);
  const afterDelResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    env
  );
  assert.equal(afterDelResp.headers.get("X-History-Cache"), "MISS");
  const afterDel = await afterDelResp.json();
  assert.equal(afterDel.points.length, 0);

  // 2. readJsonObject preserves HTTP 413 (not swallowed into 400) on oversized management & login payloads
  const hugePayload = JSON.stringify({ password: "x".repeat(70 * 1024) });
  const bigLogin = await api.handleAuthLogin(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: hugePayload,
    }),
    env
  );
  assert.equal(bigLogin.status, 413);

  const bigCreate = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "x".repeat(70 * 1024) }),
    }),
    env
  );
  assert.equal(bigCreate.status, 413);

  const bigSettings = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ emailTo: "x".repeat(70 * 1024) }),
    }),
    env
  );
  assert.equal(bigSettings.status, 413);

  // 3. Streaming readBoundedPrefixText cancels huge releases.atom stream right at 64 KiB
  let atomChunksPulled = 0;
  const headerXml = new TextEncoder().encode(
    `<?xml version="1.0"?><feed><entry><updated>2026-12-30T00:00:00Z</updated><link href="https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9"/><title>v9.9.9</title><content>Top note</content></entry>`
  );
  const padChunk = new Uint8Array(16 * 1024).fill(0x20); // spaces
  const hugeAtomStream = new ReadableStream({
    pull(controller) {
      atomChunksPulled += 1;
      if (atomChunksPulled === 1) {
        controller.enqueue(headerXml);
      } else if (atomChunksPulled <= 64) {
        controller.enqueue(padChunk);
      } else {
        controller.close();
      }
    },
  });
  const atomPrefix = await updates.readBoundedPrefixText(new Response(hugeAtomStream), 64 * 1024);
  assert.ok(atomPrefix.includes("Top note"));
  assert.ok(new TextEncoder().encode(atomPrefix).byteLength <= 64 * 1024);
  assert.ok(atomChunksPulled <= 6, `Expected early stream cancel at 64 KiB, pulled ${atomChunksPulled} chunks`);

  // 4. Enroll list/revoke PK range queries & Passkey list Signal API rp_id/user_id metadata
  const createdTok = await (
    await enroll.handleCreateEnrollToken(
      new Request("https://pulse.example.com/api/v1/enroll-tokens", {
        method: "POST",
        body: JSON.stringify({ preset_name: "RangeTest" }),
      }),
      env
    )
  ).json();
  const listTok = await (await enroll.handleListEnrollTokens(env)).json();
  assert.equal(listTok.tokens.length, 1);
  assert.equal(listTok.tokens[0].id, createdTok.id);
  const revTok = await (await enroll.handleRevokeEnrollToken(createdTok.id, env)).json();
  assert.equal(revTok.revoked, true);

  const pkListJson = await (
    await api.handlePasskeysList(new Request("https://pulse.example.com/api/v1/auth/passkeys"), env)
  ).json();
  assert.equal(pkListJson.ok, true);
  assert.equal(pkListJson.rp_id, "pulse.example.com");
  assert.ok(/^[A-Za-z0-9_-]+$/.test(pkListJson.user_id) && pkListJson.user_id.length % 4 !== 1);
});

test("Red-team review fixes: atomic pkchal cap >200 expired rows, POST passkey delete + isolated rate limit, 7d fresh/backfill/top-of-hour watermark, and stream UTF-8 boundaries", async () => {
  auth.resetLoginRateLimiterForTest();
  api.resetHistoryCacheForTest();
  updates.resetUpdateCheckCache();

  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "RedTeamPassword!2026",
    SESSION_SECRET: "redteam-session-secret-0123456789abcdef0123456789",
    ALERT_EMAIL_PROVIDER: "console",
  };

  // 1. Atomic Passkey challenge cap: 220 expired rows + 100 active login rows MUST NOT bypass 100 cap
  const pkNow = Math.floor(Date.now() / 1000);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('auth_passkeys', ?, ?)")
    .bind(
      JSON.stringify([
        {
          id: "dGVzdC1jcmVkLWRlbGV0ZS0wMQ",
          public_key: "dummy",
          alg: -7,
          sign_count: 0,
          label: "YubiKey RedTeam",
          created_at: pkNow,
          last_used_at: pkNow,
        },
      ]),
      pkNow
    )
    .run();

  const mixedStmts = [];
  for (let i = 0; i < 220; i++) {
    mixedStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:0000exp${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `exp-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow - 30,
          }),
          pkNow - 240
        )
    );
  }
  for (let i = 0; i < passkey.MAX_ACTIVE_LOGIN_CHALLENGES; i++) {
    mixedStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:ffffact${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `act-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow + 180,
          }),
          pkNow
        )
    );
  }
  await db.batch(mixedStmts);

  const blockedCap = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.77",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(blockedCap.status, 429);
  // All 220 expired rows must have been atomically purged in ONE pass, leaving only the 100 active rows
  const remainingChalCnt = await db
    .prepare("SELECT COUNT(*) AS c FROM kv_meta WHERE key >= 'pkchal:' AND key < 'pkchal;'")
    .first("c");
  assert.equal(remainingChalCnt, passkey.MAX_ACTIVE_LOGIN_CHALLENGES);

  // Admin registration remains isolated and unstarved even when login cap is saturated
  const regOptAllowed = await passkey.createRegistrationOptions(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com" },
    }),
    env,
    "Admin Key"
  );
  assert.equal(regOptAllowed.ok, true);

  // 2. POST /api/v1/auth/passkeys/:id/delete + INVALID_PASSWORD code + isolated rate limiter + audit event + localhost dev fallback
  const { cookie } = await auth.createSessionCookie(env, true);
  const sessionCookie = cookie.split(";")[0];

  // Expired/missing session returns 401 WITHOUT code="INVALID_PASSWORD"
  const unauthDel = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(unauthDel.status, 401);
  const unauthDelJson = await unauthDel.json();
  assert.equal(unauthDelJson.code, undefined);

  // 5 wrong confirmation passwords lock sensitive actions on that IP WITHOUT locking normal /api/v1/auth/login
  const sharedIp = "198.51.100.88";
  for (let attempt = 0; attempt < 5; attempt++) {
    const wrongResp = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": sharedIp,
          Cookie: sessionCookie,
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ current_password: "wrong-password" }),
      }),
      env
    );
    if (attempt < 4) {
      assert.equal(wrongResp.status, 401);
      const wj = await wrongResp.json();
      assert.equal(wj.code, "INVALID_PASSWORD");
    } else {
      assert.equal(wrongResp.status, 429);
    }
  }

  // Normal password login from the SAME IP MUST NOT be locked by sensitive-action failures
  const normalLoginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": sharedIp,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(normalLoginResp.status, 200);

  // Valid POST /delete from clean IP removes Passkey and writes security audit event
  const okPostDel = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.89",
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(okPostDel.status, 200);
  const okPostDelJson = await okPostDel.json();
  assert.equal(okPostDelJson.deleted, true);
  assert.equal(okPostDelJson.passkeys.length, 0);
  const delAuditEvent = await db
    .prepare("SELECT title, detail FROM events WHERE title LIKE '%移除 WebAuthn Passkey%' ORDER BY id DESC LIMIT 1")
    .first();
  assert.ok(delAuditEvent && delAuditEvent.detail.includes("YubiKey RedTeam"));

  // Localhost dev fallback works when ADMIN_PASSWORD is unset
  const devEnv = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const devCookie = (await auth.createSessionCookie(devEnv, false, true)).cookie.split(";")[0];
  const devRegResp = await workerEntry.fetch(
    new Request("http://localhost:8788/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "127.0.0.1",
        Cookie: devCookie,
        Origin: "http://localhost:8788",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Local Dev", current_password: "quietpulse-dev-admin" }),
    }),
    devEnv
  );
  assert.equal(devRegResp.status, 200);

  // 3. 7d history dynamic watermark: fresh deploy (empty metrics_hourly), top-of-hour gap, and cross-hour backfill
  const nodeCreated = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Watermark-Node", region_code: "CN", is_domestic: true }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  const curHour = Math.floor(nowSec / 3600) * 3600;

  // 3a. Fresh deploy (0 rows in metrics_hourly, 4 hours in metrics_raw) -> 7d MUST show all 4 hours!
  for (const offset of [-3 * 3600 + 60, -2 * 3600 + 60, -3600 + 60, 60]) {
    await db
      .prepare(
        `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES (?, ?, 22.0, 0.3, 40.0, 0, 30.0, 1000, 2000, 5000, 6000)`
      )
      .bind(nodeCreated.id, curHour + offset)
      .run();
  }
  api.resetHistoryCacheForTest();
  const fresh7d = await (
    await api.handleServerHistory(
      nodeCreated.id,
      new URL(`https://pulse.example.com/api/v1/servers/${nodeCreated.id}/history?range=7d`),
      env
    )
  ).json();
  assert.equal(fresh7d.points.length, 4);

  // 3b. Top-of-hour Cron race: metrics_hourly has H-2, missing H-1; metrics_raw has H-1 and H -> 7d returns H-2, H-1, H with ZERO gap/overlap
  await db.prepare("DELETE FROM metrics_raw WHERE server_id = ?").bind(nodeCreated.id).run();
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 60, 15.0, 25.0, 35.0, 40.0, 30.0, 1000, 1000, 10000, 10000)`
    )
    .bind(nodeCreated.id, curHour - 2 * 3600)
    .run();
  for (const offset of [-3600 + 120, 120]) {
    await db
      .prepare(
        `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES (?, ?, 30.0, 0.5, 45.0, 0, 31.0, 2000, 2000, 8000, 8000)`
      )
      .bind(nodeCreated.id, curHour + offset)
      .run();
  }
  // ?nocache=1 forces fresh D1 read (MISS)
  const raceResp = await api.handleServerHistory(
    nodeCreated.id,
    new URL(`https://pulse.example.com/api/v1/servers/${nodeCreated.id}/history?range=7d&nocache=1`),
    env
  );
  assert.equal(raceResp.headers.get("X-History-Cache"), "MISS");
  const race7d = await raceResp.json();
  assert.deepEqual(
    race7d.points.map((p) => p.bucket_ts),
    [curHour - 2 * 3600, curHour - 3600, curHour]
  );

  // 3c. Cross-hour offline backfill via handleAgentReport immediately updates metrics_hourly AND invalidates history cache
  const backfillNode = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Backfill-7d-Node", region_code: "CN", is_domestic: true }),
      }),
      env
    )
  ).json();
  // Seed an older completed hourly bucket so maxHourly = curHour - 3600 (simulating post-HH:00 rollup)
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 1, 10.0, 10.0, 20.0, 20.0, 25.0, 500, 500, 1000, 1000)`
    )
    .bind(backfillNode.id, curHour - 3600)
    .run();
  // Prime cache before backfill
  const preBackfill = await api.handleServerHistory(
    backfillNode.id,
    new URL(`https://pulse.example.com/api/v1/servers/${backfillNode.id}/history?range=7d`),
    env
  );
  assert.equal((await preBackfill.json()).points.length, 1);

  // Agent replays 2.5h outage across H-3, H-2, and current hour H
  const reportResp = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${backfillNode.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        samples: [
          {
            ts: curHour - 3 * 3600 + 300,
            boot_id: "boot-bf-1",
            uptime_sec: 1000,
            cpu_pct: 41.0,
            load_1: 0.4,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 100_000,
            tx_total_bytes: 100_000,
            nic: "eth0",
          },
          {
            ts: curHour - 2 * 3600 + 300,
            boot_id: "boot-bf-1",
            uptime_sec: 4600,
            cpu_pct: 42.0,
            load_1: 0.5,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 200_000,
            tx_total_bytes: 200_000,
            nic: "eth0",
          },
          {
            ts: nowSec - 10,
            boot_id: "boot-bf-1",
            uptime_sec: 12000,
            cpu_pct: 43.0,
            load_1: 0.6,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 300_000,
            tx_total_bytes: 300_000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(reportResp.status, 200);

  // Immediately visible in 7d (cache invalidated -> MISS, all 4 hourly buckets present!)
  const postBackfillResp = await api.handleServerHistory(
    backfillNode.id,
    new URL(`https://pulse.example.com/api/v1/servers/${backfillNode.id}/history?range=7d`),
    env
  );
  assert.equal(postBackfillResp.headers.get("X-History-Cache"), "MISS");
  const postBackfill = await postBackfillResp.json();
  assert.deepEqual(
    postBackfill.points.map((p) => p.bucket_ts),
    [curHour - 3 * 3600, curHour - 2 * 3600, curHour - 3600, curHour]
  );

  // 4. Streaming & UTF-8 boundary tests
  // 4a. Exact maxBytes accepted, maxBytes + 1 rejected, forged small/negative/NaN Content-Length rejected
  const exactJson = JSON.stringify({ k: "a".repeat(24) }); // 32 bytes
  assert.equal(new TextEncoder().encode(exactJson).byteLength, 32);
  const exactOk = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", { method: "POST", body: exactJson }),
    32
  );
  assert.equal(exactOk.ok, true);
  const oneOver = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", {
      method: "POST",
      headers: { "Content-Length": "-5" },
      body: exactJson,
    }),
    31
  );
  assert.equal(oneOver.ok, false);
  assert.equal(oneOver.status, 413);

  // reader.cancel() throwing during oversized stream still cleanly returns 413
  const throwingCancelStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(64).fill(0x61));
    },
    cancel() {
      throw new Error("simulated cancel error");
    },
  });
  const cancelErrRes = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", {
      method: "POST",
      headers: { "Content-Length": "10" },
      body: throwingCancelStream,
      duplex: "half",
    }),
    32
  );
  assert.equal(cancelErrRes.ok, false);
  assert.equal(cancelErrRes.status, 413);

  // 4b. readBoundedPrefixText cutting mid-3-byte Chinese UTF-8 char produces ZERO U+FFFD & <= maxBytes
  const padBytes = new Uint8Array(63).fill(0x20);
  const zhBytes = new TextEncoder().encode("静默"); // 6 bytes
  const cutPayload = new Uint8Array(padBytes.length + zhBytes.length);
  cutPayload.set(padBytes, 0);
  cutPayload.set(zhBytes, padBytes.length);
  const cutText = await updates.readBoundedPrefixText(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(cutPayload);
          c.close();
        },
      })
    ),
    64
  );
  assert.equal(cutText.includes("\uFFFD"), false);
  assert.ok(new TextEncoder().encode(cutText).byteLength <= 64);

  // 4c. checkUpstreamRelease cancels unread 302 headResp.body cleanly
  let headBodyCancelled = false;
  const headStream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("<html>redirect</html>"));
    },
    cancel() {
      headBodyCancelled = true;
    },
  });
  const updRes = await updates.checkUpstreamRelease(env, {
    force: true,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/releases/latest")) {
        return new Response(headStream, {
          status: 302,
          headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v1.5.0" },
        });
      }
      return new Response("<feed></feed>", { status: 200 });
    },
  });
  assert.equal(updRes.ok, true);
  assert.equal(headBodyCancelled, true);

  // 4d. Test D1 adapter enforces Cloudflare D1's 100 bind-parameter limit & supports batch(RETURNING)
  assert.throws(() => {
    db.prepare("SELECT 1").bind(...Array.from({ length: 101 }, (_, i) => i));
  }, /too many SQL variables/i);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('ret_test', 'ok', 1)")
    .run();
  const [retRes] = await db.batch([
    db.prepare("DELETE FROM kv_meta WHERE key = 'ret_test' RETURNING value"),
  ]);
  assert.equal(retRes.results.length, 1);
  assert.equal(retRes.results[0].value, "ok");

  // 4e. EXPLAIN QUERY PLAN verifies zero table SCAN on new atomic pkchal & dynamic watermark history SQL
  const wmPlan = db.raw
    .prepare(
      `EXPLAIN QUERY PLAN
       WITH wm AS (
         SELECT COALESCE(MIN(2000, (SELECT MAX(hour_ts) + 3600 FROM metrics_hourly WHERE server_id = 's1' AND hour_ts >= 1000 AND hour_ts < 2000)), 1000) AS split_ts
       )
       SELECT hour_ts FROM metrics_hourly WHERE server_id = 's1' AND hour_ts >= 1000 AND hour_ts < (SELECT split_ts FROM wm)
       UNION ALL
       SELECT (ts / 3600) * 3600 AS hour_ts FROM metrics_raw WHERE server_id = 's1' AND ts >= (SELECT split_ts FROM wm) GROUP BY (ts / 3600) * 3600`
    )
    .all();
  assert.ok(wmPlan.some((r) => r.detail.includes("SEARCH metrics_hourly USING PRIMARY KEY")));
  assert.ok(wmPlan.some((r) => r.detail.includes("SEARCH metrics_raw USING PRIMARY KEY")));
  assert.ok(!wmPlan.some((r) => /^SCAN metrics_(hourly|raw)\b/.test(r.detail)));

  const pkDelPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM kv_meta WHERE key >= 'pkchal:' AND key < 'pkchal;' AND updated_at <= 1000"
    )
    .all();
  assert.ok(pkDelPlan.some((r) => r.detail.includes("SEARCH kv_meta USING INDEX sqlite_autoindex_kv_meta_1")));

  // 4f. History Isolate cache respects 128-entry cap & overwrites existing keys cleanly without unbounded growth
  api.resetHistoryCacheForTest();
  for (let i = 0; i < 135; i++) {
    const sid = `cap-node-${i}`;
    await api.handleServerHistory(
      sid,
      new URL(`https://pulse.example.com/api/v1/servers/${sid}/history?range=7d`),
      env
    );
  }
  // Oldest evicted (MISS), newest still cached (HIT)
  const oldestEvicted = await api.handleServerHistory(
    "cap-node-0",
    new URL("https://pulse.example.com/api/v1/servers/cap-node-0/history?range=7d"),
    env
  );
  assert.equal(oldestEvicted.headers.get("X-History-Cache"), "MISS");
  const newestStillHit = await api.handleServerHistory(
    "cap-node-134",
    new URL("https://pulse.example.com/api/v1/servers/cap-node-134/history?range=7d"),
    {
      ...env,
      DB: {
        prepare() {
          throw new Error("Expected HIT for newest cached server");
        },
      },
    }
  );
  assert.equal(newestStillHit.headers.get("X-History-Cache"), "HIT");
});

test("v1.5.0 M1: fast-clock HTTP Date calibration step-back accepted while abnormal huge backdate is rejected", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "FastClock-Node", region_code: "JP" }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  // 1. First heartbeat before Date calibration: VPS clock is +95s fast (<= 120s so storedFutureCursor=false)
  const firstRes = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec + 95,
              boot_id: "boot-cal-1",
              uptime_sec: 120,
              cpu_pct: 12,
              load_1: 0.2,
              mem_used_bytes: 200,
              mem_total_bytes: 1000,
              disk_used_bytes: 200,
              disk_total_bytes: 1000,
              rx_total_bytes: 100_000,
              tx_total_bytes: 50_000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(firstRes.accepted, 1);

  // 2. Second heartbeat after HTTP Date calibration: ts steps back to true UTC (`nowSec`), same boot, uptime +60s
  //    dedupCursor - ts = 95 <= 600 and |nowSec - ts| <= 300 -> MUST be accepted without losing heartbeat!
  const calRes = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec,
              boot_id: "boot-cal-1",
              uptime_sec: 180,
              cpu_pct: 18,
              load_1: 0.3,
              mem_used_bytes: 210,
              mem_total_bytes: 1000,
              disk_used_bytes: 200,
              disk_total_bytes: 1000,
              rx_total_bytes: 125_000,
              tx_total_bytes: 65_000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(calRes.accepted, 1);
  const afterCal = await db.prepare("SELECT last_sample_ts, cycle_rx_bytes, cycle_tx_bytes, uptime_sec FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(afterCal.last_sample_ts, nowSec);
  assert.equal(afterCal.cycle_rx_bytes, 25_000);
  assert.equal(afterCal.cycle_tx_bytes, 15_000);
  assert.equal(afterCal.uptime_sec, 180);

  // 3. Abnormal large backward jump (ts = nowSec - 1800, outside ±300s and >600s back) even with higher uptime_sec MUST be rejected!
  const bogusRes = await (
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec - 1800,
              boot_id: "boot-cal-1",
              uptime_sec: 240,
              cpu_pct: 99,
              load_1: 9.9,
              mem_used_bytes: 900,
              mem_total_bytes: 1000,
              disk_used_bytes: 200,
              disk_total_bytes: 1000,
              rx_total_bytes: 999_000,
              tx_total_bytes: 999_000,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    )
  ).json();
  assert.equal(bogusRes.accepted, 0);
  const afterBogus = await db.prepare("SELECT last_sample_ts, cycle_rx_bytes, uptime_sec FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(afterBogus.last_sample_ts, nowSec);
  assert.equal(afterBogus.cycle_rx_bytes, 25_000);
  assert.equal(afterBogus.uptime_sec, 180);
});

test("v1.5.0 M2: rolling N-day billing cycle, remaining value FinOps, auto-renew Cron, and backup roundtrip", async () => {
  // 1. Rolling N-day billing cycle math (leap year, boundary rollover, future anchor, empty anchor fallback)
  const leapDayNoonUtc8 = Math.floor(Date.UTC(2024, 1, 29, 4, 0, 0) / 1000); // 2024-02-29 12:00 UTC+8
  const opts30 = { cycleType: "rolling_days", cycleDays: 30, anchorDate: "2024-02-29" };
  assert.equal(billing.computeBillingCycleKey(leapDayNoonUtc8, 1, 480, opts30), "2024-02-29");
  assert.equal(billing.daysUntilNextReset(leapDayNoonUtc8, 1, 480, opts30), 30);

  const day29Utc8 = Math.floor(Date.UTC(2024, 2, 29, 4, 0, 0) / 1000); // 2024-03-29 12:00 UTC+8
  assert.equal(billing.computeBillingCycleKey(day29Utc8, 1, 480, opts30), "2024-02-29");
  assert.equal(billing.daysUntilNextReset(day29Utc8, 1, 480, opts30), 1);

  const day30Utc8 = Math.floor(Date.UTC(2024, 2, 30, 4, 0, 0) / 1000); // 2024-03-30 12:00 UTC+8
  assert.equal(billing.computeBillingCycleKey(day30Utc8, 1, 480, opts30), "2024-03-30");
  assert.equal(billing.daysUntilNextReset(day30Utc8, 1, 480, opts30), 30);

  // Future anchor rolls backward by cycleDays
  const dec1Utc8 = Math.floor(Date.UTC(2026, 11, 1, 4, 0, 0) / 1000); // 2026-12-01 12:00 UTC+8
  assert.equal(
    billing.computeBillingCycleKey(dec1Utc8, 1, 480, {
      cycleType: "rolling_days",
      cycleDays: 30,
      anchorDate: "2026-12-31",
    }),
    "2026-12-01"
  );

  // Empty anchor falls back to fallbackCreatedAtSec
  const createdNov10 = Math.floor(Date.UTC(2026, 10, 10, 4, 0, 0) / 1000);
  assert.equal(
    billing.computeBillingCycleKey(dec1Utc8, 1, 480, {
      cycleType: "rolling_days",
      cycleDays: 30,
      anchorDate: "",
      fallbackCreatedAtSec: createdNov10,
    }),
    "2026-11-10"
  );

  // 2. Switching to rolling_days via handleUpdateServer triggers retroactive history reconstruction
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const nowSec = Math.floor(Date.now() / 1000);
  const anchorSec = nowSec - 15 * 86400;
  const ap = billing.toOffsetParts(anchorSec, 480);
  const anchorYmd = `${ap.year}-${String(ap.month).padStart(2, "0")}-${String(ap.day).padStart(2, "0")}`;

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Rolling-Edge",
          region_code: "JP",
          billing_mode: "bidirectional",
          billing_reset_day: 1,
          monthly_quota_gb: 500,
        }),
      }),
      env
    )
  ).json();

  // Seed hourly history (>7d) + raw history (<7d) & mark server as having reported
  const insideHourlyTs = Math.floor((nowSec - 10 * 86400) / 3600) * 3600;
  const insideRawTs = nowSec - 2 * 86400;
  const outsideTs = Math.floor((nowSec - 40 * 86400) / 3600) * 3600;
  await db.prepare("UPDATE servers SET last_seen_at = ? WHERE id = ?").bind(nowSec - 60, cr.id).run();
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 60, 10, 20, 30, 35, 40, 1000, 1000, 250000000, 150000000),
              (?, ?, 60, 10, 20, 30, 35, 40, 1000, 1000, 900000000, 800000000)`
    )
    .bind(cr.id, insideHourlyTs, cr.id, outsideTs)
    .run();
  await db
    .prepare(
      `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
       VALUES (?, ?, 10, 0.2, 30, 0, 40, 1000, 1000, 50000000, 50000000)`
    )
    .bind(cr.id, insideRawTs)
    .run();

  const updResp = await api.handleUpdateServer(
    cr.id,
    new Request(`https://pulse.example.com/api/v1/servers/${cr.id}`, {
      method: "PUT",
      body: JSON.stringify({
        billing_cycle_type: "rolling_days",
        billing_cycle_days: 30,
        billing_anchor_date: anchorYmd,
        auto_renew: true,
        auto_renew_months: 0,
      }),
    }),
    env
  );
  assert.equal(updResp.status, 200);
  const updatedRow = await db
    .prepare(
      "SELECT billing_cycle_type, billing_cycle_days, billing_anchor_date, auto_renew, auto_renew_months, current_cycle_key, cycle_rx_bytes, cycle_tx_bytes FROM servers WHERE id = ?"
    )
    .bind(cr.id)
    .first();
  assert.equal(updatedRow.billing_cycle_type, "rolling_days");
  assert.equal(updatedRow.billing_cycle_days, 30);
  assert.equal(updatedRow.billing_anchor_date, anchorYmd);
  assert.equal(updatedRow.auto_renew, 1);
  assert.equal(updatedRow.auto_renew_months, 0);
  assert.equal(updatedRow.current_cycle_key, anchorYmd);
  assert.equal(updatedRow.cycle_rx_bytes, 300_000_000);
  assert.equal(updatedRow.cycle_tx_bytes, 200_000_000);

  // 3. Remaining Value FinOps calculation
  const fx = { USD: 7.25, EUR: 7.85, HKD: 0.93, GBP: 9.15, JPY: 0.048 };
  const sAnnual = { price_label: "¥99/年", expiry_date: "2027-06-24", days_until_expiry: 180 };
  const sMonthlyAhead = { price_label: "$5/mo", expiry_date: "2027-03-24", days_until_expiry: 90 };
  const sExpired = { price_label: "¥50/月", expiry_date: "2026-12-20", days_until_expiry: -3 };
  const sFree = { price_label: "免费", expiry_date: "", days_until_expiry: null };

  const rvAnnual = webFormat.computeServerRemainingValue(sAnnual, fx);
  assert.ok(rvAnnual);
  assert.equal(rvAnnual.currency, "CNY");
  assert.ok(Math.abs(rvAnnual.valueCny - 99 * (180 / 365)) < 0.05);

  const rvMonthly = webFormat.computeServerRemainingValue(sMonthlyAhead, fx);
  assert.ok(rvMonthly);
  assert.equal(rvMonthly.currency, "USD");
  const expectedUsd = (5 / 30.4375) * 90;
  assert.ok(Math.abs(rvMonthly.valueInCurrency - expectedUsd) < 0.05);
  assert.ok(Math.abs(rvMonthly.valueCny - expectedUsd * 7.25) < 0.15);

  const rvExpired = webFormat.computeServerRemainingValue(sExpired, fx);
  assert.ok(rvExpired);
  assert.equal(rvExpired.valueCny, 0);

  assert.equal(webFormat.computeServerRemainingValue(sFree, fx), null);

  const fleetFinOps = webFormat.computeFleetFinOpsSummary([sAnnual, sMonthlyAhead, sExpired, sFree], fx);
  assert.equal(fleetFinOps.remainingCount, 2);
  assert.ok(Math.abs(fleetFinOps.remainingTotalCny - (rvAnnual.valueCny + rvMonthly.valueCny)) < 0.15);

  // 4. Daily Cron auto_renew (month clamping, rolling days, 12-iteration cap, no false overdue alert)
  const dbCron = createTestD1();
  const envCron = { DB: dbCron, ALERT_EMAIL_PROVIDER: "console" };
  const cronNowSec = Math.floor(Date.UTC(2026, 1, 1, 1, 0, 0) / 1000); // 2026-02-01 09:00 UTC+8

  const nMonth = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "AutoMonth",
          expiry_date: "2026-01-31",
          auto_renew: true,
          auto_renew_months: 1,
        }),
      }),
      envCron
    )
  ).json();
  await dbCron.prepare("UPDATE servers SET expiry_alert_level = 3 WHERE id = ?").bind(nMonth.id).run();

  const nRolling = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "AutoRolling",
          billing_cycle_type: "rolling_days",
          billing_cycle_days: 30,
          expiry_date: "2026-01-20",
          auto_renew: true,
          auto_renew_months: 0,
        }),
      }),
      envCron
    )
  ).json();

  const nAncient = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "AutoAncient",
          expiry_date: "2020-01-01",
          auto_renew: true,
          auto_renew_months: 1,
        }),
      }),
      envCron
    )
  ).json();

  const cronRes = await cron.runScheduledTasks(envCron, cronNowSec * 1000);
  assert.equal(cronRes.dailyMaintained, true);

  const rowMonth = await dbCron
    .prepare("SELECT expiry_date, expiry_alert_level FROM servers WHERE id = ?")
    .bind(nMonth.id)
    .first();
  assert.equal(rowMonth.expiry_date, "2026-02-28");
  assert.equal(rowMonth.expiry_alert_level, 0);

  const rowRolling = await dbCron
    .prepare("SELECT expiry_date, expiry_alert_level FROM servers WHERE id = ?")
    .bind(nRolling.id)
    .first();
  assert.equal(rowRolling.expiry_date, "2026-02-19");
  assert.equal(rowRolling.expiry_alert_level, 0);

  const rowAncient = await dbCron
    .prepare("SELECT expiry_date FROM servers WHERE id = ?")
    .bind(nAncient.id)
    .first();
  assert.equal(rowAncient.expiry_date, "2021-01-01"); // capped at 12 iterations

  const monthEvents = await dbCron
    .prepare("SELECT category, severity, title FROM events WHERE server_id = ?")
    .bind(nMonth.id)
    .all();
  assert.equal(monthEvents.results.length, 1);
  assert.equal(monthEvents.results[0].category, "expiry");
  assert.equal(monthEvents.results[0].severity, "info");
  assert.match(monthEvents.results[0].title, /自动顺延/);

  // 5. Backup export & import roundtrip + backward compatibility with v1.4.x backup JSON
  const expResp = await api.handleBackupExport(env);
  assert.equal(expResp.status, 200);
  const exported = await expResp.json();
  const expNode = exported.servers.find((s) => s.id === cr.id);
  assert.equal(expNode.billing_cycle_type, "rolling_days");
  assert.equal(expNode.billing_cycle_days, 30);
  assert.equal(expNode.billing_anchor_date, anchorYmd);
  assert.equal(expNode.auto_renew, true);
  assert.equal(expNode.auto_renew_months, 0);

  // Modify fields and re-import
  expNode.billing_cycle_days = 14;
  expNode.auto_renew_months = 3;
  const impResp = await api.handleBackupImport(
    new Request("https://pulse.example.com/api/v1/system/backup/import", {
      method: "POST",
      body: JSON.stringify(exported),
    }),
    env
  );
  assert.equal(impResp.status, 200);
  const afterImp = await db
    .prepare("SELECT billing_cycle_days, auto_renew_months FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(afterImp.billing_cycle_days, 14);
  assert.equal(afterImp.auto_renew_months, 3);

  // Legacy v1.4.x backup without v1.5.0 fields imports cleanly and falls back to monthly defaults
  const legacyPayload = {
    format: "quietpulse-backup-v1",
    servers: [
      {
        id: "legacy-node-01",
        name: "Legacy-V14",
        region_code: "US",
        billing_mode: "tx_only",
        billing_reset_day: 15,
        monthly_quota_gb: 200,
      },
    ],
  };
  const legacyImp = await api.handleBackupImport(
    new Request("https://pulse.example.com/api/v1/system/backup/import", {
      method: "POST",
      body: JSON.stringify(legacyPayload),
    }),
    env
  );
  assert.equal(legacyImp.status, 200);
  const legacyRow = await db
    .prepare("SELECT billing_cycle_type, billing_cycle_days, billing_anchor_date, auto_renew, auto_renew_months FROM servers WHERE id = 'legacy-node-01'")
    .first();
  assert.equal(legacyRow.billing_cycle_type, "monthly");
  assert.equal(legacyRow.billing_cycle_days, 30);
  assert.equal(legacyRow.billing_anchor_date, "");
  assert.equal(legacyRow.auto_renew, 0);
  assert.equal(legacyRow.auto_renew_months, 1);
});

test("v1.5.0 M3: TCP sustained alerts, Custom Template Webhook escaping/SSRF, Direct SMTP mock sockets, and 3 email templates", async () => {
  // 1. Sustained TCP alerts (bits 8 & 16): 0 extra D1 reads on low-TCP healthy ticks, 3-tick trigger & <=80% recovery
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    SESSION_SECRET: "m3-test-vault-master-secret-987654321",
    ADMIN_PASSWORD: "m3-admin-password",
    ALERT_EMAIL_PROVIDER: "console",
  };

  const setTcpResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "console",
        resourceAlertsEnabled: true,
        tcpInuseAlertThreshold: 1000,
        tcpTwAlertThreshold: 2000,
      }),
    }),
    env
  );
  assert.equal(setTcpResp.status, 200);

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "TCP-Guard-Node", region_code: "JP" }),
      }),
      env
    )
  ).json();

  const baseTs = Math.floor(Date.now() / 1000) - 360;
  const sendTcpTick = async (offsetSec, tcpInuse, tcpTw) => {
    const resp = await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          samples: [
            {
              ts: baseTs + offsetSec,
              boot_id: "boot-tcp-1",
              uptime_sec: 1000 + offsetSec,
              cpu_pct: 10,
              load_1: 0.2,
              mem_used_bytes: 200,
              mem_total_bytes: 1000,
              disk_used_bytes: 200,
              disk_total_bytes: 1000,
              rx_total_bytes: 1000 + offsetSec * 10,
              tx_total_bytes: 1000 + offsetSec * 10,
              tcp_inuse: tcpInuse,
              tcp_tw: tcpTw,
              tcp_orphan: 2,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    );
    assert.equal(resp.status, 200);
  };

  // Baseline healthy low-TCP tick must NOT query kv_meta('notify_settings')
  queryLog.length = 0;
  await sendTcpTick(0, 45, 12);
  assert.equal(
    queryLog.some((q) => q.includes("kv_meta")),
    false,
    "healthy low-TCP tick must incur 0 kv_meta D1 reads"
  );

  // 2 high tcp_inuse ticks -> streak=2, mask still 0
  await sendTcpTick(60, 1200, 50);
  await sendTcpTick(120, 1250, 60);
  let srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.tcp_high_streak, 2);
  assert.equal(srvState.resource_alert_mask, 0);

  // 3rd consecutive high tick -> bit 8 triggered!
  await sendTcpTick(180, 1300, 70);
  srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.tcp_high_streak, 3);
  assert.equal(srvState.resource_alert_mask, 8);
  assert.ok(webFormat.describeResourceAlertMask(8).length === 1);

  // Drop to <= 80% of 1000 (750) -> bit 8 cleared & recovery logged
  await sendTcpTick(240, 750, 40);
  srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 0);
  assert.equal(srvState.tcp_high_streak, 0);

  // 3 consecutive high tcp_tw ticks -> bit 16 triggered, then recovers <= 1600
  await sendTcpTick(270, 80, 2100);
  await sendTcpTick(300, 80, 2200);
  await sendTcpTick(330, 80, 2300);
  srvState = await db
    .prepare("SELECT resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 16);
  assert.ok(webFormat.describeResourceAlertMask(16).length === 1);

  await sendTcpTick(360, 80, 1500);
  srvState = await db
    .prepare("SELECT resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 0);

  // 2. Custom Template Webhook: validation, JSON/form context-aware escaping, SSRF/redirect defense & anti-exfiltration
  const badUrlResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "http://hooks.example.com/notify" }),
    }),
    env
  );
  assert.equal(badUrlResp.status, 400);

  const badIpResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "https://127.0.0.1/hook" }),
    }),
    env
  );
  assert.equal(badIpResp.status, 400);

  const badHeaderResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookHeaderName: "Host" }),
    }),
    env
  );
  assert.equal(badHeaderResp.status, 400);

  const badJsonTplResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        customWebhookContentType: "application/json",
        customWebhookBodyTemplate: '{"broken": {{subject}}',
      }),
    }),
    env
  );
  assert.equal(badJsonTplResp.status, 400);

  // Context-aware JSON injection resistance
  const evilMsg = {
    serverId: "evil-1",
    serverName: 'Node","injected":true,"x":"line1\nline2\\end',
    severity: "critical",
    subject: 'Alert "quoted" & param=1',
    summary: "Summary&extra=hacked",
    details: ['CPU "99%"', "Path C:\\temp"],
    occurredAtSec: 1797678000,
  };
  const renderedJson = notify.renderWebhookTemplate(
    '{"server":"{{server}}","subject":"{{subject}}","details":"{{details}}"}',
    "application/json",
    evilMsg,
    "en"
  );
  const parsedRendered = JSON.parse(renderedJson);
  assert.equal(parsedRendered.server, evilMsg.serverName);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedRendered, "injected"), false);

  // Context-aware form-urlencoded injection resistance
  const renderedForm = notify.renderWebhookTemplate(
    "title={{subject}}&desp={{summary}}",
    "application/x-www-form-urlencoded",
    evilMsg,
    "zh"
  );
  const formParams = new URLSearchParams(renderedForm);
  assert.equal(formParams.get("title"), evilMsg.subject);
  assert.equal(formParams.get("desp"), evilMsg.summary);
  assert.equal(formParams.get("extra"), null);

  // Save valid Custom Webhook + encrypted Header secret
  const saveWhResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        customWebhookEnabled: true,
        customWebhookUrl: "https://hooks.example.com/v1/alert?token=wh_secret_9988",
        customWebhookContentType: "application/json",
        customWebhookBodyTemplate: '{"title":"{{subject}}","node":"{{server}}"}',
        customWebhookHeaderName: "X-Webhook-Token",
        customWebhookHeaderValue: "Bearer hdr_secret_4455",
      }),
    }),
    env
  );
  assert.equal(saveWhResp.status, 200);

  // Anti-exfiltration: changing webhook URL without re-entering saved header secret MUST fail (400)
  const hijackWhResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "https://attacker.example.com/steal" }),
    }),
    env
  );
  assert.equal(hijackWhResp.status, 400);

  // Dispatch Custom Webhook: 302 redirect rejected; 200 succeeds with custom header & escaped JSON
  const origFetch = globalThis.fetch;
  let capturedWhReq = null;
  try {
    globalThis.fetch = async (url, init) => {
      capturedWhReq = { url: String(url), init };
      return new Response("", { status: 302, headers: { Location: "https://internal.local/" } });
    };
    const redirRes = await notify.dispatchAlert(env, evilMsg, true);
    assert.equal(redirRes.sent, false);
    assert.match(redirRes.error || "", /302/);

    globalThis.fetch = async (url, init) => {
      capturedWhReq = { url: String(url), init };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const okWhRes = await notify.dispatchAlert(env, evilMsg, true);
    assert.equal(okWhRes.sent, true);
    assert.equal(okWhRes.channel, "custom_webhook");
    assert.equal(capturedWhReq.init.redirect, "manual");
    assert.equal(capturedWhReq.init.headers["X-Webhook-Token"], "Bearer hdr_secret_4455");
    assert.equal(JSON.parse(capturedWhReq.init.body).node, evilMsg.serverName);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Direct SMTP over Mock Sockets: port 25 rejection, anti-exfiltration, 465 implicit TLS + HTML card, 587 STARTTLS + AUTH LOGIN + dot-stuffing
  const port25Resp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "smtp", smtpHost: "smtp.qq.com", smtpPort: 25 }),
    }),
    env
  );
  assert.equal(port25Resp.status, 400);

  const mismatchSecResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "smtp",
        smtpHost: "smtp.qq.com",
        smtpPort: 465,
        smtpSecurity: "starttls",
      }),
    }),
    env
  );
  assert.equal(mismatchSecResp.status, 400);

  // Helper to create an interactive Mock Cloudflare Socket
  function createMockSmtpConnect(handler) {
    const trace = {
      connectOpts: null,
      startTlsCalled: false,
      commands: [],
      dataBody: "",
    };
    const connectFn = (addr, opts) => {
      trace.connectOpts = { addr, opts };
      let inData = false;
      let dataBuf = "";
      let isTls = opts.secureTransport === "on";
      let readCtrl = null;

      const makeStreamPair = () => {
        const readable = new ReadableStream({
          start(controller) {
            readCtrl = controller;
          },
        });
        let lineBuf = "";
        const writable = new WritableStream({
          write(chunk) {
            const text = new TextDecoder().decode(chunk);
            if (inData) {
              dataBuf += text;
              if (dataBuf.endsWith("\r\n.\r\n")) {
                trace.dataBody = dataBuf;
                inData = false;
                dataBuf = "";
                const reply = handler("DATA_END", { isTls });
                if (reply) readCtrl.enqueue(new TextEncoder().encode(`${reply}\r\n`));
              }
              return;
            }
            lineBuf += text;
            while (lineBuf.includes("\r\n")) {
              const idx = lineBuf.indexOf("\r\n");
              const line = lineBuf.slice(0, idx);
              lineBuf = lineBuf.slice(idx + 2);
              trace.commands.push({ line, isTls });
              if (line.toUpperCase() === "DATA") {
                inData = true;
              }
              const reply = handler(line, { isTls });
              if (reply) readCtrl.enqueue(new TextEncoder().encode(`${reply}\r\n`));
            }
          },
        });
        return { readable, writable };
      };

      let pair = makeStreamPair();
      // Emit initial 220 greeting
      readCtrl.enqueue(new TextEncoder().encode("220 mock.smtp.test ESMTP Ready\r\n"));

      const sock = {
        get readable() {
          return pair.readable;
        },
        get writable() {
          return pair.writable;
        },
        async close() {
          try {
            readCtrl?.close();
          } catch {
            // ignore
          }
        },
        startTls() {
          if (pair.readable.locked || pair.writable.locked) {
            throw new Error("Stream locks were NOT released before startTls()!");
          }
          trace.startTlsCalled = true;
          isTls = true;
          pair = makeStreamPair();
          return sock;
        },
      };
      return sock;
    };
    return { connectFn, trace };
  }

  // Save SMTP 465 SSL/TLS + card_html
  const saveSmtp465 = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "smtp",
        emailFrom: "alerts@example.com",
        emailTo: "ops@example.com",
        emailTemplate: "card_html",
        customWebhookEnabled: false,
        smtpHost: "smtp.qq.com",
        smtpPort: 465,
        smtpSecurity: "tls",
        smtpUser: "alerts@example.com",
        smtpPass: "qq_auth_code_998877",
      }),
    }),
    env
  );
  assert.equal(saveSmtp465.status, 200);

  // Anti-exfiltration: changing SMTP host without re-entering password MUST fail (400)
  const hijackSmtpHost = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ smtpHost: "evil.example.com" }),
    }),
    env
  );
  assert.equal(hijackSmtpHost.status, 400);

  // Backup export must NOT leak SMTP password or Custom Webhook URL/header secrets
  const bkp = await (await api.handleBackupExport(env)).json();
  const bkpStr = JSON.stringify(bkp);
  assert.equal(bkpStr.includes("qq_auth_code_998877"), false);
  assert.equal(bkpStr.includes("wh_secret_9988"), false);
  assert.equal(bkpStr.includes("hdr_secret_4455"), false);
  assert.equal(bkp.notify.emailTemplate, "card_html");
  assert.equal(bkp.notify.smtpHost, "smtp.qq.com");

  // Dispatch via 465 TLS mock socket with card_html multipart/alternative
  const mock465 = createMockSmtpConnect((line) => {
    if (line === "DATA_END") return "250 2.0.0 Queued";
    if (line.startsWith("EHLO ")) return "250-smtp.qq.com\r\n250 AUTH PLAIN LOGIN";
    if (line.startsWith("AUTH PLAIN ")) return "235 2.7.0 Auth OK";
    if (line.startsWith("MAIL FROM:")) return "250 2.1.0 OK";
    if (line.startsWith("RCPT TO:")) return "250 2.1.5 OK";
    if (line === "DATA") return "354 End data with <CR><LF>.<CR><LF>";
    if (line === "QUIT") return "221 Bye";
    return "500 Unknown";
  });
  notify.setSmtpConnectForTest(mock465.connectFn);
  try {
    const smtpRes = await notify.dispatchAlert(
      env,
      {
        serverId: "edge-01",
        serverName: "<script>alert(1)</script> Node",
        severity: "critical",
        subject: "[离线告警] Edge-01 离线",
        summary: "连续 3 分钟未收到心跳",
        details: ["最后在线: 12:00"],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(smtpRes.sent, true);
    assert.equal(smtpRes.channel, "smtp");
    assert.equal(mock465.trace.connectOpts.opts.secureTransport, "on");
    assert.equal(mock465.trace.connectOpts.addr.port, 465);
    assert.match(mock465.trace.dataBody, /multipart\/alternative/);
    assert.match(mock465.trace.dataBody, /text\/plain; charset="UTF-8"/);
    assert.match(mock465.trace.dataBody, /text\/html; charset="UTF-8"/);
    // Verify HTML card escapes <script>
    const htmlCard = notify.formatAlertHtml(
      {
        serverId: "edge-01",
        serverName: "<script>alert(1)</script>",
        severity: "critical",
        subject: "Test",
        summary: "Summary",
        details: [],
        occurredAtSec: 1797678000,
      },
      "zh"
    );
    assert.equal(htmlCard.includes("<script>"), false);
    assert.equal(htmlCard.includes("&lt;script&gt;"), true);
  } finally {
    notify.setSmtpConnectForTest(null);
  }

  // Test 587 STARTTLS + lock release + second EHLO + AUTH LOGIN fallback + RFC 5321 dot-stuffing + CRLF sanitize
  let loginStep = 0;
  const mock587 = createMockSmtpConnect((line, ctx) => {
    if (line === "DATA_END") return "250 OK";
    if (line.startsWith("EHLO ")) {
      return ctx.isTls
        ? "250-smtp.office365.com\r\n250 AUTH LOGIN"
        : "250-smtp.office365.com\r\n250 STARTTLS";
    }
    if (line === "STARTTLS") return "220 Ready to start TLS";
    if (line === "AUTH LOGIN") {
      loginStep = 1;
      return "334 VXNlcm5hbWU6";
    }
    if (loginStep === 1) {
      loginStep = 2;
      return "334 UGFzc3dvcmQ6";
    }
    if (loginStep === 2) {
      loginStep = 3;
      return "235 Auth succeeded";
    }
    if (line.startsWith("MAIL FROM:")) return "250 OK";
    if (line.startsWith("RCPT TO:")) return "250 OK";
    if (line === "DATA") return "354 Start mail input";
    if (line === "QUIT") return "221 Bye";
    return "500 Unknown";
  });

  await smtp.sendSmtpMail({
    host: "smtp.office365.com",
    port: 587,
    security: "starttls",
    user: "alerts@outlook.com",
    pass: "outlook_app_pass_1234",
    from: "alerts@outlook.com\r\nRCPT TO:<evil@attacker.com>",
    to: "ops@example.com",
    rawMime: "Subject: DotTest\r\n\r\n.leading-dot-line\r\nnormal-line",
    connectFn: mock587.connectFn,
  });
  assert.equal(mock587.trace.connectOpts.opts.secureTransport, "starttls");
  assert.equal(mock587.trace.startTlsCalled, true);
  const ehloCmds = mock587.trace.commands.filter((c) => c.line.startsWith("EHLO "));
  assert.equal(ehloCmds.length, 2);
  assert.equal(ehloCmds[0].isTls, false);
  assert.equal(ehloCmds[1].isTls, true);
  assert.ok(mock587.trace.commands.some((c) => c.line === "AUTH LOGIN" && c.isTls));
  // CRLF injection stripped from MAIL FROM
  const mailFromCmd = mock587.trace.commands.find((c) => c.line.startsWith("MAIL FROM:"));
  assert.equal(mailFromCmd.line.includes("\r"), false);
  assert.equal(mailFromCmd.line.includes("\n"), false);
  // RFC 5321 dot-stuffing doubled leading "." line
  assert.ok(mock587.trace.dataBody.includes("\r\n..leading-dot-line\r\n"));

  // Compact email template formatting check
  const compactText = notify.formatAlertCompactText(evilMsg, "en");
  assert.ok(compactText.includes("Node: "));
  assert.ok(compactText.includes("\r\n"));
});

test("v1.5.0 M4: revocable read-only qpro_ tokens (0 D1 reads on invalid prefix, 3-route whitelist, PII redaction, rate limit) and CF GraphQL usage", async () => {
  roTokens.resetRoTokenRateLimiterForTest();
  auth.resetLoginRateLimiterForTest();
  cfUsage.resetCfUsageCacheForTest();

  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "m4-strong-admin-password",
    SESSION_SECRET: "m4-vault-master-secret-0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
    ALERT_EMAIL_TO: "private-ops@example.com",
  };

  // Seed one node with private notes & custom report origin
  const createdSrv = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Tokyo-Private-01",
          region_code: "JP",
          notes: "Root SSH port 22222 / private vendor info",
        }),
      }),
      env
    )
  ).json();

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTo: "private-ops@example.com",
        customReportOrigin: "https://ingest.example.com",
      }),
    }),
    env
  );

  // 1. Invalid prefix / malformed Bearer tokens MUST return 401 with ZERO D1 reads
  queryLog.length = 0;
  for (const badHeader of ["Bearer not_qpro_token", "Bearer qpro_tooshort", "Bearer qp_agent_1234567890"]) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: { Authorization: badHeader },
      }),
      env
    );
    assert.equal(r.status, 401);
  }
  assert.equal(queryLog.length, 0, "Invalid prefix Bearer tokens must touch D1 0 times");

  // 2. Admin login + secondary password verification when issuing read-only token
  const { cookie } = await auth.createSessionCookie(env, true);
  const cookiePair = cookie.split(";")[0];

  const badPwdCreate = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Widget", current_password: "wrong-password" }),
    }),
    env
  );
  assert.equal(badPwdCreate.status, 401);

  const okCreateResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        label: "iPhone Scriptable",
        include_notes: false,
        current_password: env.ADMIN_PASSWORD,
      }),
    }),
    env
  );
  assert.equal(okCreateResp.status, 200);
  const okCreate = await okCreateResp.json();
  assert.match(okCreate.token, /^qpro_[a-f0-9]{48}$/);
  assert.equal(okCreate.tokens.length, 1);
  assert.equal(okCreate.tokens[0].token_hash, undefined);

  // Also issue a second token with include_notes: true
  const withNotesResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        label: "Internal Display",
        include_notes: true,
        current_password: env.ADMIN_PASSWORD,
      }),
    }),
    env
  );
  assert.equal(withNotesResp.status, 200);
  const withNotes = await withNotesResp.json();

  // 3. Valid qpro_ token: allowed on 3 read-only routes ONLY, 0 D1 writes, PII redacted
  queryLog.length = 0;
  const roOverviewResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roOverviewResp.status, 200);
  const roOverview = await roOverviewResp.json();
  assert.equal(roOverview.notify_summary.email_to, "");
  assert.equal(roOverview.custom_report_origin, "");
  assert.equal(roOverview.default_dev_password, false);
  assert.equal(roOverview.servers[0].token_hint, "");
  assert.equal(roOverview.servers[0].notes, "");
  assert.equal(
    queryLog.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)),
    false,
    "Read-only token requests must perform 0 D1 writes"
  );

  // Second token with include_notes=true sees notes, still redacts email & token_hint
  const roNotesOv = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: { Authorization: `Bearer ${withNotes.token}` },
      }),
      env
    )
  ).json();
  assert.equal(roNotesOv.servers[0].notes, "Root SSH port 22222 / private vendor info");
  assert.equal(roNotesOv.servers[0].token_hint, "");
  assert.equal(roNotesOv.notify_summary.email_to, "");

  // History and events allowed
  const roHistResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${createdSrv.id}/history?range=24h`, {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roHistResp.status, 200);

  const roEvResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/events", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roEvResp.status, 200);

  // Strict 403 rejection on ALL admin & write endpoints
  for (const [method, path] of [
    ["GET", "/api/v1/settings"],
    ["PUT", "/api/v1/settings"],
    ["GET", "/api/v1/backup/export"],
    ["GET", "/api/v1/auth/ro-tokens"],
    ["GET", "/api/v1/auth/passkeys"],
    ["GET", "/api/v1/system/cf-usage"],
    ["POST", "/api/v1/servers"],
    ["DELETE", `/api/v1/servers/${createdSrv.id}`],
  ]) {
    const denied = await workerEntry.fetch(
      new Request(`https://pulse.example.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${okCreate.token}` },
      }),
      env
    );
    assert.equal(denied.status, 403, `Expected 403 for ${method} ${path}`);
  }

  // 4. Revocation immediately invalidates the token
  const revResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/ro-tokens/${okCreate.item.id}/delete`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(revResp.status, 200);
  const afterRev = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(afterRev.status, 401);

  // 5. Isolated rate limiter: 20 bad qpro_ guesses lock at 429 (0 D1 reads) without locking admin login
  const badValidShape = `qpro_${"a".repeat(48)}`;
  for (let i = 0; i < 20; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: {
          Authorization: `Bearer ${badValidShape}`,
          "CF-Connecting-IP": "203.0.113.77",
        },
      }),
      env
    );
    assert.equal(r.status, 401);
  }
  queryLog.length = 0;
  const lockedRo = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: {
        Authorization: `Bearer ${badValidShape}`,
        "CF-Connecting-IP": "203.0.113.77",
      },
    }),
    env
  );
  assert.equal(lockedRo.status, 429);
  assert.equal(queryLog.length, 0, "Rate-limited qpro_ request must perform 0 D1 reads");
  assert.equal(auth.checkLoginRateLimit("203.0.113.77").allowed, true);

  // 6. Optional Cloudflare GraphQL Real Usage panel: validation, AES-GCM storage, 5m cache & error redaction
  const badAccResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/cf-usage", {
      method: "PUT",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true, accountId: "not-32-hex" }),
    }),
    env
  );
  assert.equal(badAccResp.status, 400);

  const cfSecretToken = "cf_analytics_ro_secret_token_9876543210";
  const saveCfResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/cf-usage", {
      method: "PUT",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
        accountId: "0123456789abcdef0123456789abcdef",
        databaseId: "11111111-2222-3333-4444-555555555555",
        scriptName: "quietpulse",
        apiToken: cfSecretToken,
      }),
    }),
    env
  );
  assert.equal(saveCfResp.status, 200);
  const saveCfData = await saveCfResp.json();
  assert.equal(saveCfData.config.has_token, true);
  assert.equal(JSON.stringify(saveCfData).includes(cfSecretToken), false);

  let graphqlCalls = 0;
  cfUsage.setCfUsageFetchForTest(async (url, init) => {
    graphqlCalls += 1;
    assert.equal(String(url), "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(init.headers.Authorization, `Bearer ${cfSecretToken}`);
    return new Response(
      JSON.stringify({
        data: {
          viewer: {
            accounts: [
              {
                d1AnalyticsAdaptiveGroups: [
                  { sum: { readQueries: 5000, writeQueries: 1200, rowsRead: 250000, rowsWritten: 25000 } },
                ],
                workersInvocationsAdaptive: [{ sum: { requests: 15000, errors: 1 } }],
              },
            ],
          },
        },
      }),
      { status: 200 }
    );
  });

  try {
    const u1 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u1.ok, true);
    assert.equal(u1.usage.cached, false);
    assert.equal(u1.usage.d1_rows_read, 250000);
    assert.equal(u1.usage.d1_reads_pct, 5);
    assert.equal(u1.usage.d1_rows_written, 25000);
    assert.equal(u1.usage.d1_writes_pct, 25);
    assert.equal(u1.usage.worker_requests, 15000);
    assert.equal(u1.usage.worker_requests_pct, 15);
    assert.equal(graphqlCalls, 1);

    // 2nd call hits 5-minute Isolate cache
    const u2 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u2.usage.cached, true);
    assert.equal(graphqlCalls, 1);

    // ?force=1 bypasses cache
    const u3 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage?force=1", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u3.usage.cached, false);
    assert.equal(graphqlCalls, 2);

    // Error fallback redacts secret token
    cfUsage.setCfUsageFetchForTest(async () => {
      return new Response(`forbidden for ${cfSecretToken}`, { status: 403 });
    });
    const uErr = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage?force=1", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(uErr.ok, true);
    assert.equal(uErr.usage, null);
    assert.equal(uErr.error.includes(cfSecretToken), false);
    assert.match(uErr.error, /HTTP 403/);
  } finally {
    cfUsage.setCfUsageFetchForTest(null);
  }
});

test("v1.5.1: /releases/* edge-cache proxy respects static precedence, whitelist, redirect SSRF guard, ELF validation & caching", async () => {
  const mkValidElf64 = (eMachine = 62) => {
    const b = new Uint8Array(128);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = 2; // ELF64
    b[5] = 1; // little-endian
    b[18] = eMachine & 0xff;
    b[19] = (eMachine >> 8) & 0xff;
    return b;
  };
  const validSums =
    `${"a".repeat(64)}  qp-agent-linux-amd64\n` +
    `${"b".repeat(64)}  qp-agent-linux-arm64\n`;

  const cacheStore = new Map();
  const mockCache = {
    async match(req) {
      const k = typeof req === "string" ? req : req.url;
      const hit = cacheStore.get(k);
      if (!hit) return undefined;
      return new Response(hit.buf.slice(), {
        status: hit.status,
        headers: new Headers(hit.headers),
      });
    },
    async put(req, resp) {
      const k = typeof req === "string" ? req : req.url;
      const buf = new Uint8Array(await resp.arrayBuffer());
      cacheStore.set(k, {
        status: resp.status,
        headers: Array.from(resp.headers.entries()),
        buf,
      });
    },
  };

  let fetchCount = 0;
  const baseEnv = {
    DB: null,
    ASSETS: {
      async fetch() {
        return new Response("Not Found", { status: 404 });
      },
    },
    AGENT_RELEASE_EDGE_PROXY: "true",
  };

  // 1. Static asset hit ALWAYS wins with 0 upstream fetches
  const staticEnv = {
    ...baseEnv,
    ASSETS: {
      async fetch() {
        return new Response(validSums, { status: 200 });
      },
    },
  };
  const rStatic = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    staticEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("should not call", { status: 500 });
      },
    }
  );
  assert.equal(rStatic.status, 200);
  assert.equal(fetchCount, 0);

  // 2. Disabled proxy returns 404 with 0 fetches
  const rDisabled = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    { ...baseEnv, AGENT_RELEASE_EDGE_PROXY: "" },
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("nope", { status: 500 });
      },
    }
  );
  assert.equal(rDisabled.status, 404);
  assert.equal(fetchCount, 0);

  // 3. Whitelist blocks arbitrary filenames, path traversal & non-GET/HEAD methods
  for (const badPath of ["/releases/evil.bin", "/releases/../secret", "/releases/sub/SHA256SUMS.txt"]) {
    const rBad = await releases.handleReleaseAssetRequest(
      new Request(`https://pulse.example.com${badPath}`),
      badPath,
      "GET",
      baseEnv,
      undefined,
      {
        cache: mockCache,
        fetchFn: async () => {
          fetchCount++;
          return new Response("nope", { status: 200 });
        },
      }
    );
    assert.equal(rBad.status, 404);
  }
  assert.equal(fetchCount, 0);

  const rPost = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt", { method: "POST" }),
    "/releases/SHA256SUMS.txt",
    "POST",
    baseEnv,
    undefined,
    { cache: mockCache }
  );
  assert.equal(rPost.status, 405);

  // 4. Rejects SSRF redirect to non-GitHub host and does NOT cache
  const rSsrf = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/pwn" } }),
    }
  );
  assert.equal(rSsrf.status, 502);
  assert.equal(cacheStore.size, 0);

  // 5. Rejects HTML/corrupt binary (invalid ELF magic) and does NOT cache
  const rBadElf = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response("<html>not an elf</html>", { status: 200 }),
    }
  );
  assert.equal(rBadElf.status, 502);
  assert.equal(cacheStore.size, 0);

  // 6. Valid GitHub -> objects.githubusercontent.com redirect with valid ELF64 serves & populates edge cache
  const elfBytes = mkValidElf64(62);
  const seenUrls = [];
  const rElf1 = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async (u) => {
        fetchCount++;
        seenUrls.push(String(u));
        if (String(u).startsWith("https://github.com/")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://objects.githubusercontent.com/releases/qp-agent-linux-amd64" },
          });
        }
        return new Response(elfBytes, { status: 200 });
      },
    }
  );
  assert.equal(rElf1.status, 200);
  assert.equal(rElf1.headers.get("X-QuietPulse-Release-Source"), "edge-proxy");
  assert.match(rElf1.headers.get("Cache-Control") || "", /immutable/);
  assert.equal(seenUrls[0], `https://github.com/yfladgit/QuietPulse/releases/download/v${billing.WORKER_VERSION}/qp-agent-linux-amd64`);
  assert.equal((await rElf1.arrayBuffer()).byteLength, elfBytes.byteLength);
  const fetchCountAfterFirst = fetchCount;

  // 7. Subsequent GET & HEAD hit edge-cache with 0 upstream fetches
  const rElf2 = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("should hit cache", { status: 500 });
      },
    }
  );
  assert.equal(rElf2.status, 200);
  assert.equal(rElf2.headers.get("X-QuietPulse-Release-Source"), "edge-cache");
  assert.equal((await rElf2.arrayBuffer()).byteLength, elfBytes.byteLength);
  assert.equal(fetchCount, fetchCountAfterFirst);

  const rElfHead = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64", { method: "HEAD" }),
    "/releases/qp-agent-linux-amd64",
    "HEAD",
    baseEnv,
    undefined,
    { cache: mockCache }
  );
  assert.equal(rElfHead.status, 200);
  assert.equal(rElfHead.headers.get("Content-Length"), String(elfBytes.byteLength));
  assert.equal((await rElfHead.arrayBuffer()).byteLength, 0);

  // 8. Valid & malformed SHA256SUMS.txt handling
  const rBadSums = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response("not valid checksums", { status: 200 }),
    }
  );
  assert.equal(rBadSums.status, 502);

  const rGoodSums = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response(validSums, { status: 200 }),
    }
  );
  assert.equal(rGoodSums.status, 200);
  assert.equal(await rGoodSums.text(), validSums);
});

test("v1.5.1: deploy-lib, wrangler.example.jsonc defaults, setup builder, predeploy guard & smoke checker", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");

  // 1. wrangler.example.jsonc defaults to ALERT_EMAIL_PROVIDER=none and omits active send_email binding
  const exRaw = readFileSync(resolve(root, "wrangler.example.jsonc"), "utf8");
  const exParsed = deployLib.parseJsoncText(exRaw);
  assert.equal(exParsed.vars.ALERT_EMAIL_PROVIDER, "none");
  assert.equal(exParsed.send_email, undefined);

  // 2. setupHelper.sanitizeCustomDomain & buildWranglerJsonc produce valid JSONC across all 3 modes
  assert.equal(setupHelper.sanitizeCustomDomain("https://Pulse.Example.COM/foo"), "pulse.example.com");
  assert.equal(setupHelper.sanitizeCustomDomain("not a domain!"), "");
  for (const mode of ["static", "edge_proxy", "github"]) {
    const gen = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: mode,
    });
    const meta = deployLib.extractWranglerUpgradeMeta(gen);
    assert.equal(meta.customDomain, "pulse.example.org");
    assert.equal(meta.edgeProxy, mode === "edge_proxy");
    assert.equal(Boolean(meta.releaseBase), mode === "github");
    assert.equal(deployLib.parseJsoncText(gen).send_email, undefined);
  }

  // 3. ELF64 validator catches wrong architecture & accepts x86_64/arm64
  const mkElf = (machine) => {
    const b = Buffer.alloc(128, 0);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(machine, 18);
    return b;
  };
  assert.equal(deployLib.validateElfBinary(mkElf(62), "qp-agent-linux-amd64").ok, true);
  assert.equal(deployLib.validateElfBinary(mkElf(183), "qp-agent-linux-arm64").ok, true);
  assert.equal(deployLib.validateElfBinary(mkElf(183), "qp-agent-linux-amd64").ok, false);
  assert.equal(deployLib.validateElfBinary(Buffer.from("<html>"), "qp-agent-linux-amd64").ok, false);

  // 4. checkStaticReleaseAssets fail-closed in static mode, passes in edge_proxy / external / valid static
  const sandboxRoot = mkdtempSync(join(tmpdir(), "qp-predeploy-"));
  try {
    const staticCfg = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: "static",
    });
    const edgeCfg = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: "edge_proxy",
    });

    const cMissing = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cMissing.ok, false);
    assert.ok(cMissing.missing.includes("SHA256SUMS.txt"));

    const cEdge = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: edgeCfg });
    assert.equal(cEdge.ok, true);
    assert.equal(cEdge.mode, "edge_proxy");

    // Populate valid static binaries & hashes
    const relDir = resolve(sandboxRoot, "public", "releases");
    mkdirSync(relDir, { recursive: true });
    const amd = mkElf(62);
    const arm = mkElf(183);
    const hAmd = createHash("sha256").update(amd).digest("hex");
    const hArm = createHash("sha256").update(arm).digest("hex");
    writeFileSync(resolve(relDir, "qp-agent-linux-amd64"), amd);
    writeFileSync(resolve(relDir, "qp-agent-linux-arm64"), arm);
    writeFileSync(
      resolve(relDir, "SHA256SUMS.txt"),
      `${hAmd}  qp-agent-linux-amd64\n${hArm}  qp-agent-linux-arm64\n`,
      "utf8"
    );
    const cValid = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cValid.ok, true);
    assert.equal(cValid.sumsCount, 2);

    // Corrupt one binary -> fails closed
    writeFileSync(resolve(relDir, "qp-agent-linux-amd64"), Buffer.concat([amd, Buffer.from([1])]));
    const cCorrupt = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cCorrupt.ok, false);
    assert.equal(cCorrupt.mismatched.length, 1);
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }

  // 5. runProductionSmokeCheck passes against mock healthy endpoints
  const mockSmoke = await deployLib.runProductionSmokeCheck({
    baseUrl: "https://pulse.example.org",
    redactDomain: true,
    fetchFn: async (u, init = {}) => {
      const p = new URL(String(u)).pathname;
      const m = (init.method || "GET").toUpperCase();
      if (p === "/") {
        return new Response("<!doctype html>", {
          status: 200,
          headers: {
            "X-Frame-Options": "DENY",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; script-src 'self'",
          },
        });
      }
      if (p === "/api/v1/auth/check") {
        return Response.json(
          { ok: true, authenticated: false, password_configured: true, default_dev_password: false },
          { status: 200, headers: { "Cache-Control": "no-store" } }
        );
      }
      if (p.startsWith("/api/v1/auth/logout") && m === "POST") {
        return new Response("Forbidden", { status: 403 });
      }
      if (p.startsWith("/api/")) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (p === "/install-agent.sh" && m === "HEAD") {
        return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
      }
      if (p === "/theme-init.js") {
        return new Response("/* theme */", { status: 200 });
      }
      if (p === "/releases/SHA256SUMS.txt") {
        return new Response(
          `${"a".repeat(64)}  qp-agent-linux-amd64\n${"b".repeat(64)}  qp-agent-linux-arm64\n`,
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(mockSmoke.ok, true);
  assert.equal(mockSmoke.results.length, 6);
});




