import test from "node:test";
import assert from "node:assert/strict";
import {
  api,
  auth,
  billing,
  createTestD1,
  cron,
  enroll,
  ingest,
  notify,
  webFormat,
  workerEntry,
} from "./helpers/harness.mjs";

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

test("v1.6.0 M3: Billing cycle atomic archival (Cron & Ingest), 24-month purge, API, RFC 5545 .ics & CSV export", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const GB = 1024 ** 3;

  // 1. Cron rollover archives closing cycle atomically before resetting totals
  const crCron = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Tokyo-Archive-Cron",
          billing_mode: "tx_only",
          billing_reset_day: 1,
          monthly_quota_gb: 500,
          traffic_unit_base: 1000,
        }),
      }),
      env
    )
  ).json();

  const feb01Utc = Math.floor(Date.UTC(2026, 1, 1, 2, 0, 0) / 1000); // 2026-02-01 10:00 UTC+8
  await db
    .prepare(
      "UPDATE servers SET current_cycle_key = '2026-01-01', cycle_rx_bytes = ?, cycle_tx_bytes = ?, status = 'online', last_seen_at = ? WHERE id = ?"
    )
    .bind(80 * GB, 120 * GB, feb01Utc - 30, crCron.id)
    .run();

  await cron.runScheduledTasks(env, feb01Utc * 1000);

  const afterCronSrv = await db
    .prepare("SELECT current_cycle_key, cycle_rx_bytes, cycle_tx_bytes FROM servers WHERE id = ?")
    .bind(crCron.id)
    .first();
  assert.equal(afterCronSrv.current_cycle_key, "2026-02-01");
  assert.equal(afterCronSrv.cycle_rx_bytes, 0);
  assert.equal(afterCronSrv.cycle_tx_bytes, 0);

  const histResp1 = await api.handleServerBillingHistory(
    crCron.id,
    new URL(`https://pulse.example.com/api/v1/servers/${crCron.id}/billing-history?limit=12`),
    env
  );
  assert.equal(histResp1.status, 200);
  const hist1 = await histResp1.json();
  assert.equal(hist1.cycles.length, 1);
  assert.equal(hist1.cycles[0].cycle_key, "2026-01-01");
  assert.equal(hist1.cycles[0].rx_bytes, 80 * GB);
  assert.equal(hist1.cycles[0].tx_bytes, 120 * GB);
  assert.equal(hist1.cycles[0].billable_bytes, 120 * GB); // tx_only!
  assert.equal(hist1.cycles[0].quota_gb, 500);
  assert.equal(hist1.cycles[0].unit_base, 1000);

  // 2. Duplicate/monotonic archive protection: a smaller rollover for the same cycle_key cannot clobber larger archived totals
  await db
    .prepare("UPDATE servers SET current_cycle_key = '2026-01-01', cycle_rx_bytes = ?, cycle_tx_bytes = ? WHERE id = ?")
    .bind(1 * GB, 2 * GB, crCron.id)
    .run();
  await cron.runScheduledTasks(env, (feb01Utc + 60) * 1000);
  const histAfterDup = await (
    await api.handleServerBillingHistory(
      crCron.id,
      new URL(`https://pulse.example.com/api/v1/servers/${crCron.id}/billing-history`),
      env
    )
  ).json();
  assert.equal(histAfterDup.cycles[0].billable_bytes, 120 * GB, "monotonic WHERE must keep larger archived cycle");

  // 3. Ingest rollover archives closing cycle atomically inside the same batch
  const crIngest = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "SG-Archive-Ingest",
          billing_mode: "bidirectional",
          billing_reset_day: 1,
          monthly_quota_gb: 1000,
        }),
      }),
      env
    )
  ).json();
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "UPDATE servers SET current_cycle_key = '2020-01-01', cycle_rx_bytes = ?, cycle_tx_bytes = ?, status = 'online', last_seen_at = ?, last_sample_ts = ?, boot_id = 'b-arch', detected_nic = 'eth0', last_raw_rx_bytes = 1000, last_raw_tx_bytes = 1000 WHERE id = ?"
    )
    .bind(30 * GB, 45 * GB, nowSec - 60, nowSec - 60, crIngest.id)
    .run();
  const repResp = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${crIngest.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec - 5,
            boot_id: "b-arch",
            uptime_sec: 200,
            cpu_pct: 5,
            load_1: 0.1,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 2000,
            tx_total_bytes: 3000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(repResp.status, 200);
  const ingHist = await (
    await api.handleServerBillingHistory(
      crIngest.id,
      new URL(`https://pulse.example.com/api/v1/servers/${crIngest.id}/billing-history`),
      env
    )
  ).json();
  assert.equal(ingHist.cycles.length, 1);
  assert.equal(ingHist.cycles[0].cycle_key, "2020-01-01");
  assert.equal(ingHist.cycles[0].billable_bytes, 75 * GB);

  // 4. Daily retention purge removes rows older than 24 months (730d) while preserving recent cycles
  const mar02Utc = Math.floor(Date.UTC(2026, 2, 2, 2, 0, 0) / 1000); // 2026-03-02 10:00 UTC+8
  await db
    .prepare(
      "INSERT INTO billing_cycle_history (server_id, cycle_key, cycle_type, billing_mode, unit_base, quota_gb, rx_bytes, tx_bytes, billable_bytes, price_label, archived_at) VALUES (?, '2023-01-01', 'monthly', 'bidirectional', 1024, 500, 100, 100, 200, '', ?)"
    )
    .bind(crCron.id, mar02Utc - 800 * 86400)
    .run();
  await cron.runScheduledTasks(env, mar02Utc * 1000);
  const afterPurge = await (
    await api.handleServerBillingHistory(
      crCron.id,
      new URL(`https://pulse.example.com/api/v1/servers/${crCron.id}/billing-history`),
      env
    )
  ).json();
  assert.equal(afterPurge.cycles.some((c) => c.cycle_key === "2023-01-01"), false);
  assert.equal(afterPurge.cycles.some((c) => c.cycle_key === "2026-01-01"), true);

  // 5. handleDeleteServer cleans up billing_cycle_history & unknown server returns 404
  await api.handleDeleteServer(crCron.id, env);
  const orphanRows = (
    await db.prepare("SELECT * FROM billing_cycle_history WHERE server_id = ?").bind(crCron.id).all()
  ).results;
  assert.equal(orphanRows.length, 0);
  const notFoundResp = await api.handleServerBillingHistory(
    crCron.id,
    new URL(`https://pulse.example.com/api/v1/servers/${crCron.id}/billing-history`),
    env
  );
  assert.equal(notFoundResp.status, 404);

  // 6. RFC 5545 .ics export: CRLF, 75-octet UTF-8 folding, CRLF injection defense, zero notes/secrets
  const ics = webFormat.buildRenewalsIcs(
    [
      {
        id: "tokyo-01",
        name: "Tokyo;Edge,01\r\nSUMMARY:INJECTED_FAKE_EVENT",
        region_code: "JP",
        region_label: "东京超长地区描述测试用于触发七十五字节折叠边界检查",
        expiry_date: "2026-12-31",
        price_label: "$49.9/yr",
        auto_renew: true,
        notes: "TOP_SECRET_ROOT_NOTE_MUST_NOT_LEAK",
      },
      {
        id: "no-expiry",
        name: "Permanent-Box",
        region_code: "US",
        region_label: "",
        expiry_date: "",
        price_label: "Free",
        auto_renew: false,
      },
    ],
    feb01Utc
  );
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  assert.ok(!ics.includes("TOP_SECRET_ROOT_NOTE_MUST_NOT_LEAK"), "notes must never appear in .ics");
  assert.ok(!ics.includes("\r\nSUMMARY:INJECTED_FAKE_EVENT"), "CRLF injection must be neutralized");
  assert.ok(ics.includes("DTSTART;VALUE=DATE:20261231\r\n"));
  assert.ok(ics.includes("DTEND;VALUE=DATE:20270101\r\n"));
  assert.ok(ics.includes("TRIGGER:-P7D\r\n"));
  assert.ok(ics.includes("TRIGGER:-P1D\r\n"));
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 1, "nodes without expiry_date must be skipped");
  // Verify every single physical line is <= 75 UTF-8 octets per RFC 5545 Section 3.1
  const enc = new TextEncoder();
  for (const rawLine of ics.split("\r\n")) {
    assert.ok(enc.encode(rawLine).length <= 75, `ICS line exceeded 75 octets: ${rawLine}`);
  }

  // 7. Billing CSV export neutralizes formula injection
  const csv = webFormat.buildBillingHistoryCsv("=CMD|' /C calc'!A0", [
    {
      cycle_key: "2026-01-01",
      rx_bytes: 10 * GB,
      tx_bytes: 20 * GB,
      billable_bytes: 30 * GB,
      quota_gb: 100,
      billing_mode: "bidirectional",
      unit_base: 1024,
      archived_at: feb01Utc,
    },
  ]);
  assert.ok(csv.startsWith("\uFEFFServer,Cycle,"));
  assert.ok(csv.includes("'=CMD"), "spreadsheet formula prefix must be neutralized with leading apostrophe");
  assert.ok(csv.includes("30.00,100,30.0%,GiB,bidirectional"));
});

test("v1.7.0 M3: exact D1 per-node quota summation & warning guard, 3x interval offline floor, and Agent report_interval_sec auto-sync", async () => {
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  // 1. Mixed-interval fleet (30s + 300s): exact per-node sum = 2880 + 288 = 3168 reports/day
  // (Old arithmetic mean avgInterval=165s would wrongly give ~1047 reports/day!)
  const nFast = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Fast-30s", report_interval_sec: 30 }),
      }),
      env
    )
  ).json();
  const nSlow = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Slow-300s", report_interval_sec: 300 }),
      }),
      env
    )
  ).json();

  // handleCreateServer must enforce offline_threshold_sec >= report_interval_sec * 3 (300*3 = 900)
  const slowRow = await db
    .prepare("SELECT report_interval_sec, offline_threshold_sec FROM servers WHERE id = ?")
    .bind(nSlow.id)
    .first();
  assert.equal(slowRow.report_interval_sec, 300);
  assert.equal(slowRow.offline_threshold_sec, 900);

  let ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.d1_budget_estimate.daily_writes, 3168 * 3 + 120 * 2 + 25);
  assert.equal(ov.d1_budget_estimate.warning_level, "ok");
  assert.equal(ov.d1_budget_estimate.recommended_interval_sec, null);

  // 2. Quick Enroll with report_interval_sec=150 auto-enforces offline_threshold_sec >= 450
  const enrollTok = await (
    await enroll.handleCreateEnrollToken(
      new Request("https://pulse.example.com/api/v1/enroll-tokens", {
        method: "POST",
        body: JSON.stringify({ preset_name: "Enroll-150s" }),
      }),
      env
    )
  ).json();
  const enrolled = await (
    await enroll.handleAgentEnroll(
      new Request("https://pulse.example.com/api/v1/enroll", {
        method: "POST",
        headers: { Authorization: `Bearer ${enrollTok.enroll_key}` },
        body: JSON.stringify({ hostname: "enroll-150", report_interval_sec: 150 }),
      }),
      env
    )
  ).json();
  assert.equal(enrolled.ok, true);
  assert.equal(enrolled.report_interval_sec, 150);
  assert.ok(enrolled.offline_threshold_sec >= 450);

  // 3. Agent heartbeat with report_interval_sec=120 syncs servers.report_interval_sec inside single UPDATE servers
  const nowSec = Math.floor(Date.now() / 1000);
  queryLog.length = 0;
  const rep1 = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${nFast.token}` },
      body: JSON.stringify({
        agent_version: "1.7.0",
        report_interval_sec: 120,
        samples: [
          {
            ts: nowSec - 60,
            boot_id: "b-sync-1",
            uptime_sec: 300,
            cpu_pct: 12,
            load_1: 0.2,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(rep1.status, 200);
  const fastAfterSync = await db
    .prepare("SELECT report_interval_sec, offline_threshold_sec FROM servers WHERE id = ?")
    .bind(nFast.id)
    .first();
  assert.equal(fastAfterSync.report_interval_sec, 120);
  assert.equal(queryLog.filter((q) => /^UPDATE\s+servers\b/i.test(q)).length, 1);

  // Legacy Agent omitting report_interval_sec preserves existing 120s
  const repLegacy = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${nFast.token}` },
      body: JSON.stringify({
        agent_version: "1.6.1",
        samples: [
          {
            ts: nowSec,
            boot_id: "b-sync-1",
            uptime_sec: 420,
            cpu_pct: 10,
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
  assert.equal(repLegacy.status, 200);
  const fastAfterLegacy = await db
    .prepare("SELECT report_interval_sec FROM servers WHERE id = ?")
    .bind(nFast.id)
    .first();
  assert.equal(fastAfterLegacy.report_interval_sec, 120);

  // 4. Cron anti-false-offline guard: nFast has offline_threshold_sec=180 but synced report_interval_sec=120
  //    Effective threshold = max(180, 120*3) = 360s -> 240s elapsed MUST stay online, 370s elapsed goes offline!
  await db
    .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, offline_threshold_sec = 180, report_interval_sec = 120 WHERE id = ?")
    .bind(nowSec - 240, nFast.id)
    .run();
  await cron.runScheduledTasks(env, nowSec * 1000);
  const st240 = await db.prepare("SELECT status FROM servers WHERE id = ?").bind(nFast.id).first("status");
  assert.equal(st240, "online", "240s < 3*120s must NOT falsely trigger offline");

  await db
    .prepare("UPDATE servers SET last_seen_at = ? WHERE id = ?")
    .bind(nowSec - 370, nFast.id)
    .run();
  await cron.runScheduledTasks(env, nowSec * 1000);
  const st370 = await db.prepare("SELECT status FROM servers WHERE id = ?").bind(nFast.id).first("status");
  assert.equal(st370, "offline", "370s >= 3*120s must trigger offline");

  // 5. D1 quota warning_level ("warn" >=75%, "critical" >=90%) & recommended_interval_sec
  const db2 = createTestD1();
  const env2 = { DB: db2 };
  const seedN = async (count) => {
    const stmts = [];
    for (let i = 0; i < count; i++) {
      stmts.push(
        db2
          .prepare(
            `INSERT INTO servers (id, name, token_hash, token_hint, report_interval_sec, offline_threshold_sec, created_at, updated_at)
             VALUES (?, ?, ?, 'qp_...', 60, 180, ?, ?)`
          )
          .bind(`n-${i}`, `Node-${i}`, `hash-${i}`, nowSec, nowSec)
      );
    }
    await db2.batch(stmts);
  };
  await seedN(20);
  const ov20 = await (await api.handleOverview(env2)).json();
  assert.equal(ov20.d1_budget_estimate.warning_level, "warn");
  assert.equal(ov20.d1_budget_estimate.recommended_interval_sec, 90);

  // Add 10 more nodes (total 30 @ 60s -> 133.2% critical, recommend 120s)
  const extraStmts = [];
  for (let i = 20; i < 30; i++) {
    extraStmts.push(
      db2
        .prepare(
          `INSERT INTO servers (id, name, token_hash, token_hint, report_interval_sec, offline_threshold_sec, created_at, updated_at)
           VALUES (?, ?, ?, 'qp_...', 60, 180, ?, ?)`
        )
        .bind(`n-${i}`, `Node-${i}`, `hash-${i}`, nowSec, nowSec)
    );
  }
  await db2.batch(extraStmts);
  const ov30 = await (await api.handleOverview(env2)).json();
  assert.equal(ov30.d1_budget_estimate.warning_level, "critical");
  assert.equal(ov30.d1_budget_estimate.recommended_interval_sec, 120);
});
