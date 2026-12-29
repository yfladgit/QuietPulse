/* =========================================================================
   QuietPulse Zero-Backend Interactive Static Demo Shim
   Intercepts /api/v1/* in browser memory so the authentic v1.7.0 QuietPulse
   dashboard runs with zero servers, zero secrets, and zero external requests.
   ========================================================================= */
(function initQuietPulseDemo() {
  "use strict";
  window.__QP_DEMO_MODE__ = true;

  const GB_BIN = 1024 ** 3;
  const GB_DEC = 1_000_000_000;
  const MB = 1024 ** 2;
  const WORKER_VERSION = "1.7.0";
  const DEMO_ORIGIN = "https://pulse.example.com";

  // Allow explicit ?theme=dark or ?theme=light embed/link override (per Modern Web Guidance)
  try {
    const params = new URLSearchParams(window.location.search);
    const reqTheme = params.get("theme");
    if (reqTheme === "dark" || reqTheme === "light") {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", reqTheme);
      localStorage.setItem("qp-color-scheme", reqTheme);
    }
  } catch {
    // Ignore storage/URL restrictions
  }

  let langObserverSynced = false;
  function isEnUiActive() {
    try {
      if (langObserverSynced) {
        return (document.documentElement.lang || "").toLowerCase().startsWith("en");
      }
      const p = new URLSearchParams(window.location.search);
      const q = (p.get("lang") || "").toLowerCase();
      if (q.startsWith("en")) return true;
      if (q.startsWith("zh")) return false;
      return localStorage.getItem("qp-ui-lang") === "en";
    } catch {
      return false;
    }
  }

  function nowSec() {
    return Math.floor(Date.now() / 1000);
  }

  function bytesPerUnit(unitBase) {
    return unitBase === 1000 ? GB_DEC : GB_BIN;
  }

  function offsetParts(tsSec, offsetMin) {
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

  function futureDateStr(daysAhead, offsetMin = 480) {
    const p = offsetParts(nowSec() + daysAhead * 86400, offsetMin);
    return formatDateYMD(p.y, p.m, p.day);
  }

  function parseDateUtcMs(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || "").trim());
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const ms = Date.UTC(y, mo - 1, d);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return ms;
  }

  function computeCycleKey(resetDay, tsSec, offsetMin = 480, opts) {
    const p = offsetParts(tsSec, offsetMin);
    if (opts && opts.cycleType === "rolling_days") {
      const days = Math.max(1, Math.min(366, Math.floor(Number(opts.cycleDays) || 30)));
      const todayUtc = Date.UTC(p.y, p.m - 1, p.day);
      const anchorUtc = parseDateUtcMs(opts.anchorDate) ?? todayUtc;
      const deltaDays = Math.floor((todayUtc - anchorUtc) / 86400000);
      const periodIdx = Math.floor(deltaDays / days);
      const st = new Date(anchorUtc + periodIdx * days * 86400000);
      return formatDateYMD(st.getUTCFullYear(), st.getUTCMonth() + 1, st.getUTCDate());
    }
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

  function daysUntilNextReset(resetDay, tsSec, offsetMin = 480, opts) {
    const p = offsetParts(tsSec, offsetMin);
    const todayUtc = Date.UTC(p.y, p.m - 1, p.day);
    if (opts && opts.cycleType === "rolling_days") {
      const days = Math.max(1, Math.min(366, Math.floor(Number(opts.cycleDays) || 30)));
      const anchorUtc = parseDateUtcMs(opts.anchorDate) ?? todayUtc;
      const deltaDays = Math.floor((todayUtc - anchorUtc) / 86400000);
      const rem = ((deltaDays % days) + days) % days;
      return days - rem;
    }
    const clampDay = (y, m, day) => {
      const maxD = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return Math.min(Math.max(1, day), maxD);
    };
    let targetY = p.y;
    let targetM = p.m;
    let targetD = clampDay(p.y, p.m, resetDay);
    if (p.day >= targetD) {
      targetM += 1;
      if (targetM > 12) {
        targetM = 1;
        targetY += 1;
      }
      targetD = clampDay(targetY, targetM, resetDay);
    }
    const nextUtc = Date.UTC(targetY, targetM - 1, targetD);
    return Math.max(0, Math.round((nextUtc - todayUtc) / 86400000));
  }

  function daysUntilExpiry(expiryStr, tsSec, offsetMin = 480) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((expiryStr || "").trim());
    if (!m) return null;
    const p = offsetParts(tsSec, offsetMin);
    const todayUtc = Date.UTC(p.y, p.m - 1, p.day);
    const expUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Math.round((expUtc - todayUtc) / 86400000);
  }

  function computeBillable(mode, rxBytes, txBytes) {
    if (mode === "tx_only") return txBytes;
    if (mode === "max_dir") return Math.max(rxBytes, txBytes);
    return rxBytes + txBytes;
  }

  function slugify(raw) {
    const cleaned = String(raw || "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    return cleaned || `node-${Math.random().toString(36).slice(2, 7)}`;
  }

  function randomHex(len) {
    const chars = "0123456789abcdef";
    let out = "";
    for (let i = 0; i < len; i++) {
      out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
  }

  function buildSparkline(seed, baseCpu, memPct, rxRate, txRate, isOffline, tNow) {
    const pts = [];
    for (let i = 0; i < 28; i++) {
      const t = tNow - (27 - i) * 60;
      const wave = Math.sin(i * 0.48 + seed) * 0.36 + Math.cos(i * 0.21 + seed * 0.5) * 0.18;
      const c =
        isOffline && i > 20
          ? 0
          : Math.max(1.1, Math.min(96, +(baseCpu * (1 + wave)).toFixed(1)));
      const n = isOffline && i > 20 ? 0 : Math.max(12, Math.round(((rxRate + txRate) / 1024) * (1 + wave * 0.4)));
      pts.push({ t, c, m: memPct, n });
    }
    return pts;
  }

  function createInitialState() {
    const t = nowSec();
    const rawFleet = [
      {
        id: "tokyo-edge-01",
        name: "Tokyo-Edge-01",
        region_code: "JP",
        region_label: "东京 Lite",
        is_domestic: false,
        token_hint: "qp_tokyo_e...8a3f",
        sort_order: 10,
        primary_nic: "eth0",
        billing_mode: "bidirectional",
        billing_reset_day: 18,
        billing_cycle_type: "rolling_days",
        billing_cycle_days: 30,
        billing_anchor_date: futureDateStr(-12, 540),
        monthly_quota_gb: 1000,
        traffic_unit_base: 1000,
        billing_tz_offset_min: 540,
        exclude_from_total: false,
        usedRxGB: 94.2,
        usedTxGB: 90.4,
        expiry_date: futureDateStr(29, 540),
        price_label: "¥15.99/月",
        auto_renew: true,
        auto_renew_months: 1,
        offline_threshold_sec: 180,
        report_interval_sec: 60,
        notes: "AI 专属落地 · 30天滚动计费 + 到期自动顺延 · 十进制 GB + UTC+9",
        tags: ["prod", "AI落地"],
        alert_overrides: {},
        status: "online",
        os_info: "Debian GNU/Linux 12",
        kernel_info: "6.1.0-32-cloud-amd64",
        arch: "amd64",
        cpu_cores: 1,
        cpu_model: "AMD EPYC 7763 64-Core Processor",
        virt_type: "KVM",
        agent_version: WORKER_VERSION,
        boot_id: "tokyo-ed-6240-4a9c-9f12",
        uptime_sec: 18 * 86400 + 14200,
        cpu_pct: 4.8,
        cpu_steal_pct: 0.4,
        cpu_iowait_pct: 0.3,
        resource_alert_mask: 0,
        oom_kills: 0,
        tcp_inuse: 64,
        tcp_tw: 18,
        tcp_orphan: 0,
        load_1: 0.14,
        load_5: 0.19,
        load_15: 0.17,
        mem_used_bytes: 214 * MB,
        mem_total_bytes: 973 * MB,
        swap_used_bytes: 0,
        swap_total_bytes: 1024 * MB,
        disk_used_bytes: Math.round(1.18 * GB_BIN),
        disk_total_bytes: Math.round(9.7 * GB_BIN),
        disk_inode_pct: 8.4,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 432 * 1024,
        tx_rate_bps: 408 * 1024,
        detected_nic: "eth0",
        lastSeenOffset: 14,
        seed: 1,
      },
      {
        id: "oracle-seoul",
        name: "Oracle-Seoul-ARM",
        region_code: "KR",
        region_label: "首尔 ARM",
        is_domestic: false,
        token_hint: "qp_oracle_...4d19",
        sort_order: 20,
        primary_nic: "enp0s6",
        billing_mode: "tx_only",
        billing_reset_day: 1,
        monthly_quota_gb: 10000,
        traffic_unit_base: 1024,
        billing_tz_offset_min: 0,
        exclude_from_total: false,
        usedRxGB: 410.0,
        usedTxGB: 612.4,
        expiry_date: "",
        price_label: "永久免费",
        offline_threshold_sec: 180,
        report_interval_sec: 60,
        notes: "主力 Docker 容器服务机 (4C24G ARM64 · UTC+0 账单)",
        tags: ["prod", "ARM容器"],
        alert_overrides: { cpu_pct: 95, inode_pct: 85 },
        status: "online",
        os_info: "Ubuntu 24.04.1 LTS",
        kernel_info: "6.8.0-49-generic",
        arch: "arm64",
        cpu_cores: 4,
        cpu_model: "Ampere Altra Neoverse-N1",
        virt_type: "KVM",
        agent_version: WORKER_VERSION,
        boot_id: "oracle-s-8f21-41bb-a72c",
        uptime_sec: 146 * 86400 + 38100,
        cpu_pct: 19.4,
        cpu_steal_pct: 0.1,
        cpu_iowait_pct: 2.1,
        resource_alert_mask: 0,
        oom_kills: 0,
        tcp_inuse: 248,
        tcp_tw: 52,
        tcp_orphan: 1,
        load_1: 0.78,
        load_5: 0.69,
        load_15: 0.64,
        mem_used_bytes: Math.round(6.4 * GB_BIN),
        mem_total_bytes: 24 * GB_BIN,
        swap_used_bytes: 0,
        swap_total_bytes: 2 * GB_BIN,
        disk_used_bytes: Math.round(138.5 * GB_BIN),
        disk_total_bytes: 298 * GB_BIN,
        disk_inode_pct: 34.6,
        disk_ro_mounts: [],
        temp_c: 47.2,
        disk_mounts: [
          { path: "/", used_bytes: Math.round(18.5 * GB_BIN), total_bytes: 98 * GB_BIN, inode_pct: 18.2, read_only: false },
          { path: "/data", used_bytes: Math.round(120 * GB_BIN), total_bytes: 200 * GB_BIN, inode_pct: 34.6, read_only: false },
        ],
        rx_rate_bps: Math.round(1.42 * MB),
        tx_rate_bps: 885 * 1024,
        detected_nic: "enp0s6",
        lastSeenOffset: 9,
        seed: 2,
      },
      {
        id: "cn-shanghai",
        name: "CN-Shanghai-ECS",
        region_code: "CN",
        region_label: "上海 BGP",
        is_domestic: true,
        token_hint: "qp_cn_shan...92c1",
        sort_order: 30,
        primary_nic: "eth0",
        billing_mode: "tx_only",
        billing_reset_day: 5,
        billing_cycle_type: "rolling_days",
        billing_cycle_days: 30,
        billing_anchor_date: futureDateStr(-15, 480),
        monthly_quota_gb: 1000,
        traffic_unit_base: 1024,
        billing_tz_offset_min: 480,
        exclude_from_total: false,
        usedRxGB: 310.5,
        usedTxGB: 834.2,
        expiry_date: futureDateStr(6, 480),
        price_label: "¥99/年",
        offline_threshold_sec: 720,
        report_interval_sec: 60,
        notes: "国内主力业务 · 12m 晚高峰防抖缓存保护（83.4% 预警 + 预计超额 + 6 天到期）",
        tags: ["国内", "prod"],
        alert_overrides: {},
        status: "online",
        os_info: "Debian GNU/Linux 12",
        kernel_info: "6.1.0-28-amd64",
        arch: "amd64",
        cpu_cores: 2,
        cpu_model: "Intel Xeon Platinum 8369B @ 2.70GHz",
        virt_type: "KVM",
        agent_version: WORKER_VERSION,
        boot_id: "cn-shang-19da-4e88-b310",
        uptime_sec: 63 * 86400 + 8200,
        cpu_pct: 13.8,
        cpu_steal_pct: 1.2,
        cpu_iowait_pct: 1.4,
        resource_alert_mask: 0,
        oom_kills: 0,
        tcp_inuse: 142,
        tcp_tw: 39,
        tcp_orphan: 0,
        load_1: 0.42,
        load_5: 0.38,
        load_15: 0.35,
        mem_used_bytes: 1190 * MB,
        mem_total_bytes: 2048 * MB,
        swap_used_bytes: 64 * MB,
        swap_total_bytes: 1024 * MB,
        disk_used_bytes: Math.round(16.4 * GB_BIN),
        disk_total_bytes: 40 * GB_BIN,
        disk_inode_pct: 22.8,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 224 * 1024,
        tx_rate_bps: 368 * 1024,
        detected_nic: "eth0",
        lastSeenOffset: 24,
        seed: 3,
      },
      {
        id: "hk-bgp-mini",
        name: "HK-BGP-Mini",
        region_code: "HK",
        region_label: "香港直连",
        is_domestic: false,
        token_hint: "qp_hk_bgp_...7e04",
        sort_order: 40,
        primary_nic: "eth0",
        billing_mode: "bidirectional",
        billing_reset_day: 12,
        monthly_quota_gb: 500,
        traffic_unit_base: 1000,
        billing_tz_offset_min: 480,
        exclude_from_total: true,
        usedRxGB: 125.0,
        usedTxGB: 121.8,
        expiry_date: futureDateStr(44, 480),
        price_label: "$12.9/年",
        offline_threshold_sec: 180,
        report_interval_sec: 60,
        notes: "非特权 LXC + Alpine OpenRC · 已排除总流量池 · CPU Steal 超售观测",
        tags: ["LXC", "中转"],
        alert_overrides: {},
        status: "online",
        os_info: "Alpine Linux v3.21",
        kernel_info: "6.12.4-0-virt",
        arch: "amd64",
        cpu_cores: 1,
        cpu_model: "AMD EPYC 7443P 24-Core Processor",
        virt_type: "LXC",
        agent_version: WORKER_VERSION,
        boot_id: "hk-bgp-m-402f-4b11-8c9a",
        uptime_sec: 31 * 86400 + 21600,
        cpu_pct: 7.6,
        cpu_steal_pct: 6.4,
        cpu_iowait_pct: 0.8,
        resource_alert_mask: 0,
        oom_kills: 0,
        tcp_inuse: 38,
        tcp_tw: 11,
        tcp_orphan: 0,
        load_1: 0.21,
        load_5: 0.18,
        load_15: 0.16,
        mem_used_bytes: 156 * MB,
        mem_total_bytes: 512 * MB,
        swap_used_bytes: 12 * MB,
        swap_total_bytes: 512 * MB,
        disk_used_bytes: Math.round(2.1 * GB_BIN),
        disk_total_bytes: 10 * GB_BIN,
        disk_inode_pct: 12.1,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 108 * 1024,
        tx_rate_bps: 96 * 1024,
        detected_nic: "eth0",
        lastSeenOffset: 11,
        seed: 4,
      },
      {
        id: "us-lax-backup",
        name: "US-LAX-Backup",
        region_code: "US",
        region_label: "洛杉矶",
        is_domestic: false,
        token_hint: "qp_us_lax_...31bc",
        sort_order: 50,
        primary_nic: "eth0",
        billing_mode: "tx_only",
        billing_reset_day: 22,
        monthly_quota_gb: 2000,
        traffic_unit_base: 1000,
        billing_tz_offset_min: -480,
        exclude_from_total: false,
        usedRxGB: 68.0,
        usedTxGB: 118.5,
        expiry_date: futureDateStr(112, -480),
        price_label: "$10.99/年",
        offline_threshold_sec: 180,
        report_interval_sec: 60,
        notes: "异地冷备节点（上游维护离线 & 旧版 Agent v1.2.1 升级提示演示）",
        tags: ["冷备"],
        alert_overrides: { disk_pct: 95 },
        status: "offline",
        os_info: "Debian GNU/Linux 12",
        kernel_info: "6.1.0-31-amd64",
        arch: "amd64",
        cpu_cores: 1,
        cpu_model: "Intel Xeon E5-2690 v4 @ 2.60GHz",
        virt_type: "KVM",
        agent_version: "1.2.1",
        boot_id: "us-lax-b-77e2-4a01-991a",
        uptime_sec: 89 * 86400 + 3600,
        cpu_pct: 0,
        cpu_steal_pct: 0,
        cpu_iowait_pct: 0,
        resource_alert_mask: 0,
        load_1: 0,
        load_5: 0,
        load_15: 0,
        mem_used_bytes: 315 * MB,
        mem_total_bytes: 1024 * MB,
        swap_used_bytes: 0,
        swap_total_bytes: 1024 * MB,
        disk_used_bytes: Math.round(8.4 * GB_BIN),
        disk_total_bytes: 20 * GB_BIN,
        disk_inode_pct: 15.0,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 0,
        tx_rate_bps: 0,
        detected_nic: "eth0",
        lastSeenOffset: 19 * 60,
        seed: 5,
      },
      {
        id: "cn-guangzhou",
        name: "CN-Guangzhou-Light",
        region_code: "CN",
        region_label: "广州轻量",
        is_domestic: true,
        token_hint: "qp_cn_guan...5f82",
        sort_order: 60,
        primary_nic: "eth0",
        billing_mode: "tx_only",
        billing_reset_day: 1,
        monthly_quota_gb: 1000,
        traffic_unit_base: 1024,
        billing_tz_offset_min: 480,
        exclude_from_total: false,
        usedRxGB: 142.0,
        usedTxGB: 312.5,
        expiry_date: futureDateStr(205, 480),
        price_label: "¥68/年",
        offline_threshold_sec: 720,
        report_interval_sec: 60,
        notes: "国内定时任务与备份辅助机（优选 CF IP 故障切换）",
        tags: ["国内", "冷备"],
        alert_overrides: {},
        status: "online",
        os_info: "Ubuntu 22.04.5 LTS",
        kernel_info: "5.15.0-126-generic",
        arch: "amd64",
        cpu_cores: 2,
        cpu_model: "AMD EPYC 7K62 48-Core Processor",
        virt_type: "KVM",
        agent_version: WORKER_VERSION,
        boot_id: "cn-guang-54c0-49f1-81ee",
        uptime_sec: 120 * 86400 + 5400,
        cpu_pct: 9.6,
        cpu_steal_pct: 0.6,
        cpu_iowait_pct: 0.9,
        resource_alert_mask: 0,
        oom_kills: 0,
        tcp_inuse: 52,
        tcp_tw: 9,
        tcp_orphan: 0,
        load_1: 0.28,
        load_5: 0.25,
        load_15: 0.24,
        mem_used_bytes: 890 * MB,
        mem_total_bytes: 2048 * MB,
        swap_used_bytes: 0,
        swap_total_bytes: 1024 * MB,
        disk_used_bytes: Math.round(19.8 * GB_BIN),
        disk_total_bytes: 50 * GB_BIN,
        disk_inode_pct: 19.5,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 156 * 1024,
        tx_rate_bps: 218 * 1024,
        detected_nic: "eth0",
        lastSeenOffset: 31,
        seed: 6,
      },
    ];

    const servers = rawFleet.map((s) => {
      const unitBytes = bytesPerUnit(s.traffic_unit_base);
      const rxBytes = Math.round(s.usedRxGB * unitBytes);
      const txBytes = Math.round(s.usedTxGB * unitBytes);
      const billable = computeBillable(s.billing_mode, rxBytes, txBytes);
      const quotaBytes = s.monthly_quota_gb * unitBytes;
      const trafficPct = quotaBytes > 0 ? +((billable / quotaBytes) * 100).toFixed(1) : 0;
      const memPct = s.mem_total_bytes > 0 ? +((s.mem_used_bytes / s.mem_total_bytes) * 100).toFixed(1) : 0;
      const lastSeen = t - s.lastSeenOffset;
      return {
        id: s.id,
        name: s.name,
        region_code: s.region_code,
        region_label: s.region_label,
        is_domestic: s.is_domestic,
        token_hint: s.token_hint,
        sort_order: s.sort_order,
        primary_nic: s.primary_nic,
        billing_mode: s.billing_mode,
        billing_reset_day: s.billing_reset_day,
        billing_cycle_type: s.billing_cycle_type || "monthly",
        billing_cycle_days: s.billing_cycle_days || 30,
        billing_anchor_date: s.billing_anchor_date || "",
        monthly_quota_gb: s.monthly_quota_gb,
        traffic_unit_base: s.traffic_unit_base,
        billing_tz_offset_min: s.billing_tz_offset_min,
        exclude_from_total: s.exclude_from_total,
        cycle_key: computeCycleKey(s.billing_reset_day, t, s.billing_tz_offset_min, {
          cycleType: s.billing_cycle_type || "monthly",
          cycleDays: s.billing_cycle_days || 30,
          anchorDate: s.billing_anchor_date || "",
        }),
        cycle_rx_bytes: rxBytes,
        cycle_tx_bytes: txBytes,
        cycle_billable_bytes: billable,
        traffic_pct: trafficPct,
        days_until_reset: daysUntilNextReset(s.billing_reset_day, t, s.billing_tz_offset_min, {
          cycleType: s.billing_cycle_type || "monthly",
          cycleDays: s.billing_cycle_days || 30,
          anchorDate: s.billing_anchor_date || "",
        }),
        expiry_date: s.expiry_date,
        days_until_expiry: daysUntilExpiry(s.expiry_date, t, s.billing_tz_offset_min),
        price_label: s.price_label,
        auto_renew: Boolean(s.auto_renew),
        auto_renew_months: s.auto_renew_months ?? 1,
        offline_threshold_sec: s.offline_threshold_sec,
        report_interval_sec: s.report_interval_sec,
        notes: s.notes,
        tags: Array.isArray(s.tags) ? [...s.tags] : [],
        alert_overrides: s.alert_overrides && typeof s.alert_overrides === "object" ? { ...s.alert_overrides } : {},
        status: s.status,
        os_info: s.os_info,
        kernel_info: s.kernel_info,
        arch: s.arch,
        cpu_cores: s.cpu_cores,
        cpu_model: s.cpu_model,
        virt_type: s.virt_type,
        agent_version: s.agent_version,
        boot_id: s.boot_id,
        uptime_sec: s.uptime_sec,
        cpu_pct: s.cpu_pct,
        cpu_steal_pct: s.cpu_steal_pct,
        cpu_iowait_pct: s.cpu_iowait_pct || 0,
        resource_alert_mask: s.resource_alert_mask,
        oom_kills: s.oom_kills || 0,
        tcp_inuse: s.tcp_inuse || 0,
        tcp_tw: s.tcp_tw || 0,
        tcp_orphan: s.tcp_orphan || 0,
        muted_until: s.muted_until || 0,
        load_1: s.load_1,
        load_5: s.load_5,
        load_15: s.load_15,
        mem_used_bytes: s.mem_used_bytes,
        mem_total_bytes: s.mem_total_bytes,
        swap_used_bytes: s.swap_used_bytes,
        swap_total_bytes: s.swap_total_bytes,
        disk_used_bytes: s.disk_used_bytes,
        disk_total_bytes: s.disk_total_bytes,
        disk_inode_pct: s.disk_inode_pct || 0,
        disk_ro_mounts: Array.isArray(s.disk_ro_mounts) ? [...s.disk_ro_mounts] : [],
        temp_c: typeof s.temp_c === "number" ? s.temp_c : null,
        disk_mounts: s.disk_mounts || [],
        rx_rate_bps: s.rx_rate_bps,
        tx_rate_bps: s.tx_rate_bps,
        detected_nic: s.detected_nic,
        sparkline: buildSparkline(s.seed, s.cpu_pct || 5.4, memPct, s.rx_rate_bps || 64000, s.tx_rate_bps || 84000, s.status === "offline", t),
        last_seen_at: lastSeen,
        offline_since: s.status === "offline" ? lastSeen : 0,
        _seed: s.seed,
        _baseCpu: s.cpu_pct || 5.4,
      };
    });

    const events = [
      {
        id: 109,
        ts: t - 42 * 60,
        server_id: "cn-shanghai",
        server_name: "CN-Shanghai-ECS",
        category: "resource",
        severity: "warn",
        title: "磁盘空间预警 (/data 86.2%)",
        title_en: "Disk space warning (/data 86.2%)",
        detail: "挂载点 /data 使用率达到 86.2%（投递失败原因: Webhook 上游 502 超时；将在冷却后自动重试）。",
        detail_en: "Mount /data usage reached 86.2% (Delivery failed: Webhook upstream 502 timeout; will retry after cooldown).",
        notified: -1,
        notify_channel: "custom_webhook",
      },
      {
        id: 108,
        ts: t - 16 * 60,
        server_id: "us-lax-backup",
        server_name: "US-LAX-Backup",
        category: "offline",
        severity: "critical",
        title: "节点失联告警 (逾 3 分钟)",
        title_en: "Node offline (> 3 min)",
        detail: "连续 19 分钟无心跳上报，状态跃迁 online → offline（演示数据，真实推送已在边缘闭环去重）。",
        detail_en: "No heartbeat for 19 minutes; status changed from online to offline.",
        notified: 1,
        notify_channel: "cf_email, telegram",
      },
      {
        id: 107,
        ts: t - 2 * 3600 - 15 * 60,
        server_id: "oracle-seoul",
        server_name: "Oracle-Seoul-ARM",
        category: "resource",
        severity: "ok",
        title: "CPU 持续高负载已恢复 (19.4% · 历时 6分钟 · 峰值 96.4%)",
        title_en: "CPU recovered (19.4% · lasted 6m · peak 96.4%)",
        detail: "CPU 已回落至 19.4%，异常持续 6分钟，期间峰值 96.4%（容器镜像构建），状态位清零恢复正常。",
        detail_en: "CPU returned to 19.4% after 6m high load (peak 96.4% during container build); alert cleared.",
        notified: 1,
        notify_channel: "telegram",
      },
      {
        id: 106,
        ts: t - 3 * 3600,
        server_id: "cn-shanghai",
        server_name: "CN-Shanghai-ECS",
        category: "jitter_healed",
        severity: "info",
        title: "网络抖动缓存补传自愈",
        title_en: "Network jitter backfilled",
        detail: "链路恢复后，本批已写入 9 条缓存采样。",
        detail_en: "Replayed 9 buffered samples after brief congestion (under 12m threshold); zero metric or traffic loss.",
        notified: 0,
        notify_channel: "",
      },
      {
        id: 105,
        ts: t - 6 * 3600,
        server_id: "cn-shanghai",
        server_name: "CN-Shanghai-ECS",
        category: "traffic",
        severity: "warn",
        title: "月流量跨过 80% 预警线",
        title_en: "Monthly traffic reached 80%",
        detail: "本账单周期已消耗 834.2 / 1000 GiB (83.4%)，按单向出站 TX 口径统计。",
        detail_en: "Used 834.2 / 1000 GiB (83.4%) this cycle (outbound TX billing).",
        notified: 1,
        notify_channel: "cf_email, wecom",
      },
      {
        id: 104,
        ts: t - 14 * 3600,
        server_id: "cn-shanghai",
        server_name: "CN-Shanghai-ECS",
        category: "expiry",
        severity: "warn",
        title: "续费到期提醒 (剩余 6 天)",
        title_en: "Renewal due in 6 days",
        detail: `到期日 ${futureDateStr(6, 480)}，续费参考 ¥99/年（可在编辑弹窗点「+1年」一键续期）。`,
        detail_en: `Expires ${futureDateStr(6, 480)} (¥99/yr). Use "+1 yr" in Edit to extend.`,
        notified: 1,
        notify_channel: "cf_email",
      },
      {
        id: 103,
        ts: t - 3 * 86400,
        server_id: "tokyo-edge-01",
        server_name: "Tokyo-Edge-01",
        category: "reboot",
        severity: "info",
        title: "系统重启流量自动续算",
        title_en: "Traffic continuity after reboot",
        detail: "检测到内核 boot_id 变更 (tokyo-ed-6240)，已从新零点无损续算当月双向流量。",
        detail_en: "Kernel boot_id changed (tokyo-ed-6240); monthly traffic counter resumed cleanly.",
        notified: 0,
        notify_channel: "",
      },
      {
        id: 102,
        ts: t - 9 * 86400,
        server_id: "hk-bgp-mini",
        server_name: "HK-BGP-Mini",
        category: "recovery",
        severity: "ok",
        title: "节点恢复在线 (历时 14 分钟)",
        title_en: "Node back online (after 14 min)",
        detail: "状态跃迁 offline → online，批量补传缓存采样 14 条，月流量已连续累加。",
        detail_en: "Status changed from offline to online; 14 buffered samples replayed.",
        notified: 1,
        notify_channel: "cf_email, telegram",
      },
      {
        id: 101,
        ts: t - 5 * 86400,
        server_id: "system",
        server_name: "QuietPulse 安全",
        server_name_en: "QuietPulse Security",
        category: "system",
        severity: "info",
        title: "已签发只读 API 令牌",
        title_en: "Issued read-only API token",
        detail: "已通过管理员口令确认签发只读令牌「Homepage Prod Group (Demo)」(qpro_demo2...4c1e)，范围：限定 2 台节点白名单，有效期 30 天。",
        detail_en: "Issued read-only token 'Homepage Prod Group (Demo)' (qpro_demo2...4c1e), scope: 2 nodes, expires in 30 days.",
        notified: 0,
        notify_channel: "",
      },
    ];

    const todayStr = futureDateStr(0, 480);

    return {
      authenticated: true,
      nextEventId: 200,
      servers,
      events,
      enrollTokens: [],
      passkeys: [
        {
          id: "pk_demo_macbook_touchid_01",
          hint: "pk_dem...d_01",
          alg: -7,
          label: "MacBook Pro Touch ID (Demo)",
          created_at: t - 12 * 86400,
          last_used_at: t - 3600,
        },
      ],
      roTokens: [
        {
          id: "demo0001a2b3c4d5",
          label: "iPhone Scriptable (Demo)",
          hint: "qpro_demo1...8a9b",
          include_notes: false,
          allowed_server_ids: [],
          created_at: t - 5 * 86400,
          expires_at: null,
        },
        {
          id: "demo0002e6f70819",
          label: "Homepage Prod Group (Demo)",
          hint: "qpro_demo2...4c1e",
          include_notes: false,
          allowed_server_ids: ["tokyo-edge-01", "oracle-seoul"],
          created_at: t - 2 * 86400,
          expires_at: t + 28 * 86400,
        },
        {
          id: "demo000399aabbcc",
          label: "Temp Audit Token (Demo)",
          hint: "qpro_demo3...f012",
          include_notes: false,
          allowed_server_ids: ["cn-shanghai"],
          created_at: t - 8 * 86400,
          expires_at: t - 3600,
        },
      ],
      cfUsage: {
        enabled: true,
        accountId: "demo0000000000000000000000000001",
        databaseId: "",
        scriptName: "quietpulse",
        has_token: true,
        token_hint: "...demo",
        token_decrypt_error: false,
      },
      notify: {
        provider: "cf_email",
        emailFrom: "pulse@example.com",
        emailTo: "ops@example.com",
        emailTemplate: "card_html",
        smtpHost: "",
        smtpPort: 465,
        smtpSecurity: "tls",
        smtpUser: "",
        enabled: true,
        alertLocale: "zh",
        wecomEnabled: true,
        telegramEnabled: true,
        barkEnabled: true,
        feishuEnabled: false,
        dingtalkEnabled: false,
        discordEnabled: false,
        ntfyEnabled: false,
        customWebhookEnabled: false,
        customWebhookContentType: "application/json",
        customWebhookBodyTemplate: '{\n  "title": "{{subject}}",\n  "server": "{{server}}",\n  "severity": "{{severity}}",\n  "summary": "{{summary}}",\n  "content": "{{details_md}}",\n  "time": "{{time}}"\n}',
        customWebhookHeaderName: "",
        weeklyDigestEnabled: true,
        weeklyDigestCheckUpdates: false,
        tgChatId: "-1001987654321",
        tgApiBase: "",
        resourceAlertsEnabled: true,
        cpuAlertPct: 90,
        cpuAlertMinutes: 5,
        diskAlertPct: 90,
        swapAlertPct: 85,
        inodeAlertPct: 90,
        tcpInuseAlertThreshold: 2000,
        tcpTwAlertThreshold: 5000,
        quietHoursEnabled: true,
        quietHoursStart: "01:00",
        quietHoursEnd: "07:00",
        quietHoursTzOffsetMin: 480,
        quietHoursAllowCritical: true,
        customReportOrigin: DEMO_ORIGIN,
      },
      bindings: {
        has_cf_send_email: true,
        has_smtp: false,
        has_smtp_pass: false,
        smtp_pass_source: "none",
        smtp_pass_hint: "",
        smtp_pass_has_env: false,
        smtp_pass_decrypt_error: false,
        smtp_has_env_host: false,
        smtp_has_env_user: false,
        has_resend_key: false,
        has_brevo_key: false,
        has_wecom: true,
        wecom_source: "panel",
        wecom_hint: "...demo9a",
        wecom_has_env: false,
        wecom_decrypt_error: false,
        has_telegram: true,
        has_tg_token: true,
        has_tg_chat_id: true,
        tg_token_source: "panel",
        tg_token_hint: "...demo4c",
        tg_token_has_env: false,
        tg_token_decrypt_error: false,
        tg_chat_id_source: "panel",
        tg_chat_id_has_env: false,
        tg_api_base_source: "default",
        extra_channels: {
          bark: { configured: true, source: "panel", hint: "...iOS8", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
          feishu: { configured: false, source: "none", hint: "", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
          dingtalk: { configured: false, source: "none", hint: "", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
          discord: { configured: false, source: "none", hint: "", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
          ntfy: { configured: false, source: "none", hint: "", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
          custom_webhook: { configured: false, source: "none", hint: "", has_env: false, decrypt_error: false, has_secret: false, secret_source: "none", secret_hint: "", secret_has_env: false, secret_decrypt_error: false },
        },
      },
      cronHealth: {
        last_hourly_rollup: Math.floor(t / 3600) * 3600,
        last_hourly_updated_at: t - 180,
        last_daily_maint: todayStr,
        last_daily_updated_at: t - 3 * 3600,
        last_weekly_digest: todayStr,
        last_weekly_updated_at: t - 2 * 86400,
      },
    };
  }

  let state = createInitialState();

  function recomputeServerDerived(s, tNow) {
    const tz = typeof s.billing_tz_offset_min === "number" ? s.billing_tz_offset_min : 480;
    const unitBytes = bytesPerUnit(s.traffic_unit_base);
    const cycleOpts = {
      cycleType: s.billing_cycle_type || "monthly",
      cycleDays: s.billing_cycle_days || 30,
      anchorDate: s.billing_anchor_date || "",
    };
    s.cycle_key = computeCycleKey(s.billing_reset_day, tNow, tz, cycleOpts);
    s.cycle_billable_bytes = computeBillable(s.billing_mode, s.cycle_rx_bytes, s.cycle_tx_bytes);
    const quotaBytes = (s.monthly_quota_gb || 1000) * unitBytes;
    s.traffic_pct = quotaBytes > 0 ? +((s.cycle_billable_bytes / quotaBytes) * 100).toFixed(1) : 0;
    s.days_until_reset = daysUntilNextReset(s.billing_reset_day, tNow, tz, cycleOpts);
    s.days_until_expiry = daysUntilExpiry(s.expiry_date, tNow, tz);
  }

  function tickTelemetry() {
    const tNow = nowSec();
    state.servers.forEach((s) => {
      if (s.status === "online") {
        const phase = tNow * 0.04 + (s._seed || 1) * 1.7;
        const delta = Math.sin(phase) * 0.14 + Math.cos(phase * 0.5) * 0.08;
        const base = s._baseCpu || Math.max(3, s.cpu_pct || 6);
        s.cpu_pct = Math.max(0.8, Math.min(95, +(base * (1 + delta)).toFixed(1)));
        s.load_1 = Math.max(0.05, +(s.cpu_pct / 26).toFixed(2));
        s.last_seen_at = tNow - ((tNow + (s._seed || 1) * 7) % 45) - 5;
        s.rx_rate_bps = Math.max(8192, Math.round(s.rx_rate_bps * (1 + delta * 0.12)));
        s.tx_rate_bps = Math.max(8192, Math.round(s.tx_rate_bps * (1 - delta * 0.1)));
        const memPct = s.mem_total_bytes > 0 ? +((s.mem_used_bytes / s.mem_total_bytes) * 100).toFixed(1) : 0;
        if (s.sparkline && s.sparkline.length > 0) {
          const last = s.sparkline[s.sparkline.length - 1];
          if (tNow - last.t >= 30) {
            s.sparkline.push({
              t: tNow,
              c: s.cpu_pct,
              m: memPct,
              n: Math.round((s.rx_rate_bps + s.tx_rate_bps) / 1024),
            });
            if (s.sparkline.length > 28) s.sparkline.shift();
          }
        }
      }
      recomputeServerDerived(s, tNow);
    });
  }

  function serializeServer(s) {
    const out = { ...s };
    delete out._seed;
    delete out._baseCpu;
    return out;
  }

  function generateHistory(server, range) {
    const tNow = nowSec();
    const seed = server._seed || 1;
    const baseCpu = server._baseCpu || 8.0;
    const memPct = server.mem_total_bytes > 0 ? (server.mem_used_bytes / server.mem_total_bytes) * 100 : 28;
    const diskPct = server.disk_total_bytes > 0 ? +((server.disk_used_bytes / server.disk_total_bytes) * 100).toFixed(1) : 22;
    const baseRx = Math.max(24 * 1024, server.rx_rate_bps || 120 * 1024);
    const baseTx = Math.max(24 * 1024, server.tx_rate_bps || 140 * 1024);

    let stepSec = 300;
    let count = 288;
    let source = "metrics_raw";
    let granularity = "5m (自 1m 原始表实时聚合)";

    if (range === "7d") {
      stepSec = 3600;
      count = 168;
      source = "metrics_hourly+live";
      granularity = "1h (小时归档 + 实时分钟尾段)";
    } else if (range === "30d") {
      stepSec = 3600;
      count = 720;
      source = "metrics_hourly+live";
      granularity = "1h (小时归档 + 实时分钟尾段)";
    } else if (range === "90d") {
      stepSec = 21600;
      count = 360;
      source = "metrics_hourly+live";
      granularity = "6h (小时归档 + 实时分钟尾段加权)";
    }

    const endTs = Math.floor(tNow / stepSec) * stepSec;
    const points = [];
    for (let i = 0; i < count; i++) {
      const ts = endTs - (count - 1 - i) * stepSec;
      if (server.status === "offline" && range === "24h" && ts > server.last_seen_at) {
        continue;
      }
      const dailyWave = Math.sin((ts / 86400) * Math.PI * 2 + seed * 0.9) * 0.34;
      const fineWave = Math.cos(i * 0.23 + seed * 1.4) * 0.22;
      const spike = (i + seed * 17) % 53 === 0 ? 1.55 : 1.0;

      const cpuAvg = Math.max(1.0, Math.min(94, +(baseCpu * (1 + dailyWave + fineWave) * spike).toFixed(1)));
      const cpuMax = Math.min(99.2, +(cpuAvg * 1.48 + 3.2).toFixed(1));
      const memAvg = Math.max(6.0, Math.min(95, +(memPct + Math.sin(i * 0.08 + seed) * 3.4).toFixed(1)));
      const trafficMul = Math.max(0.25, 1 + dailyWave * 0.75 + fineWave * 0.45);
      const rxRate = Math.round(baseRx * trafficMul);
      const txRate = Math.round(baseTx * (trafficMul * 0.92 + 0.08));

      points.push({
        bucket_ts: ts,
        cpu_avg: cpuAvg,
        cpu_max: cpuMax,
        mem_avg: memAvg,
        disk_pct: diskPct,
        rx_rate_bps: rxRate,
        tx_rate_bps: txRate,
        rx_bytes: Math.round(rxRate * stepSec),
        tx_bytes: Math.round(txRate * stepSec),
      });
    }

    return { ok: true, source, granularity, range, points };
  }

  function generateBillingHistory(server, limit) {
    const tNow = nowSec();
    const tz = typeof server.billing_tz_offset_min === "number" ? server.billing_tz_offset_min : 480;
    const unitBase = server.traffic_unit_base === 1000 ? 1000 : 1024;
    const cycleType = server.billing_cycle_type || "monthly";
    const cycleDays = server.billing_cycle_days || 30;
    const seed = server._seed || 1;
    const baseRx = Math.max(20 * GB_BIN, server.cycle_rx_bytes || 120 * GB_BIN);
    const baseTx = Math.max(20 * GB_BIN, server.cycle_tx_bytes || 180 * GB_BIN);
    const count = Math.min(Math.max(1, limit || 12), 6);
    const cycles = [];
    for (let i = 1; i <= count; i++) {
      const approxStepDays = cycleType === "rolling_days" ? cycleDays : 31;
      const sampleTs = tNow - i * approxStepDays * 86400;
      const key = computeCycleKey(server.billing_reset_day || 1, sampleTs, tz, {
        cycleType,
        cycleDays,
        anchorDate: server.billing_anchor_date || "",
      });
      if (cycles.some((c) => c.cycle_key === key)) continue;
      const mul = Math.max(0.45, Math.min(1.25, 0.85 + Math.sin(i * 1.3 + seed) * 0.28));
      const rx = Math.round(baseRx * mul);
      const tx = Math.round(baseTx * (mul * 0.96 + 0.04));
      const billable = computeBillable(server.billing_mode || "bidirectional", rx, tx);
      cycles.push({
        cycle_key: key,
        cycle_type: cycleType,
        billing_mode: server.billing_mode || "bidirectional",
        unit_base: unitBase,
        quota_gb: server.monthly_quota_gb || 1000,
        rx_bytes: rx,
        tx_bytes: tx,
        billable_bytes: billable,
        price_label: server.price_label || "",
        archived_at: tNow - (i - 1) * approxStepDays * 86400 - 3600,
      });
    }
    return { ok: true, server_id: server.id, cycles };
  }

  function sanitizeDemoTags(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of input) {
      const s = String(raw || "").trim().slice(0, 24);
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= 8) break;
    }
    return out;
  }

  function sanitizeDemoOverrides(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const out = {};
    const numKeys = ["cpu_pct", "disk_pct", "swap_pct", "inode_pct", "tcp_inuse", "tcp_tw"];
    numKeys.forEach((k) => {
      if (typeof input[k] === "number" && Number.isFinite(input[k]) && input[k] >= 0) {
        out[k] = Math.floor(input[k]);
      }
    });
    if (typeof input.rofs_enabled === "boolean") out.rofs_enabled = input.rofs_enabled;
    if (typeof input.oom_enabled === "boolean") out.oom_enabled = input.oom_enabled;
    return out;
  }

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  function buildNotifySummary() {
    const n = state.notify;
    return {
      provider: n.provider,
      enabled: n.enabled,
      email_to: n.emailTo,
      wecom_enabled: n.wecomEnabled,
      telegram_enabled: n.telegramEnabled,
      bark_enabled: n.barkEnabled,
      feishu_enabled: n.feishuEnabled,
      dingtalk_enabled: n.dingtalkEnabled,
      discord_enabled: n.discordEnabled,
      ntfy_enabled: n.ntfyEnabled,
      custom_webhook_enabled: n.customWebhookEnabled,
      weekly_digest_enabled: n.weeklyDigestEnabled,
      quiet_hours_enabled: n.quietHoursEnabled,
      config_ready: true,
      config_issue: "",
    };
  }

  function parseBody(init) {
    if (!init || typeof init.body !== "string") return {};
    try {
      return JSON.parse(init.body);
    } catch {
      return {};
    }
  }

  async function handleDemoApi(url, method, init) {
    const path = url.pathname;
    const t = nowSec();

    if (path === "/api/v1/auth/check" && method === "GET") {
      return jsonResponse({
        ok: true,
        authenticated: state.authenticated,
        password_configured: true,
        default_dev_password: false,
      });
    }

    if (path === "/api/v1/auth/login" && method === "POST") {
      // Demo simulation mode requires no real password — one-click re-entry
      state.authenticated = true;
      return jsonResponse({ ok: true, expires_at: t + 7 * 86400, default_dev_password: false });
    }

    if (path === "/api/v1/auth/logout" && method === "POST") {
      state.authenticated = false;
      return jsonResponse({ ok: true });
    }

    if (path === "/api/v1/auth/passkey/login-options" && method === "POST") {
      const en = isEnUiActive();
      return jsonResponse(
        {
          ok: false,
          error: en
            ? "Demo mode requires no password — click Enter Simulated Dashboard. Real deployments support native WebAuthn Touch ID / Face ID."
            : "演示模式无需输入口令即可直接进入；真实部署支持原生 WebAuthn 指纹 / Face ID 免密解锁",
        },
        400
      );
    }

    if (!state.authenticated) {
      return jsonResponse({ ok: false, error: "未登录" }, 401);
    }

    if (path === "/api/v1/overview" && method === "GET") {
      tickTelemetry();
      const sorted = [...state.servers].sort((a, b) => a.sort_order - b.sort_order);
      const activeCount = sorted.length;
      const estDailyReports = Math.round(
        sorted.reduce((acc, s) => acc + 86400 / Math.max(30, s.report_interval_sec || 60), 0)
      );
      const estDailyWrites = estDailyReports * 3 + 120 * activeCount + 25;
      const estDailyReads = 1440 * (activeCount + 3) + estDailyReports * 6;
      const writesPct = Math.round((estDailyWrites / 100000) * 1000) / 10;
      const readsPct = Math.round((estDailyReads / 5000000) * 1000) / 10;
      const warningLevel = writesPct >= 90 ? "critical" : writesPct >= 75 ? "warn" : "ok";
      let recommendedIntervalSec = null;
      if (warningLevel !== "ok" && activeCount > 0) {
        recommendedIntervalSec = 600;
        for (const cand of [90, 120, 150, 180, 240, 300, 600]) {
          if (Math.round((86400 / cand) * activeCount) * 3 + 120 * activeCount + 25 < 75000) {
            recommendedIntervalSec = cand;
            break;
          }
        }
      }
      return jsonResponse({
        ok: true,
        worker_version: WORKER_VERSION,
        custom_report_origin: state.notify.customReportOrigin || "",
        server_time: t,
        default_dev_password: false,
        servers: sorted.map(serializeServer),
        recent_events: [],
        notify_summary: buildNotifySummary(),
        d1_budget_estimate: {
          daily_writes: estDailyWrites,
          daily_writes_limit: 100000,
          writes_pct: writesPct,
          daily_reads: estDailyReads,
          daily_reads_limit: 5000000,
          reads_pct: readsPct,
          warning_level: warningLevel,
          recommended_interval_sec: recommendedIntervalSec,
        },
      });
    }

    const histMatch = /^\/api\/v1\/servers\/([^/]+)\/history$/.exec(path);
    if (histMatch && method === "GET") {
      const id = decodeURIComponent(histMatch[1]);
      const srv = state.servers.find((s) => s.id === id);
      if (!srv) return jsonResponse({ ok: false, error: "节点不存在" }, 404);
      const range = url.searchParams.get("range") || "24h";
      return jsonResponse(generateHistory(srv, range));
    }

    const billHistMatch = /^\/api\/v1\/servers\/([^/]+)\/billing-history$/.exec(path);
    if (billHistMatch && method === "GET") {
      const id = decodeURIComponent(billHistMatch[1]);
      const srv = state.servers.find((s) => s.id === id);
      if (!srv) return jsonResponse({ ok: false, error: "节点不存在" }, 404);
      const limit = Math.max(1, Math.min(24, Number(url.searchParams.get("limit")) || 12));
      return jsonResponse(generateBillingHistory(srv, limit));
    }

    if (path === "/api/v1/servers/reorder" && method === "POST") {
      const body = parseBody(init);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      ids.forEach((id, idx) => {
        const srv = state.servers.find((s) => s.id === id);
        if (srv) srv.sort_order = (idx + 1) * 10;
      });
      return jsonResponse({ ok: true });
    }

    if (path === "/api/v1/servers/batch" && method === "POST") {
      const body = parseBody(init);
      const action = String(body.action || "").trim();
      const ids = Array.isArray(body.server_ids)
        ? [...new Set(body.server_ids.map((x) => String(x || "").trim()).filter(Boolean))]
        : [];
      if (!["mute", "add_tags", "remove_tags", "update_timing"].includes(action)) {
        return jsonResponse({ ok: false, error: "不支持的批量操作类型" }, 400);
      }
      if (ids.length < 1 || ids.length > 64) {
        return jsonResponse({ ok: false, error: "单次批量操作仅支持 1 ~ 64 台节点" }, 400);
      }
      const targets = state.servers.filter((s) => ids.includes(s.id));
      if (targets.length === 0) return jsonResponse({ ok: false, error: "未找到匹配的目标节点" }, 404);
      let auditTitle = "";
      let auditTitleEn = "";
      let auditDetail = "";
      let auditDetailEn = "";
      const summaryNames = targets.slice(0, 5).map((s) => s.name).join("、");
      if (action === "mute") {
        const mins = Math.max(0, Math.min(10080, Math.floor(Number(body.minutes) || 0)));
        const mutedUntil = mins > 0 ? t + mins * 60 : 0;
        targets.forEach((s) => { s.muted_until = mutedUntil; });
        const durZh = mins >= 60 && mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`;
        const durEn = mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
        auditTitle = mins > 0 ? `批量开启维护静音 (${durZh})` : "批量解除节点维护静音";
        auditTitleEn = mins > 0 ? `Batch muted (${durEn})` : "Batch unmuted";
        auditDetail = `已对 ${summaryNames} (${targets.length} 台) 更新维护静音状态。`;
        auditDetailEn = `Updated mute status for ${targets.length} node(s).`;
      } else if (action === "add_tags" || action === "remove_tags") {
        const delta = sanitizeDemoTags(body.tags);
        if (delta.length === 0) return jsonResponse({ ok: false, error: "请提供至少 1 个有效标签" }, 400);
        const rmSet = new Set(delta.map((x) => x.toLowerCase()));
        targets.forEach((s) => {
          const cur = Array.isArray(s.tags) ? s.tags : [];
          s.tags =
            action === "add_tags"
              ? sanitizeDemoTags([...cur, ...delta])
              : cur.filter((x) => !rmSet.has(x.toLowerCase()));
        });
        auditTitle = action === "add_tags" ? "批量追加节点标签" : "批量移除节点标签";
        auditTitleEn = action === "add_tags" ? "Batch added tags" : "Batch removed tags";
        auditDetail = `已对 ${summaryNames} (${targets.length} 台) 更新标签：${delta.map((x) => `#${x}`).join(" ")}。`;
        auditDetailEn = `Updated tags (${delta.map((x) => `#${x}`).join(" ")}) on ${targets.length} node(s).`;
      } else {
        const hasI = body.report_interval_sec !== undefined && body.report_interval_sec !== null && body.report_interval_sec !== "";
        const hasT = body.offline_threshold_sec !== undefined && body.offline_threshold_sec !== null && body.offline_threshold_sec !== "";
        if (!hasI && !hasT) return jsonResponse({ ok: false, error: "请至少填写上报间隔或离线阈值中的一项" }, 400);
        const nextI = hasI ? Math.floor(Number(body.report_interval_sec)) : null;
        const nextT = hasT ? Math.floor(Number(body.offline_threshold_sec)) : null;
        if (nextI !== null && (!Number.isFinite(nextI) || nextI < 30 || nextI > 600)) {
          return jsonResponse({ ok: false, error: "上报间隔需在 30 ~ 600 秒之间" }, 400);
        }
        if (nextT !== null && (!Number.isFinite(nextT) || nextT < 60 || nextT > 7200)) {
          return jsonResponse({ ok: false, error: "离线阈值需在 60 ~ 7200 秒之间" }, 400);
        }
        for (const s of targets) {
          const effI = nextI ?? (s.report_interval_sec || 60);
          if (nextT !== null && nextT < effI * 3) {
            return jsonResponse(
              { ok: false, error: `离线告警阈值必须 >= 上报间隔的 3 倍（至少 ${effI * 3}s）` },
              400
            );
          }
        }
        targets.forEach((s) => {
          const effI = nextI ?? (s.report_interval_sec || 60);
          const effT = nextT !== null ? nextT : Math.min(7200, Math.max(s.offline_threshold_sec || 180, effI * 3));
          s.report_interval_sec = effI;
          s.offline_threshold_sec = effT;
        });
        auditTitle = "批量更新节点上报与离线阈值";
        auditTitleEn = "Batch updated interval & offline threshold";
        auditDetail = `已为 ${summaryNames} (${targets.length} 台) 更新心跳与离线判定参数。`;
        auditDetailEn = `Updated timing settings on ${targets.length} node(s).`;
      }
      state.events.unshift({
        id: state.nextEventId++,
        ts: t,
        server_id: "system",
        server_name: "QuietPulse 批量治理",
        server_name_en: "QuietPulse Batch",
        category: "system",
        severity: "info",
        title: auditTitle,
        title_en: auditTitleEn,
        detail: auditDetail,
        detail_en: auditDetailEn,
        notified: 0,
        notify_channel: "",
      });
      return jsonResponse({ ok: true, action, updated: targets.length, server_ids: targets.map((s) => s.id) });
    }

    if (path === "/api/v1/servers" && method === "POST") {
      const body = parseBody(init);
      const name = String(body.name || "").trim();
      if (!name) return jsonResponse({ ok: false, error: "节点名称不能为空" }, 400);
      let id = slugify(body.id || name);
      if (state.servers.some((s) => s.id === id)) {
        id = `${id}-${randomHex(3)}`;
      }
      const token = `qp_${id.replace(/-/g, "_").slice(0, 14)}_${randomHex(16)}`;
      const unitBase = Number(body.traffic_unit_base) === 1000 ? 1000 : 1024;
      const tz = Number.isFinite(Number(body.billing_tz_offset_min)) ? Number(body.billing_tz_offset_min) : 480;
      const manualGB = typeof body.manual_used_gb === "number" && Number.isFinite(body.manual_used_gb) ? Math.max(0, body.manual_used_gb) : 0;
      const manualBytes = Math.floor(manualGB * bytesPerUnit(unitBase));
      const manualRx = (body.billing_mode || "bidirectional") === "bidirectional" ? Math.floor(manualBytes / 2) : 0;
      const newSrv = {
        id,
        name,
        region_code: String(body.region_code || "JP").trim().toUpperCase().slice(0, 8) || "JP",
        region_label: String(body.region_label || "").trim(),
        is_domestic: Boolean(body.is_domestic),
        token_hint: `${token.slice(0, 10)}...${token.slice(-4)}`,
        sort_order: typeof body.sort_order === "number" ? body.sort_order : (state.servers.length + 1) * 10,
        primary_nic: String(body.primary_nic || "").trim(),
        billing_mode: body.billing_mode || "bidirectional",
        billing_reset_day: Number(body.billing_reset_day) || 1,
        billing_cycle_type: body.billing_cycle_type === "rolling_days" ? "rolling_days" : "monthly",
        billing_cycle_days: Math.max(1, Math.min(366, Math.floor(Number(body.billing_cycle_days) || 30))),
        billing_anchor_date: String(body.billing_anchor_date || "").trim(),
        monthly_quota_gb: Number(body.monthly_quota_gb) || 1000,
        traffic_unit_base: unitBase,
        billing_tz_offset_min: tz,
        exclude_from_total: Boolean(body.exclude_from_total),
        cycle_key: computeCycleKey(Number(body.billing_reset_day) || 1, t, tz),
        cycle_rx_bytes: manualRx,
        cycle_tx_bytes: manualBytes - manualRx,
        cycle_billable_bytes: manualBytes,
        traffic_pct: 0,
        days_until_reset: 0,
        expiry_date: String(body.expiry_date || "").trim(),
        days_until_expiry: null,
        price_label: String(body.price_label || "").trim(),
        auto_renew: Boolean(body.auto_renew),
        auto_renew_months: Number.isFinite(Number(body.auto_renew_months)) ? Number(body.auto_renew_months) : 1,
        offline_threshold_sec: Number(body.offline_threshold_sec) || (body.is_domestic ? 720 : 180),
        report_interval_sec: Number(body.report_interval_sec) || 60,
        notes: String(body.notes || "").trim(),
        tags: sanitizeDemoTags(body.tags),
        alert_overrides: sanitizeDemoOverrides(body.alert_overrides),
        status: "pending",
        os_info: "待首次上报",
        kernel_info: "",
        arch: "",
        cpu_cores: 0,
        cpu_model: "",
        virt_type: "",
        agent_version: "",
        boot_id: "",
        uptime_sec: 0,
        cpu_pct: 0,
        cpu_steal_pct: 0,
        cpu_iowait_pct: 0,
        resource_alert_mask: 0,
        load_1: 0,
        load_5: 0,
        load_15: 0,
        mem_used_bytes: 0,
        mem_total_bytes: 0,
        swap_used_bytes: 0,
        swap_total_bytes: 0,
        disk_used_bytes: 0,
        disk_total_bytes: 0,
        disk_inode_pct: 0,
        disk_ro_mounts: [],
        temp_c: null,
        rx_rate_bps: 0,
        tx_rate_bps: 0,
        detected_nic: "",
        sparkline: [],
        last_seen_at: 0,
        offline_since: 0,
        _seed: state.servers.length + 7,
        _baseCpu: 6.5,
      };
      recomputeServerDerived(newSrv, t);
      state.servers.push(newSrv);
      return jsonResponse({ ok: true, id, token });
    }

    const rotateMatch = /^\/api\/v1\/servers\/([^/]+)\/rotate-token$/.exec(path);
    if (rotateMatch && method === "POST") {
      const id = decodeURIComponent(rotateMatch[1]);
      const srv = state.servers.find((s) => s.id === id);
      if (!srv) return jsonResponse({ ok: false, error: "节点不存在" }, 404);
      const token = `qp_${id.replace(/-/g, "_").slice(0, 14)}_${randomHex(16)}`;
      srv.token_hint = `${token.slice(0, 10)}...${token.slice(-4)}`;
      return jsonResponse({ ok: true, id, token });
    }

    const muteMatch = /^\/api\/v1\/servers\/([^/]+)\/mute$/.exec(path);
    if (muteMatch && method === "POST") {
      const id = decodeURIComponent(muteMatch[1]);
      const srv = state.servers.find((s) => s.id === id);
      if (!srv) return jsonResponse({ ok: false, error: "节点不存在" }, 404);
      const body = parseBody(init);
      const mins = Math.max(0, Math.min(10080, Math.floor(Number(body.minutes) || 0)));
      srv.muted_until = mins > 0 ? t + mins * 60 : 0;
      const durTxt = mins >= 60 && mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`;
      state.events.unshift({
        id: state.nextEventId++,
        ts: t,
        server_id: srv.id,
        server_name: srv.name,
        category: "system",
        severity: "info",
        title: mins > 0 ? `开启节点维护静音 (${durTxt})` : "已解除节点维护静音",
        title_en: mins > 0 ? `Alerts muted (${mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`})` : "Alerts unmuted",
        detail:
          mins > 0
            ? `已开启 ${durTxt} 维护静音窗口，期间指标采样与流量计费保持 100% 精准入库，仅暂停外部推送。`
            : "已恢复实时异常与离线告警推送。",
        detail_en:
          mins > 0
            ? "Alert notifications paused for this window; metrics and billing remain active."
            : "Real-time alert delivery resumed.",
        notified: 0,
        notify_channel: "",
      });
      return jsonResponse({ ok: true, id: srv.id, muted_until: srv.muted_until });
    }

    const srvMatch = /^\/api\/v1\/servers\/([^/]+)$/.exec(path);
    if (srvMatch && method === "PUT") {
      const id = decodeURIComponent(srvMatch[1]);
      const srv = state.servers.find((s) => s.id === id);
      if (!srv) return jsonResponse({ ok: false, error: "节点不存在" }, 404);
      const body = parseBody(init);
      if (typeof body.name === "string" && body.name.trim()) srv.name = body.name.trim();
      if (typeof body.region_code === "string" && body.region_code.trim()) srv.region_code = body.region_code.trim().toUpperCase();
      if (typeof body.region_label === "string") srv.region_label = body.region_label.trim();
      if (typeof body.is_domestic === "boolean") srv.is_domestic = body.is_domestic;
      if (typeof body.billing_mode === "string") srv.billing_mode = body.billing_mode;
      if (body.billing_cycle_type === "monthly" || body.billing_cycle_type === "rolling_days") {
        srv.billing_cycle_type = body.billing_cycle_type;
      }
      if (Number.isFinite(Number(body.billing_cycle_days))) {
        srv.billing_cycle_days = Math.max(1, Math.min(366, Math.floor(Number(body.billing_cycle_days))));
      }
      if (typeof body.billing_anchor_date === "string") srv.billing_anchor_date = body.billing_anchor_date.trim();
      if (Number.isFinite(Number(body.billing_reset_day))) srv.billing_reset_day = Number(body.billing_reset_day);
      if (Number.isFinite(Number(body.monthly_quota_gb))) srv.monthly_quota_gb = Number(body.monthly_quota_gb);
      if (body.traffic_unit_base === 1000 || body.traffic_unit_base === 1024) srv.traffic_unit_base = body.traffic_unit_base;
      if (Number.isFinite(Number(body.billing_tz_offset_min))) srv.billing_tz_offset_min = Number(body.billing_tz_offset_min);
      if (typeof body.exclude_from_total === "boolean") srv.exclude_from_total = body.exclude_from_total;
      if (typeof body.expiry_date === "string") srv.expiry_date = body.expiry_date.trim();
      if (typeof body.price_label === "string") srv.price_label = body.price_label.trim();
      if (typeof body.auto_renew === "boolean") srv.auto_renew = body.auto_renew;
      if (Number.isFinite(Number(body.auto_renew_months))) srv.auto_renew_months = Number(body.auto_renew_months);
      if (Number.isFinite(Number(body.offline_threshold_sec))) srv.offline_threshold_sec = Number(body.offline_threshold_sec);
      if (Number.isFinite(Number(body.report_interval_sec))) srv.report_interval_sec = Number(body.report_interval_sec);
      if (typeof body.primary_nic === "string") srv.primary_nic = body.primary_nic.trim();
      if (typeof body.notes === "string") srv.notes = body.notes.trim();
      if (Array.isArray(body.tags)) srv.tags = sanitizeDemoTags(body.tags);
      if (body.alert_overrides && typeof body.alert_overrides === "object") {
        srv.alert_overrides = sanitizeDemoOverrides(body.alert_overrides);
      }
      if (typeof body.sort_order === "number" && Number.isFinite(body.sort_order)) srv.sort_order = body.sort_order;
      if (typeof body.manual_used_gb === "number" && Number.isFinite(body.manual_used_gb)) {
        const bytes = Math.round(Math.max(0, body.manual_used_gb) * bytesPerUnit(srv.traffic_unit_base));
        if (srv.billing_mode === "bidirectional") {
          srv.cycle_rx_bytes = Math.floor(bytes / 2);
          srv.cycle_tx_bytes = bytes - srv.cycle_rx_bytes;
        } else {
          srv.cycle_rx_bytes = 0;
          srv.cycle_tx_bytes = bytes;
        }
      }
      recomputeServerDerived(srv, t);
      return jsonResponse({ ok: true, id: srv.id });
    }

    if (srvMatch && method === "DELETE") {
      const id = decodeURIComponent(srvMatch[1]);
      state.servers = state.servers.filter((s) => s.id !== id);
      return jsonResponse({ ok: true });
    }

    if (path === "/api/v1/enroll-tokens" && method === "GET") {
      state.enrollTokens = state.enrollTokens.filter((tk) => tk.expires_at > t);
      return jsonResponse({ ok: true, server_time: t, tokens: state.enrollTokens });
    }

    if (path === "/api/v1/enroll-tokens" && method === "POST") {
      const body = parseBody(init);
      const ttlMin = Math.min(1440, Math.max(5, Number(body.ttl_minutes) || 30));
      const preset = String(body.preset_name || "").trim().slice(0, 64);
      const presetTags = sanitizeDemoTags(body.preset_tags);
      const key = `qpe_demo_${randomHex(20)}`;
      const item = {
        id: `et_${randomHex(8)}`,
        hint: `${key.slice(0, 12)}...${key.slice(-4)}`,
        preset_name: preset,
        preset_tags: presetTags,
        created_at: t,
        expires_at: t + ttlMin * 60,
      };
      state.enrollTokens.unshift(item);
      return jsonResponse({
        ok: true,
        id: item.id,
        enroll_key: key,
        hint: item.hint,
        preset_name: item.preset_name,
        preset_tags: item.preset_tags,
        expires_at: item.expires_at,
      });
    }

    const enrollDelMatch = /^\/api\/v1\/enroll-tokens\/([^/]+)$/.exec(path);
    if (enrollDelMatch && method === "DELETE") {
      const id = decodeURIComponent(enrollDelMatch[1]);
      state.enrollTokens = state.enrollTokens.filter((tk) => tk.id !== id);
      return jsonResponse({ ok: true });
    }

    if (path === "/api/v1/events" && method === "GET") {
      const cat = (url.searchParams.get("category") || "all").trim();
      const srvFilter = (url.searchParams.get("server_id") || "").trim();
      const sevFilter = (url.searchParams.get("severity") || "all").trim();
      const daysParam = Number(url.searchParams.get("days") || "0");
      const limit = Math.min(500, Math.max(10, Number(url.searchParams.get("limit")) || 150));
      let filtered = state.events;
      if (daysParam > 0 && Number.isFinite(daysParam)) {
        const sinceTs = t - Math.min(365, Math.floor(daysParam)) * 86400;
        filtered = filtered.filter((e) => e.ts >= sinceTs);
      }
      if (cat === "offline") {
        const set = new Set(["offline", "recovery", "jitter_healed", "reboot"]);
        filtered = filtered.filter((e) => set.has(e.category));
      } else if (cat !== "all") {
        filtered = filtered.filter((e) => e.category === cat);
      }
      if (srvFilter && srvFilter !== "all") {
        filtered = filtered.filter((e) => e.server_id === srvFilter);
      }
      if (sevFilter === "alerts") {
        filtered = filtered.filter((e) => e.severity === "warn" || e.severity === "critical");
      } else if (sevFilter === "critical") {
        filtered = filtered.filter((e) => e.severity === "critical");
      } else if (sevFilter === "delivery_failed") {
        filtered = filtered.filter((e) => e.notified === -1);
      }
      const en = isEnUiActive();
      const mapped = filtered.slice(0, limit).map((e) => ({
        ...e,
        server_name: en && e.server_name_en ? e.server_name_en : e.server_name,
        title: en && e.title_en ? e.title_en : e.title,
        detail: en && e.detail_en ? e.detail_en : e.detail,
      }));
      return jsonResponse({ ok: true, events: mapped });
    }

    if (path === "/api/v1/auth/passkeys" && method === "GET") {
      return jsonResponse({ ok: true, passkeys: state.passkeys || [] });
    }

    const delPkPostMatch = /^\/api\/v1\/auth\/passkeys\/([^/]+)\/delete$/.exec(path);
    const delPkMatch = /^\/api\/v1\/auth\/passkeys\/([^/]+)$/.exec(path);
    if ((delPkPostMatch && method === "POST") || (delPkMatch && method === "DELETE")) {
      const id = decodeURIComponent((delPkPostMatch || delPkMatch)[1]);
      state.passkeys = (state.passkeys || []).filter((p) => p.id !== id);
      return jsonResponse({ ok: true, deleted: true, passkeys: state.passkeys });
    }

    if (path === "/api/v1/auth/passkeys/register-options" && method === "POST") {
      const en = isEnUiActive();
      return jsonResponse(
        {
          ok: false,
          error: en
            ? "Static demo mode does not write real OS biometric keys; deploy to Cloudflare to bind Touch ID / Face ID / Windows Hello."
            : "静态演示环境不触发真实系统生物识别密钥写入；正式部署到 Cloudflare 后即可绑定 Touch ID / Windows Hello",
        },
        400
      );
    }

    if (path === "/api/v1/settings" && method === "GET") {
      return jsonResponse({
        ok: true,
        worker_version: WORKER_VERSION,
        project: {
          update_check_enabled: true,
          repo: "yfladgit/QuietPulse",
          repo_url: "https://github.com/yfladgit/QuietPulse",
          releases_url: "https://github.com/yfladgit/QuietPulse/releases",
          docs_url: "https://yfladgit.github.io/QuietPulse/",
          license: "MIT",
        },
        notify: { ...state.notify },
        notify_status: { ready: true, issue: "" },
        bindings: { ...state.bindings },
        cron_health: { ...state.cronHealth },
      });
    }

    if (path === "/api/v1/system/update-check" && method === "GET") {
      const en = isEnUiActive();
      return jsonResponse({
        ok: true,
        enabled: true,
        repo: "yfladgit/QuietPulse",
        repo_url: "https://github.com/yfladgit/QuietPulse",
        releases_url: "https://github.com/yfladgit/QuietPulse/releases",
        docs_url: "https://yfladgit.github.io/QuietPulse/",
        current_version: WORKER_VERSION,
        latest_version: WORKER_VERSION,
        latest_tag: `v${WORKER_VERSION}`,
        update_available: false,
        published_at: new Date().toISOString(),
        release_url: `https://github.com/yfladgit/QuietPulse/releases/tag/v${WORKER_VERSION}`,
        release_name: `v${WORKER_VERSION}`,
        summary_lines: [
          en
            ? "Zero-backend demo mode: on a real deployment, this button checks GitHub Releases anonymously from the Cloudflare edge (zero browser external requests, zero D1 reads)."
            : "零后端演示模式：正式部署后点击将由 Cloudflare 边缘匿名查询 GitHub Releases 最新稳定版（零浏览器外连、零 D1 消耗）",
        ],
        checked_at: t,
        cached: false,
      });
    }

    if (path === "/api/v1/settings" && method === "PUT") {
      const body = parseBody(init);
      if (body.clearWecomWebhook) {
        state.bindings.has_wecom = false;
        state.bindings.wecom_source = "none";
        state.bindings.wecom_hint = "";
      }
      if (body.clearTgBotToken || body.clearTgChatId) {
        state.bindings.has_telegram = false;
        state.bindings.has_tg_token = false;
        state.bindings.has_tg_chat_id = false;
        state.bindings.tg_token_source = "none";
        state.bindings.tg_token_hint = "";
        state.notify.tgChatId = "";
        state.notify.tgApiBase = "";
      }
      const copyKeys = [
        "enabled",
        "alertLocale",
        "provider",
        "emailFrom",
        "emailTo",
        "emailTemplate",
        "smtpHost",
        "smtpPort",
        "smtpSecurity",
        "smtpUser",
        "wecomEnabled",
        "telegramEnabled",
        "barkEnabled",
        "feishuEnabled",
        "dingtalkEnabled",
        "discordEnabled",
        "ntfyEnabled",
        "customWebhookEnabled",
        "customWebhookContentType",
        "customWebhookBodyTemplate",
        "customWebhookHeaderName",
        "weeklyDigestEnabled",
        "weeklyDigestCheckUpdates",
        "tgChatId",
        "tgApiBase",
        "resourceAlertsEnabled",
        "cpuAlertPct",
        "cpuAlertMinutes",
        "diskAlertPct",
        "swapAlertPct",
        "inodeAlertPct",
        "tcpInuseAlertThreshold",
        "tcpTwAlertThreshold",
        "quietHoursEnabled",
        "quietHoursStart",
        "quietHoursEnd",
        "quietHoursTzOffsetMin",
        "quietHoursAllowCritical",
        "customReportOrigin",
      ];
      copyKeys.forEach((k) => {
        if (body[k] !== undefined) state.notify[k] = body[k];
      });
      if (body.clearSmtpPass) {
        state.bindings.has_smtp_pass = false;
        state.bindings.has_smtp = false;
        state.bindings.smtp_pass_source = "none";
        state.bindings.smtp_pass_hint = "";
      } else if (typeof body.smtpPass === "string" && body.smtpPass) {
        state.bindings.has_smtp_pass = true;
        state.bindings.has_smtp = Boolean(state.notify.smtpHost && state.notify.smtpUser);
        state.bindings.smtp_pass_source = "panel";
        state.bindings.smtp_pass_hint = body.smtpPass.length >= 8 ? `...${body.smtpPass.slice(-4)}` : "***";
      }
      const extraClearMap = [
        ["clearBarkWebhook", "bark"],
        ["clearFeishuWebhook", "feishu"],
        ["clearDingtalkWebhook", "dingtalk"],
        ["clearDiscordWebhook", "discord"],
        ["clearNtfyTopic", "ntfy"],
        ["clearCustomWebhookUrl", "custom_webhook"],
      ];
      extraClearMap.forEach(([flag, key]) => {
        if (body[flag] && state.bindings.extra_channels?.[key]) {
          state.bindings.extra_channels[key] = {
            ...state.bindings.extra_channels[key],
            configured: false,
            source: "none",
            hint: "",
            has_secret: false,
            secret_source: "none",
            secret_hint: "",
          };
        }
      });
      const extraSetMap = [
        ["barkWebhookUrl", "bark", null],
        ["feishuWebhookUrl", "feishu", "feishuSignSecret"],
        ["dingtalkWebhookUrl", "dingtalk", "dingtalkSignSecret"],
        ["discordWebhookUrl", "discord", null],
        ["ntfyTopicUrl", "ntfy", "ntfyToken"],
        ["customWebhookUrl", "custom_webhook", "customWebhookHeaderValue"],
      ];
      extraSetMap.forEach(([uField, key, sField]) => {
        if (typeof body[uField] === "string" && body[uField].trim()) {
          const cur = state.bindings.extra_channels[key];
          cur.configured = true;
          cur.source = "panel";
          cur.hint = `...${body[uField].trim().slice(-4)}`;
        }
        if (sField && typeof body[sField] === "string" && body[sField].trim()) {
          const cur = state.bindings.extra_channels[key];
          cur.has_secret = true;
          cur.secret_source = "panel";
          cur.secret_hint = `...${body[sField].trim().slice(-4)}`;
        }
      });
      if (typeof body.wecomWebhookUrl === "string" && body.wecomWebhookUrl.trim()) {
        state.bindings.has_wecom = true;
        state.bindings.wecom_source = "panel";
        state.bindings.wecom_hint = `...${body.wecomWebhookUrl.trim().slice(-6)}`;
      }
      if (typeof body.tgBotToken === "string" && body.tgBotToken.trim()) {
        state.bindings.has_tg_token = true;
        state.bindings.has_telegram = Boolean(state.notify.tgChatId);
        state.bindings.tg_token_source = "panel";
        state.bindings.tg_token_hint = `...${body.tgBotToken.trim().slice(-6)}`;
      }
      return jsonResponse({
        ok: true,
        worker_version: WORKER_VERSION,
        notify: { ...state.notify },
        notify_status: { ready: true, issue: "" },
        bindings: { ...state.bindings },
      });
    }

    if (path === "/api/v1/notify/test" && method === "POST") {
      const channels = [];
      if (state.notify.enabled && state.notify.provider !== "none") channels.push(state.notify.provider);
      if (state.notify.wecomEnabled && state.bindings.has_wecom) channels.push("wecom");
      if (state.notify.telegramEnabled && state.bindings.has_telegram) channels.push("telegram");
      ["bark", "feishu", "dingtalk", "discord", "ntfy"].forEach((k) => {
        if (state.notify[`${k}Enabled`] && state.bindings.extra_channels?.[k]?.configured) {
          channels.push(k);
        }
      });
      if (state.notify.customWebhookEnabled && state.bindings.extra_channels?.custom_webhook?.configured) {
        channels.push("custom_webhook");
      }
      const chStr = channels.length ? channels.join("+") : "console";
      state.events.unshift({
        id: state.nextEventId++,
        ts: t,
        server_id: "system",
        server_name: "QuietPulse 系统",
        category: "system",
        severity: "ok",
        title: "手动触发告警通道自检（演示）",
        title_en: "Simulated test alert",
        detail: `零后端演示模式已模拟通过 [${chStr}] 完成多通道并行投递验证（不会实际发送外网请求）。`,
        detail_en: `Simulated multi-channel test via [${chStr}] in browser memory only (no external request sent).`,
        notified: 1,
        notify_channel: chStr,
      });
      return jsonResponse({
        ok: true,
        result: { sent: true, channel: chStr },
      });
    }

    if (path === "/api/v1/notify/digest" && method === "POST") {
      const onlineCount = state.servers.filter((s) => s.status === "online").length;
      const summary = `在线 ${onlineCount}/${state.servers.length} 台 · 近7日心跳过检率 99.8% · 30天内待续费 2 台`;
      state.events.unshift({
        id: state.nextEventId++,
        ts: t,
        server_id: "system",
        server_name: "QuietPulse 周报",
        category: "system",
        severity: "info",
        title: "每周健康与续费摘要周报（演示）",
        title_en: "Simulated weekly digest",
        detail: `${summary}。演示模式已模拟周报投递。`,
        detail_en: `Online ${onlineCount}/${state.servers.length} · 7d availability 99.8% · 2 renewals due in 30d (simulated in browser memory).`,
        notified: 1,
        notify_channel: "cf_email+bark+telegram",
      });
      return jsonResponse({
        ok: true,
        result: { sent: true, channel: "cf_email+bark+telegram", summary },
      });
    }

    if (path === "/api/v1/backup/export" && method === "GET") {
      const nodes = [...state.servers]
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((s) => ({
          id: s.id,
          name: s.name,
          region_code: s.region_code,
          region_label: s.region_label,
          is_domestic: Boolean(s.is_domestic),
          sort_order: s.sort_order,
          primary_nic: s.primary_nic,
          billing_mode: s.billing_mode,
          billing_reset_day: s.billing_reset_day,
          billing_cycle_type: s.billing_cycle_type || "monthly",
          billing_cycle_days: s.billing_cycle_days || 30,
          billing_anchor_date: s.billing_anchor_date || "",
          monthly_quota_gb: s.monthly_quota_gb,
          traffic_unit_base: s.traffic_unit_base || 1024,
          billing_tz_offset_min: s.billing_tz_offset_min ?? 480,
          exclude_from_total: Boolean(s.exclude_from_total),
          expiry_date: s.expiry_date,
          price_label: s.price_label,
          auto_renew: Boolean(s.auto_renew),
          auto_renew_months: s.auto_renew_months ?? 1,
          offline_threshold_sec: s.offline_threshold_sec,
          report_interval_sec: s.report_interval_sec,
          notes: s.notes,
          tags: Array.isArray(s.tags) ? [...s.tags] : [],
          alert_overrides: s.alert_overrides && typeof s.alert_overrides === "object" ? { ...s.alert_overrides } : {},
        }));
      const n = state.notify;
      return jsonResponse({
        ok: true,
        format: "quietpulse-backup-v1",
        worker_version: WORKER_VERSION,
        exported_at: t,
        servers: nodes,
        notify: {
          enabled: n.enabled,
          provider: n.provider,
          emailFrom: n.emailFrom,
          emailTo: n.emailTo,
          emailTemplate: n.emailTemplate,
          smtpHost: n.smtpHost,
          smtpPort: n.smtpPort,
          smtpSecurity: n.smtpSecurity,
          smtpUser: n.smtpUser,
          wecomEnabled: n.wecomEnabled,
          telegramEnabled: n.telegramEnabled,
          tgChatId: n.tgChatId,
          customWebhookEnabled: n.customWebhookEnabled,
          customWebhookContentType: n.customWebhookContentType,
          customWebhookBodyTemplate: n.customWebhookBodyTemplate,
          customWebhookHeaderName: n.customWebhookHeaderName,
          weeklyDigestEnabled: n.weeklyDigestEnabled,
          weeklyDigestCheckUpdates: n.weeklyDigestCheckUpdates,
          resourceAlertsEnabled: n.resourceAlertsEnabled,
          cpuAlertPct: n.cpuAlertPct,
          cpuAlertMinutes: n.cpuAlertMinutes,
          diskAlertPct: n.diskAlertPct,
          swapAlertPct: n.swapAlertPct,
          inodeAlertPct: n.inodeAlertPct,
          tcpInuseAlertThreshold: n.tcpInuseAlertThreshold,
          tcpTwAlertThreshold: n.tcpTwAlertThreshold,
          quietHoursEnabled: n.quietHoursEnabled,
          quietHoursStart: n.quietHoursStart,
          quietHoursEnd: n.quietHoursEnd,
          quietHoursTzOffsetMin: n.quietHoursTzOffsetMin,
          quietHoursAllowCritical: n.quietHoursAllowCritical,
          customReportOrigin: n.customReportOrigin,
        },
      });
    }

    if (path === "/api/v1/backup/import" && method === "POST") {
      const body = parseBody(init);
      if (body.format !== "quietpulse-backup-v1" || !Array.isArray(body.servers)) {
        return jsonResponse({ ok: false, error: "不支持的备份格式（仅支持 quietpulse-backup-v1）" }, 400);
      }
      if (body.servers.length > 200) {
        return jsonResponse({ ok: false, error: "一次最多导入 200 个节点，请拆分备份后重试" }, 413);
      }
      let updated = 0;
      let created = 0;
      const nodes = new Map();
      const numericFields = ["billing_reset_day", "monthly_quota_gb", "offline_threshold_sec", "report_interval_sec", "sort_order", "billing_tz_offset_min"];
      for (const item of body.servers) {
        if (!item || typeof item.name !== "string" || !item.name.trim()) {
          return jsonResponse({ ok: false, error: "备份中有节点缺少名称" }, 400);
        }
        if (numericFields.some((key) => item[key] != null && !Number.isFinite(Number(item[key])))) {
          return jsonResponse({ ok: false, error: "备份中有节点的数值配置无效" }, 400);
        }
        const backupId = item.id ?? "";
        if (typeof backupId !== "string" || (backupId && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(backupId))) {
          return jsonResponse({ ok: false, error: "备份中的节点 ID 无效" }, 400);
        }
        const id = backupId || slugify(item.name);
        if (!backupId && state.servers.some((s) => s.id === id)) {
          return jsonResponse({ ok: false, error: "备份节点缺少 ID，名称与已有节点冲突" }, 400);
        }
        if (nodes.has(id)) return jsonResponse({ ok: false, error: "备份中存在重复的节点 ID：" + id }, 400);
        nodes.set(id, item);
      }
      const recalibrationIds = [];
      nodes.forEach((item, id) => {
        const existing = state.servers.find((s) => s.id === id);
        if (existing) {
          const cycleFields = ["billing_cycle_type", "billing_cycle_days", "billing_anchor_date", "billing_reset_day", "billing_tz_offset_min"];
          if (cycleFields.some((key) => item[key] !== undefined && item[key] !== existing[key])) recalibrationIds.push(id);
          if (typeof item.billing_reset_day === "number") existing.billing_reset_day = item.billing_reset_day;
          if (typeof item.billing_tz_offset_min === "number") existing.billing_tz_offset_min = item.billing_tz_offset_min;
          if (typeof item.billing_mode === "string") existing.billing_mode = item.billing_mode;
          existing.name = String(item.name).trim();
          if (item.region_code) existing.region_code = String(item.region_code).toUpperCase();
          if (typeof item.region_label === "string") existing.region_label = item.region_label;
          if (typeof item.notes === "string") existing.notes = item.notes;
          if (Array.isArray(item.tags)) existing.tags = sanitizeDemoTags(item.tags);
          if (item.alert_overrides && typeof item.alert_overrides === "object") {
            existing.alert_overrides = sanitizeDemoOverrides(item.alert_overrides);
          }
          if (typeof item.price_label === "string") existing.price_label = item.price_label;
          if (typeof item.expiry_date === "string") existing.expiry_date = item.expiry_date;
          if (typeof item.monthly_quota_gb === "number") existing.monthly_quota_gb = item.monthly_quota_gb;
          if (item.traffic_unit_base === 1000 || item.traffic_unit_base === 1024) {
            existing.traffic_unit_base = item.traffic_unit_base;
          }
          if (typeof item.exclude_from_total === "boolean") existing.exclude_from_total = item.exclude_from_total;
          if (item.billing_cycle_type === "monthly" || item.billing_cycle_type === "rolling_days") {
            existing.billing_cycle_type = item.billing_cycle_type;
          }
          if (typeof item.billing_cycle_days === "number") existing.billing_cycle_days = item.billing_cycle_days;
          if (typeof item.billing_anchor_date === "string") existing.billing_anchor_date = item.billing_anchor_date;
          if (typeof item.auto_renew === "boolean") existing.auto_renew = item.auto_renew;
          if (typeof item.auto_renew_months === "number") existing.auto_renew_months = item.auto_renew_months;
          recomputeServerDerived(existing, t);
          updated += 1;
        } else {
          const token = `qp_${id.replace(/-/g, "_").slice(0, 14)}_${randomHex(16)}`;
          const added = {
            id,
            name: String(item.name).trim(),
            region_code: String(item.region_code || "JP").toUpperCase(),
            region_label: String(item.region_label || ""),
            is_domestic: Boolean(item.is_domestic),
            token_hint: `${token.slice(0, 10)}...${token.slice(-4)}`,
            sort_order: typeof item.sort_order === "number" ? item.sort_order : (state.servers.length + 1) * 10,
            primary_nic: String(item.primary_nic || ""),
            billing_mode: item.billing_mode || "bidirectional",
            billing_reset_day: Number(item.billing_reset_day) || 1,
            billing_cycle_type: item.billing_cycle_type === "rolling_days" ? "rolling_days" : "monthly",
            billing_cycle_days: Number(item.billing_cycle_days) || 30,
            billing_anchor_date: String(item.billing_anchor_date || ""),
            monthly_quota_gb: Number(item.monthly_quota_gb) || 1000,
            traffic_unit_base: item.traffic_unit_base === 1000 ? 1000 : 1024,
            billing_tz_offset_min: typeof item.billing_tz_offset_min === "number" ? item.billing_tz_offset_min : 480,
            exclude_from_total: Boolean(item.exclude_from_total),
            cycle_key: computeCycleKey(Number(item.billing_reset_day) || 1, t, 480),
            cycle_rx_bytes: 0,
            cycle_tx_bytes: 0,
            cycle_billable_bytes: 0,
            traffic_pct: 0,
            days_until_reset: 0,
            expiry_date: String(item.expiry_date || ""),
            days_until_expiry: null,
            price_label: String(item.price_label || ""),
            auto_renew: Boolean(item.auto_renew),
            auto_renew_months: typeof item.auto_renew_months === "number" ? item.auto_renew_months : 1,
            offline_threshold_sec: Number(item.offline_threshold_sec) || 180,
            report_interval_sec: Number(item.report_interval_sec) || 60,
            notes: String(item.notes || ""),
            tags: sanitizeDemoTags(item.tags),
            alert_overrides: sanitizeDemoOverrides(item.alert_overrides),
            status: "pending",
            os_info: "待首次上报",
            kernel_info: "",
            arch: "",
            cpu_cores: 0,
            cpu_model: "",
            virt_type: "",
            agent_version: "",
            boot_id: "",
            uptime_sec: 0,
            cpu_pct: 0,
            cpu_steal_pct: 0,
            resource_alert_mask: 0,
            load_1: 0,
            load_5: 0,
            load_15: 0,
            mem_used_bytes: 0,
            mem_total_bytes: 0,
            swap_used_bytes: 0,
            swap_total_bytes: 0,
            disk_used_bytes: 0,
            disk_total_bytes: 0,
            rx_rate_bps: 0,
            tx_rate_bps: 0,
            detected_nic: "",
            sparkline: [],
            last_seen_at: 0,
            offline_since: 0,
            _seed: state.servers.length + 10,
            _baseCpu: 5,
          };
          recomputeServerDerived(added, t);
          state.servers.push(added);
          created += 1;
        }
      });
      return jsonResponse({ ok: true, updated, created, notify_restored: Boolean(body.notify), recalibration_ids: recalibrationIds });
    }

    if (path === "/api/v1/auth/ro-tokens" && method === "GET") {
      return jsonResponse({ ok: true, tokens: [...state.roTokens] });
    }

    if (path === "/api/v1/auth/ro-tokens" && method === "POST") {
      const body = parseBody(init);
      if (state.roTokens.length >= 8) {
        return jsonResponse({ ok: false, error: "最多仅支持同时保留 8 个只读令牌" }, 400);
      }
      const rawToken = `qpro_${randomHex(48)}`;
      const allowedIds = Array.isArray(body.allowed_server_ids)
        ? [...new Set(body.allowed_server_ids.map((x) => String(x || "").trim()).filter((x) => /^[a-z0-9-]{1,64}$/.test(x)))].slice(0, 64)
        : [];
      const ttlDaysRaw = Number(body.ttl_days || 0);
      const ttlDays = Number.isInteger(ttlDaysRaw) && ttlDaysRaw >= 0 && ttlDaysRaw <= 365 ? ttlDaysRaw : 0;
      const item = {
        id: randomHex(16),
        label: String(body.label || "iOS Scriptable").trim().slice(0, 40) || "iOS Scriptable",
        hint: `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`,
        include_notes: Boolean(body.include_notes),
        allowed_server_ids: allowedIds,
        created_at: t,
        expires_at: ttlDays > 0 ? t + ttlDays * 86400 : null,
      };
      state.roTokens.push(item);
      return jsonResponse({ ok: true, token: rawToken, item, tokens: [...state.roTokens] });
    }

    const delRoPost = /^\/api\/v1\/auth\/ro-tokens\/([^/]+)\/delete$/.exec(path);
    const delRoDel = /^\/api\/v1\/auth\/ro-tokens\/([^/]+)$/.exec(path);
    if ((delRoPost && method === "POST") || (delRoDel && method === "DELETE")) {
      const id = decodeURIComponent((delRoPost || delRoDel)[1]);
      const prevLen = state.roTokens.length;
      state.roTokens = state.roTokens.filter((tk) => tk.id !== id);
      return jsonResponse({ ok: true, deleted: state.roTokens.length < prevLen, tokens: [...state.roTokens] });
    }

    if (path === "/api/v1/system/cf-usage" && method === "GET") {
      const cfg = state.cfUsage;
      const dateUtc = new Date(t * 1000).toISOString().slice(0, 10);
      if (!cfg.enabled) {
        return jsonResponse({ ok: true, enabled: false, configured: Boolean(cfg.accountId && cfg.has_token), config: { ...cfg }, usage: null });
      }
      return jsonResponse({
        ok: true,
        enabled: true,
        configured: true,
        config: { ...cfg },
        usage: {
          date_utc: dateUtc,
          fetched_at: t,
          cached: false,
          d1_rows_read: 64280,
          d1_rows_read_limit: 5000000,
          d1_reads_pct: 1.29,
          d1_rows_written: 18420,
          d1_rows_written_limit: 100000,
          d1_writes_pct: 18.42,
          d1_read_queries: 14120,
          d1_write_queries: 9180,
          worker_requests: 11240,
          worker_requests_limit: 100000,
          worker_requests_pct: 11.24,
          worker_errors: 0,
        },
      });
    }

    if (path === "/api/v1/system/cf-usage" && method === "PUT") {
      const body = parseBody(init);
      if (typeof body.enabled === "boolean") state.cfUsage.enabled = body.enabled;
      if (typeof body.accountId === "string") state.cfUsage.accountId = body.accountId.trim();
      if (typeof body.databaseId === "string") state.cfUsage.databaseId = body.databaseId.trim();
      if (typeof body.scriptName === "string") state.cfUsage.scriptName = body.scriptName.trim();
      if (body.clearToken === true) {
        state.cfUsage.has_token = false;
        state.cfUsage.token_hint = "";
      } else if (typeof body.apiToken === "string" && body.apiToken.trim()) {
        state.cfUsage.has_token = true;
        state.cfUsage.token_hint = `...${body.apiToken.trim().slice(-4)}`;
      }
      return jsonResponse({ ok: true, config: { ...state.cfUsage } });
    }

    if (path === "/api/v1/cron/run" && method === "POST") {
      state.cronHealth.last_hourly_rollup = Math.floor(t / 3600) * 3600;
      state.cronHealth.last_hourly_updated_at = t;
      state.cronHealth.last_daily_updated_at = t;
      state.events.unshift({
        id: state.nextEventId++,
        ts: t,
        server_id: "system",
        server_name: "QuietPulse Cron",
        category: "system",
        severity: "info",
        title: "手动巡检与小时归档完成（演示）",
        title_en: "Manual health check & hourly rollup completed (Demo)",
        detail: `已巡检 ${state.servers.length} 台演示节点，状态与小时聚合游标均已刷新。`,
        detail_en: `Checked ${state.servers.length} demo nodes; statuses and hourly rollup cursor refreshed.`,
        notified: 0,
        notify_channel: "",
      });
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: `Demo route not found: ${method} ${path}` }, 404);
  }

  // Patch window.fetch before app.js executes
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function demoFetch(input, init) {
    if (init && init.signal && init.signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl, window.location.origin);
    if (parsed.pathname.startsWith("/api/v1/")) {
      const method = (init && init.method ? init.method : typeof input === "object" && "method" in input ? input.method : "GET").toUpperCase();
      return handleDemoApi(parsed, method, init);
    }
    return nativeFetch(input, init);
  };

  // Mount non-intrusive Demo ribbon and Lock Screen hint once DOM is ready
  function mountDemoChrome() {
    const isEmbedded = (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();

    let ribbonEl = document.querySelector(".qp-demo-ribbon");
    let badgeTextNode = null;
    let descEl = null;
    let resetBtn = null;
    let backLink = null;
    let resetFlashTimer = 0;

    if (!ribbonEl) {
      const ribbon = document.createElement("aside");
      ribbon.className = "qp-demo-ribbon";
      if (isEmbedded) {
        ribbon.hidden = true;
      }
      ribbonEl = ribbon;

      const inner = document.createElement("div");
      inner.className = "qp-demo-ribbon-inner";

      const left = document.createElement("div");
      left.className = "qp-demo-ribbon-left";

      const badge = document.createElement("span");
      badge.className = "qp-demo-badge";
      const dot = document.createElement("span");
      dot.className = "qp-demo-dot";
      dot.setAttribute("aria-hidden", "true");
      badge.appendChild(dot);
      badgeTextNode = document.createTextNode("");
      badge.appendChild(badgeTextNode);

      descEl = document.createElement("span");
      descEl.className = "qp-demo-desc";

      left.appendChild(badge);
      left.appendChild(descEl);

      const actions = document.createElement("div");
      actions.className = "qp-demo-ribbon-actions";

      resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "qp-demo-action";
      resetBtn.addEventListener("click", () => {
        state = createInitialState();
        const authView = document.getElementById("auth-view");
        if (authView && !authView.hidden) {
          const authSubmit = document.getElementById("auth-submit");
          if (authSubmit) authSubmit.click();
        } else {
          const refreshBtn = document.getElementById("btn-refresh");
          if (refreshBtn) refreshBtn.click();
        }
        const enNow = isEnUiActive();
        resetBtn.textContent = enNow ? "✓ Reset" : "✓ 已重置";
        if (resetFlashTimer) window.clearTimeout(resetFlashTimer);
        resetFlashTimer = window.setTimeout(() => {
          resetFlashTimer = 0;
          resetBtn.textContent = isEnUiActive() ? "Reset Demo" : "重置数据";
        }, 1400);
      });

      backLink = document.createElement("a");
      backLink.className = "qp-demo-action qp-demo-action-primary";
      if (isEmbedded) {
        backLink.target = "_blank";
        backLink.rel = "noopener";
      } else {
        backLink.href = "../";
      }

      actions.appendChild(resetBtn);
      actions.appendChild(backLink);

      inner.appendChild(left);
      inner.appendChild(actions);
      ribbon.appendChild(inner);

      document.body.insertBefore(ribbon, document.body.firstChild);
    }

    let authNoteStrong = null;
    let authNoteText = null;
    const authCard = document.querySelector(".qp-auth-card");
    const authPwdInput = document.getElementById("auth-password");
    const authSubmitBtn = document.getElementById("auth-submit");
    const authPasskeyBtn = document.getElementById("btn-passkey-login");
    if (authPwdInput) {
      authPwdInput.removeAttribute("required");
      const fieldWrap = authPwdInput.closest(".qp-field");
      if (fieldWrap) fieldWrap.setAttribute("hidden", "");
    }
    const pkPwdInput = document.getElementById("passkey-password-input");
    if (pkPwdInput) {
      const pkPwdWrap = pkPwdInput.closest(".qp-passkey-field");
      if (pkPwdWrap) pkPwdWrap.setAttribute("hidden", "");
    }
    const roPwdWrap = document.getElementById("ro-token-pwd-wrap");
    if (roPwdWrap) roPwdWrap.setAttribute("hidden", "");
    if (authPasskeyBtn) authPasskeyBtn.setAttribute("hidden", "");
    if (authCard && !authCard.querySelector(".qp-demo-auth-note")) {
      const note = document.createElement("div");
      note.className = "qp-demo-auth-note";
      authNoteStrong = document.createElement("strong");
      authNoteText = document.createTextNode("");
      note.appendChild(authNoteStrong);
      note.appendChild(authNoteText);
      const authForm = authCard.querySelector(".qp-auth-form");
      if (authForm) {
        authCard.insertBefore(note, authForm);
      } else {
        authCard.appendChild(note);
      }
    }

    let notifyDemoHint = document.getElementById("demo-notify-sim-note");
    const notifyAsideCard = document.querySelector(".qp-notify-aside-card");
    if (notifyAsideCard && !notifyDemoHint) {
      notifyDemoHint = document.createElement("p");
      notifyDemoHint.id = "demo-notify-sim-note";
      notifyDemoHint.className = "qp-demo-aside-note";
      notifyAsideCard.appendChild(notifyDemoHint);
    }

    function syncDemoChromeLang() {
      const en = isEnUiActive();
      if (ribbonEl) {
        ribbonEl.setAttribute(
          "aria-label",
          en ? "Interactive static demo notice" : "交互式静态演示说明"
        );
      }
      if (badgeTextNode) {
        badgeTextNode.nodeValue = en
          ? `Simulation Mode · v${WORKER_VERSION}`
          : `纯前端模拟演示 · v${WORKER_VERSION}`;
      }
      if (descEl) {
        descEl.textContent = en
          ? "6 mock nodes in browser memory — edits & test alerts never leave your browser"
          : "浏览器内存模拟 6 节点 90 天数据 — 保存、编辑与测试推送均不发往服务器";
      }
      if (resetBtn && !resetFlashTimer) {
        resetBtn.textContent = en ? "Reset Demo" : "重置数据";
      }
      if (backLink) {
        if (isEmbedded) {
          try {
            const fullUrl = new URL(window.location.href);
            if (en) fullUrl.searchParams.set("lang", "en");
            else fullUrl.searchParams.delete("lang");
            backLink.href = fullUrl.toString();
          } catch {
            backLink.href = window.location.href;
          }
          backLink.textContent = en ? "Open Fullscreen ↗" : "全屏打开 Demo ↗";
        } else {
          backLink.textContent = en ? "← Back to Docs" : "← 返回文档";
        }
      }
      if (authSubmitBtn) {
        authSubmitBtn.textContent = en ? "Enter Simulated Dashboard" : "进入模拟看板";
      }
      if (authNoteStrong && authNoteText) {
        authNoteStrong.textContent = en ? "Pure Frontend Simulation: " : "纯前端模拟模式：";
        authNoteText.nodeValue = en
          ? "No backend server is connected and no password is needed. All changes stay in browser memory only."
          : "不连接任何真实服务器，也无需输入真实口令。所有编辑、保存与测试操作仅修改浏览器内存。";
      }
      if (notifyDemoHint) {
        notifyDemoHint.textContent = en
          ? "Simulation mode: saves & test pushes only update browser memory — nothing is sent externally."
          : "模拟模式：保存与测试推送仅更新浏览器内存，不会外发真实网络请求。";
      }
    }

    syncDemoChromeLang();

    if (typeof MutationObserver === "function") {
      const langObserver = new MutationObserver(() => {
        langObserverSynced = true;
        syncDemoChromeLang();
      });
      langObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["lang"],
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountDemoChrome, { once: true });
  } else {
    mountDemoChrome();
  }
})();
