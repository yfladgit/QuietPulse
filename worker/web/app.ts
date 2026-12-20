import {
  buildCardSparklineSvg,
  buildRadialGaugeSvg,
  renderInteractiveCpuChart,
  renderInteractiveTrafficChart,
} from "./charts";
import {
  billingModeLabel,
  buildUpgradeCommand,
  bytesPerTrafficGB,
  compareSemver,
  copyTextWithFeedback,
  describeResourceAlertMask,
  esc,
  extendDateMonths,
  fmtAgo,
  fmtBytesCompact,
  fmtGB,
  fmtRate,
  fmtTimeCN,
  fmtTzOffset,
  fmtUptime,
  fmtVirtLabel,
  gaugeStrokeColor,
  hasNicDrift,
  needsAttention,
  regionEmblemClass,
  shortOsName,
  trafficUnitLabel,
} from "./format";
import { announceReorder, initCardReorderDelegation } from "./reorder";
import type {
  ClientServer,
  CronHealthInfo,
  EnrollTokenItem,
  EventRecord,
  HistoryPoint,
  NotifyBindings,
  OverviewResponse,
  SettingsResponse,
} from "./types";

// Application State
let serversCache: ClientServer[] = [];
let serverTimeSec = Math.floor(Date.now() / 1000);
let workerVersion = "1.3.0";
let customReportOrigin = "";
let lastOverviewFetchedAtMs = 0;
let activeTab: "overview" | "events" | "manage" = "overview";
let activeManageSubtab: "nodes" | "notify" | "system" = "nodes";
let activeFilter: "all" | "overseas" | "domestic" | "attention" = "all";
let searchQuery = "";
let manageSearchQuery = "";
let viewMode: "cards" | "table" = "cards";
let isDraggingCard = false;
let activeEventCat = "all";
let scriptServerId = "";
const freshPlainTokens = new Map<string, string>(); // In-memory only right after create/rotate
let freshEnrollToken: {
  id: string;
  key: string;
  hint: string;
  presetName: string;
  expiresAt: number;
} | null = null;
let pendingEnrollTokens: EnrollTokenItem[] = [];
let cachedBindings: NotifyBindings | null = null;
let notifyFormDirty = false;
let notifySettingsLoaded = false;
let savedTgApiBase = "";
let settingsLoadPromise: Promise<void> | null = null;
let enrollLoadPromise: Promise<void> | null = null;

let detailServerId = "";
let detailRange: "24h" | "7d" | "30d" | "90d" = "24h";
let historyReqSeq = 0;
let historyAbortCtrl: AbortController | null = null;
let countdownSec = 30;
let autoRefreshPaused = false;
let isRefreshingOverview = false;

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function getScriptOrigin(): string {
  return (customReportOrigin || window.location.origin).replace(/\/+$/, "");
}

// ---------------- Top-Layer Dialog Helpers (Modern Web Guidance) ----------------

let supportsDisplayTransition: boolean | undefined;
function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

async function closeDialogSmooth(dlg: HTMLDialogElement): Promise<void> {
  const nativeExit = window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay();
  if (!nativeExit) {
    dlg.setAttribute("data-closing", "");
    const anims = dlg.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 260)),
      ]);
    }
    dlg.removeAttribute("data-closing");
  }
  if (dlg.open) dlg.close();
}

function setupDialogEnhancements(dlg: HTMLDialogElement): void {
  if (!("closedBy" in HTMLDialogElement.prototype) && dlg.getAttribute("closedby") === "any") {
    const isOutside = (ev: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dlg.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        void closeDialogSmooth(dlg);
      }
      pressedOutside = false;
    });
  }
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
  });
}

// ---------------- Focus Preservation Across Periodic DOM Refreshes ----------------

function cssEscapeAttr(val: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(val);
  }
  return val.replace(/["\\]/g, "\\$&");
}

function captureServersFocusSelector(): string | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active) return null;
  const cardsEl = $("cards-grid");
  const tbodyEl = $("servers-tbody");
  const inCards = cardsEl.contains(active);
  const inTable = tbodyEl.contains(active);
  if (!inCards && !inTable) return null;

  const prefix = inCards ? "#cards-grid " : "#servers-tbody ";
  if (active.dataset.dragId) return `${prefix}[data-drag-id="${cssEscapeAttr(active.dataset.dragId)}"]`;
  if (active.dataset.editId) return `${prefix}[data-edit-id="${cssEscapeAttr(active.dataset.editId)}"]`;
  if (active.dataset.scriptId) return `${prefix}[data-script-id="${cssEscapeAttr(active.dataset.scriptId)}"]`;
  if (active.dataset.trendId) return `${prefix}[data-trend-id="${cssEscapeAttr(active.dataset.trendId)}"]`;
  if (active.dataset.serverId) return `${prefix}article[data-server-id="${cssEscapeAttr(active.dataset.serverId)}"]`;
  if (active.dataset.detailId) return `${prefix}[data-detail-id="${cssEscapeAttr(active.dataset.detailId)}"]`;
  return null;
}

function restoreFocusSelector(selector: string | null): void {
  if (!selector) return;
  const target = document.querySelector<HTMLElement>(selector);
  if (target && target.offsetParent !== null) {
    target.focus({ preventScroll: true });
  }
}

// ---------------- Theme Management ----------------

function applyThemeChoice(mode: "system" | "light" | "dark"): void {
  const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
  if (meta) {
    meta.content = mode === "system" ? "light dark" : mode;
  }
  try {
    if (mode === "system") localStorage.removeItem("qp-color-scheme");
    else localStorage.setItem("qp-color-scheme", mode);
  } catch {
    // ignore storage errors
  }

  document.querySelectorAll<HTMLButtonElement>(".qp-theme-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeMode === mode);
  });
}

function initThemeControls(): void {
  let initial: "system" | "light" | "dark" = "system";
  try {
    const saved = localStorage.getItem("qp-color-scheme");
    if (saved === "light" || saved === "dark") initial = saved;
  } catch {
    // ignore storage errors
  }
  applyThemeChoice(initial);

  document.querySelectorAll<HTMLButtonElement>(".qp-theme-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = (btn.dataset.themeMode || "system") as "system" | "light" | "dark";
      applyThemeChoice(m);
    });
  });

  window.addEventListener("storage", (e) => {
    if (e.key === "qp-color-scheme") {
      const v = e.newValue;
      applyThemeChoice(v === "light" || v === "dark" ? v : "system");
    }
  });
}

// ---------------- Rendering Overview Dashboard ----------------

function renderHeroKpis(data: OverviewResponse): void {
  const srvs = data.servers;
  const total = srvs.length;
  const online = srvs.filter((s) => s.status === "online").length;
  const offline = srvs.filter((s) => s.status === "offline").length;
  const overseasTotal = srvs.filter((s) => !s.is_domestic).length;
  const overseasOnline = srvs.filter((s) => !s.is_domestic && s.status === "online").length;
  const cnTotal = srvs.filter((s) => s.is_domestic).length;
  const cnOnline = srvs.filter((s) => s.is_domestic && s.status === "online").length;

  const totalRxRate = srvs.reduce((a, s) => a + (s.status === "online" ? s.rx_rate_bps : 0), 0);
  const totalTxRate = srvs.reduce((a, s) => a + (s.status === "online" ? s.tx_rate_bps : 0), 0);

  const poolServers = srvs.filter((s) => !s.exclude_from_total);
  const excludedCount = srvs.length - poolServers.length;
  const totalBillableGB = poolServers.reduce(
    (a, s) => a + s.cycle_billable_bytes / bytesPerTrafficGB(s.traffic_unit_base),
    0
  );
  const totalQuotaGB = poolServers.reduce((a, s) => a + s.monthly_quota_gb, 0);
  const poolPct = totalQuotaGB > 0 ? Math.min(100, (totalBillableGB / totalQuotaGB) * 100) : 0;
  const totalBillableText =
    totalBillableGB >= 100 ? totalBillableGB.toFixed(1) : totalBillableGB.toFixed(2);

  const topTrafficNode = [...(poolServers.length > 0 ? poolServers : srvs)].sort(
    (a, b) => b.traffic_pct - a.traffic_pct
  )[0];
  const d1 = data.d1_budget_estimate;
  const onlineRatio = total > 0 ? (online / total) * 100 : 100;

  const notify = data.notify_summary;
  const activeChannelParts: string[] = [];
  if (notify.provider && notify.provider !== "none") activeChannelParts.push(notify.provider);
  if (notify.wecom_enabled) activeChannelParts.push("企微");
  if (notify.telegram_enabled) activeChannelParts.push("TG");
  const activeChannelSummary = activeChannelParts.length > 0 ? activeChannelParts.join("+") : "未启用";

  const notifyIssue =
    notify.enabled && notify.config_ready === false && notify.config_issue
      ? notify.config_issue
      : notify.enabled && !notify.email_to && notify.provider !== "console" && notify.provider !== "none"
        ? "未配置收件邮箱"
        : "";
  const notifyFootHtml = notifyIssue
    ? `<button type="button" class="qp-kpi-warn-btn" data-jump-notify="1" title="点击前往配置告警通道">⚠ ${esc(notifyIssue)}</button>`
    : `<span class="qp-mono">${esc(notify.enabled ? activeChannelSummary : "告警已停用")}</span>`;

  $("kpi-strip").innerHTML = `
    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">集群在线态势</span>
        <span class="qp-kpi-icon" style="background: rgba(16,185,129,0.14); color: var(--c-emerald);">●</span>
      </div>
      <div class="qp-kpi-val">${online} <span style="font-size: 0.95rem; color: var(--fg-muted); font-weight: 500;">/ ${total} 在线</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${onlineRatio}%; background: var(--c-emerald);"></div>
        ${offline > 0 ? `<div class="qp-mini-fill" style="inline-size: ${(offline / Math.max(1, total)) * 100}%; background: var(--c-rose);"></div>` : ""}
      </div>
      <div class="qp-kpi-foot">
        <span>海外 ${overseasOnline}/${overseasTotal} · 国内 ${cnOnline}/${cnTotal}</span>
        <span class="qp-mono" style="color: ${offline > 0 ? "var(--c-rose)" : "var(--c-emerald)"}">${offline > 0 ? `${offline} 台失联` : "全员健康"}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">集群实时总吞吐</span>
        <span class="qp-kpi-icon" style="background: rgba(6,182,212,0.14); color: var(--c-cyan);">⇄</span>
      </div>
      <div class="qp-kpi-val" style="font-size: 1.22rem;">
        <span class="qp-rate-rx">↓ ${fmtRate(totalRxRate)}</span>
      </div>
      <div class="qp-kpi-foot">
        <span class="qp-mono qp-rate-tx">↑ ${fmtRate(totalTxRate)} 出站</span>
        <span>60s 采样均速</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">当月计费流量池${excludedCount > 0 ? ` (已排除 ${excludedCount} 台)` : ""}</span>
        <span class="qp-kpi-icon" style="background: rgba(139,92,246,0.14); color: var(--c-violet);">◈</span>
      </div>
      <div class="qp-kpi-val">${totalBillableText} <span style="font-size: 0.9rem; color: var(--fg-muted); font-weight: 500;">/ ${totalQuotaGB} GB</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${poolPct.toFixed(1)}%; background: linear-gradient(90deg, var(--c-cyan), var(--c-indigo));"></div>
      </div>
      <div class="qp-kpi-foot">
        <span>最高占比: ${topTrafficNode ? esc(topTrafficNode.name) : "—"}</span>
        <span class="qp-mono">${topTrafficNode ? `${topTrafficNode.traffic_pct}%` : "0%"}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">CF D1 免费配额预估</span>
        <span class="qp-kpi-icon" style="background: rgba(99,102,241,0.14); color: var(--c-indigo);">⚡</span>
      </div>
      <div class="qp-kpi-val">${d1.writes_pct}% <span style="font-size: 0.9rem; color: var(--fg-muted); font-weight: 500;">日写入占比</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${Math.min(100, d1.writes_pct)}%; background: ${d1.writes_pct >= 85 ? "var(--c-amber)" : "var(--c-indigo)"};"></div>
      </div>
      <div class="qp-kpi-foot">
        <span>日扫描读: ${d1.reads_pct}% (5M上限)</span>
        ${notifyFootHtml}
      </div>
    </div>
  `;
}

function matchesSearchQuery(s: ClientServer, q: string): boolean {
  const trimmed = q.trim().toLowerCase();
  if (!trimmed) return true;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  const haystack = [
    s.name,
    s.id,
    s.region_code,
    s.region_label,
    s.notes,
    s.price_label,
    s.os_info,
    s.is_domestic ? "国内 中国" : "海外 境外",
  ]
    .join(" ")
    .toLowerCase();
  return terms.every((t) => haystack.includes(t));
}

function renderServersView(): void {
  const savedFocus = captureServersFocusSelector();

  const all = serversCache;
  const overseas = all.filter((s) => !s.is_domestic);
  const domestic = all.filter((s) => s.is_domestic);
  const attention = all.filter(needsAttention);

  $("nav-badge-nodes").textContent = String(all.length);
  $("cnt-all").textContent = String(all.length);
  $("cnt-overseas").textContent = String(overseas.length);
  $("cnt-domestic").textContent = String(domestic.length);
  $("cnt-attention").textContent = String(attention.length);

  const alertBadge = $("nav-badge-alerts");
  if (attention.length > 0) {
    alertBadge.hidden = false;
    alertBadge.textContent = String(attention.length);
    alertBadge.style.color = "var(--c-amber)";
  } else {
    alertBadge.hidden = true;
  }

  let list = all;
  if (activeFilter === "overseas") list = overseas;
  else if (activeFilter === "domestic") list = domestic;
  else if (activeFilter === "attention") list = attention;

  if (searchQuery.trim()) {
    list = list.filter((s) => matchesSearchQuery(s, searchQuery));
  }

  const emptyEl = $("empty-state");
  const searchEmptyEl = $("search-empty-state");
  const cardsEl = $("cards-grid");
  const tableEl = $("table-region");

  if (all.length === 0) {
    emptyEl.hidden = false;
    searchEmptyEl.hidden = true;
    cardsEl.hidden = true;
    tableEl.hidden = true;
    return;
  }
  emptyEl.hidden = true;

  if (list.length === 0) {
    const qText = searchQuery.trim();
    $("search-empty-title").textContent = qText
      ? `未找到匹配 "${qText}" 的服务器`
      : "当前筛选条件下暂无服务器";
    searchEmptyEl.hidden = false;
    cardsEl.hidden = true;
    tableEl.hidden = true;
    return;
  }

  searchEmptyEl.hidden = true;
  cardsEl.hidden = viewMode !== "cards";
  tableEl.hidden = viewMode !== "table";

  cardsEl.innerHTML = list
    .map((s) => {
      const isOff = s.status === "offline";
      const isPending = s.status === "pending";
      const warnState = !isOff && !isPending && needsAttention(s);
      const cardState = isOff ? "offline" : isPending ? "pending" : warnState ? "warn" : "ok";

      const memPct =
        s.mem_total_bytes > 0
          ? Math.min(100, Math.round((s.mem_used_bytes / s.mem_total_bytes) * 1000) / 10)
          : 0;
      const diskPct =
        s.disk_total_bytes > 0
          ? Math.min(100, Math.round((s.disk_used_bytes / s.disk_total_bytes) * 1000) / 10)
          : 0;

      const statusClass = isOff
        ? "qp-status-offline"
        : isPending
          ? "qp-status-pending"
          : "qp-status-online";
      const statusLabel = isOff
        ? `✕ 离线 · ${fmtAgo(s.last_seen_at, serverTimeSec)}`
        : isPending
          ? "○ 待首次上报"
          : `● ${fmtAgo(s.last_seen_at, serverTimeSec)}`;

      const quotaFillClass = s.traffic_pct >= 92 ? "crit" : s.traffic_pct >= 80 ? "warn" : "";

      let expiryText = s.price_label ? `长期有效 · ${esc(s.price_label)}` : "长期有效";
      let expiryWarn = false;
      if (s.days_until_expiry !== null) {
        expiryWarn = s.days_until_expiry <= 7;
        const dTxt =
          s.days_until_expiry < 0
            ? `已过期 ${Math.abs(s.days_until_expiry)} 天`
            : s.days_until_expiry === 0
              ? "今日到期"
              : `${s.days_until_expiry} 天后到期`;
        expiryText = `${expiryWarn ? "⚠ " : "⏳ "}${dTxt}${s.price_label ? ` · ${esc(s.price_label)}` : ""}`;
      }

      const subInfo = isPending
        ? esc(s.notes || "复制部署脚本到服务器即可激活心跳")
        : `${esc(shortOsName(s.os_info))}${s.arch ? ` · ${esc(s.arch)}` : ""} · 运行 ${fmtUptime(s.uptime_sec)}`;

      const latestCpuPeak =
        s.sparkline.length > 0
          ? Math.max(...s.sparkline.map((p) => p.c)).toFixed(1)
          : s.cpu_pct.toFixed(1);
      const unitLabel = trafficUnitLabel(s.traffic_unit_base);
      const resAlerts = describeResourceAlertMask(s.resource_alert_mask);
      const resAlertStripHtml =
        resAlerts.length > 0
          ? `<div class="qp-res-alert-strip">${resAlerts.map((a) => `<span class="qp-res-alert-chip">⚠ ${esc(a)}</span>`).join("")}</div>`
          : "";

      return `
        <article class="qp-node-card" data-state="${cardState}" data-server-id="${esc(s.id)}" data-detail-id="${esc(s.id)}">
          <div class="qp-node-top">
            <div class="qp-region-emblem ${regionEmblemClass(s.region_code)}">
              <span>${esc(s.region_code || "VPS")}</span>
            </div>
            <h2 class="qp-node-name" title="${esc(s.name)}">${esc(s.name)}</h2>
            <div class="qp-node-top-right">
              <span class="qp-status-pill ${statusClass}">${statusLabel}</span>
              <button type="button" class="qp-drag-handle" data-drag-id="${esc(s.id)}" aria-label="拖动或按方向键调整 ${esc(s.name)} 排序" title="拖动调整排序（选中后可用 ←/→ 方向键移动）">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>
              </button>
            </div>
            <div class="qp-node-sub-row">
              ${s.region_label ? `<span class="qp-node-loc" title="${esc(s.region_label)}">${esc(s.region_label)}</span>` : ""}
              <span class="qp-node-sub" title="${subInfo}">${subInfo}</span>
            </div>
          </div>

          <div class="qp-gauges-tray">
            <div class="qp-rings-row">
              <div class="qp-ring-item">
                ${buildRadialGaugeSvg(isOff ? 0 : s.cpu_pct, gaugeStrokeColor(s.cpu_pct))}
                <div class="qp-ring-meta">
                  <span class="qp-ring-title">CPU</span>
                  <span class="qp-ring-val">${isOff || isPending ? "—" : `${s.cpu_pct.toFixed(1)}%`}</span>
                  <span class="qp-ring-sub">L1 ${isOff || isPending ? "—" : s.load_1.toFixed(2)}</span>
                </div>
              </div>

              <div class="qp-ring-item">
                ${buildRadialGaugeSvg(isOff ? 0 : memPct, gaugeStrokeColor(memPct))}
                <div class="qp-ring-meta">
                  <span class="qp-ring-title">内存</span>
                  <span class="qp-ring-val">${isOff || isPending ? "—" : `${memPct.toFixed(0)}%`}</span>
                  <span class="qp-ring-sub">${fmtBytesCompact(s.mem_used_bytes)}/${fmtBytesCompact(s.mem_total_bytes)}</span>
                </div>
              </div>

              <div class="qp-ring-item">
                ${buildRadialGaugeSvg(isOff ? 0 : diskPct, gaugeStrokeColor(diskPct))}
                <div class="qp-ring-meta">
                  <span class="qp-ring-title">磁盘</span>
                  <span class="qp-ring-val">${isOff || isPending ? "—" : `${diskPct.toFixed(0)}%`}</span>
                  <span class="qp-ring-sub">${fmtBytesCompact(s.disk_used_bytes)}/${fmtBytesCompact(s.disk_total_bytes)}</span>
                </div>
              </div>
            </div>

            <div class="qp-spark-wrap">
              <div class="qp-spark-head">
                <span>近期负载脉搏 (${s.sparkline.length} 点)</span>
                <span>峰值 ${latestCpuPeak}%${s.swap_total_bytes > 0 ? ` · Swap ${fmtBytesCompact(s.swap_used_bytes)}` : ""}</span>
              </div>
              ${buildCardSparklineSvg(s.id, s.sparkline, isOff)}
            </div>
          </div>

          <div class="qp-traffic-box">
            <div class="qp-rate-row">
              <span style="color: var(--fg-muted)">近 1m 速率</span>
              <span class="qp-rate-badges">
                <span class="qp-rate-rx">↓ ${isOff ? "0 B/s" : fmtRate(s.rx_rate_bps)}</span>
                <span class="qp-rate-tx">↑ ${isOff ? "0 B/s" : fmtRate(s.tx_rate_bps)}</span>
              </span>
            </div>

            <div class="qp-quota-row">
              <span style="color: var(--fg-muted)">
                ${billingModeLabel(s.billing_mode)} · ${s.billing_reset_day}日重置${s.exclude_from_total ? " · 独立池" : ""}
              </span>
              <span class="qp-mono" style="font-weight: 600; color: ${s.traffic_pct >= 80 ? "var(--c-amber)" : "var(--fg)"}">
                ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${unitLabel} (${s.traffic_pct}%)
              </span>
            </div>

            <div class="qp-quota-bar" title="已消耗 ${s.traffic_pct}%，距离下次重置还有 ${s.days_until_reset} 天">
              <div class="qp-quota-fill ${quotaFillClass}" style="inline-size: ${s.traffic_pct}%"></div>
              <div class="qp-quota-tick80" aria-hidden="true"></div>
            </div>
          </div>

          ${resAlertStripHtml}
          ${s.notes && !isPending ? `<div class="qp-node-note" title="${esc(s.notes)}">备注：${esc(s.notes)}</div>` : ""}

          <div class="qp-node-foot">
            <span class="qp-expiry-chip ${expiryWarn ? "warn" : ""}">${expiryText}</span>
            <div class="qp-card-actions">
              <button type="button" class="qp-mini-action" data-edit-id="${esc(s.id)}" aria-label="配置 ${esc(s.name)}">配置</button>
              <button type="button" class="qp-mini-action" data-script-id="${esc(s.id)}" aria-label="脚本 — ${esc(s.name)}">脚本</button>
              <button type="button" class="qp-mini-action qp-mini-trend" data-trend-id="${esc(s.id)}" aria-label="趋势 — 查看 ${esc(s.name)} 历史图表">趋势 →</button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  $("servers-tbody").innerHTML = list
    .map((s) => {
      const isOff = s.status === "offline";
      const isPending = s.status === "pending";
      const memPct =
        s.mem_total_bytes > 0 ? Math.round((s.mem_used_bytes / s.mem_total_bytes) * 100) : 0;
      const diskPct =
        s.disk_total_bytes > 0 ? Math.round((s.disk_used_bytes / s.disk_total_bytes) * 100) : 0;
      const expStr =
        s.days_until_expiry === null
          ? "长期"
          : s.days_until_expiry < 0
            ? `已过期 ${Math.abs(s.days_until_expiry)} 天`
            : s.days_until_expiry === 0
              ? "今日到期"
              : `${s.days_until_expiry} 天`;

      return `
        <tr class="clickable" data-detail-id="${esc(s.id)}">
          <td data-label="服务器 / 区域">
            <strong>${esc(s.name)}</strong>
            <span style="color: var(--fg-muted); font-size: 0.75rem;"> (${esc(s.region_code)}${s.region_label ? `·${esc(s.region_label)}` : ""}${s.mem_total_bytes > 0 ? ` · ${s.cpu_cores || 1}C/${fmtBytesCompact(s.mem_total_bytes)}` : ""})</span>
            ${s.notes ? `<div class="qp-muted-xs" style="margin-top: 0.12rem;">${esc(s.notes)}</div>` : ""}
          </td>
          <td data-label="状态 / 心跳" class="qp-mono">
            <span style="color: ${isOff ? "var(--c-rose)" : isPending ? "var(--fg-muted)" : "var(--c-emerald)"}">
              ${isOff ? "✕ 离线" : isPending ? "○ 待上报" : "● 在线"}
            </span>
            <span style="color: var(--fg-muted)"> · ${fmtAgo(s.last_seen_at, serverTimeSec)}</span>
          </td>
          <td data-label="CPU (Load)" class="num qp-mono">${isOff || isPending ? "—" : `${s.cpu_pct.toFixed(1)}% (${s.load_1.toFixed(2)})`}</td>
          <td data-label="内存" class="num qp-mono">${isOff || isPending ? "—" : `${memPct}%`}</td>
          <td data-label="磁盘" class="num qp-mono">${isOff || isPending ? "—" : `${diskPct}%`}</td>
          <td data-label="近1m均速" class="num qp-mono">↓${fmtRate(s.rx_rate_bps)} ↑${fmtRate(s.tx_rate_bps)}</td>
          <td data-label="月度计费流量" class="qp-mono">
            <span style="color: ${s.traffic_pct >= 80 ? "var(--c-amber)" : "var(--fg)"}">
              ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${trafficUnitLabel(s.traffic_unit_base)} (${s.traffic_pct}%)
            </span>
          </td>
          <td data-label="续费到期" class="num qp-mono" style="${s.days_until_expiry !== null && s.days_until_expiry <= 7 ? "color: var(--c-amber); font-weight: 700;" : ""}">${expStr}</td>
          <td data-label="操作" class="num">
            <button type="button" class="qp-mini-action" data-edit-id="${esc(s.id)}" aria-label="编辑 ${esc(s.name)}">编辑</button>
            <button type="button" class="qp-mini-action" data-script-id="${esc(s.id)}" aria-label="脚本 — ${esc(s.name)}">脚本</button>
            <button type="button" class="qp-mini-action qp-mini-trend" data-trend-id="${esc(s.id)}" aria-label="趋势 — 查看 ${esc(s.name)} 历史图表">趋势</button>
          </td>
        </tr>
      `;
    })
    .join("");

  restoreFocusSelector(savedFocus);
}

async function commitServerOrderFromDom(
  grid: HTMLElement,
  movedId: string,
  targetId: string,
  placeAfter: boolean
): Promise<void> {
  const visibleIds = Array.from(grid.children)
    .map((el) => (el as HTMLElement).dataset.serverId || "")
    .filter(Boolean);

  if (visibleIds.length === serversCache.length) {
    const map = new Map(serversCache.map((s) => [s.id, s]));
    serversCache = visibleIds.map((id) => map.get(id)!).filter(Boolean);
  } else {
    const movedIdx = serversCache.findIndex((s) => s.id === movedId);
    if (movedIdx >= 0) {
      const [moved] = serversCache.splice(movedIdx, 1);
      const targetIdx = serversCache.findIndex((s) => s.id === targetId);
      if (targetIdx >= 0) {
        serversCache.splice(placeAfter ? targetIdx + 1 : targetIdx, 0, moved);
      } else {
        serversCache.push(moved);
      }
    }
  }

  serversCache.forEach((s, idx) => {
    s.sort_order = idx * 10;
  });

  const movedServer = serversCache.find((s) => s.id === movedId);
  const newPos = serversCache.findIndex((s) => s.id === movedId) + 1;
  if (movedServer && newPos > 0) {
    announceReorder(`已将 ${movedServer.name} 移至第 ${newPos} 位`);
  }

  try {
    await fetch("/api/v1/servers/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: serversCache.map((s) => s.id) }),
    });
  } catch {
    // Next refresh will reconcile if offline
  }
}

// ---------------- Interactive Historical Charts Dialog ----------------

function renderDetailHeaderAndSpecs(srv: ClientServer): void {
  const badge = $("detail-region-badge");
  badge.textContent = `${srv.region_code}${srv.region_label ? ` · ${srv.region_label}` : ""}`;
  badge.className = `qp-region-badge ${regionEmblemClass(srv.region_code)}`;

  $("detail-title").textContent = srv.name;
  const pill = $("detail-status-pill");
  pill.className = `qp-status-pill ${srv.status === "offline" ? "qp-status-offline" : srv.status === "pending" ? "qp-status-pending" : "qp-status-online"}`;
  pill.textContent =
    srv.status === "offline"
      ? `离线 (${fmtAgo(srv.last_seen_at, serverTimeSec)})`
      : srv.status === "pending"
        ? "待首次上报"
        : `在线 · ${fmtAgo(srv.last_seen_at, serverTimeSec)}`;

  const subParts = [`节点 ID: ${srv.id}`];
  if (srv.notes) subParts.push(`备注: ${srv.notes}`);
  $("detail-subtitle").textContent = subParts.join(" · ");

  const isOffOrPending = srv.status === "offline" || srv.status === "pending";
  const memPct =
    srv.mem_total_bytes > 0 ? Math.min(100, (srv.mem_used_bytes / srv.mem_total_bytes) * 100) : 0;
  const swapPct =
    srv.swap_total_bytes > 0 ? Math.min(100, (srv.swap_used_bytes / srv.swap_total_bytes) * 100) : 0;
  const diskPct =
    srv.disk_total_bytes > 0 ? Math.min(100, (srv.disk_used_bytes / srv.disk_total_bytes) * 100) : 0;

  const cpuModelHtml = srv.cpu_model
    ? esc(srv.cpu_model)
    : `<span class="qp-spec-muted">待升级 Agent 获取</span>`;

  const memHtml =
    srv.mem_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.mem_used_bytes)} / ${fmtBytesCompact(srv.mem_total_bytes)}</span> <span class="qp-spec-muted">(${memPct.toFixed(1)}%)</span>`
      : `<span class="qp-spec-muted">—</span>`;

  const swapHtml =
    srv.swap_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.swap_used_bytes)} / ${fmtBytesCompact(srv.swap_total_bytes)}</span> <span class="qp-spec-muted">(${swapPct.toFixed(1)}%)</span>`
      : srv.status === "pending"
        ? `<span class="qp-spec-muted">—</span>`
        : `<span class="qp-spec-muted">未启用</span>`;

  const diskHtml =
    srv.disk_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.disk_used_bytes)} / ${fmtBytesCompact(srv.disk_total_bytes)}</span> <span class="qp-spec-muted">(${diskPct.toFixed(1)}%)</span>`
      : `<span class="qp-spec-muted">—</span>`;

  const hasLoad15 =
    typeof srv.load_15 === "number" &&
    (srv.load_15 > 0 || Boolean(srv.agent_version && srv.agent_version !== "1.0"));
  const loadHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : `${srv.load_1.toFixed(2)} / ${srv.load_5.toFixed(2)}${hasLoad15 ? ` / ${(srv.load_15 || 0).toFixed(2)}` : ""}`;

  const verRaw = (srv.agent_version || "").trim();
  const canUpgradeInline =
    Boolean(verRaw && compareSemver(verRaw, workerVersion) < 0) ||
    (srv.status === "online" && !srv.cpu_model);
  const agentVerHtml = verRaw
    ? `<span class="qp-spec-badge">v${esc(verRaw)}</span>${
        canUpgradeInline
          ? ` <button type="button" class="qp-mini-action qp-mini-action-inline" data-copy-upgrade="1" title="复制保留现有 Token 与 agent.env 的无感升级命令">升级至 v${esc(workerVersion)}</button>`
          : ""
      }`
    : `<span class="qp-spec-muted">待上报</span>`;

  const stealPct = typeof srv.cpu_steal_pct === "number" ? srv.cpu_steal_pct : 0;
  const stealHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : `<span class="${stealPct >= 5 ? "qp-spec-warn" : ""}">${stealPct.toFixed(1)}%${stealPct >= 5 ? " (宿主机超售争抢)" : ""}</span>`;
  const unitLabel = trafficUnitLabel(srv.traffic_unit_base);
  const unitBaseTag = srv.traffic_unit_base === 1000 ? "1000进制" : "1024进制";
  const tzLabel = fmtTzOffset(srv.billing_tz_offset_min);

  const virtLabel = fmtVirtLabel(srv.virt_type);
  const runtimeHtml = `${virtLabel ? `${esc(virtLabel)} · ` : ""}已运行 ${fmtUptime(srv.uptime_sec)}`;

  // Detect panel primary_nic vs host detected_nic drift (read-only agent never pulls panel config)
  let nicHtml: string;
  if (hasNicDrift(srv.primary_nic, srv.detected_nic)) {
    nicHtml = `<span>${esc(srv.detected_nic)}</span> <span class="qp-spec-warn">（实采与面板预设 ${esc(srv.primary_nic)} 不一致，需在主机 agent.env 更新 QP_IFACE 并重启生效）</span>`;
  } else if (srv.primary_nic && srv.detected_nic) {
    nicHtml = `${esc(srv.detected_nic)} <span class="qp-spec-muted">(与面板指定一致)</span>`;
  } else if (srv.primary_nic) {
    nicHtml = `${esc(srv.primary_nic)} <span class="qp-spec-muted">(面板预设 · 待主机上报校验)</span>`;
  } else {
    nicHtml = `${esc(srv.detected_nic || "自动过滤虚拟接口")} <span class="qp-spec-muted">(自动过滤网桥/虚拟接口)</span>`;
  }

  let expiryHtml = `长期有效${srv.price_label ? ` · ${esc(srv.price_label)}` : ""}`;
  if (srv.expiry_date && srv.days_until_expiry !== null) {
    const isWarn = srv.days_until_expiry <= 7;
    const remTxt =
      srv.days_until_expiry < 0
        ? `已过期 ${Math.abs(srv.days_until_expiry)} 天`
        : `剩余 ${srv.days_until_expiry} 天`;
    const priceSuffix = srv.price_label ? ` · ${esc(srv.price_label)}` : "";
    expiryHtml = `<span class="${isWarn ? "qp-spec-warn" : ""}">${esc(srv.expiry_date)} (${remTxt})${priceSuffix}</span>`;
  } else if (srv.price_label) {
    expiryHtml = `长期有效 · ${esc(srv.price_label)}`;
  }

  $("detail-specs-grid").innerHTML = `
    <section class="qp-spec-card" aria-label="硬件与系统规格">
      <h3 class="qp-spec-title">
        <span>硬件与系统规格</span>
        <span class="qp-spec-title-sub">SPECS</span>
      </h3>
      <dl class="qp-spec-list">
        <dt>处理器</dt>
        <dd>${cpuModelHtml}</dd>
        <dt>计算规格</dt>
        <dd>${srv.cpu_cores || 1} vCPU${srv.arch ? ` · ${esc(srv.arch)}` : ""}</dd>
        <dt>内存</dt>
        <dd>${memHtml}</dd>
        <dt>Swap</dt>
        <dd>${swapHtml}</dd>
        <dt>系统盘</dt>
        <dd>${diskHtml}</dd>
        <dt>操作系统</dt>
        <dd>${esc(srv.os_info || "—")}</dd>
        <dt>内核版本</dt>
        <dd>${esc(srv.kernel_info || "—")}</dd>
        <dt>系统负载</dt>
        <dd>${loadHtml}</dd>
        <dt>CPU Steal</dt>
        <dd>${stealHtml}</dd>
      </dl>
    </section>

    <section class="qp-spec-card" aria-label="Agent 与运行环境">
      <h3 class="qp-spec-title">
        <span>Agent 与运行环境</span>
        <span class="qp-spec-title-sub">RUNTIME</span>
      </h3>
      <dl class="qp-spec-list">
        <dt>Agent</dt>
        <dd>${agentVerHtml} <span class="qp-spec-muted">· ${srv.report_interval_sec}s 短连接</span></dd>
        <dt>运行环境</dt>
        <dd>${runtimeHtml}</dd>
        <dt>采集网卡</dt>
        <dd>${nicHtml}</dd>
        <dt>离线防抖</dt>
        <dd>${srv.is_domestic ? "国内节点" : "海外节点"} · 逾 ${Math.round(srv.offline_threshold_sec / 60)}m 告警</dd>
        <dt>月流量计费</dt>
        <dd>
          ${billingModeLabel(srv.billing_mode)} · ${srv.billing_reset_day}日重置 (${tzLabel} · ${unitBaseTag}${srv.exclude_from_total ? " · 独立池" : ""}) ·
          <span class="qp-nowrap">${fmtGB(srv.cycle_billable_bytes, srv.traffic_unit_base)}/${srv.monthly_quota_gb} ${unitLabel}</span>
          <span class="qp-spec-muted">(<span class="qp-nowrap">↓${fmtGB(srv.cycle_rx_bytes, srv.traffic_unit_base)}</span> / <span class="qp-nowrap">↑${fmtGB(srv.cycle_tx_bytes, srv.traffic_unit_base)}</span>)</span>
        </dd>
        <dt>续费到期</dt>
        <dd>${expiryHtml}</dd>
        <dt>Boot ID</dt>
        <dd class="qp-break-all">${esc(srv.boot_id || "等待上报")}</dd>
      </dl>
    </section>
  `;
}

async function openDetailDialog(serverId: string): Promise<void> {
  const srv = serversCache.find((s) => s.id === serverId);
  if (!srv) return;
  detailServerId = serverId;
  renderDetailHeaderAndSpecs(srv);

  const dlg = $("detail-dialog") as HTMLDialogElement;
  if (!dlg.open) dlg.showModal();
  await loadDetailHistory();
}

function renderChartLoadError(message: string): void {
  const html = `
    <div class="qp-chart-error">
      <span>⚠ ${esc(message)}</span>
      <button type="button" class="qp-mini-action" data-retry-history="1">重新加载</button>
    </div>
  `;
  $("chart-cpu-box").innerHTML = html;
  $("chart-net-box").innerHTML = html;
  $("detail-source-tag").textContent = "加载失败";
  $("chart-load-readout").textContent = message;
  $("chart-net-readout").textContent = message;
}

async function loadDetailHistory(): Promise<void> {
  const reqSeq = ++historyReqSeq;
  if (historyAbortCtrl) {
    historyAbortCtrl.abort();
  }
  const ctrl = new AbortController();
  historyAbortCtrl = ctrl;

  $("chart-cpu-box").innerHTML = `<div class="qp-muted-xs">正在读取边缘 D1 时序数据...</div>`;
  $("chart-net-box").innerHTML = `<div class="qp-muted-xs">正在聚合流量柱状分布...</div>`;

  try {
    const resp = await fetch(
      `/api/v1/servers/${encodeURIComponent(detailServerId)}/history?range=${detailRange}`,
      { signal: ctrl.signal }
    );
    if (reqSeq !== historyReqSeq) return;

    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      renderChartLoadError(`时序数据请求失败 (HTTP ${resp.status})`);
      return;
    }
    const data = (await resp.json()) as {
      ok: boolean;
      source: string;
      granularity: string;
      points: HistoryPoint[];
    };
    if (reqSeq !== historyReqSeq) return;

    $("detail-source-tag").textContent = `表: ${data.source} · 粒度: ${data.granularity} · 样本桶: ${data.points.length}`;
    const includeDate = detailRange !== "24h";
    renderInteractiveCpuChart($("chart-cpu-box"), $("chart-load-readout"), data.points, includeDate);
    renderInteractiveTrafficChart($("chart-net-box"), $("chart-net-readout"), data.points, includeDate);
  } catch (err) {
    if (reqSeq !== historyReqSeq) return;
    if (err instanceof DOMException && err.name === "AbortError") return;
    renderChartLoadError("网络连接异常，未能读取时序数据");
  }
}

// ---------------- Events Stream Panel ----------------

async function loadAndRenderEvents(): Promise<void> {
  const tbody = $("events-tbody");
  try {
    const resp = await fetch(`/api/v1/events?category=${encodeURIComponent(activeEventCat)}&limit=120`);
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--c-amber);">事件记录加载失败 (HTTP ${resp.status})</td></tr>`;
      return;
    }
    const data = (await resp.json()) as { ok: boolean; events: EventRecord[] };

    if (!data.events || data.events.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2.5rem; color: var(--fg-muted);">暂无匹配的事件或告警日志</td></tr>`;
      return;
    }

    tbody.innerHTML = data.events
      .map((e) => {
        const sevColor =
          e.severity === "critical"
            ? "var(--c-rose)"
            : e.severity === "warn"
              ? "var(--c-amber)"
              : e.severity === "ok"
                ? "var(--c-emerald)"
                : "var(--c-cyan)";

        const mailText =
          e.notified === 1
            ? `✉ 已推送 (${esc(e.notify_channel)})`
            : e.notified === -1
              ? `⚠ 推送失败 (${esc(e.notify_channel)})`
              : "静默归档";

        return `
          <tr>
            <td data-label="发生时间" class="qp-mono" style="white-space: nowrap;">${fmtTimeCN(e.ts, true)}</td>
            <td data-label="节点名称" style="font-weight: 600; white-space: nowrap;">${esc(e.server_name)}</td>
            <td data-label="事件类别" style="white-space: nowrap;">
              <span class="qp-tag" style="color: ${sevColor}; border-color: ${sevColor};">${esc(e.title)}</span>
            </td>
            <td data-label="事件详情" style="color: var(--fg-muted);">${esc(e.detail)}</td>
            <td data-label="告警投递" class="num qp-mono" style="white-space: nowrap;">${mailText}</td>
          </tr>
        `;
      })
      .join("");
  } catch {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--c-amber);">网络连接异常，事件日志加载失败</td></tr>`;
  }
}

// ---------------- Manage, Installer & Settings Panel ----------------

function buildUninstallCommand(origin: string): string {
  return `curl -fsSL ${origin}/install-agent.sh | sudo bash -s -- --uninstall`;
}

function renderScriptDialogContent(serverId: string): boolean {
  const target = serversCache.find((s) => s.id === serverId);
  if (!target) return false;

  scriptServerId = target.id;
  const origin = getScriptOrigin();

  const regionBadge = $("script-region-badge");
  regionBadge.textContent = target.region_code || "UN";
  regionBadge.className = `qp-region-badge ${regionEmblemClass(target.region_code)}`;

  $("script-dialog-title").textContent = target.name;

  const statusPill = $("script-status-pill");
  statusPill.className = `qp-status-pill qp-status-${target.status}`;
  statusPill.textContent =
    target.status === "online" ? "在线" : target.status === "offline" ? "离线" : "待接入";

  const verPart = target.agent_version ? ` · Agent ${target.agent_version}` : "";
  $("script-dialog-sub").textContent = `ID: ${target.id} · Token: ${target.token_hint}${verPart}`;

  const plainToken = freshPlainTokens.get(target.id);
  const banner = $("script-mode-banner");
  const copyBtn = $("btn-copy-cmd");

  if (plainToken) {
    banner.classList.add("is-fresh");
    $("installer-title").textContent = "全新安装 / Token 轮换命令（含本次明文独立 Token）";
    $("installer-token-note").textContent =
      "✓ 已自动填入刚生成的明文独立 Token（离开页面后不再明文显示，请及时复制；重跑将保留主机现有 QP_RESOLVE_IP 等配置）";
    copyBtn.textContent = "复制全新安装命令";
    copyBtn.dataset.origLabel = "复制全新安装命令";

    const safeIface = (target.primary_nic || "").replace(/[^a-zA-Z0-9._,:-]+/g, "");
    const ifaceFlag = safeIface ? ` \\\n  --iface "${safeIface}"` : "";
    $("installer-pre").textContent =
      `curl -fsSL ${origin}/install-agent.sh | sudo bash -s -- \\\n` +
      `  --endpoint "${origin}/api/v1/report" \\\n` +
      `  --token "${plainToken}" \\\n` +
      `  --interval "${target.report_interval_sec}s" \\\n` +
      `  --buffer-points 120${ifaceFlag}`;
  } else {
    banner.classList.remove("is-fresh");
    $("installer-title").textContent = "二进制无感原地升级命令（保留现有 Token）";
    $("installer-token-note").textContent =
      `服务端仅存 SHA-256 哈希；该命令保留主机原有 agent.env 与优选 IP。如需全新重装或重置凭证，请点下方「轮换独立 Token」。`;
    copyBtn.textContent = "复制无感升级命令";
    copyBtn.dataset.origLabel = "复制无感升级命令";
    $("installer-pre").textContent = buildUpgradeCommand(origin);
  }

  $("script-uninstall-pre").textContent = buildUninstallCommand(origin);
  return true;
}

function openScriptDialog(serverId: string): void {
  if (!renderScriptDialogContent(serverId)) return;
  const dlg = $("script-dialog") as HTMLDialogElement;
  if (!dlg.open) dlg.showModal();
}

function switchManageSubtab(sub: "nodes" | "notify" | "system"): void {
  activeManageSubtab = sub;
  document.querySelectorAll<HTMLButtonElement>('[role="tab"][data-subtab]').forEach((btn) => {
    const sel = btn.dataset.subtab === sub;
    btn.setAttribute("aria-selected", String(sel));
  });
  $("subpanel-nodes").hidden = sub !== "nodes";
  $("subpanel-notify").hidden = sub !== "notify";
  $("subpanel-system").hidden = sub !== "system";

  if (sub === "nodes") {
    renderManagePanel();
    void loadEnrollTokens();
    if (!notifySettingsLoaded) {
      void loadNotifySettingsForm();
    }
  } else if (sub === "notify" || sub === "system") {
    renderSystemCheatsheet();
    void loadNotifySettingsForm();
  }
}

function renderSystemCheatsheet(): void {
  const origin = getScriptOrigin();
  $("sys-upgrade-pre").textContent = buildUpgradeCommand(origin);
  $("sys-uninstall-pre").textContent = buildUninstallCommand(origin);
  renderSystemVersionStatus();
}

function renderSystemVersionStatus(): void {
  $("sys-worker-ver").textContent = `v${workerVersion}`;
  const fleetEl = $("sys-agent-fleet-ver");
  if (serversCache.length === 0) {
    fleetEl.textContent = "尚未接入节点";
    return;
  }
  const reported = serversCache.filter((s) => Boolean((s.agent_version || "").trim()));
  if (reported.length === 0) {
    fleetEl.textContent = `0/${serversCache.length} 已上报版本`;
    return;
  }
  const outdated = reported.filter(
    (s) => compareSemver(s.agent_version || "0.0.0", workerVersion) < 0
  );
  if (outdated.length === 0) {
    fleetEl.textContent = `✓ ${reported.length}/${serversCache.length} 已对齐 v${workerVersion}`;
  } else {
    fleetEl.textContent = `⚠ ${outdated.length} 台可升级至 v${workerVersion}（共 ${reported.length} 台已上报）`;
  }
}

function setBackupMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("backup-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function renderManagePanel(): void {
  const listEl = $("manage-nodes-list");
  $("subtab-nodes-count").textContent = String(serversCache.length);
  renderSystemCheatsheet();

  if (serversCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">尚未创建节点，可使用上方「单次自动接入」或右上角「+ 手动新增节点」生成第一台服务器的独立上报凭证。</div>`;
    return;
  }

  const q = manageSearchQuery.trim().toLowerCase();
  const visible = q
    ? serversCache.filter((s) => {
        const hay = `${s.name} ${s.id} ${s.region_code} ${s.region_label} ${s.agent_version || ""} ${s.notes || ""}`.toLowerCase();
        return hay.includes(q);
      })
    : serversCache;

  if (visible.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">未找到匹配「${esc(manageSearchQuery.trim())}」的节点。</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((s) => {
      const hasFresh = freshPlainTokens.has(s.id);
      const statusLabel = s.status === "online" ? "在线" : s.status === "offline" ? "离线" : "待接入";
      const verBadge = s.agent_version
        ? `<span class="qp-mini-pill">${esc(s.agent_version)}</span>`
        : `<span class="qp-mini-pill">未上报</span>`;
      const freshBadge = hasFresh
        ? `<span class="qp-mini-pill qp-mini-pill-fresh">新 Token 待复制</span>`
        : "";
      return `
        <div class="qp-manage-row ${hasFresh ? "selected" : ""}">
          <div class="qp-manage-row-main">
            <span class="qp-node-dot ${esc(s.status)}" title="${statusLabel}" aria-label="${statusLabel}"></span>
            <div class="qp-manage-row-info">
              <div class="qp-manage-row-title">
                <strong>${esc(s.name)}</strong>
                <span class="qp-mini-pill">${esc(s.region_code)}</span>
                ${verBadge}
                ${freshBadge}
              </div>
              <div class="qp-manage-meta qp-mono">
                <span>${esc(s.id)}</span>
                <span>Token: ${esc(s.token_hint)}</span>
              </div>
            </div>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action" data-open-script="${esc(s.id)}">部署 / 升级脚本</button>
            <button type="button" class="qp-mini-action" data-edit-manage="${esc(s.id)}">编辑参数</button>
          </div>
        </div>
      `;
    })
    .join("");
}

async function loadEnrollTokens(): Promise<void> {
  if (enrollLoadPromise) return enrollLoadPromise;
  enrollLoadPromise = (async () => {
    try {
      const resp = await fetch("/api/v1/enroll-tokens");
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        ok: boolean;
        server_time?: number;
        tokens: EnrollTokenItem[];
      };
      pendingEnrollTokens = data.tokens || [];
      if (data.server_time) serverTimeSec = data.server_time;

      if (freshEnrollToken && !pendingEnrollTokens.some((t) => t.id === freshEnrollToken!.id)) {
        freshEnrollToken = null;
      }
      renderEnrollSection();
    } catch {
      // ignore transient poll error
    } finally {
      enrollLoadPromise = null;
    }
  })();
  return enrollLoadPromise;
}

function renderEnrollSection(): void {
  const cmdBox = $("enroll-cmd-box");
  if (freshEnrollToken) {
    cmdBox.hidden = false;
    const origin = getScriptOrigin();
    const expStr = fmtTimeCN(freshEnrollToken.expiresAt, true);
    const presetInfo = freshEnrollToken.presetName
      ? ` · 预设名: ${freshEnrollToken.presetName}`
      : "";
    $("enroll-cmd-meta").textContent =
      `指纹 ${freshEnrollToken.hint}${presetInfo} · 最晚有效至 ${expStr}（用过一次即自动作废）`;

    $("enroll-cmd-pre").textContent =
      `curl -fsSL ${origin}/install-agent.sh | sudo bash -s -- \\\n` +
      `  --enroll-key "${freshEnrollToken.key}"`;
  } else {
    cmdBox.hidden = true;
  }

  const wrap = $("enroll-pending-wrap");
  const listEl = $("enroll-pending-list");
  if (!pendingEnrollTokens.length) {
    wrap.hidden = true;
    listEl.innerHTML = "";
    return;
  }

  wrap.hidden = false;
  listEl.innerHTML = pendingEnrollTokens
    .map((t) => {
      const remMin = Math.max(1, Math.ceil((t.expires_at - serverTimeSec) / 60));
      const label = t.preset_name ? `预设: ${esc(t.preset_name)} · ` : "";
      return `
        <div class="qp-manage-row">
          <div>
            <strong class="qp-mono">${esc(t.hint)}</strong>
            <span class="qp-muted-xs"> (${label}剩余约 ${remMin} 分钟 · 待核销)</span>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action" data-revoke-enroll="${esc(t.id)}">立即作废</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function setNotifyMsg(
  text: string,
  tone: "ok" | "warn" | "error" | "info" = "ok"
): void {
  const note = $("notify-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function resetSecretVisibility(inputId: string): void {
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  if (input) input.type = "password";
  const btn = document.querySelector<HTMLButtonElement>(`[data-toggle-secret="${inputId}"]`);
  if (btn) {
    btn.setAttribute("aria-pressed", "false");
    btn.textContent = "显示";
  }
}

function renderNotifyBindingWarning(): void {
  const warnEl = $("notify-binding-warn");
  const enabled = ($("cfg-notify-enabled") as HTMLInputElement).checked;
  const provider = ($("cfg-notify-provider") as HTMLSelectElement).value;
  const emailFrom = ($("cfg-notify-from") as HTMLInputElement).value.trim();
  const emailTo = ($("cfg-notify-to") as HTMLInputElement).value.trim();
  const wecomEnabled = ($("cfg-notify-wecom") as HTMLInputElement).checked;
  const telegramEnabled = ($("cfg-notify-telegram") as HTMLInputElement).checked;
  const draftWecomUrl = ($("cfg-wecom-url") as HTMLInputElement).value.trim();
  const draftTgToken = ($("cfg-tg-token") as HTMLInputElement).value.trim();
  const draftTgChatId = ($("cfg-tg-chat-id") as HTMLInputElement).value.trim();
  const draftTgApiBase = ($("cfg-tg-api-base") as HTMLInputElement).value.trim().replace(/\/+$/, "");

  const wecomTag = $("tag-wecom-status");
  const tgTag = $("tag-tg-status");
  const wecomVaultBar = $("wecom-vault-bar");
  const wecomVaultNote = $("wecom-vault-note");
  const tgVaultBar = $("tg-vault-bar");
  const tgVaultNote = $("tg-vault-note");
  const tgChatInput = $("cfg-tg-chat-id") as HTMLInputElement;

  if (cachedBindings) {
    const b = cachedBindings;

    // 1. WeCom badge + vault status bar
    wecomTag.classList.remove("qp-tag-ok", "qp-tag-warn");
    if (b.wecom_decrypt_error && !b.has_wecom) {
      wecomTag.textContent = "⚠ 面板密文失效";
      wecomTag.classList.add("qp-tag-warn");
    } else if (b.has_wecom) {
      wecomTag.textContent =
        b.wecom_source === "panel"
          ? `✓ 面板加密 (${b.wecom_hint || "已存"})`
          : "✓ 环境变量 Secret";
      wecomTag.classList.add("qp-tag-ok");
    } else {
      wecomTag.textContent = "未配置";
    }

    const showWecomVault = b.wecom_source === "panel" || Boolean(b.wecom_decrypt_error);
    wecomVaultBar.hidden = !showWecomVault;
    if (showWecomVault) {
      const fallbackNote = b.wecom_has_env ? "（清除后将回退到 CF Secret）" : "";
      wecomVaultNote.textContent = b.wecom_decrypt_error
        ? `⚠ 面板密文因密钥变更无法解密，请重新保存或清除${fallbackNote}`
        : `面板加密存储：${b.wecom_hint || "已保存"}${fallbackNote}`;
    }

    // 2. Telegram badge + vault status bar
    tgTag.classList.remove("qp-tag-ok", "qp-tag-warn");
    if (b.tg_token_decrypt_error && !b.has_tg_token) {
      tgTag.textContent = "⚠ 面板密文失效";
      tgTag.classList.add("qp-tag-warn");
    } else if (b.has_telegram) {
      const tokSrc = b.tg_token_source || "env";
      const chatSrc = b.tg_chat_id_source || "env";
      if (tokSrc === "panel" && chatSrc === "panel") {
        tgTag.textContent = `✓ 面板加密 (${b.tg_token_hint || "已存"})`;
      } else if (tokSrc === "env" && chatSrc === "env") {
        tgTag.textContent = "✓ 环境变量 Secret";
      } else {
        tgTag.textContent = "✓ 面板 + 环境变量";
      }
      tgTag.classList.add("qp-tag-ok");
    } else if (!b.has_tg_token && !b.has_tg_chat_id) {
      tgTag.textContent = "未配置";
    } else if (!b.has_tg_token) {
      tgTag.textContent = "缺少 Bot Token";
    } else {
      tgTag.textContent = "缺少 Chat ID";
    }

    tgChatInput.placeholder =
      b.tg_chat_id_source === "env"
        ? "已由 Cloudflare Secret 提供（留空沿用）"
        : "-1001234567890";

    const hasTgPanelVault =
      b.tg_token_source === "panel" ||
      b.tg_chat_id_source === "panel" ||
      b.tg_api_base_source === "panel" ||
      Boolean(b.tg_token_decrypt_error);
    tgVaultBar.hidden = !hasTgPanelVault;
    if (hasTgPanelVault) {
      const parts: string[] = [];
      if (b.tg_token_decrypt_error) parts.push("⚠ Token 密文失效");
      else if (b.tg_token_source === "panel") parts.push(`Token ${b.tg_token_hint || "已加密"}`);
      if (b.tg_chat_id_source === "panel") parts.push("Chat ID 已保存");
      if (b.tg_api_base_source === "panel") parts.push("反代地址已保存");
      const fallbackNote =
        b.tg_token_has_env || b.tg_chat_id_has_env ? "（清除后将回退到 CF Secret）" : "";
      tgVaultNote.textContent = `面板存储：${parts.join(" · ")}${fallbackNote}`;
    }
  }

  // Hide AND disable From/To email fields when email channel is disabled (`none`) so native HTML5
  // constraint validation never blocks pure-IM submission on hidden email inputs.
  const isNoEmail = provider === "none";
  const emailAddrRow = document.getElementById("email-addr-row");
  if (emailAddrRow) {
    emailAddrRow.hidden = isNoEmail;
  }
  ($("cfg-notify-from") as HTMLInputElement).disabled = isNoEmail;
  ($("cfg-notify-to") as HTMLInputElement).disabled = isNoEmail;

  const resEnabled = ($("cfg-res-alerts-enabled") as HTMLInputElement).checked;
  (["cfg-res-cpu-pct", "cfg-res-cpu-min", "cfg-res-disk-pct", "cfg-res-swap-pct"] as const).forEach(
    (id) => {
      ($(id) as HTMLInputElement).disabled = !resEnabled;
    }
  );

  const notifySubBadge = document.getElementById("subtab-notify-badge");

  if (!enabled) {
    warnEl.hidden = true;
    if (notifySubBadge) {
      notifySubBadge.textContent = "已暂停";
      notifySubBadge.classList.remove("qp-subtab-badge-warn");
      notifySubBadge.hidden = false;
    }
    return;
  }

  const issues: string[] = [];
  if (provider === "none" && !wecomEnabled && !telegramEnabled) {
    issues.push("当前未启用任何告警通道（请至少选择一种邮件驱动，或勾选企业微信 / Telegram）");
  }

  if (provider !== "none" && provider !== "console") {
    if (cachedBindings) {
      if (provider === "cf_email" && !cachedBindings.has_cf_send_email) {
        issues.push("Worker 尚未配置 SEND_EMAIL 绑定（请在 wrangler.jsonc 添加 send_email 并重新部署）");
      } else if (provider === "resend" && !cachedBindings.has_resend_key) {
        issues.push("未检测到 RESEND_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）");
      } else if (provider === "brevo" && !cachedBindings.has_brevo_key) {
        issues.push("未检测到 BREVO_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）");
      }
    }
    if (!emailTo) {
      issues.push("尚未填写「接收告警邮箱 (To)」");
    }
    if (!emailFrom) {
      issues.push("尚未填写「发件人地址 (From)」");
    }
  }

  if (wecomEnabled && cachedBindings && !cachedBindings.has_wecom && !draftWecomUrl) {
    issues.push(
      cachedBindings.wecom_decrypt_error
        ? "企业微信面板密文已因密钥变更失效，请展开重新填写 Webhook 并保存"
        : "已勾选企业微信但尚未配置 Webhook（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 WECOM_WEBHOOK_URL）"
    );
  }
  if (telegramEnabled && cachedBindings) {
    const hasTokEffective = Boolean(cachedBindings.has_tg_token) || Boolean(draftTgToken);
    const hasChatEffective =
      Boolean(cachedBindings.tg_chat_id_has_env) || Boolean(draftTgChatId);
    if (!hasTokEffective && !hasChatEffective) {
      issues.push("已勾选 Telegram 但尚未配置 Bot Token 与 Chat ID（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 Secret）");
    } else if (!hasTokEffective) {
      issues.push(
        cachedBindings.tg_token_decrypt_error
          ? "Telegram 面板 Bot Token 密文已失效，请展开重新填写并保存"
          : "已勾选 Telegram 但缺少 Bot Token（可在下方展开填写或配置 TG_BOT_TOKEN Secret）"
      );
    } else if (!hasChatEffective) {
      issues.push("已勾选 Telegram 但缺少目标 Chat ID（可在下方展开填写或配置 TG_CHAT_ID Secret）");
    }
  }

  // Mirror server-side P0-2 anti-exfiltration guardrail for custom TG proxy changes
  const isCustomDraftBase = Boolean(draftTgApiBase && draftTgApiBase !== "https://api.telegram.org");
  if (isCustomDraftBase && draftTgApiBase !== savedTgApiBase && !draftTgToken) {
    issues.push("变更自定义 Telegram API 反代基址时，保存需同次重新填写 Bot Token");
  }

  if (issues.length === 0) {
    warnEl.hidden = true;
    if (notifySubBadge) notifySubBadge.hidden = true;
    return;
  }

  warnEl.textContent = `⚠ 告警通道待补齐：${issues.join("；")}。`;
  warnEl.hidden = false;
  if (notifySubBadge) {
    notifySubBadge.textContent = "待补齐";
    notifySubBadge.classList.add("qp-subtab-badge-warn");
    notifySubBadge.hidden = false;
  }
}

function renderCronHealth(health?: CronHealthInfo): void {
  const hourlyEl = $("cron-last-hourly");
  const dailyEl = $("cron-last-daily");
  const badgeEl = $("cron-health-badge");
  if (!hourlyEl || !dailyEl || !badgeEl) return;

  const lastHourly = health?.last_hourly_rollup || 0;
  const lastDaily = (health?.last_daily_maint || "").trim();

  hourlyEl.textContent = lastHourly > 0 ? `${fmtTimeCN(lastHourly, true)} (UTC+8)` : "等待首个整点触发";
  dailyEl.textContent = lastDaily || "等待每日 09:00 后触发";

  const staleSec = lastHourly > 0 ? Math.max(0, serverTimeSec - lastHourly) : Infinity;
  const subDot = document.getElementById("subtab-cron-dot");
  if (lastHourly > 0 && staleSec <= 7500) {
    badgeEl.textContent = "● 运行正常";
    badgeEl.className = "qp-status-pill qp-status-online";
    if (subDot) subDot.className = "qp-subtab-dot is-ok";
  } else if (lastHourly > 0) {
    badgeEl.textContent = `⚠ 距上次归档已 ${Math.round(staleSec / 3600)}h`;
    badgeEl.className = "qp-status-pill qp-status-offline";
    if (subDot) subDot.className = "qp-subtab-dot is-warn";
  } else {
    badgeEl.textContent = "○ 待首次归档";
    badgeEl.className = "qp-status-pill qp-status-pending";
    if (subDot) subDot.className = "qp-subtab-dot";
  }
}

async function loadNotifySettingsForm(force = false): Promise<void> {
  if (settingsLoadPromise && !force) return settingsLoadPromise;
  const run = async () => {
    try {
      const resp = await fetch("/api/v1/settings");
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      if (!resp.ok) return;
      const data = (await resp.json()) as SettingsResponse;
      if (data.worker_version) workerVersion = data.worker_version;
      customReportOrigin = (data.notify.customReportOrigin || "").trim().replace(/\/+$/, "");
      cachedBindings = data.bindings || null;
      savedTgApiBase = (data.notify.tgApiBase || "").trim().replace(/\/+$/, "");

      // Preserve unsaved user drafts across manage sub-tab switches unless explicitly forced
      if (force || !notifyFormDirty || !notifySettingsLoaded) {
        ($("cfg-notify-enabled") as HTMLInputElement).checked = data.notify.enabled;
        ($("cfg-notify-provider") as HTMLSelectElement).value = data.notify.provider || "console";
        ($("cfg-notify-from") as HTMLInputElement).value = data.notify.emailFrom || "";
        ($("cfg-notify-to") as HTMLInputElement).value = data.notify.emailTo || "";
        ($("cfg-notify-wecom") as HTMLInputElement).checked = Boolean(data.notify.wecomEnabled);
        ($("cfg-notify-telegram") as HTMLInputElement).checked = Boolean(data.notify.telegramEnabled);
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = data.notify.tgChatId || "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = data.notify.tgApiBase || "";
        ($("cfg-res-alerts-enabled") as HTMLInputElement).checked = Boolean(
          data.notify.resourceAlertsEnabled
        );
        ($("cfg-res-cpu-pct") as HTMLInputElement).value = String(data.notify.cpuAlertPct ?? 90);
        ($("cfg-res-cpu-min") as HTMLInputElement).value = String(data.notify.cpuAlertMinutes ?? 5);
        ($("cfg-res-disk-pct") as HTMLInputElement).value = String(data.notify.diskAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(data.notify.swapAlertPct ?? 85);
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          data.notify.customReportOrigin || "";
        resetSecretVisibility("cfg-wecom-url");
        resetSecretVisibility("cfg-tg-token");
        notifyFormDirty = false;
        notifySettingsLoaded = true;

        // Auto-expand details drawer if user enabled channel without credentials or decrypt error occurred
        if (
          cachedBindings &&
          ((data.notify.wecomEnabled && !cachedBindings.has_wecom) || cachedBindings.wecom_decrypt_error)
        ) {
          ($("wecom-cred-details") as HTMLDetailsElement).open = true;
        }
        if (
          cachedBindings &&
          ((data.notify.telegramEnabled && !cachedBindings.has_telegram) ||
            cachedBindings.tg_token_decrypt_error)
        ) {
          ($("tg-cred-details") as HTMLDetailsElement).open = true;
        }
      }

      renderNotifyBindingWarning();
      renderCronHealth(data.cron_health);
      renderSystemCheatsheet();
    } catch {
      // ignore transient error
    }
  };
  const task = run().finally(() => {
    if (settingsLoadPromise === task) {
      settingsLoadPromise = null;
    }
  });
  settingsLoadPromise = task;
  return task;
}

// ---------------- Add / Edit Server Dialog ----------------

function openEditorDialog(serverId = ""): void {
  const dlg = $("editor-dialog") as HTMLDialogElement;
  const errEl = $("editor-error");
  errEl.hidden = true;

  const existing = serverId ? serversCache.find((s) => s.id === serverId) : undefined;
  ($("ed-mode") as HTMLInputElement).value = existing ? "edit" : "create";
  $("editor-title").textContent = existing ? `编辑节点 — ${existing.name}` : "新增 Linux 监控节点";

  const idInput = $("ed-id") as HTMLInputElement;
  idInput.disabled = Boolean(existing);
  idInput.value = existing?.id || "";

  ($("ed-name") as HTMLInputElement).value = existing?.name || "";
  ($("ed-region-code") as HTMLInputElement).value = existing?.region_code || "JP";
  ($("ed-region-label") as HTMLInputElement).value = existing?.region_label || "";
  ($("ed-domestic") as HTMLSelectElement).value = existing?.is_domestic ? "1" : "0";
  ($("ed-billing-mode") as HTMLSelectElement).value = existing?.billing_mode || "bidirectional";
  ($("ed-reset-day") as HTMLInputElement).value = String(existing?.billing_reset_day ?? 1);
  ($("ed-quota-gb") as HTMLInputElement).value = String(existing?.monthly_quota_gb ?? 1000);
  ($("ed-unit-base") as HTMLSelectElement).value = String(existing?.traffic_unit_base === 1000 ? 1000 : 1024);
  const tzSel = $("ed-tz-offset") as HTMLSelectElement;
  const tzVal = String(
    typeof existing?.billing_tz_offset_min === "number" ? existing.billing_tz_offset_min : 480
  );
  if (!Array.from(tzSel.options).some((opt) => opt.value === tzVal)) {
    const customOpt = document.createElement("option");
    customOpt.value = tzVal;
    customOpt.textContent = `${fmtTzOffset(Number(tzVal))} (自定义)`;
    tzSel.appendChild(customOpt);
  }
  tzSel.value = tzVal;
  ($("ed-exclude-total") as HTMLInputElement).checked = Boolean(existing?.exclude_from_total);
  ($("ed-expiry-date") as HTMLInputElement).value = existing?.expiry_date || "";
  ($("ed-price-label") as HTMLInputElement).value = existing?.price_label || "";
  ($("ed-manual-gb") as HTMLInputElement).value = "";
  ($("ed-interval-sec") as HTMLInputElement).value = String(existing?.report_interval_sec ?? 60);
  ($("ed-threshold-min") as HTMLInputElement).value = String(
    Math.max(1, Math.round((existing?.offline_threshold_sec ?? 180) / 60))
  );
  ($("ed-nic") as HTMLInputElement).value = existing?.primary_nic || "";
  ($("ed-notes") as HTMLInputElement).value = existing?.notes || "";
  ($("ed-sort-order") as HTMLInputElement).value = existing ? String(existing.sort_order ?? 0) : "";

  $("btn-delete-node").hidden = !existing;
  if (!dlg.open) dlg.showModal();
}

// ---------------- Data Fetching & Navigation ----------------

function switchTab(
  tab: "overview" | "events" | "manage",
  manageSubtab?: "nodes" | "notify" | "system"
): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('[role="tab"][data-tab]').forEach((btn) => {
    const sel = btn.dataset.tab === tab;
    btn.setAttribute("aria-selected", String(sel));
  });
  $("panel-overview").hidden = tab !== "overview";
  $("panel-events").hidden = tab !== "events";
  $("panel-manage").hidden = tab !== "manage";

  if (tab === "events") void loadAndRenderEvents();
  if (tab === "manage") {
    switchManageSubtab(manageSubtab ?? activeManageSubtab);
  }
}

function syncLiveControlUi(): void {
  const ctrl = $("live-ctrl");
  const toggleBtn = $("btn-toggle-live");
  const pauseIcon = $("icon-live-pause");
  const playIcon = $("icon-live-play");

  ctrl.classList.toggle("paused", autoRefreshPaused);
  toggleBtn.setAttribute("aria-pressed", String(autoRefreshPaused));
  toggleBtn.setAttribute("aria-label", autoRefreshPaused ? "继续自动刷新" : "暂停自动刷新");
  toggleBtn.title = autoRefreshPaused ? "继续 30s 自动刷新" : "暂停自动刷新";
  pauseIcon.hidden = autoRefreshPaused;
  playIcon.hidden = !autoRefreshPaused;
  $("refresh-label").textContent = autoRefreshPaused ? "已暂停" : `${countdownSec}s`;
}

async function refreshOverview(): Promise<boolean> {
  if (isRefreshingOverview) return false;
  isRefreshingOverview = true;
  try {
    const resp = await fetch("/api/v1/overview");
    if (resp.status === 401) {
      showAuthScreen();
      return false;
    }
    if (!resp.ok) return false;

    const data = (await resp.json()) as OverviewResponse;
    serversCache = data.servers || [];
    serverTimeSec = data.server_time || Math.floor(Date.now() / 1000);
    if (data.worker_version) workerVersion = data.worker_version;
    if (typeof data.custom_report_origin === "string") {
      customReportOrigin = data.custom_report_origin.trim().replace(/\/+$/, "");
    }
    lastOverviewFetchedAtMs = Date.now();
    $("top-dev-warning").hidden = !data.default_dev_password;

    renderHeroKpis(data);
    renderServersView();
    const detailDlg = $("detail-dialog") as HTMLDialogElement;
    if (detailDlg.open && detailServerId) {
      const latestSrv = serversCache.find((s) => s.id === detailServerId);
      if (latestSrv) renderDetailHeaderAndSpecs(latestSrv);
    }
    const scriptDlg = $("script-dialog") as HTMLDialogElement;
    if (scriptDlg.open && scriptServerId) {
      renderScriptDialogContent(scriptServerId);
    }
    if (activeTab === "manage") {
      renderManagePanel();
      void loadEnrollTokens();
    }
    countdownSec = 30;
    syncLiveControlUi();
    return true;
  } catch {
    countdownSec = 30;
    syncLiveControlUi();
    return false;
  } finally {
    isRefreshingOverview = false;
  }
}

function showAuthScreen(isDefaultDev = false, passwordConfigured = true): void {
  // Close any open top-layer <dialog> modals immediately so they never overlay the lock screen
  // or keep #auth-password inert after session expiry or logout.
  if (historyAbortCtrl) {
    historyAbortCtrl.abort();
    historyAbortCtrl = null;
  }
  (["detail-dialog", "editor-dialog", "script-dialog"] as const).forEach((dlgId) => {
    const dlg = $(dlgId) as HTMLDialogElement;
    dlg.removeAttribute("data-closing");
    if (dlg.open) dlg.close();
  });

  // Scrub in-memory & DOM plaintext tokens, server telemetry, and unsaved secret drafts
  freshPlainTokens.clear();
  freshEnrollToken = null;
  pendingEnrollTokens = [];
  serversCache = [];
  cachedBindings = null;
  scriptServerId = "";
  detailServerId = "";
  notifyFormDirty = false;
  notifySettingsLoaded = false;
  savedTgApiBase = "";
  customReportOrigin = "";
  lastOverviewFetchedAtMs = 0;

  $("installer-pre").textContent = "";
  $("enroll-cmd-pre").textContent = "";
  $("enroll-cmd-box").hidden = true;
  $("enroll-pending-wrap").hidden = true;
  $("enroll-pending-list").innerHTML = "";
  $("cards-grid").innerHTML = "";
  $("servers-tbody").innerHTML = "";
  $("manage-nodes-list").innerHTML = "";
  $("events-tbody").innerHTML = "";
  ($("cfg-wecom-url") as HTMLInputElement).value = "";
  ($("cfg-tg-token") as HTMLInputElement).value = "";
  ($("cfg-tg-chat-id") as HTMLInputElement).value = "";
  ($("cfg-tg-api-base") as HTMLInputElement).value = "";
  ($("cfg-custom-report-origin") as HTMLInputElement).value = "";
  resetSecretVisibility("cfg-wecom-url");
  resetSecretVisibility("cfg-tg-token");
  setNotifyMsg("", "ok");
  setBackupMsg("", "ok");

  $("app-shell").hidden = true;
  $("auth-view").hidden = false;
  const banner = $("auth-dev-banner");
  if (isDefaultDev) {
    banner.innerHTML =
      '当前为本地调试模式，默认口令为 <code>quietpulse-dev-admin</code>（正式上线请使用 <code>wrangler secret put ADMIN_PASSWORD</code>）。';
    banner.hidden = false;
  } else if (!passwordConfigured) {
    banner.innerHTML =
      '生产环境已自动锁定：尚未配置管理员密码，请先在本机终端执行 <code>npx wrangler secret put ADMIN_PASSWORD</code> 后刷新登录。';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
  setTimeout(() => ($("auth-password") as HTMLInputElement).focus(), 50);
}

function showAppShell(): void {
  $("auth-view").hidden = true;
  $("app-shell").hidden = false;
}

// ---------------- Delegated Container Event Wiring (Bound Once) ----------------

function wireDelegatedContainers(): void {
  const cardsEl = $("cards-grid");
  const tbodyEl = $("servers-tbody");
  const kpiEl = $("kpi-strip");
  const manageListEl = $("manage-nodes-list");
  const enrollPendingEl = $("enroll-pending-list");
  const detailDlg = $("detail-dialog");

  // KPI Card 4 warning shortcut -> Manage -> Notification Channels sub-tab
  kpiEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-jump-notify]");
    if (!btn) return;
    switchTab("manage", "notify");
    setTimeout(() => ($("cfg-notify-provider") as HTMLSelectElement).focus(), 60);
  });

  // Cards Grid: edit / script / trend button / card surface click
  cardsEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const editBtn = target.closest<HTMLElement>("[data-edit-id]");
    if (editBtn) {
      e.stopPropagation();
      openEditorDialog(editBtn.dataset.editId || "");
      return;
    }
    const scriptBtn = target.closest<HTMLElement>("[data-script-id]");
    if (scriptBtn) {
      e.stopPropagation();
      openScriptDialog(scriptBtn.dataset.scriptId || "");
      return;
    }
    const trendBtn = target.closest<HTMLElement>("[data-trend-id]");
    if (trendBtn) {
      e.stopPropagation();
      void openDetailDialog(trendBtn.dataset.trendId || "");
      return;
    }
    if (target.closest(".qp-drag-handle")) return;
    const card = target.closest<HTMLElement>("[data-detail-id]");
    if (card && !isDraggingCard) {
      void openDetailDialog(card.dataset.detailId || "");
    }
  });

  initCardReorderDelegation(cardsEl, {
    isDragging: () => isDraggingCard,
    setDragging: (v) => {
      isDraggingCard = v;
    },
    onCommit: commitServerOrderFromDom,
  });

  // Compact Table Body: edit / script / detail open
  tbodyEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const editBtn = target.closest<HTMLElement>("[data-edit-id]");
    if (editBtn) {
      e.stopPropagation();
      openEditorDialog(editBtn.dataset.editId || "");
      return;
    }
    const scriptBtn = target.closest<HTMLElement>("[data-script-id]");
    if (scriptBtn) {
      e.stopPropagation();
      openScriptDialog(scriptBtn.dataset.scriptId || "");
      return;
    }
    const trendBtn = target.closest<HTMLElement>("[data-trend-id]");
    if (trendBtn) {
      e.stopPropagation();
      void openDetailDialog(trendBtn.dataset.trendId || "");
      return;
    }
    const row = target.closest<HTMLElement>("tr[data-detail-id]");
    if (row) {
      void openDetailDialog(row.dataset.detailId || "");
    }
  });

  // Manage Panel fleet list -> open centered Script Modal or Editor Dialog
  manageListEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const scriptBtn = target.closest<HTMLElement>("[data-open-script]");
    if (scriptBtn) {
      openScriptDialog(scriptBtn.dataset.openScript || "");
      return;
    }
    const editBtn = target.closest<HTMLElement>("[data-edit-manage]");
    if (editBtn) {
      openEditorDialog(editBtn.dataset.editManage || "");
    }
  });

  // Pending enroll tokens list
  enrollPendingEl.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-revoke-enroll]");
    if (!btn) return;
    const id = btn.dataset.revokeEnroll || "";
    if (!id) return;
    await fetch(`/api/v1/enroll-tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (freshEnrollToken?.id === id) freshEnrollToken = null;
    await loadEnrollTokens();
  });

  // Detail dialog: retry history & inline Agent upgrade command copy
  detailDlg.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("[data-retry-history]")) {
      void loadDetailHistory();
      return;
    }
    const upgradeBtn = target.closest<HTMLElement>("[data-copy-upgrade]");
    if (upgradeBtn) {
      void copyTextWithFeedback(upgradeBtn, buildUpgradeCommand(getScriptOrigin()));
    }
  });
}

// ---------------- Bootstrap & Event Wiring ----------------

async function bootstrap(): Promise<void> {
  initThemeControls();
  setupDialogEnhancements($("detail-dialog") as HTMLDialogElement);
  setupDialogEnhancements($("editor-dialog") as HTMLDialogElement);
  setupDialogEnhancements($("script-dialog") as HTMLDialogElement);
  wireDelegatedContainers();

  // Top-level Tab navigation (click + ArrowLeft/ArrowRight/Home/End)
  const topTabs = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="tab"][data-tab]')
  );
  topTabs.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      switchTab((btn.dataset.tab || "overview") as "overview" | "events" | "manage");
    });
    btn.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % topTabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + topTabs.length) % topTabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = topTabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextBtn = topTabs[nextIdx];
        nextBtn.focus();
        switchTab((nextBtn.dataset.tab || "overview") as "overview" | "events" | "manage");
      }
    });
  });

  // Manage Panel Sub-Tab navigation (click + ArrowLeft/ArrowRight/Home/End)
  const manageSubtabs = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="tab"][data-subtab]')
  );
  manageSubtabs.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      switchManageSubtab((btn.dataset.subtab || "nodes") as "nodes" | "notify" | "system");
    });
    btn.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % manageSubtabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + manageSubtabs.length) % manageSubtabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = manageSubtabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextBtn = manageSubtabs[nextIdx];
        nextBtn.focus();
        switchManageSubtab((nextBtn.dataset.subtab || "nodes") as "nodes" | "notify" | "system");
      }
    });
  });

  // Manage Panel inline fleet search (IME-safe)
  const manageSearchInput = $("manage-node-search") as HTMLInputElement;
  const clearManageSearchBtn = $("btn-clear-manage-search");
  const syncManageSearch = () => {
    manageSearchQuery = manageSearchInput.value;
    clearManageSearchBtn.hidden = manageSearchQuery.trim().length === 0;
    renderManagePanel();
  };
  manageSearchInput.addEventListener("input", syncManageSearch);
  manageSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && manageSearchInput.value) {
      e.preventDefault();
      manageSearchInput.value = "";
      syncManageSearch();
    }
  });
  clearManageSearchBtn.addEventListener("click", () => {
    manageSearchInput.value = "";
    syncManageSearch();
    manageSearchInput.focus();
  });

  // Global upgrade & system cheatsheet copy buttons
  $("btn-copy-global-upgrade").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-copy-global-upgrade"), buildUpgradeCommand(getScriptOrigin()));
  });
  $("btn-sys-copy-upgrade").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-sys-copy-upgrade"), buildUpgradeCommand(getScriptOrigin()));
  });
  $("btn-sys-copy-uninstall").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-sys-copy-uninstall"), buildUninstallCommand(getScriptOrigin()));
  });
  $("btn-copy-uninstall").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-copy-uninstall"), buildUninstallCommand(getScriptOrigin()));
  });

  // Config Backup Export / Import (sanitized JSON)
  $("btn-export-backup").addEventListener("click", async () => {
    const btn = $("btn-export-backup") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    setBackupMsg("正在生成脱敏配置备份...", "info");
    try {
      const resp = await fetch("/api/v1/backup/export");
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      if (!resp.ok) {
        setBackupMsg(`⚠ 导出失败 (HTTP ${resp.status})`, "error");
        return;
      }
      const data = await resp.json();
      const jsonText = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const d = new Date(Date.now() + 8 * 3600 * 1000);
      const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = `quietpulse-config-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setBackupMsg(`✓ 已导出脱敏备份 quietpulse-config-${stamp}.json（不含任何 Token 或密钥密文）`, "ok");
    } catch {
      setBackupMsg("⚠ 导出失败，请检查网络连接", "error");
    } finally {
      btn.disabled = false;
    }
  });

  const backupInput = $("backup-file-input") as HTMLInputElement;
  $("btn-import-backup").addEventListener("click", () => {
    backupInput.value = "";
    backupInput.click();
  });
  backupInput.addEventListener("change", async () => {
    const file = backupInput.files?.[0];
    backupInput.value = "";
    if (!file) return;
    if (file.size > 256 * 1024) {
      setBackupMsg("⚠ 备份文件超过 256 KiB 上限，已拒绝读取", "error");
      return;
    }
    const importBtn = $("btn-import-backup") as HTMLButtonElement;
    importBtn.disabled = true;
    setBackupMsg("正在校验并恢复配置...", "info");
    try {
      const rawText = await file.text();
      let parsed: { format?: string; servers?: unknown[] };
      try {
        parsed = JSON.parse(rawText) as { format?: string; servers?: unknown[] };
      } catch {
        setBackupMsg("⚠ 文件不是合法的 JSON 格式", "error");
        return;
      }
      if (parsed.format !== "quietpulse-backup-v1" || !Array.isArray(parsed.servers)) {
        setBackupMsg("⚠ 备份格式不匹配（仅支持 quietpulse-backup-v1 脱敏备份文件）", "error");
        return;
      }
      const ok = window.confirm(
        `即将导入 ${parsed.servers.length} 条节点配置及非涉密通知设置。\n已有节点将按 ID 原地更新配置（保留原 Token 与流量记录），不存在的节点将新建并签发独立 Token。确定继续？`
      );
      if (!ok) {
        setBackupMsg("已取消导入", "info");
        return;
      }
      const resp = await fetch("/api/v1/backup/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawText,
      });
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      const res = (await resp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        updated?: number;
        created?: number;
        notify_restored?: boolean;
        error?: string;
      };
      if (!resp.ok || !res.ok) {
        setBackupMsg(`⚠ 导入失败：${res.error || `HTTP ${resp.status}`}`, "error");
        return;
      }
      await refreshOverview();
      await loadNotifySettingsForm(true);
      const createdNote =
        res.created && res.created > 0
          ? `（新创建的 ${res.created} 台节点请前往「节点接入与脚本」轮换/查看 Token 后再部署 Agent）`
          : "";
      setBackupMsg(
        `✓ 导入完成：原地更新 ${res.updated ?? 0} 台，新建 ${res.created ?? 0} 台${res.notify_restored ? "，已恢复非涉密告警设置" : ""}${createdNote}`,
        "ok"
      );
    } catch {
      setBackupMsg("⚠ 导入请求失败，请检查网络连接", "error");
    } finally {
      importBtn.disabled = false;
    }
  });
  $("btn-run-cron-manage").addEventListener("click", async () => {
    const btn = $("btn-run-cron-manage") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = "巡检与聚合执行中...";
    try {
      await fetch("/api/v1/cron/run", { method: "POST" });
      await refreshOverview();
      await loadNotifySettingsForm();
      btn.textContent = "✓ 已完成巡检与聚合";
    } catch {
      btn.textContent = "⚠ 执行失败";
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = "立即执行一次巡检与小时归档"), 1800);
    }
  });

  // Overview region filters
  document.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeFilter = (btn.dataset.filter || "all") as typeof activeFilter;
      document
        .querySelectorAll("[data-filter]")
        .forEach((b) => b.classList.toggle("active", b === btn));
      renderServersView();
    });
  });

  // Search by node name, region, ID, or notes (IME-safe)
  const searchInput = $("node-search") as HTMLInputElement;
  const clearSearchBtn = $("btn-clear-search");
  const syncSearch = () => {
    searchQuery = searchInput.value;
    clearSearchBtn.hidden = searchQuery.trim().length === 0;
    renderServersView();
  };
  searchInput.addEventListener("input", syncSearch);
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      syncSearch();
    } else if (e.key === "Escape" && searchInput.value) {
      e.preventDefault();
      searchInput.value = "";
      syncSearch();
    }
  });
  clearSearchBtn.addEventListener("click", () => {
    searchInput.value = "";
    syncSearch();
    searchInput.focus();
  });
  $("btn-reset-filters").addEventListener("click", () => {
    searchInput.value = "";
    searchQuery = "";
    clearSearchBtn.hidden = true;
    activeFilter = "all";
    document
      .querySelectorAll("[data-filter]")
      .forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.filter === "all"));
    renderServersView();
  });

  // Cards / Table switch
  $("mode-cards").addEventListener("click", () => {
    viewMode = "cards";
    $("mode-cards").classList.add("active");
    $("mode-table").classList.remove("active");
    renderServersView();
  });
  $("mode-table").addEventListener("click", () => {
    viewMode = "table";
    $("mode-table").classList.add("active");
    $("mode-cards").classList.remove("active");
    renderServersView();
  });

  // Quick single-use auto-enroll shortcut
  $("btn-quick-enroll").addEventListener("click", () => {
    switchTab("manage", "nodes");
    setTimeout(() => ($("enroll-preset-name") as HTMLInputElement).focus(), 50);
  });

  // Add server triggers
  ["btn-quick-add", "btn-empty-add", "btn-manage-add"].forEach((id) => {
    $(id).addEventListener("click", () => openEditorDialog(""));
  });

  // Generate / Copy / Revoke single-use auto-enroll command
  $("btn-create-enroll").addEventListener("click", async () => {
    const btn = $("btn-create-enroll") as HTMLButtonElement;
    btn.disabled = true;
    try {
      const presetName = ($("enroll-preset-name") as HTMLInputElement).value.trim();
      const ttlMinutes = Number(($("enroll-ttl") as HTMLSelectElement).value || "30");
      const resp = await fetch("/api/v1/enroll-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ttl_minutes: ttlMinutes, preset_name: presetName }),
      });
      const res = (await resp.json()) as {
        ok: boolean;
        id?: string;
        enroll_key?: string;
        hint?: string;
        preset_name?: string;
        expires_at?: number;
      };
      if (resp.ok && res.ok && res.id && res.enroll_key) {
        freshEnrollToken = {
          id: res.id,
          key: res.enroll_key,
          hint: res.hint || "",
          presetName: res.preset_name || "",
          expiresAt: res.expires_at || Math.floor(Date.now() / 1000) + ttlMinutes * 60,
        };
        ($("enroll-preset-name") as HTMLInputElement).value = "";
        await loadEnrollTokens();
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-copy-enroll").addEventListener("click", () => {
    const txt = $("enroll-cmd-pre").textContent || "";
    void copyTextWithFeedback($("btn-copy-enroll"), txt);
  });

  $("btn-revoke-fresh-enroll").addEventListener("click", async () => {
    if (!freshEnrollToken) return;
    const btn = $("btn-revoke-fresh-enroll") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fetch(`/api/v1/enroll-tokens/${encodeURIComponent(freshEnrollToken.id)}`, {
        method: "DELETE",
      });
      freshEnrollToken = null;
      await loadEnrollTokens();
    } finally {
      btn.disabled = false;
    }
  });

  // Auto-adjust default offline threshold when toggling Overseas vs Domestic in editor
  $("ed-domestic").addEventListener("change", () => {
    const isDom = ($("ed-domestic") as HTMLSelectElement).value === "1";
    const thInput = $("ed-threshold-min") as HTMLInputElement;
    if (($("ed-mode") as HTMLInputElement).value === "create") {
      thInput.value = isDom ? "12" : "3";
    }
  });

  // Quick-extend expiry date buttons (+1m / +3m / +1y with month-end clamping)
  (
    [
      ["btn-renew-1m", 1],
      ["btn-renew-3m", 3],
      ["btn-renew-1y", 12],
    ] as const
  ).forEach(([btnId, months]) => {
    $(btnId).addEventListener("click", () => {
      const input = $("ed-expiry-date") as HTMLInputElement;
      input.value = extendDateMonths(input.value, months);
    });
  });

  $("btn-editor-cancel").addEventListener("click", () => {
    void closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
  });

  // Save server (Create / Update)
  $("editor-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = $("btn-editor-submit") as HTMLButtonElement;
    const errEl = $("editor-error");
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    errEl.hidden = true;

    const mode = ($("ed-mode") as HTMLInputElement).value;
    const idVal = ($("ed-id") as HTMLInputElement).value.trim();
    const manualRaw = ($("ed-manual-gb") as HTMLInputElement).value.trim();

    const payload: Record<string, unknown> = {
      id: idVal || undefined,
      name: ($("ed-name") as HTMLInputElement).value.trim(),
      region_code: ($("ed-region-code") as HTMLInputElement).value.trim(),
      region_label: ($("ed-region-label") as HTMLInputElement).value.trim(),
      is_domestic: ($("ed-domestic") as HTMLSelectElement).value === "1",
      billing_mode: ($("ed-billing-mode") as HTMLSelectElement).value,
      billing_reset_day: Number(($("ed-reset-day") as HTMLInputElement).value),
      monthly_quota_gb: Number(($("ed-quota-gb") as HTMLInputElement).value),
      traffic_unit_base: Number(($("ed-unit-base") as HTMLSelectElement).value) === 1000 ? 1000 : 1024,
      billing_tz_offset_min: Number(($("ed-tz-offset") as HTMLSelectElement).value),
      exclude_from_total: ($("ed-exclude-total") as HTMLInputElement).checked,
      expiry_date: ($("ed-expiry-date") as HTMLInputElement).value.trim(),
      price_label: ($("ed-price-label") as HTMLInputElement).value.trim(),
      report_interval_sec: Number(($("ed-interval-sec") as HTMLInputElement).value),
      offline_threshold_sec: Number(($("ed-threshold-min") as HTMLInputElement).value) * 60,
      primary_nic: ($("ed-nic") as HTMLInputElement).value.trim(),
      notes: ($("ed-notes") as HTMLInputElement).value.trim(),
    };
    const sortOrderRaw = ($("ed-sort-order") as HTMLInputElement).value.trim();
    if (sortOrderRaw !== "") payload.sort_order = Number(sortOrderRaw);
    if (manualRaw !== "") payload.manual_used_gb = Number(manualRaw);

    const url = mode === "edit" ? `/api/v1/servers/${encodeURIComponent(idVal)}` : "/api/v1/servers";
    const method = mode === "edit" ? "PUT" : "POST";

    try {
      const resp = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        id?: string;
        token?: string;
        error?: string;
      };
      if (!resp.ok || !res.ok) {
        errEl.textContent = res.error || "保存失败";
        errEl.hidden = false;
        return;
      }

      if (res.id && res.token) {
        freshPlainTokens.set(res.id, res.token);
        scriptServerId = res.id;
      }

      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      await refreshOverview();
      if (mode === "create" && res.id) {
        openScriptDialog(res.id);
      }
    } catch {
      errEl.textContent = "保存请求失败，请检查网络连接";
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Delete server
  $("btn-delete-node").addEventListener("click", async () => {
    const btn = $("btn-delete-node") as HTMLButtonElement;
    if (btn.disabled) return;
    const idVal = ($("ed-id") as HTMLInputElement).value.trim();
    if (!idVal) return;
    if (!window.confirm(`确定要永久删除节点 "${idVal}" 及其所有历史监控数据吗？`)) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/servers/${encodeURIComponent(idVal)}`, { method: "DELETE" });
      if (!resp.ok) {
        const errEl = $("editor-error");
        errEl.textContent = "删除节点失败，请重试";
        errEl.hidden = false;
        return;
      }
      freshPlainTokens.delete(idVal);
      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      await refreshOverview();
    } catch {
      const errEl = $("editor-error");
      errEl.textContent = "删除请求失败，请检查网络连接";
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  // Script dialog: edit shortcut, rotate token & copy install/upgrade command
  $("btn-script-edit").addEventListener("click", async () => {
    const id = scriptServerId;
    if (!id) return;
    await closeDialogSmooth($("script-dialog") as HTMLDialogElement);
    openEditorDialog(id);
  });

  $("btn-rotate-token").addEventListener("click", async () => {
    const btn = $("btn-rotate-token") as HTMLButtonElement;
    if (btn.disabled || !scriptServerId) return;
    if (!window.confirm("轮换后旧 Token 将立即失效，需在对应 VPS 重新执行安装脚本更新 Token。确定继续？")) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/servers/${encodeURIComponent(scriptServerId)}/rotate-token`, {
        method: "POST",
      });
      const res = (await resp.json().catch(() => ({ ok: false, id: "" }))) as {
        ok: boolean;
        id: string;
        token?: string;
      };
      if (resp.ok && res.ok && res.token) {
        freshPlainTokens.set(res.id, res.token);
        await refreshOverview();
        renderScriptDialogContent(res.id);
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-copy-cmd").addEventListener("click", () => {
    const txt = $("installer-pre").textContent || "";
    void copyTextWithFeedback($("btn-copy-cmd"), txt);
  });

  // Detail dialog range pills & quick edit shortcut
  $("btn-detail-edit").addEventListener("click", async () => {
    const id = detailServerId;
    if (!id) return;
    await closeDialogSmooth($("detail-dialog") as HTMLDialogElement);
    openEditorDialog(id);
  });

  document.querySelectorAll<HTMLButtonElement>(".range-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      detailRange = (btn.dataset.range || "24h") as typeof detailRange;
      document
        .querySelectorAll(".range-pill")
        .forEach((b) => b.classList.toggle("active", b === btn));
      void loadDetailHistory();
    });
  });

  // Event category pills & manual cron trigger
  document.querySelectorAll<HTMLButtonElement>(".ev-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeEventCat = btn.dataset.evcat || "all";
      document.querySelectorAll(".ev-pill").forEach((b) => b.classList.toggle("active", b === btn));
      void loadAndRenderEvents();
    });
  });

  $("btn-run-cron").addEventListener("click", async () => {
    const btn = $("btn-run-cron") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = "巡检与聚合执行中...";
    try {
      await fetch("/api/v1/cron/run", { method: "POST" });
      await refreshOverview();
      await loadAndRenderEvents();
      btn.textContent = "✓ 已完成巡检与聚合";
    } catch {
      btn.textContent = "⚠ 执行失败";
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = "手动执行一次巡检与小时归档"), 1800);
    }
  });

  // Live binding/recipient validation & dirty-draft tracking in notification settings form
  [
    "cfg-notify-enabled",
    "cfg-notify-provider",
    "cfg-notify-from",
    "cfg-notify-to",
    "cfg-notify-wecom",
    "cfg-notify-telegram",
    "cfg-wecom-url",
    "cfg-tg-token",
    "cfg-tg-chat-id",
    "cfg-tg-api-base",
    "cfg-res-alerts-enabled",
    "cfg-res-cpu-pct",
    "cfg-res-cpu-min",
    "cfg-res-disk-pct",
    "cfg-res-swap-pct",
    "cfg-custom-report-origin",
  ].forEach((id) => {
    const el = $(id);
    const onDirty = () => {
      notifyFormDirty = true;
      renderNotifyBindingWarning();
    };
    el.addEventListener("change", onDirty);
    el.addEventListener("input", onDirty);
  });

  // Auto-open credential panel when toggling on an unconfigured IM channel
  $("cfg-notify-wecom").addEventListener("change", () => {
    const checked = ($("cfg-notify-wecom") as HTMLInputElement).checked;
    if (checked && cachedBindings && !cachedBindings.has_wecom) {
      ($("wecom-cred-details") as HTMLDetailsElement).open = true;
    }
  });
  $("cfg-notify-telegram").addEventListener("change", () => {
    const checked = ($("cfg-notify-telegram") as HTMLInputElement).checked;
    if (checked && cachedBindings && !cachedBindings.has_telegram) {
      ($("tg-cred-details") as HTMLDetailsElement).open = true;
    }
  });

  // Accessible show/hide toggles for write-only secret inputs
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-secret]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.toggleSecret;
      if (!targetId) return;
      const input = document.getElementById(targetId) as HTMLInputElement | null;
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.setAttribute("aria-pressed", String(!showing));
      btn.textContent = showing ? "显示" : "隐藏";
    });
  });

  // Clear panel-encrypted WeCom credential (falls back to Cloudflare Secret if present)
  $("btn-clear-wecom").addEventListener("click", async () => {
    const btn = $("btn-clear-wecom") as HTMLButtonElement;
    if (btn.disabled) return;
    const fallbackMsg = cachedBindings?.wecom_has_env
      ? "清除后将自动回退使用 Cloudflare 环境变量中的 WECOM_WEBHOOK_URL。"
      : "清除后需重新填写或配置 Cloudflare Secret 才能继续推送企业微信告警。";
    if (!window.confirm(`确定要清除面板中加密保存的企业微信 Webhook 吗？\n${fallbackMsg}`)) return;

    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearWecomWebhook: true }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) cachedBindings = res.bindings;
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-wecom-url");
        setNotifyMsg("✓ 已清除面板中保存的企业微信 Webhook 凭证", "ok");
        renderNotifyBindingWarning();
        void refreshOverview();
      } else {
        setNotifyMsg(`⚠ ${res.error || "清除失败"}`, "error");
      }
    } catch {
      setNotifyMsg("⚠ 清除请求失败，请检查网络连接", "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Clear panel-stored Telegram credentials (falls back to Cloudflare Secret if present)
  $("btn-clear-tg").addEventListener("click", async () => {
    const btn = $("btn-clear-tg") as HTMLButtonElement;
    if (btn.disabled) return;
    const fallbackMsg =
      cachedBindings?.tg_token_has_env || cachedBindings?.tg_chat_id_has_env
        ? "清除后将自动回退使用 Cloudflare 环境变量中的 Telegram Secret。"
        : "清除后需重新填写或配置 Cloudflare Secret 才能继续推送 Telegram 告警。";
    if (!window.confirm(`确定要清除面板中保存的 Telegram 凭证（Bot Token / Chat ID / 反代地址）吗？\n${fallbackMsg}`)) {
      return;
    }

    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearTgBotToken: true, clearTgChatId: true, tgApiBase: "" }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) cachedBindings = res.bindings;
        savedTgApiBase = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-tg-token");
        setNotifyMsg("✓ 已清除面板中保存的 Telegram 凭证", "ok");
        renderNotifyBindingWarning();
        void refreshOverview();
      } else {
        setNotifyMsg(`⚠ ${res.error || "清除失败"}`, "error");
      }
    } catch {
      setNotifyMsg("⚠ 清除请求失败，请检查网络连接", "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Notification settings form
  $("notify-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const saveBtn = $("btn-save-notify") as HTMLButtonElement;
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;

    const provider = ($("cfg-notify-provider") as HTMLSelectElement).value;
    const wecomWebhookUrl = ($("cfg-wecom-url") as HTMLInputElement).value.trim();
    const tgBotToken = ($("cfg-tg-token") as HTMLInputElement).value.trim();
    const tgChatId = ($("cfg-tg-chat-id") as HTMLInputElement).value.trim();
    const tgApiBase = ($("cfg-tg-api-base") as HTMLInputElement).value.trim();

    const payload: Record<string, unknown> = {
      enabled: ($("cfg-notify-enabled") as HTMLInputElement).checked,
      provider,
      wecomEnabled: ($("cfg-notify-wecom") as HTMLInputElement).checked,
      telegramEnabled: ($("cfg-notify-telegram") as HTMLInputElement).checked,
      tgChatId,
      tgApiBase,
      resourceAlertsEnabled: ($("cfg-res-alerts-enabled") as HTMLInputElement).checked,
      cpuAlertPct: Number(($("cfg-res-cpu-pct") as HTMLInputElement).value),
      cpuAlertMinutes: Number(($("cfg-res-cpu-min") as HTMLInputElement).value),
      diskAlertPct: Number(($("cfg-res-disk-pct") as HTMLInputElement).value),
      swapAlertPct: Number(($("cfg-res-swap-pct") as HTMLInputElement).value),
      customReportOrigin: ($("cfg-custom-report-origin") as HTMLInputElement).value.trim(),
    };
    if (provider !== "none") {
      payload.emailFrom = ($("cfg-notify-from") as HTMLInputElement).value.trim();
      payload.emailTo = ($("cfg-notify-to") as HTMLInputElement).value.trim();
    }
    if (wecomWebhookUrl) payload.wecomWebhookUrl = wecomWebhookUrl;
    if (tgBotToken) payload.tgBotToken = tgBotToken;

    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) cachedBindings = res.bindings;
        savedTgApiBase = (res.notify?.tgApiBase || "").trim().replace(/\/+$/, "");
        customReportOrigin = (res.notify?.customReportOrigin || "").trim().replace(/\/+$/, "");
        // Clear write-only plaintext secret drafts from DOM immediately after encrypted save
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = res.notify?.tgChatId || "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = res.notify?.tgApiBase || "";
        ($("cfg-res-alerts-enabled") as HTMLInputElement).checked = Boolean(
          res.notify?.resourceAlertsEnabled
        );
        ($("cfg-res-cpu-pct") as HTMLInputElement).value = String(res.notify?.cpuAlertPct ?? 90);
        ($("cfg-res-cpu-min") as HTMLInputElement).value = String(res.notify?.cpuAlertMinutes ?? 5);
        ($("cfg-res-disk-pct") as HTMLInputElement).value = String(res.notify?.diskAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(res.notify?.swapAlertPct ?? 85);
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          res.notify?.customReportOrigin || "";
        resetSecretVisibility("cfg-wecom-url");
        resetSecretVisibility("cfg-tg-token");
        notifyFormDirty = false;
        notifySettingsLoaded = true;
        setNotifyMsg(
          wecomWebhookUrl || tgBotToken
            ? "✓ 告警通知配置已保存（新凭证已 AES-256-GCM 加密落库，输入框已清空）"
            : "✓ 告警通知配置已保存",
          "ok"
        );
        renderNotifyBindingWarning();
        renderSystemCheatsheet();
        renderEnrollSection();
        void refreshOverview();
      } else {
        setNotifyMsg(`⚠ ${res.error || "保存失败"}`, "error");
      }
    } catch {
      setNotifyMsg("⚠ 保存请求失败，请检查网络连接", "error");
    } finally {
      saveBtn.disabled = false;
    }
  });

  $("btn-test-notify").addEventListener("click", async () => {
    const testBtn = $("btn-test-notify") as HTMLButtonElement;
    if (testBtn.disabled) return;
    if (notifyFormDirty) {
      setNotifyMsg("⚠ 表单存在未保存的修改，请先点击「保存通知设置」落库后再发送测试通知", "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    testBtn.disabled = true;
    setNotifyMsg("正在发送测试通知...", "info");
    try {
      const resp = await fetch("/api/v1/notify/test", { method: "POST" });
      const data = (await resp.json().catch(() => null)) as {
        ok: boolean;
        result?: {
          sent: boolean;
          channel: string;
          error?: string;
          channels?: Array<{ channel: string; sent: boolean; error?: string }>;
        };
      } | null;
      if (!data || !data.result) {
        setNotifyMsg("⚠ 测试通知响应异常，请重试", "error");
        return;
      }
      if (data.result.sent && !data.result.error) {
        setNotifyMsg(
          `✓ 测试通知已通过 [${data.result.channel}] 全部成功发出（已记录至事件日志）`,
          "ok"
        );
      } else if (data.result.sent && data.result.error) {
        setNotifyMsg(
          `⚠ 部分通道已发出 [${data.result.channel}]，${data.result.error}`,
          "warn"
        );
      } else {
        setNotifyMsg(
          `⚠ 发送未成功 (${data.result.channel}): ${data.result.error || "请检查密钥或收件箱"}`,
          "error"
        );
      }
    } catch {
      setNotifyMsg("⚠ 测试请求发送失败，请检查网络连接", "error");
    } finally {
      testBtn.disabled = false;
    }
  });

  // Manual refresh, pause/resume live polling, dev banner dismiss & Logout
  try {
    autoRefreshPaused = localStorage.getItem("qp-live-paused") === "1";
  } catch {
    autoRefreshPaused = false;
  }
  syncLiveControlUi();

  $("btn-dismiss-dev-warn")?.addEventListener("click", () => {
    $("top-dev-warning").hidden = true;
  });
  $("btn-refresh").addEventListener("click", () => void refreshOverview());
  $("btn-toggle-live").addEventListener("click", () => {
    autoRefreshPaused = !autoRefreshPaused;
    try {
      localStorage.setItem("qp-live-paused", autoRefreshPaused ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    if (!autoRefreshPaused) {
      countdownSec = 30;
      syncLiveControlUi();
      void refreshOverview();
    } else {
      syncLiveControlUi();
    }
  });
  $("btn-logout").addEventListener("click", async () => {
    const btn = $("btn-logout") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fetch("/api/v1/auth/logout", { method: "POST" });
    } catch {
      // Lock UI immediately even if network call fails
    } finally {
      btn.disabled = false;
      showAuthScreen(false);
    }
  });

  // Auth login form
  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = $("auth-submit") as HTMLButtonElement;
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    const pwd = ($("auth-password") as HTMLInputElement).value;
    const errEl = $("auth-error");
    errEl.hidden = true;

    try {
      const resp = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwd }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        error?: string;
      };
      if (!resp.ok || !res.ok) {
        errEl.textContent = res.error || "登录失败";
        errEl.hidden = false;
        return;
      }
      ($("auth-password") as HTMLInputElement).value = "";
      showAppShell();
      await refreshOverview();
    } catch {
      errEl.textContent = "登录请求失败，请检查网络连接";
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Initial auth check
  const authCheck = await fetch("/api/v1/auth/check");
  const authData = (await authCheck.json()) as {
    authenticated: boolean;
    password_configured?: boolean;
    default_dev_password: boolean;
  };

  if (!authData.authenticated) {
    showAuthScreen(authData.default_dev_password, authData.password_configured ?? true);
  } else {
    showAppShell();
    await refreshOverview();
  }

  // Refresh immediately when returning to a backgrounded tab after >= 15s
  document.addEventListener("visibilitychange", () => {
    if (
      !document.hidden &&
      !$("app-shell").hidden &&
      !autoRefreshPaused &&
      !isRefreshingOverview &&
      Date.now() - lastOverviewFetchedAtMs >= 15_000
    ) {
      void refreshOverview();
    }
  });

  // 30-second gentle polling timer (paused when user pauses live mode, drags cards, or request in flight)
  setInterval(() => {
    if ($("app-shell").hidden || document.hidden || isDraggingCard || autoRefreshPaused || isRefreshingOverview) {
      return;
    }
    countdownSec -= 1;
    if (countdownSec <= 0) {
      countdownSec = 30;
      void refreshOverview();
    } else {
      $("refresh-label").textContent = `${countdownSec}s`;
    }
  }, 1000);
}

void bootstrap();
