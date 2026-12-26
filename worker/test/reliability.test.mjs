import test from "node:test";
import assert from "node:assert/strict";
import {
  api,
  auth,
  billing,
  createTestD1,
  cron,
  ingest,
  workerEntry,
} from "./helpers/harness.mjs";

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
