// ============================================================================
// QuietPulse Official iOS / macOS Scriptable Widget (Zero Dependencies)
// https://github.com/yfladgit/QuietPulse
//
// Usage:
//   1. Install "Scriptable" from the iOS App Store.
//   2. Create a new script and paste this file (or copy pre-filled from
//      QuietPulse Settings -> System -> Read-Only API Tokens).
//   3. Fill in BASE_URL and READONLY_TOKEN (`qpro_...`).
//   4. Add a Small or Medium Scriptable widget to your Home Screen.
//      Optionally pass a node ID as the Widget Parameter to pin that node.
// ============================================================================

const CONFIG = {
  // Replace with your QuietPulse dashboard origin (no trailing slash)
  BASE_URL: "https://pulse.example.com",
  // Replace with a revocable Read-Only API Token (`qpro_...`) created in Settings -> System
  READONLY_TOKEN: "qpro_replace_with_your_readonly_token",
  // Optional: pin a specific node ID (can also be set via iOS Widget Parameter)
  PINNED_SERVER_ID: "",
  // Optional: Cloudflare Access Service Token headers if the dashboard domain is behind CF Access
  CF_ACCESS_CLIENT_ID: "",
  CF_ACCESS_CLIENT_SECRET: "",
  // Language: "zh" or "en"
  LANG: "zh",
};

const IS_EN = CONFIG.LANG === "en";
const PINNED_ID = (args.widgetParameter || CONFIG.PINNED_SERVER_ID || "").trim();

const C = {
  bg: Color.dynamic(new Color("#ffffff"), new Color("#0f172a")),
  card: Color.dynamic(new Color("#f1f5f9"), new Color("#1e293b")),
  fg: Color.dynamic(new Color("#0f172a"), new Color("#f8fafc")),
  muted: Color.dynamic(new Color("#64748b"), new Color("#94a3b8")),
  ok: new Color("#10b981"),
  warn: new Color("#f59e0b"),
  crit: new Color("#f43f5e"),
  cyan: new Color("#06b6d4"),
  barBg: Color.dynamic(new Color("#e2e8f0"), new Color("#334155")),
};

function fmtGB(bytes, base) {
  const unit = base === 1000 ? 1e9 : 1073741824;
  const val = Math.max(0, Number(bytes || 0)) / unit;
  return val >= 100 ? val.toFixed(0) : val.toFixed(1);
}

function clampPct(v) {
  return Math.max(0, Math.min(100, Number(v || 0)));
}

function statusColor(s) {
  if (s.status === "offline") return C.crit;
  if (s.status === "pending") return C.muted;
  if ((s.resource_alert_mask || 0) !== 0 || (s.traffic_pct || 0) >= 85) return C.warn;
  return C.ok;
}

function drawProgressBar(pct, width, height) {
  const ctx = new DrawContext();
  ctx.size = new Size(width, height);
  ctx.opaque = false;
  ctx.respectScreenScale = true;

  const r = height / 2;
  const bgPath = new Path();
  bgPath.addRoundedRect(new Rect(0, 0, width, height), r, r);
  ctx.setFillColor(C.barBg);
  ctx.addPath(bgPath);
  ctx.fillPath();

  const fillW = Math.max(pct > 0 ? height : 0, Math.round((clampPct(pct) / 100) * width));
  if (fillW > 0) {
    const fgPath = new Path();
    fgPath.addRoundedRect(new Rect(0, 0, fillW, height), r, r);
    ctx.setFillColor(pct >= 90 ? C.crit : pct >= 75 ? C.warn : C.cyan);
    ctx.addPath(fgPath);
    ctx.fillPath();
  }
  return ctx.getImage();
}

async function fetchOverview() {
  const base = (CONFIG.BASE_URL || "").replace(/\/+$/, "");
  if (!base || !CONFIG.READONLY_TOKEN || CONFIG.READONLY_TOKEN.includes("replace_with")) {
    return { ok: false, error: IS_EN ? "Configure BASE_URL & qpro_ token" : "请先配置面板域名与 qpro_ 只读令牌" };
  }
  const req = new Request(`${base}/api/v1/overview`);
  req.timeoutInterval = 10;
  const headers = {
    Authorization: `Bearer ${CONFIG.READONLY_TOKEN.trim()}`,
    Accept: "application/json",
  };
  if (CONFIG.CF_ACCESS_CLIENT_ID && CONFIG.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = CONFIG.CF_ACCESS_CLIENT_ID.trim();
    headers["CF-Access-Client-Secret"] = CONFIG.CF_ACCESS_CLIENT_SECRET.trim();
  }
  req.headers = headers;

  try {
    const data = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 0;
    if (status === 401 || status === 403) {
      return { ok: false, error: IS_EN ? `Auth error (HTTP ${status})` : `只读令牌无效或已吊销 (HTTP ${status})` };
    }
    if (!data || !data.ok || !Array.isArray(data.servers)) {
      return { ok: false, error: IS_EN ? `Invalid response (HTTP ${status})` : `返回数据异常 (HTTP ${status})` };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: IS_EN ? "Network unreachable" : "无法连接监控面板" };
  }
}

function buildErrorWidget(message) {
  const w = new ListWidget();
  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 14, 14);
  const title = w.addText("QuietPulse");
  title.font = Font.boldSystemFont(13);
  title.textColor = C.cyan;
  w.addSpacer(8);
  const msg = w.addText(message);
  msg.font = Font.mediumSystemFont(12);
  msg.textColor = C.warn;
  msg.lineLimit = 4;
  return w;
}

function buildWidget(data) {
  const family = config.widgetFamily || "medium";
  const servers = data.servers || [];
  const online = servers.filter((s) => s.status === "online").length;
  const offline = servers.filter((s) => s.status === "offline").length;

  let poolUsed = 0;
  let poolQuota = 0;
  for (const s of servers) {
    if (s.exclude_from_total) continue;
    const base = s.traffic_unit_base === 1000 ? 1e9 : 1073741824;
    poolUsed += Number(s.cycle_billable_bytes || 0);
    poolQuota += Math.max(1, Number(s.monthly_quota_gb || 0)) * base;
  }
  const poolPct = poolQuota > 0 ? clampPct((poolUsed / poolQuota) * 100) : 0;

  const w = new ListWidget();
  w.backgroundColor = C.bg;
  w.url = CONFIG.BASE_URL;
  w.setPadding(12, 14, 12, 14);

  // Header row
  const head = w.addStack();
  head.centerAlignContent();
  const brand = head.addText("QuietPulse");
  brand.font = Font.boldSystemFont(13);
  brand.textColor = C.fg;
  head.addSpacer();
  const statText = head.addText(`${online}/${servers.length}`);
  statText.font = Font.boldMonospacedSystemFont(12);
  statText.textColor = offline > 0 ? C.crit : C.ok;

  w.addSpacer(6);

  if (family === "small") {
    const pinned = PINNED_ID ? servers.find((s) => s.id === PINNED_ID) : null;
    if (pinned) {
      const nName = w.addText(pinned.name);
      nName.font = Font.semiboldSystemFont(12);
      nName.textColor = statusColor(pinned);
      nName.lineLimit = 1;
      w.addSpacer(4);
      const memPct = pinned.mem_total_bytes > 0 ? (pinned.mem_used_bytes / pinned.mem_total_bytes) * 100 : 0;
      const metrics = w.addText(`CPU ${Number(pinned.cpu_pct || 0).toFixed(0)}% · RAM ${memPct.toFixed(0)}%`);
      metrics.font = Font.mediumMonospacedSystemFont(11);
      metrics.textColor = C.muted;
      w.addSpacer(6);
      const tLbl = w.addText(
        `${IS_EN ? "Traffic" : "流量"} ${Number(pinned.traffic_pct || 0).toFixed(0)}%`
      );
      tLbl.font = Font.systemFont(10);
      tLbl.textColor = C.muted;
      w.addSpacer(3);
      const img = w.addImage(drawProgressBar(pinned.traffic_pct || 0, 125, 6));
      img.imageSize = new Size(125, 6);
    } else {
      const sub = w.addText(
        offline > 0
          ? IS_EN ? `${offline} node(s) offline` : `${offline} 台离线告警`
          : IS_EN ? "All nodes healthy" : "全部节点运行正常"
      );
      sub.font = Font.mediumSystemFont(11);
      sub.textColor = offline > 0 ? C.crit : C.ok;
      w.addSpacer(8);
      const poolLbl = w.addText(
        `${IS_EN ? "Traffic Pool" : "总流量池"} ${poolPct.toFixed(1)}%`
      );
      poolLbl.font = Font.systemFont(10);
      poolLbl.textColor = C.muted;
      w.addSpacer(4);
      const barImg = w.addImage(drawProgressBar(poolPct, 125, 6));
      barImg.imageSize = new Size(125, 6);
    }
    w.addSpacer();
    const updated = new Date();
    const ts = w.addText(
      `${String(updated.getHours()).padStart(2, "0")}:${String(updated.getMinutes()).padStart(2, "0")}`
    );
    ts.font = Font.systemFont(9);
    ts.textColor = C.muted;
    return w;
  }

  // Medium / Large layout: Pool summary bar + top 3 nodes (pinned node prioritized)
  const poolRow = w.addStack();
  poolRow.centerAlignContent();
  const poolLabel = poolRow.addText(
    `${IS_EN ? "Pool" : "流量池"} ${fmtGB(poolUsed, 1024)}/${fmtGB(poolQuota, 1024)} GiB (${poolPct.toFixed(0)}%)`
  );
  poolLabel.font = Font.mediumSystemFont(10);
  poolLabel.textColor = C.muted;
  poolRow.addSpacer();
  const barImg = poolRow.addImage(drawProgressBar(poolPct, 84, 5));
  barImg.imageSize = new Size(84, 5);

  w.addSpacer(8);

  const ordered = [...servers].sort((a, b) => {
    if (PINNED_ID && a.id === PINNED_ID) return -1;
    if (PINNED_ID && b.id === PINNED_ID) return 1;
    if (a.status === "offline" && b.status !== "offline") return -1;
    if (b.status === "offline" && a.status !== "offline") return 1;
    return (a.sort_order || 0) - (b.sort_order || 0);
  });

  const maxRows = family === "large" ? 7 : 3;
  for (const s of ordered.slice(0, maxRows)) {
    const row = w.addStack();
    row.centerAlignContent();
    row.setPadding(3, 6, 3, 6);
    row.backgroundColor = C.card;
    row.cornerRadius = 6;

    const dot = row.addText("●");
    dot.font = Font.systemFont(9);
    dot.textColor = statusColor(s);
    row.addSpacer(5);

    const name = row.addText(s.name);
    name.font = Font.semiboldSystemFont(11);
    name.textColor = C.fg;
    name.lineLimit = 1;
    row.addSpacer();

    const memPct = s.mem_total_bytes > 0 ? Math.round((s.mem_used_bytes / s.mem_total_bytes) * 100) : 0;
    const rightTxt =
      s.status === "offline"
        ? IS_EN ? "OFFLINE" : "离线"
        : `C ${Math.round(s.cpu_pct || 0)}% · M ${memPct}% · ${Math.round(s.traffic_pct || 0)}%`;
    const stat = row.addText(rightTxt);
    stat.font = Font.mediumMonospacedSystemFont(10);
    stat.textColor = s.status === "offline" ? C.crit : C.muted;

    w.addSpacer(4);
  }

  return w;
}

const result = await fetchOverview();
const widget = result.ok ? buildWidget(result.data) : buildErrorWidget(result.error);

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentMedium();
}
Script.complete();
