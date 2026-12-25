import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const GB_BIN = 1024 ** 3;
const GB_DEC = 1_000_000_000;
const MB = 1024 ** 2;
const nowSec = Math.floor(Date.now() / 1000);

function sha256(s) {
  return createHash("sha256").update(s).digest("hex");
}

function sqlStr(v) {
  return `'${String(v ?? "").replace(/'/g, "''")}'`;
}

function bytesPerUnit(unitBase) {
  return unitBase === 1000 ? GB_DEC : GB_BIN;
}

function offsetParts(tsSec, offsetMin = 480) {
  const d = new Date((tsSec + offsetMin * 60) * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function formatDateYMD(y, m, d) {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function futureDate(days, offsetMin = 480) {
  const p = offsetParts(nowSec + days * 86400, offsetMin);
  return formatDateYMD(p.y, p.m, p.day);
}

function computeCycleKey(resetDay, tsSec, offsetMin = 480) {
  const p = offsetParts(tsSec, offsetMin);
  const clampDay = (y, m, day) => {
    const maxD = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return Math.min(Math.max(1, day), maxD);
  };
  const curReset = clampDay(p.y, p.m, resetDay);
  if (p.day >= curReset) {
    return formatDateYMD(p.y, p.m, curReset);
  }
  const prevY = p.m === 1 ? p.y - 1 : p.y;
  const prevM = p.m === 1 ? 12 : p.m - 1;
  return formatDateYMD(prevY, prevM, clampDay(prevY, prevM, resetDay));
}

const fleet = [
  {
    id: "tokyo-edge-01",
    name: "Tokyo-Edge-01",
    region_code: "JP",
    region_label: "东京 Lite",
    is_domestic: 0,
    sort_order: 10,
    primary_nic: "eth0",
    billing_mode: "bidirectional",
    billing_reset_day: 18,
    billing_cycle_type: "rolling_days",
    billing_cycle_days: 30,
    billing_anchor_date: futureDate(-12, 540),
    monthly_quota_gb: 1000,
    traffic_unit_base: 1000,
    billing_tz_offset_min: 540,
    exclude_from_total: 0,
    usedRxGB: 94.2,
    usedTxGB: 90.4,
    expiry_date: futureDate(29, 540),
    price_label: "¥15.99/月",
    auto_renew: 1,
    auto_renew_months: 1,
    offline_threshold_sec: 180,
    notes: "AI 专属落地 · 30天滚动计费 + 自动续期 · 十进制 GB + UTC+9",
    status: "online",
    os_info: "Debian GNU/Linux 12",
    kernel_info: "6.1.0-32-cloud-amd64",
    arch: "amd64",
    cpu_cores: 1,
    cpu_model: "AMD EPYC 7763 64-Core Processor",
    virt_type: "KVM",
    agent_version: "1.5.2",
    uptimeDays: 18,
    cpuBase: 4.8,
    cpuSteal: 0.4,
    memUsed: 214 * MB,
    memTotal: 973 * MB,
    swapUsed: 0,
    swapTotal: 1024 * MB,
    diskUsed: Math.round(1.18 * GB_BIN),
    diskTotal: Math.round(9.7 * GB_BIN),
    rxRate: 432 * 1024,
    txRate: 408 * 1024,
    lastSeenOffset: 14,
  },
  {
    id: "oracle-seoul",
    name: "Oracle-Seoul-ARM",
    region_code: "KR",
    region_label: "首尔 ARM",
    is_domestic: 0,
    sort_order: 20,
    primary_nic: "enp0s6",
    billing_mode: "tx_only",
    billing_reset_day: 1,
    monthly_quota_gb: 10000,
    traffic_unit_base: 1024,
    billing_tz_offset_min: 0,
    exclude_from_total: 0,
    usedRxGB: 410.0,
    usedTxGB: 612.4,
    expiry_date: "",
    price_label: "永久免费",
    offline_threshold_sec: 180,
    notes: "主力 Docker 容器服务机 (4C24G ARM64 · UTC+0 账单)",
    status: "online",
    os_info: "Ubuntu 24.04.1 LTS",
    kernel_info: "6.8.0-49-generic",
    arch: "arm64",
    cpu_cores: 4,
    cpu_model: "Ampere Altra Neoverse-N1",
    virt_type: "KVM",
    agent_version: "1.5.2",
    uptimeDays: 146,
    cpuBase: 19.4,
    cpuSteal: 0.1,
    memUsed: Math.round(6.4 * GB_BIN),
    memTotal: 24 * GB_BIN,
    swapUsed: 0,
    swapTotal: 2 * GB_BIN,
    diskUsed: Math.round(38.5 * GB_BIN),
    diskTotal: 98 * GB_BIN,
    rxRate: Math.round(1.42 * MB),
    txRate: 885 * 1024,
    lastSeenOffset: 9,
  },
  {
    id: "cn-shanghai",
    name: "CN-Shanghai-ECS",
    region_code: "CN",
    region_label: "上海 BGP",
    is_domestic: 1,
    sort_order: 30,
    primary_nic: "eth0",
    billing_mode: "tx_only",
    billing_reset_day: 5,
    monthly_quota_gb: 1000,
    traffic_unit_base: 1024,
    billing_tz_offset_min: 480,
    exclude_from_total: 0,
    usedRxGB: 310.5,
    usedTxGB: 834.2,
    expiry_date: futureDate(6, 480),
    price_label: "¥99/年",
    offline_threshold_sec: 720,
    notes: "国内主力业务 · 12m 晚高峰防抖缓存保护",
    status: "online",
    os_info: "Debian GNU/Linux 12",
    kernel_info: "6.1.0-28-amd64",
    arch: "amd64",
    cpu_cores: 2,
    cpu_model: "Intel Xeon Platinum 8369B @ 2.70GHz",
    virt_type: "KVM",
    agent_version: "1.5.2",
    uptimeDays: 63,
    cpuBase: 13.8,
    cpuSteal: 1.2,
    memUsed: 1190 * MB,
    memTotal: 2048 * MB,
    swapUsed: 64 * MB,
    swapTotal: 1024 * MB,
    diskUsed: Math.round(16.4 * GB_BIN),
    diskTotal: 40 * GB_BIN,
    rxRate: 224 * 1024,
    txRate: 368 * 1024,
    lastSeenOffset: 24,
  },
  {
    id: "hk-bgp-mini",
    name: "HK-BGP-Mini",
    region_code: "HK",
    region_label: "香港直连",
    is_domestic: 0,
    sort_order: 40,
    primary_nic: "eth0",
    billing_mode: "bidirectional",
    billing_reset_day: 12,
    monthly_quota_gb: 500,
    traffic_unit_base: 1000,
    billing_tz_offset_min: 480,
    exclude_from_total: 1,
    usedRxGB: 125.0,
    usedTxGB: 121.8,
    expiry_date: futureDate(44, 480),
    price_label: "$12.9/年",
    offline_threshold_sec: 180,
    notes: "非特权 LXC + Alpine OpenRC · 已排除总流量池 · CPU Steal 超售观测",
    status: "online",
    os_info: "Alpine Linux v3.21",
    kernel_info: "6.12.4-0-virt",
    arch: "amd64",
    cpu_cores: 1,
    cpu_model: "AMD EPYC 7443P 24-Core Processor",
    virt_type: "LXC",
    agent_version: "1.5.2",
    uptimeDays: 31,
    cpuBase: 7.6,
    cpuSteal: 6.4,
    memUsed: 156 * MB,
    memTotal: 512 * MB,
    swapUsed: 12 * MB,
    swapTotal: 512 * MB,
    diskUsed: Math.round(2.1 * GB_BIN),
    diskTotal: 10 * GB_BIN,
    rxRate: 108 * 1024,
    txRate: 96 * 1024,
    lastSeenOffset: 11,
  },
  {
    id: "us-lax-backup",
    name: "US-LAX-Backup",
    region_code: "US",
    region_label: "洛杉矶",
    is_domestic: 0,
    sort_order: 50,
    primary_nic: "eth0",
    billing_mode: "tx_only",
    billing_reset_day: 22,
    monthly_quota_gb: 2000,
    traffic_unit_base: 1000,
    billing_tz_offset_min: -480,
    exclude_from_total: 0,
    usedRxGB: 68.0,
    usedTxGB: 118.5,
    expiry_date: futureDate(112, -480),
    price_label: "$10.99/年",
    offline_threshold_sec: 180,
    notes: "异地冷备节点（上游维护离线 & 旧版 Agent v1.2.1 升级提示演示）",
    status: "offline",
    os_info: "Debian GNU/Linux 12",
    kernel_info: "6.1.0-31-amd64",
    arch: "amd64",
    cpu_cores: 1,
    cpu_model: "Intel Xeon E5-2690 v4 @ 2.60GHz",
    virt_type: "KVM",
    agent_version: "1.2.1",
    uptimeDays: 89,
    cpuBase: 5.4,
    cpuSteal: 0,
    memUsed: 315 * MB,
    memTotal: 1024 * MB,
    swapUsed: 0,
    swapTotal: 1024 * MB,
    diskUsed: Math.round(8.4 * GB_BIN),
    diskTotal: 20 * GB_BIN,
    rxRate: 0,
    txRate: 0,
    lastSeenOffset: 19 * 60,
  },
  {
    id: "cn-guangzhou",
    name: "CN-Guangzhou-Light",
    region_code: "CN",
    region_label: "广州轻量",
    is_domestic: 1,
    sort_order: 60,
    primary_nic: "eth0",
    billing_mode: "tx_only",
    billing_reset_day: 1,
    monthly_quota_gb: 1000,
    traffic_unit_base: 1024,
    billing_tz_offset_min: 480,
    exclude_from_total: 0,
    usedRxGB: 142.0,
    usedTxGB: 312.5,
    expiry_date: futureDate(205, 480),
    price_label: "¥68/年",
    offline_threshold_sec: 720,
    notes: "国内定时任务与备份辅助机（优选 CF IP 故障切换）",
    status: "online",
    os_info: "Ubuntu 22.04.5 LTS",
    kernel_info: "5.15.0-126-generic",
    arch: "amd64",
    cpu_cores: 2,
    cpu_model: "AMD EPYC 7K62 48-Core Processor",
    virt_type: "KVM",
    agent_version: "1.5.2",
    uptimeDays: 120,
    cpuBase: 9.6,
    cpuSteal: 0.6,
    memUsed: 890 * MB,
    memTotal: 2048 * MB,
    swapUsed: 0,
    swapTotal: 1024 * MB,
    diskUsed: Math.round(19.8 * GB_BIN),
    diskTotal: 50 * GB_BIN,
    rxRate: 156 * 1024,
    txRate: 218 * 1024,
    lastSeenOffset: 31,
  },
];

const lines = [
  "DELETE FROM servers;",
  "DELETE FROM metrics_raw;",
  "DELETE FROM metrics_hourly;",
  "DELETE FROM events;",
];

for (const s of fleet) {
  const token = `qp_${s.id.replace(/-/g, "_")}_demo_secret_token`;
  const tokenHash = sha256(token);
  const tokenHint = `${token.slice(0, 10)}...${token.slice(-4)}`;
  const bootId = `${s.id.slice(0, 8)}-6240-4a9c-9f12`;
  const memPct = +((s.memUsed / s.memTotal) * 100).toFixed(1);
  const diskPct = +((s.diskUsed / s.diskTotal) * 100).toFixed(1);
  const cycleKey = computeCycleKey(s.billing_reset_day, nowSec, s.billing_tz_offset_min);
  const unitBytes = bytesPerUnit(s.traffic_unit_base);

  // Build 28-point sparkline
  const spark = [];
  for (let i = 0; i < 28; i++) {
    const t = nowSec - (27 - i) * 60;
    const wave = Math.sin(i * 0.48 + s.sort_order) * 0.42 + Math.cos(i * 0.21) * 0.22;
    const c = s.status === "offline" && i > 20 ? 0 : Math.max(1.2, +(s.cpuBase * (1 + wave)).toFixed(1));
    spark.push({
      t,
      c,
      m: memPct,
      n: Math.round((s.rxRate + s.txRate) / 1024),
    });
  }

  const lastSeen = nowSec - s.lastSeenOffset;
  const offlineSince = s.status === "offline" ? lastSeen : 0;
  const offlineNotified = s.status === "offline" ? 1 : 0;
  const rxBytes = Math.round(s.usedRxGB * unitBytes);
  const txBytes = Math.round(s.usedTxGB * unitBytes);
  const trafficAlert = s.id === "cn-shanghai" ? 80 : 0;
  const expiryAlert = s.id === "cn-shanghai" ? 7 : 0;
  const load1 = s.status === "offline" ? 0 : +(s.cpuBase / 25).toFixed(2);
  const load5 = s.status === "offline" ? 0 : +(s.cpuBase / 28).toFixed(2);
  const load15 = s.status === "offline" ? 0 : +(s.cpuBase / 30).toFixed(2);

  lines.push(`INSERT INTO servers (
    id, name, region_code, region_label, is_domestic, token_hash, token_hint,
    sort_order, primary_nic, billing_mode, billing_reset_day,
    billing_cycle_type, billing_cycle_days, billing_anchor_date,
    monthly_quota_gb, traffic_unit_base, billing_tz_offset_min, exclude_from_total,
    current_cycle_key, cycle_rx_bytes, cycle_tx_bytes, traffic_alert_level,
    expiry_date, price_label, expiry_alert_level, auto_renew, auto_renew_months,
    offline_threshold_sec,
    report_interval_sec, notes, status, os_info, kernel_info, arch, cpu_cores,
    cpu_model, virt_type, agent_version,
    boot_id, uptime_sec, cpu_pct, cpu_steal_pct, load_1, load_5, load_15,
    mem_used_bytes, mem_total_bytes, swap_used_bytes, swap_total_bytes,
    disk_used_bytes, disk_total_bytes, rx_rate_bps, tx_rate_bps,
    last_raw_rx_bytes, last_raw_tx_bytes, detected_nic,
    sparkline_json, last_seen_at, last_sample_ts, offline_since, offline_notified,
    last_alert_at, created_at, updated_at
  ) VALUES (
    ${sqlStr(s.id)}, ${sqlStr(s.name)}, ${sqlStr(s.region_code)}, ${sqlStr(s.region_label)}, ${s.is_domestic},
    ${sqlStr(tokenHash)}, ${sqlStr(tokenHint)}, ${s.sort_order}, ${sqlStr(s.primary_nic)},
    ${sqlStr(s.billing_mode)}, ${s.billing_reset_day},
    ${sqlStr(s.billing_cycle_type || "monthly")}, ${s.billing_cycle_days || 30}, ${sqlStr(s.billing_anchor_date || "")},
    ${s.monthly_quota_gb}, ${s.traffic_unit_base}, ${s.billing_tz_offset_min}, ${s.exclude_from_total},
    ${sqlStr(cycleKey)}, ${rxBytes}, ${txBytes}, ${trafficAlert},
    ${sqlStr(s.expiry_date)}, ${sqlStr(s.price_label)}, ${expiryAlert}, ${s.auto_renew ? 1 : 0}, ${s.auto_renew_months ?? 1},
    ${s.offline_threshold_sec},
    60, ${sqlStr(s.notes)}, ${sqlStr(s.status)}, ${sqlStr(s.os_info)}, ${sqlStr(s.kernel_info)},
    ${sqlStr(s.arch)}, ${s.cpu_cores}, ${sqlStr(s.cpu_model)}, ${sqlStr(s.virt_type)}, ${sqlStr(s.agent_version)},
    ${sqlStr(bootId)}, ${s.uptimeDays * 86400}, ${s.status === "offline" ? 0 : s.cpuBase}, ${s.cpuSteal},
    ${load1}, ${load5}, ${load15},
    ${s.memUsed}, ${s.memTotal}, ${s.swapUsed}, ${s.swapTotal},
    ${s.diskUsed}, ${s.diskTotal}, ${s.rxRate}, ${s.txRate},
    ${rxBytes}, ${txBytes}, ${sqlStr(s.primary_nic)},
    ${sqlStr(JSON.stringify(spark))}, ${lastSeen}, ${lastSeen}, ${offlineSince}, ${offlineNotified},
    ${offlineSince}, ${nowSec - 90 * 86400}, ${nowSec}
  );`);

  // 7 days of raw metrics (every 15m = 672 points per server -> covers both 24h & 7d richly!)
  const rawVals = [];
  for (let i = 0; i < 672; i++) {
    const ts = Math.floor((nowSec - (671 - i) * 900) / 60) * 60;
    if (s.status === "offline" && ts > lastSeen) continue;
    const wave = Math.sin(i * 0.25 + s.sort_order) * 0.4 + Math.cos(i * 0.08) * 0.25;
    const c = Math.max(1.0, Math.min(95, +(s.cpuBase * (1 + wave)).toFixed(1)));
    const m = Math.max(5.0, Math.min(96, +(memPct + Math.sin(i * 0.1) * 2.2).toFixed(1)));
    const rxD = Math.round((rxBytes / 672) * (1 + wave * 0.35));
    const txD = Math.round((txBytes / 672) * (1 + wave * 0.35));
    rawVals.push(
      `(${sqlStr(s.id)}, ${ts}, ${c}, ${+(c / 25).toFixed(2)}, ${m}, 0, ${diskPct}, ${Math.max(1024, s.rxRate)}, ${Math.max(1024, s.txRate)}, ${Math.max(1024, rxD)}, ${Math.max(1024, txD)})`
    );
  }
  for (let i = 0; i < rawVals.length; i += 80) {
    lines.push(
      `INSERT OR REPLACE INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES ${rawVals.slice(i, i + 80).join(",")};`
    );
  }

  // 90 days of hourly aggregates (every 2h = 1080 points per server -> covers 30d & 90d charts instantly!)
  const hrVals = [];
  const curHr = Math.floor(nowSec / 3600) * 3600;
  for (let h = 0; h < 2160; h += 2) {
    const hts = curHr - (2160 - h) * 3600;
    const wave = Math.sin(h * 0.11 + s.sort_order) * 0.38 + Math.cos(h * 0.03) * 0.22;
    const cAvg = Math.max(1.2, +(s.cpuBase * (1 + wave)).toFixed(1));
    const cMax = Math.min(99, +(cAvg * 1.65 + 4).toFixed(1));
    const mAvg = Math.max(5.0, +(memPct + Math.sin(h * 0.05) * 3.1).toFixed(1));
    const rxH = Math.round((rxBytes / 360) * (1 + wave * 0.4));
    const txH = Math.round((txBytes / 360) * (1 + wave * 0.4));
    hrVals.push(
      `(${sqlStr(s.id)}, ${hts}, 60, ${cAvg}, ${cMax}, ${mAvg}, ${+(mAvg + 2.5).toFixed(1)}, ${diskPct}, ${Math.max(2048, s.rxRate * 2)}, ${Math.max(2048, s.txRate * 2)}, ${Math.max(4096, rxH)}, ${Math.max(4096, txH)})`
    );
  }
  for (let i = 0; i < hrVals.length; i += 80) {
    lines.push(
      `INSERT OR REPLACE INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes) VALUES ${hrVals.slice(i, i + 80).join(",")};`
    );
  }
}

// Seed realistic v1.5.2 lifecycle, billing, and anti-miner resource alert events
const demoEvents = [
  [nowSec - 16 * 60, "us-lax-backup", "US-LAX-Backup", "offline", "critical", "节点失联告警 (逾 3 分钟)", "连续 19 分钟无心跳上报，状态跃迁 online → offline。", 1, "cf_email, telegram"],
  [nowSec - 2 * 3600 - 15 * 60, "oracle-seoul", "Oracle-Seoul-ARM", "resource", "ok", "CPU 持续高负载已恢复", "连续 6 分钟 CPU ≥ 90%（容器镜像构建峰值）现已回落至 19.4%，状态位清零，防挖矿边沿监测恢复正常。", 1, "telegram"],
  [nowSec - 3 * 3600, "cn-shanghai", "CN-Shanghai-ECS", "jitter_healed", "info", "网络抖动缓存补传自愈", "晚高峰链路恢复后一次性补传 9 条内存缓存采样（未超过 12 分钟离线告警阈值），历史曲线与月流量零丢失。", 0, ""],
  [nowSec - 6 * 3600, "cn-shanghai", "CN-Shanghai-ECS", "traffic", "warn", "月流量跨过 80% 预警线", "本账单周期已消耗 834.20 / 1000 GiB (83.4%)，按单向出站 TX 口径统计。", 1, "cf_email, wecom"],
  [nowSec - 14 * 3600, "cn-shanghai", "CN-Shanghai-ECS", "expiry", "warn", "续费到期提醒 (剩余 6 天)", `到期日 ${futureDate(6, 480)}，续费参考 ¥99/年（可在编辑弹窗点「+1年」一键续期）。`, 1, "cf_email"],
  [nowSec - 3 * 86400, "tokyo-edge-01", "Tokyo-Edge-01", "reboot", "info", "系统重启流量自动续算", "检测到内核 boot_id 变更 (tokyo-ed-6240)，已从新零点无损续算当月双向流量。", 0, ""],
  [nowSec - 9 * 86400, "hk-bgp-mini", "HK-BGP-Mini", "recovery", "ok", "节点恢复在线 (历时 14 分钟)", "状态跃迁 offline → online，批量补传缓存采样 14 条，流量已连续累加。", 1, "cf_email, telegram"],
];

for (const ev of demoEvents) {
  lines.push(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (${ev[0]}, ${sqlStr(ev[1])}, ${sqlStr(ev[2])}, ${sqlStr(ev[3])}, ${sqlStr(ev[4])}, ${sqlStr(ev[5])}, ${sqlStr(ev[6])}, ${ev[7]}, ${sqlStr(ev[8])});`
  );
}

mkdirSync(resolve(root, ".wrangler/tmp"), { recursive: true });
const sqlFile = resolve(root, ".wrangler/tmp/seed-demo.sql");
writeFileSync(sqlFile, lines.join("\n"), "utf8");

execFileSync(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["wrangler", "d1", "execute", "quietpulse-db", "--local", "--file", sqlFile],
  { cwd: root, stdio: "inherit", shell: process.platform === "win32" }
);

rmSync(sqlFile, { force: true });
console.log("[QuietPulse] Seeded 6 v1.5.2 servers + 7d raw + 90d hourly + events into local D1.");
