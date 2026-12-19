// Seeds realistic 6-server telemetry, 24h raw samples, 90d hourly history, and alert events
// into a running local QuietPulse dev instance for instant UI inspection & E2E verification.

const baseUrl = process.argv[2] || "http://127.0.0.1:8788";
const password = process.env.ADMIN_PASSWORD || "quietpulse-dev-admin";
const GB = 1024 ** 3;
const MB = 1024 ** 2;

async function main() {
  // 1. Login and capture session cookie
  const loginResp = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!loginResp.ok) {
    throw new Error(`Login failed: HTTP ${loginResp.status}`);
  }
  const setCookie = loginResp.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  const authHeaders = {
    "Content-Type": "application/json",
    Origin: new URL(baseUrl).origin,
    Cookie: cookie,
  };

  // Check if already seeded
  const ovResp = await fetch(`${baseUrl}/api/v1/overview`, { headers: authHeaders });
  const ovData = await ovResp.json();
  for (const old of ovData.servers || []) {
    await fetch(`${baseUrl}/api/v1/servers/${old.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const futureDate = (days) => {
    const d = new Date((nowSec + days * 86400 + 8 * 3600) * 1000);
    return d.toISOString().slice(0, 10);
  };

  const fleetSpecs = [
    {
      id: "tokyo-edge-01",
      name: "Tokyo-Edge-01",
      region_code: "JP",
      region_label: "东京 Lite",
      is_domestic: false,
      billing_mode: "bidirectional",
      billing_reset_day: 18,
      monthly_quota_gb: 1000,
      expiry_date: futureDate(29),
      price_label: "¥15.99/月",
      offline_threshold_sec: 180,
      notes: "AI 专属 Reality 落地 · 禁拨测 · 零额外入站端口",
      os_info: "Debian GNU/Linux 12 (bookworm)",
      kernel_info: "6.1.0-32-cloud-amd64",
      arch: "amd64",
      cpu_cores: 1,
      memTotal: 973 * MB,
      memBase: 192 * MB,
      swapTotal: 1024 * MB,
      swapUsed: 0,
      diskTotal: Math.round(9.7 * GB),
      diskUsed: Math.round(0.72 * GB),
      cpuBase: 4.2,
      rxRateBase: 410 * 1024,
      txRateBase: 395 * 1024,
      usedGB: 184.6,
      uptimeDays: 18,
      nic: "eth0",
      simulateOfflineMin: 0,
    },
    {
      id: "oracle-seoul",
      name: "Oracle-Seoul-ARM",
      region_code: "KR",
      region_label: "首尔春川",
      is_domestic: false,
      billing_mode: "tx_only",
      billing_reset_day: 1,
      monthly_quota_gb: 10000,
      expiry_date: "",
      price_label: "永久免费",
      offline_threshold_sec: 180,
      notes: "主力 ARM64 容器服务节点",
      os_info: "Ubuntu 24.04.1 LTS",
      kernel_info: "6.8.0-49-generic",
      arch: "arm64",
      cpu_cores: 4,
      memTotal: 24 * GB,
      memBase: Math.round(6.4 * GB),
      swapTotal: 2 * GB,
      swapUsed: 0,
      diskTotal: 98 * GB,
      diskUsed: Math.round(38.5 * GB),
      cpuBase: 18.5,
      rxRateBase: Math.round(1.42 * MB),
      txRateBase: 880 * 1024,
      usedGB: 612.4,
      uptimeDays: 146,
      nic: "enp0s6",
      simulateOfflineMin: 0,
    },
    {
      id: "cn-shanghai",
      name: "CN-Shanghai-ECS",
      region_code: "CN",
      region_label: "上海 BGP",
      is_domestic: true,
      billing_mode: "tx_only",
      billing_reset_day: 5,
      monthly_quota_gb: 1000,
      expiry_date: futureDate(6),
      price_label: "¥99/年",
      offline_threshold_sec: 720,
      notes: "国内主力业务机 · 12m 晚高峰防抖阈值",
      os_info: "Debian GNU/Linux 12 (bookworm)",
      kernel_info: "6.1.0-28-amd64",
      arch: "amd64",
      cpu_cores: 2,
      memTotal: 2048 * MB,
      memBase: 1190 * MB,
      swapTotal: 1024 * MB,
      swapUsed: 64 * MB,
      diskTotal: 40 * GB,
      diskUsed: Math.round(16.4 * GB),
      cpuBase: 12.6,
      rxRateBase: 220 * 1024,
      txRateBase: 365 * 1024,
      usedGB: 834.2,
      uptimeDays: 63,
      nic: "eth0",
      simulateJitterBatch: true,
      simulateOfflineMin: 0,
    },
    {
      id: "hk-bgp-mini",
      name: "HK-BGP-Mini",
      region_code: "HK",
      region_label: "香港直连",
      is_domestic: false,
      billing_mode: "bidirectional",
      billing_reset_day: 12,
      monthly_quota_gb: 500,
      expiry_date: futureDate(44),
      price_label: "$12.9/年",
      offline_threshold_sec: 180,
      notes: "轻量中转与静态站点",
      os_info: "Alpine Linux v3.21",
      kernel_info: "6.12.4-0-virt",
      arch: "amd64",
      cpu_cores: 1,
      memTotal: 512 * MB,
      memBase: 146 * MB,
      swapTotal: 512 * MB,
      swapUsed: 12 * MB,
      diskTotal: 10 * GB,
      diskUsed: Math.round(2.1 * GB),
      cpuBase: 6.8,
      rxRateBase: 98 * 1024,
      txRateBase: 94 * 1024,
      usedGB: 246.8,
      uptimeDays: 31,
      nic: "eth0",
      simulateOfflineMin: 0,
    },
    {
      id: "us-lax-backup",
      name: "US-LAX-Backup",
      region_code: "US",
      region_label: "洛杉矶",
      is_domestic: false,
      billing_mode: "tx_only",
      billing_reset_day: 22,
      monthly_quota_gb: 2000,
      expiry_date: futureDate(112),
      price_label: "$10.99/年",
      offline_threshold_sec: 180,
      notes: "冷备与异地归档存储机",
      os_info: "Debian GNU/Linux 12 (bookworm)",
      kernel_info: "6.1.0-31-amd64",
      arch: "amd64",
      cpu_cores: 1,
      memTotal: 1024 * MB,
      memBase: 315 * MB,
      swapTotal: 1024 * MB,
      swapUsed: 0,
      diskTotal: 20 * GB,
      diskUsed: Math.round(8.4 * GB),
      cpuBase: 5.1,
      rxRateBase: 64 * 1024,
      txRateBase: 52 * 1024,
      usedGB: 118.5,
      uptimeDays: 89,
      nic: "eth0",
      simulateOfflineMin: 19, // Last reported 19m ago -> Cron marks offline!
    },
    {
      id: "cn-guangzhou",
      name: "CN-Guangzhou-Light",
      region_code: "CN",
      region_label: "广州轻量",
      is_domestic: true,
      billing_mode: "tx_only",
      billing_reset_day: 1,
      monthly_quota_gb: 1000,
      expiry_date: futureDate(205),
      price_label: "¥68/年",
      offline_threshold_sec: 720,
      notes: "国内定时任务与监控辅助",
      os_info: "Ubuntu 22.04.5 LTS",
      kernel_info: "5.15.0-126-generic",
      arch: "amd64",
      cpu_cores: 2,
      memTotal: 2048 * MB,
      memBase: 890 * MB,
      swapTotal: 1024 * MB,
      swapUsed: 0,
      diskTotal: 50 * GB,
      diskUsed: Math.round(19.8 * GB),
      cpuBase: 9.1,
      rxRateBase: 152 * 1024,
      txRateBase: 215 * 1024,
      usedGB: 312.5,
      uptimeDays: 120,
      nic: "eth0",
      simulateOfflineMin: 0,
    },
  ];

  for (const spec of fleetSpecs) {
    const createResp = await fetch(`${baseUrl}/api/v1/servers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(spec),
    });
    const created = await createResp.json();
    if (!created.ok) throw new Error(`Create failed for ${spec.id}: ${created.error}`);
    const token = created.token;

    // Generate 72 synthetic samples across last 24h so both 24h chart & 28-pt sparkline look rich
    const endOffsetSec = (spec.simulateOfflineMin || 0) * 60;
    const bootId = `${spec.id}-boot-202612`;
    let cumRx = 10 * GB;
    let cumTx = 10 * GB;

    const samples = [];
    const totalPts = 72;
    const stepSec = Math.floor((24 * 3600) / totalPts);
    const totalTargetBytes = Math.floor(spec.usedGB * GB);
    const perPtBytes = Math.floor(totalTargetBytes / (totalPts - 1));

    for (let i = 0; i < totalPts; i++) {
      const ts = nowSec - endOffsetSec - (totalPts - 1 - i) * stepSec;
      const wave = Math.sin(i * 0.45) * 0.35 + Math.cos(i * 0.19) * 0.2;
      const cpu = Math.max(1.2, Math.min(96, +(spec.cpuBase * (1 + wave)).toFixed(1)));
      const memJitter = Math.round(spec.memBase * (1 + Math.sin(i * 0.2) * 0.04));

      if (i > 0) {
        if (spec.billing_mode === "bidirectional") {
          cumRx += Math.floor(perPtBytes * (0.52 + wave * 0.1));
          cumTx += Math.floor(perPtBytes * (0.48 - wave * 0.08));
        } else {
          cumRx += Math.floor(perPtBytes * 0.42);
          cumTx += Math.floor(perPtBytes * (1.0 + wave * 0.12));
        }
      }

      samples.push({
        ts,
        boot_id: bootId,
        uptime_sec: spec.uptimeDays * 86400 + i * stepSec,
        cpu_pct: cpu,
        load_1: +(cpu / 25).toFixed(2),
        load_5: +(cpu / 28).toFixed(2),
        mem_used_bytes: memJitter,
        mem_total_bytes: spec.memTotal,
        swap_used_bytes: spec.swapUsed,
        swap_total_bytes: spec.swapTotal,
        disk_used_bytes: spec.diskUsed,
        disk_total_bytes: spec.diskTotal,
        rx_total_bytes: cumRx,
        tx_total_bytes: cumTx,
        rx_rate_bps: Math.max(1024, Math.round(spec.rxRateBase * (1 + wave * 0.5))),
        tx_rate_bps: Math.max(1024, Math.round(spec.txRateBase * (1 + wave * 0.5))),
        nic: spec.nic,
      });
    }

    // If simulating domestic jitter heal, send first 64 points, then batch-send final 8 points
    if (spec.simulateJitterBatch) {
      await fetch(`${baseUrl}/api/v1/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          os_info: spec.os_info,
          kernel_info: spec.kernel_info,
          arch: spec.arch,
          cpu_cores: spec.cpu_cores,
          samples: samples.slice(0, 64),
        }),
      });
      await fetch(`${baseUrl}/api/v1/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          os_info: spec.os_info,
          kernel_info: spec.kernel_info,
          arch: spec.arch,
          cpu_cores: spec.cpu_cores,
          samples: samples.slice(64),
        }),
      });
    } else {
      await fetch(`${baseUrl}/api/v1/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          os_info: spec.os_info,
          kernel_info: spec.kernel_info,
          arch: spec.arch,
          cpu_cores: spec.cpu_cores,
          samples,
        }),
      });
    }
  }

  // Run Cron once to trigger US-LAX-Backup offline transition, hourly rollup, and 6-day expiry warning!
  const cronResp = await fetch(`${baseUrl}/api/v1/cron/run`, {
    method: "POST",
    headers: authHeaders,
  });
  const cronData = await cronResp.json();
  console.log("[QuietPulse Seed] Completed 6-server demo seed:", cronData);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
