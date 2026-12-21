import {
  buildCardSparklineSvg,
  buildRadialGaugeSvg,
  renderInteractiveCpuChart,
  renderInteractiveTrafficChart,
} from "./charts";
import {
  DEFAULT_FX_RATES_TO_CNY,
  billingModeLabel,
  buildUpgradeCommand,
  bytesPerTrafficGB,
  compareSemver,
  computeFleetFinOpsSummary,
  copyTextWithFeedback,
  describeResourceAlertMask,
  esc,
  extendDateMonths,
  fmtAgo,
  fmtBytesCompact,
  fmtGB,
  fmtMuteRemaining,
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
  type CurrencyCode,
} from "./format";
import {
  applyStaticDomTranslations,
  getLocale,
  isEn,
  setLocaleChoice,
  tr,
} from "./i18n";
import { announceReorder, initCardReorderDelegation } from "./reorder";
import type {
  ClientServer,
  CronHealthInfo,
  EnrollTokenItem,
  EventRecord,
  ExtraVaultChannelKey,
  HistoryPoint,
  NotifyBindings,
  OverviewResponse,
  PasskeyPublicItem,
  ProjectMeta,
  SettingsResponse,
  UpdateCheckResponse,
} from "./types";

// Application State
let serversCache: ClientServer[] = [];
let lastOverviewData: OverviewResponse | null = null;
let passkeysCache: PasskeyPublicItem[] = [];
const PASSKEY_HINT_STORAGE_KEY = "qp-passkey-bound";
let serverTimeSec = Math.floor(Date.now() / 1000);
let workerVersion = "1.4.2";
let projectMeta: ProjectMeta = {
  update_check_enabled: true,
  repo: "yfladgit/QuietPulse",
  repo_url: "https://github.com/yfladgit/QuietPulse",
  releases_url: "https://github.com/yfladgit/QuietPulse/releases",
  docs_url: "https://yfladgit.github.io/QuietPulse/",
  license: "MIT",
};
let lastUpdateCheck: UpdateCheckResponse | null = null;
let lastCronHealth: CronHealthInfo | undefined;
let eventsRequestSeq = 0;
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
  if (active.dataset.muteId) return `${prefix}[data-mute-id="${cssEscapeAttr(active.dataset.muteId)}"]`;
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

// ---------------- Offline FinOps FX Helpers ----------------

const FX_STORAGE_KEY = "qp-finops-fx";

function loadCustomFxRates(): Record<CurrencyCode, number> {
  const base = { ...DEFAULT_FX_RATES_TO_CNY };
  try {
    const raw = localStorage.getItem(FX_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<Record<CurrencyCode, unknown>>;
    (["USD", "EUR", "HKD", "GBP", "JPY"] as const).forEach((code) => {
      const n = Number(parsed[code]);
      if (Number.isFinite(n) && n > 0 && n <= 200) {
        base[code] = n;
      }
    });
  } catch {
    // ignore storage restrictions
  }
  return base;
}

function renderFinOpsStrip(servers: ClientServer[]): void {
  const strip = $("finops-strip");
  if (!servers || servers.length === 0) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }

  const fx = loadCustomFxRates();
  const fin = computeFleetFinOpsSummary(servers, fx);
  if (fin.pricedCount === 0 && fin.freeCount === 0 && fin.renewals30dCount === 0) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }

  const renewalTooltip =
    fin.renewals30dNodes.length > 0
      ? fin.renewals30dNodes
          .map(
            (n) =>
              `${n.name} (${
                n.daysLeft < 0
                  ? tr(`逾期${Math.abs(n.daysLeft)}天`, `${Math.abs(n.daysLeft)}d overdue`)
                  : n.daysLeft === 0
                    ? tr("今日", "today")
                    : tr(`${n.daysLeft}天`, `${n.daysLeft}d`)
              } · ${n.priceLabel})`
          )
          .join(" / ")
      : tr("未来 30 天无到期节点", "No renewals due within 30 days");

  const renewalText =
    fin.renewals30dCount > 0
      ? tr(
          `${fin.renewals30dCount} 台${fin.renewals30dAmountCny > 0 ? ` (约 ¥${fin.renewals30dAmountCny.toFixed(0)})` : ""}`,
          `${fin.renewals30dCount} due${fin.renewals30dAmountCny > 0 ? ` (~¥${fin.renewals30dAmountCny.toFixed(0)})` : ""}`
        )
      : tr("0 台", "0");

  strip.hidden = false;
  strip.innerHTML = `
    <div class="qp-finops-metrics">
      <span class="qp-finops-item">
        <span>${tr("FinOps 折合月均成本", "FinOps Est. Monthly")}</span>
        <strong>¥${fin.monthlyTotalCny.toFixed(2)}/${tr("月", "mo")}</strong>
      </span>
      <span class="qp-finops-sep">·</span>
      <span class="qp-finops-item">
        <span>${tr("年总持有", "Annual Run-Rate")}</span>
        <strong>¥${fin.yearlyTotalCny.toFixed(0)}/${tr("年", "yr")}</strong>
        <span class="qp-muted-xs">(${tr(
          `${fin.pricedCount}台计费${fin.freeCount > 0 ? ` + ${fin.freeCount}台免费` : ""}${fin.unlabeledCount > 0 ? ` · ${fin.unlabeledCount}台未标价` : ""}`,
          `${fin.pricedCount} paid${fin.freeCount > 0 ? ` + ${fin.freeCount} free` : ""}${fin.unlabeledCount > 0 ? ` · ${fin.unlabeledCount} unlabeled` : ""}`
        )})</span>
      </span>
      <span class="qp-finops-sep">·</span>
      <span class="qp-finops-item ${fin.renewals30dCount > 0 ? "is-warn" : ""}" title="${esc(renewalTooltip)}">
        <span>${tr("30天内待续费", "Due <=30d")}</span>
        <strong>${esc(renewalText)}</strong>
      </span>
    </div>
    <div class="qp-finops-actions">
      <span class="qp-muted-xs qp-mono">USD=${fx.USD} · EUR=${fx.EUR} · HKD=${fx.HKD}</span>
      <button type="button" class="qp-mini-action" data-open-fx="1">${tr("离线汇率微调", "FX Rates")}</button>
    </div>
  `;
}

async function setServerMuteMinutes(serverId: string, minutes: number): Promise<void> {
  if (!serverId) return;
  try {
    const resp = await fetch(`/api/v1/servers/${encodeURIComponent(serverId)}/mute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes }),
    });
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (resp.ok) {
      await refreshOverview();
      if (activeTab === "events") {
        void loadAndRenderEvents();
      }
    }
  } catch {
    // ignore transient network error
  }
}

// ---------------- Rendering Overview Dashboard ----------------

function renderHeroKpis(data: OverviewResponse): void {
  const srvs = data.servers;
  renderFinOpsStrip(srvs);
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
  if (notify.wecom_enabled) activeChannelParts.push(tr("企微", "WeCom"));
  if (notify.telegram_enabled) activeChannelParts.push("TG");
  if (notify.bark_enabled) activeChannelParts.push("Bark");
  if (notify.feishu_enabled) activeChannelParts.push(tr("飞书", "Feishu"));
  if (notify.dingtalk_enabled) activeChannelParts.push(tr("钉钉", "DingTalk"));
  if (notify.discord_enabled) activeChannelParts.push("Discord");
  if (notify.ntfy_enabled) activeChannelParts.push("Ntfy");
  const activeChannelSummary =
    activeChannelParts.length > 0 ? activeChannelParts.join("+") : tr("未启用", "None");

  const notifyIssue =
    notify.enabled && notify.config_ready === false && notify.config_issue
      ? notify.config_issue
      : notify.enabled && !notify.email_to && notify.provider !== "console" && notify.provider !== "none"
        ? tr("未配置收件邮箱", "Missing recipient email")
        : "";
  const notifyFootHtml = notifyIssue
    ? `<button type="button" class="qp-kpi-warn-btn" data-jump-notify="1" title="${tr("点击前往配置告警通道", "Configure alert channels")}">⚠ ${esc(notifyIssue)}</button>`
    : `<span class="qp-mono">${esc(notify.enabled ? activeChannelSummary : tr("告警已停用", "Alerts Off"))}</span>`;

  $("kpi-strip").innerHTML = `
    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">${tr("集群在线态势", "Fleet Availability")}</span>
        <span class="qp-kpi-icon" style="background: rgba(16,185,129,0.14); color: var(--c-emerald);">●</span>
      </div>
      <div class="qp-kpi-val">${online} <span style="font-size: 0.95rem; color: var(--fg-muted); font-weight: 500;">/ ${total} ${tr("在线", "Online")}</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${onlineRatio}%; background: var(--c-emerald);"></div>
        ${offline > 0 ? `<div class="qp-mini-fill" style="inline-size: ${(offline / Math.max(1, total)) * 100}%; background: var(--c-rose);"></div>` : ""}
      </div>
      <div class="qp-kpi-foot">
        <span>${tr(`海外 ${overseasOnline}/${overseasTotal} · 国内 ${cnOnline}/${cnTotal}`, `Overseas ${overseasOnline}/${overseasTotal} · CN ${cnOnline}/${cnTotal}`)}</span>
        <span class="qp-mono" style="color: ${offline > 0 ? "var(--c-rose)" : "var(--c-emerald)"}">${offline > 0 ? tr(`${offline} 台失联`, `${offline} Offline`) : tr("全员健康", "All Healthy")}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">${tr("集群实时总吞吐", "Live Aggregate Throughput")}</span>
        <span class="qp-kpi-icon" style="background: rgba(6,182,212,0.14); color: var(--c-cyan);">⇄</span>
      </div>
      <div class="qp-kpi-val" style="font-size: 1.22rem;">
        <span class="qp-rate-rx">↓ ${fmtRate(totalRxRate)}</span>
      </div>
      <div class="qp-kpi-foot">
        <span class="qp-mono qp-rate-tx">↑ ${fmtRate(totalTxRate)} ${tr("出站", "TX")}</span>
        <span>${tr("60s 采样均速", "60s Avg Rate")}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">${tr("当月计费流量池", "Monthly Traffic Pool")}${excludedCount > 0 ? tr(` (已排除 ${excludedCount} 台)`, ` (${excludedCount} excl.)`) : ""}</span>
        <span class="qp-kpi-icon" style="background: rgba(139,92,246,0.14); color: var(--c-violet);">◈</span>
      </div>
      <div class="qp-kpi-val">${totalBillableText} <span style="font-size: 0.9rem; color: var(--fg-muted); font-weight: 500;">/ ${totalQuotaGB} GB</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${poolPct.toFixed(1)}%; background: linear-gradient(90deg, var(--c-cyan), var(--c-indigo));"></div>
      </div>
      <div class="qp-kpi-foot">
        <span>${tr("最高占比", "Highest")}: ${topTrafficNode ? esc(topTrafficNode.name) : "—"}</span>
        <span class="qp-mono">${topTrafficNode ? `${topTrafficNode.traffic_pct}%` : "0%"}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <div class="qp-kpi-top">
        <span class="qp-kpi-label">${tr("CF D1 免费配额预估", "CF D1 Free Quota Est.")}</span>
        <span class="qp-kpi-icon" style="background: rgba(99,102,241,0.14); color: var(--c-indigo);">⚡</span>
      </div>
      <div class="qp-kpi-val">${d1.writes_pct}% <span style="font-size: 0.9rem; color: var(--fg-muted); font-weight: 500;">${tr("日写入占比", "Daily Writes")}</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${Math.min(100, d1.writes_pct)}%; background: ${d1.writes_pct >= 85 ? "var(--c-amber)" : "var(--c-indigo)"};"></div>
      </div>
      <div class="qp-kpi-foot">
        <span>${tr(`日扫描读: ${d1.reads_pct}% (5M上限)`, `Reads: ${d1.reads_pct}% of 5M`)}</span>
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
      let diskPct =
        s.disk_total_bytes > 0
          ? Math.min(100, Math.round((s.disk_used_bytes / s.disk_total_bytes) * 1000) / 10)
          : 0;
      if (s.disk_mounts && s.disk_mounts.length > 1) {
        for (const m of s.disk_mounts) {
          if (m.total_bytes > 0) {
            const mp = Math.min(100, Math.round((m.used_bytes / m.total_bytes) * 1000) / 10);
            if (mp > diskPct) diskPct = mp;
          }
        }
      }

      const statusClass = isOff
        ? "qp-status-offline"
        : isPending
          ? "qp-status-pending"
          : "qp-status-online";
      const statusLabel = isOff
        ? `✕ ${tr("离线", "Offline")} · ${fmtAgo(s.last_seen_at, serverTimeSec)}`
        : isPending
          ? tr("○ 待首次上报", "○ Pending")
          : `● ${fmtAgo(s.last_seen_at, serverTimeSec)}`;

      const quotaFillClass = s.traffic_pct >= 92 ? "crit" : s.traffic_pct >= 80 ? "warn" : "";

      let expiryText = s.price_label
        ? `${tr("长期有效", "Permanent")} · ${esc(s.price_label)}`
        : tr("长期有效", "Permanent");
      let expiryWarn = false;
      if (s.days_until_expiry !== null) {
        expiryWarn = s.days_until_expiry <= 7;
        const dTxt =
          s.days_until_expiry < 0
            ? tr(`已过期 ${Math.abs(s.days_until_expiry)} 天`, `${Math.abs(s.days_until_expiry)}d overdue`)
            : s.days_until_expiry === 0
              ? tr("今日到期", "Due today")
              : tr(`${s.days_until_expiry} 天后到期`, `Due in ${s.days_until_expiry}d`);
        expiryText = `${expiryWarn ? "⚠ " : "⏳ "}${dTxt}${s.price_label ? ` · ${esc(s.price_label)}` : ""}`;
      }

      const subInfo = isPending
        ? esc(s.notes || tr("复制部署脚本到服务器即可激活心跳", "Run deploy script on host to activate"))
        : `${esc(shortOsName(s.os_info))}${s.arch ? ` · ${esc(s.arch)}` : ""} · ${tr("运行", "Up")} ${fmtUptime(s.uptime_sec)}`;

      const latestCpuPeak =
        s.sparkline.length > 0
          ? Math.max(...s.sparkline.map((p) => p.c)).toFixed(1)
          : s.cpu_pct.toFixed(1);
      const unitLabel = trafficUnitLabel(s.traffic_unit_base);
      const muteRem = fmtMuteRemaining(s.muted_until, serverTimeSec);
      const isMuted = Boolean(muteRem);
      const resAlerts = describeResourceAlertMask(s.resource_alert_mask);
      const chipParts: string[] = [];
      if (isMuted) {
        chipParts.push(`<span class="qp-res-alert-chip muted" title="${tr("维护静音期内暂停外部告警推送，数据采集与流量累计保持 100% 正常", "Alerts muted; telemetry & billing stay 100% active")}">🔕 ${tr(`维护静音剩 ${esc(muteRem)}`, `Muted (${esc(muteRem)})`)}</span>`);
      }
      if ((s.oom_kills || 0) > 0) {
        chipParts.push(`<span class="qp-res-alert-chip crit" title="${tr("本次启动周期内核发生过 OOM 强杀进程", "Kernel OOM kill(s) recorded this boot")}">🚨 ${tr("内核 OOM", "Kernel OOM")} ×${s.oom_kills}</span>`);
      }
      for (const a of resAlerts) {
        chipParts.push(`<span class="qp-res-alert-chip">⚠ ${esc(a)}</span>`);
      }
      const resAlertStripHtml =
        chipParts.length > 0 ? `<div class="qp-res-alert-strip">${chipParts.join("")}</div>` : "";
      const tcpSnippet =
        !isOff && !isPending && (s.tcp_inuse || 0) > 0 ? ` · TCP ${s.tcp_inuse}` : "";
      const diskSubTitle =
        s.disk_mounts && s.disk_mounts.length > 1
          ? tr(`磁盘(${s.disk_mounts.length}挂载)`, `Disk(${s.disk_mounts.length})`)
          : tr("磁盘", "Disk");

      return `
        <article class="qp-node-card" data-state="${cardState}" data-server-id="${esc(s.id)}" data-detail-id="${esc(s.id)}">
          <div class="qp-node-top">
            <div class="qp-region-emblem ${regionEmblemClass(s.region_code)}">
              <span>${esc(s.region_code || "VPS")}</span>
            </div>
            <h2 class="qp-node-name" title="${esc(s.name)}">${esc(s.name)}</h2>
            <div class="qp-node-top-right">
              <span class="qp-status-pill ${statusClass}">${statusLabel}</span>
              <button type="button" class="qp-drag-handle" data-drag-id="${esc(s.id)}" aria-label="${tr(`拖动或按方向键调整 ${esc(s.name)} 排序`, `Reorder ${esc(s.name)}`)}" title="${tr("拖动调整排序（选中后可用 ←/→ 方向键移动）", "Drag or use Arrow keys to reorder")}">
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
                  <span class="qp-ring-title">${tr("内存", "RAM")}</span>
                  <span class="qp-ring-val">${isOff || isPending ? "—" : `${memPct.toFixed(0)}%`}</span>
                  <span class="qp-ring-sub">${fmtBytesCompact(s.mem_used_bytes)}/${fmtBytesCompact(s.mem_total_bytes)}</span>
                </div>
              </div>

              <div class="qp-ring-item">
                ${buildRadialGaugeSvg(isOff ? 0 : diskPct, gaugeStrokeColor(diskPct))}
                <div class="qp-ring-meta">
                  <span class="qp-ring-title">${diskSubTitle}</span>
                  <span class="qp-ring-val">${isOff || isPending ? "—" : `${diskPct.toFixed(0)}%`}</span>
                  <span class="qp-ring-sub">${fmtBytesCompact(s.disk_used_bytes)}/${fmtBytesCompact(s.disk_total_bytes)}</span>
                </div>
              </div>
            </div>

            <div class="qp-spark-wrap">
              <div class="qp-spark-head">
                <span>${tr(`近期负载脉搏 (${s.sparkline.length} 点)`, `Load Pulse (${s.sparkline.length} pts)`)}</span>
                <span>${tr("峰值", "Peak")} ${latestCpuPeak}%${tcpSnippet}${s.swap_total_bytes > 0 ? ` · Swap ${fmtBytesCompact(s.swap_used_bytes)}` : ""}</span>
              </div>
              ${buildCardSparklineSvg(s.id, s.sparkline, isOff)}
            </div>
          </div>

          <div class="qp-traffic-box">
            <div class="qp-rate-row">
              <span style="color: var(--fg-muted)">${tr("近 1m 速率", "1m Rate")}</span>
              <span class="qp-rate-badges">
                <span class="qp-rate-rx">↓ ${isOff ? "0 B/s" : fmtRate(s.rx_rate_bps)}</span>
                <span class="qp-rate-tx">↑ ${isOff ? "0 B/s" : fmtRate(s.tx_rate_bps)}</span>
              </span>
            </div>

            <div class="qp-quota-row">
              <span style="color: var(--fg-muted)">
                ${billingModeLabel(s.billing_mode)} · ${tr(`${s.billing_reset_day}日重置`, `Day ${s.billing_reset_day}`)}${s.exclude_from_total ? tr(" · 独立池", " · Excl.") : ""}
              </span>
              <span class="qp-mono" style="font-weight: 600; color: ${s.traffic_pct >= 80 ? "var(--c-amber)" : "var(--fg)"}">
                ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${unitLabel} (${s.traffic_pct}%)
              </span>
            </div>

            <div class="qp-quota-bar" title="${tr(`已消耗 ${s.traffic_pct}%，距离下次重置还有 ${s.days_until_reset} 天`, `${s.traffic_pct}% used, resets in ${s.days_until_reset}d`)}">
              <div class="qp-quota-fill ${quotaFillClass}" style="inline-size: ${s.traffic_pct}%"></div>
              <div class="qp-quota-tick80" aria-hidden="true"></div>
            </div>
          </div>

          ${resAlertStripHtml}
          ${s.notes && !isPending ? `<div class="qp-node-note" title="${esc(s.notes)}">${tr("备注：", "Note: ")}${esc(s.notes)}</div>` : ""}

          <div class="qp-node-foot">
            <span class="qp-expiry-chip ${expiryWarn ? "warn" : ""}">${expiryText}</span>
            <div class="qp-card-actions">
              <button type="button" class="qp-mini-action ${isMuted ? "qp-mini-muted-active" : ""}" data-mute-id="${esc(s.id)}" data-mute-mins="${isMuted ? "0" : "60"}" title="${isMuted ? tr("点击立即解除维护静音", "Unmute alerts now") : tr("一键开启 1 小时维护静音（详情弹窗可选 6h / 24h）", "Mute alerts for 1h (6h/24h available in details)")}">${isMuted ? tr("解除静音", "Unmute") : tr("静音1h", "Mute 1h")}</button>
              <button type="button" class="qp-mini-action" data-edit-id="${esc(s.id)}" aria-label="${tr(`配置 ${esc(s.name)}`, `Edit ${esc(s.name)}`)}">${tr("配置", "Edit")}</button>
              <button type="button" class="qp-mini-action" data-script-id="${esc(s.id)}" aria-label="${tr(`脚本 — ${esc(s.name)}`, `Script — ${esc(s.name)}`)}">${tr("脚本", "Script")}</button>
              <button type="button" class="qp-mini-action qp-mini-trend" data-trend-id="${esc(s.id)}" aria-label="${tr(`趋势 — 查看 ${esc(s.name)} 历史图表`, `Charts — ${esc(s.name)}`)}">${tr("趋势 →", "Charts →")}</button>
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
          ? tr("长期", "Perpetual")
          : s.days_until_expiry < 0
            ? tr(`已过期 ${Math.abs(s.days_until_expiry)} 天`, `Expired ${Math.abs(s.days_until_expiry)}d`)
            : s.days_until_expiry === 0
              ? tr("今日到期", "Due today")
              : tr(`${s.days_until_expiry} 天`, `${s.days_until_expiry}d`);

      return `
        <tr class="clickable" data-detail-id="${esc(s.id)}">
          <td data-label="${tr("服务器 / 区域", "Server / Region")}" class="qp-td-lead">
            <div class="qp-td-main">
              <strong>${esc(s.name)}</strong>
              <span style="color: var(--fg-muted); font-size: 0.75rem;"> (${esc(s.region_code)}${s.region_label ? `·${esc(s.region_label)}` : ""}${s.mem_total_bytes > 0 ? ` · ${s.cpu_cores || 1}C/${fmtBytesCompact(s.mem_total_bytes)}` : ""})</span>
              ${s.notes ? `<div class="qp-muted-xs" style="margin-top: 0.12rem;">${esc(s.notes)}</div>` : ""}
            </div>
          </td>
          <td data-label="${tr("状态 / 心跳", "Status / Heartbeat")}" class="qp-mono qp-nowrap-cell">
            <span style="color: ${isOff ? "var(--c-rose)" : isPending ? "var(--fg-muted)" : "var(--c-emerald)"}">
              ${isOff ? tr("✕ 离线", "✕ Offline") : isPending ? tr("○ 待上报", "○ Pending") : tr("● 在线", "● Online")}
            </span>
            <span style="color: var(--fg-muted)"> · ${fmtAgo(s.last_seen_at, serverTimeSec)}</span>
          </td>
          <td data-label="CPU (Load)" class="num qp-mono qp-nowrap-cell">${isOff || isPending ? "—" : `${s.cpu_pct.toFixed(1)}% (${s.load_1.toFixed(2)})`}</td>
          <td data-label="${tr("内存", "Memory")}" class="num qp-mono qp-nowrap-cell">${isOff || isPending ? "—" : `${memPct}%`}</td>
          <td data-label="${tr("磁盘", "Disk")}" class="num qp-mono qp-nowrap-cell">${isOff || isPending ? "—" : `${diskPct}%`}</td>
          <td data-label="${tr("近1m均速", "1m Avg Rate")}" class="num qp-mono qp-rate-cell">↓${isOff || isPending ? "0 B/s" : fmtRate(s.rx_rate_bps)} ↑${isOff || isPending ? "0 B/s" : fmtRate(s.tx_rate_bps)}</td>
          <td data-label="${tr("月度计费流量", "Monthly Quota")}" class="qp-mono qp-nowrap-cell">
            <span style="color: ${s.traffic_pct >= 80 ? "var(--c-amber)" : "var(--fg)"}">
              ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${trafficUnitLabel(s.traffic_unit_base)} (${s.traffic_pct}%)
            </span>
          </td>
          <td data-label="${tr("续费到期", "Expiry")}" class="num qp-mono qp-nowrap-cell" style="${s.days_until_expiry !== null && s.days_until_expiry <= 7 ? "color: var(--c-amber); font-weight: 700;" : ""}">${expStr}</td>
          <td data-label="${tr("操作", "Actions")}" class="num">
            <div class="qp-table-actions">
              <button type="button" class="qp-mini-action" data-edit-id="${esc(s.id)}" aria-label="${tr(`配置 ${esc(s.name)}`, `Edit ${esc(s.name)}`)}">${tr("配置", "Edit")}</button>
              <button type="button" class="qp-mini-action" data-script-id="${esc(s.id)}" aria-label="${tr(`脚本 — ${esc(s.name)}`, `Script — ${esc(s.name)}`)}">${tr("脚本", "Script")}</button>
              <button type="button" class="qp-mini-action qp-mini-trend" data-trend-id="${esc(s.id)}" aria-label="${tr(`趋势 — 查看 ${esc(s.name)} 历史图表`, `Charts — ${esc(s.name)}`)}">${tr("趋势", "Charts")}</button>
            </div>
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

  const muteRem = fmtMuteRemaining(srv.muted_until, serverTimeSec);
  const muteBox = $("detail-mute-controls");
  if (muteRem) {
    muteBox.innerHTML = `
      <button type="button" class="qp-btn qp-btn-ghost qp-btn-sm qp-mini-muted-active" data-detail-mute="0" title="点击立即恢复该节点的外部告警推送">
        🔕 静音中 (${esc(muteRem)}) · 解除
      </button>
    `;
  } else {
    muteBox.innerHTML = `
      <button type="button" class="qp-mini-action" data-detail-mute="60" title="暂停该机告警推送 1 小时（数据照常精准入库）">静音 1h</button>
      <button type="button" class="qp-mini-action" data-detail-mute="360" title="暂停该机告警推送 6 小时">6h</button>
      <button type="button" class="qp-mini-action" data-detail-mute="1440" title="暂停该机告警推送 24 小时">24h</button>
    `;
  }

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

  const diskMountsHtml =
    srv.disk_mounts && srv.disk_mounts.length > 1
      ? `<div class="qp-mount-chips" style="margin-top:0.28rem;">${srv.disk_mounts
          .map((m) => {
            const mp = m.total_bytes > 0 ? Math.min(100, (m.used_bytes / m.total_bytes) * 100) : 0;
            return `<span class="qp-mount-chip ${mp >= 85 ? "warn" : ""}">${esc(m.path)} ${fmtBytesCompact(m.used_bytes)}/${fmtBytesCompact(m.total_bytes)} (${mp.toFixed(0)}%)</span>`;
          })
          .join("")}</div>`
      : "";

  const diskHtml =
    srv.disk_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.disk_used_bytes)} / ${fmtBytesCompact(srv.disk_total_bytes)}</span> <span class="qp-spec-muted">(${diskPct.toFixed(1)}%)</span>${diskMountsHtml}`
      : `<span class="qp-spec-muted">—</span>`;

  const tcpHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : (srv.tcp_inuse || 0) > 0 || (srv.tcp_tw || 0) > 0
      ? `${srv.tcp_inuse || 0} 活跃 <span class="qp-spec-muted">· ${srv.tcp_tw || 0} TIME_WAIT${srv.tcp_orphan ? ` · ${srv.tcp_orphan} Orphan` : ""}</span>`
      : `<span class="qp-spec-muted">0 (或待升级 v1.4 Agent)</span>`;

  const verRaw = (srv.agent_version || "").trim();
  const isPreV14 = Boolean(verRaw && compareSemver(verRaw, "1.4.0") < 0);
  const oomRaw = typeof srv.oom_kills === "number" ? srv.oom_kills : -1;
  const oomHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : oomRaw < 0 || (isPreV14 && oomRaw === 0)
      ? `<span class="qp-spec-muted">${tr("待升级 v1.4+ Agent", "Upgrade to v1.4+ Agent")}</span>`
      : oomRaw > 0
        ? `<span class="qp-spec-warn">${tr(`⚠ 本次启动发生 ${oomRaw} 次内核 OOM Kill`, `⚠ ${oomRaw} kernel OOM Kill(s) since boot`)}</span>`
        : `${tr("0 次", "0")} <span class="qp-spec-muted">${tr("(无异常杀进程)", "(No OOM kills)")}</span>`;

  const hasLoad15 =
    typeof srv.load_15 === "number" &&
    (srv.load_15 > 0 || Boolean(srv.agent_version && srv.agent_version !== "1.0"));
  const loadHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : `${srv.load_1.toFixed(2)} / ${srv.load_5.toFixed(2)}${hasLoad15 ? ` / ${(srv.load_15 || 0).toFixed(2)}` : ""}`;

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
        <dt>TCP 连接</dt>
        <dd>${tcpHtml}</dd>
        <dt>内核 OOM</dt>
        <dd>${oomHtml}</dd>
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
    const activeSrv = serversCache.find((s) => s.id === detailServerId);
    const unitBase: 1000 | 1024 = activeSrv?.traffic_unit_base === 1000 ? 1000 : 1024;
    renderInteractiveCpuChart($("chart-cpu-box"), $("chart-load-readout"), data.points, includeDate);
    renderInteractiveTrafficChart(
      $("chart-net-box"),
      $("chart-net-readout"),
      data.points,
      includeDate,
      unitBase
    );
  } catch (err) {
    if (reqSeq !== historyReqSeq) return;
    if (err instanceof DOMException && err.name === "AbortError") return;
    renderChartLoadError("网络连接异常，未能读取时序数据");
  }
}

// ---------------- Events Stream Panel ----------------

async function loadAndRenderEvents(): Promise<void> {
  const tbody = $("events-tbody");
  const reqId = ++eventsRequestSeq;
  if (!tbody.children.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--fg-muted);">${tr("正在加载事件与告警流...", "Loading events and alerts...")}</td></tr>`;
  }
  try {
    const resp = await fetch(`/api/v1/events?category=${encodeURIComponent(activeEventCat)}&limit=120`);
    if (reqId !== eventsRequestSeq) return;
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--c-amber);">${tr(`事件记录加载失败 (HTTP ${resp.status})`, `Failed to load events (HTTP ${resp.status})`)}</td></tr>`;
      return;
    }
    const data = (await resp.json()) as { ok: boolean; events: EventRecord[] };
    if (reqId !== eventsRequestSeq) return;

    if (!data.events || data.events.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2.5rem; color: var(--fg-muted);">${tr("暂无匹配的事件或告警日志", "No matching events or alerts")}</td></tr>`;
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
            ? tr(`✉ 已推送 (${esc(e.notify_channel)})`, `✉ Sent (${esc(e.notify_channel)})`)
            : e.notified === -1
              ? tr(`⚠ 推送失败 (${esc(e.notify_channel)})`, `⚠ Failed (${esc(e.notify_channel)})`)
              : tr("静默归档", "Archived");

        return `
          <tr>
            <td data-label="${tr("发生时间", "Time")}" class="qp-mono" style="white-space: nowrap;">${fmtTimeCN(e.ts, true)}</td>
            <td data-label="${tr("节点名称", "Node")}" style="font-weight: 600; white-space: nowrap;">${esc(e.server_name)}</td>
            <td data-label="${tr("事件类别", "Category")}" style="white-space: nowrap;">
              <span class="qp-tag" style="color: ${sevColor}; border-color: ${sevColor};">${esc(e.title)}</span>
            </td>
            <td data-label="${tr("事件详情", "Details")}" class="qp-event-detail-cell" style="color: var(--fg-muted);">${esc(e.detail)}</td>
            <td data-label="${tr("告警投递", "Delivery")}" class="num qp-mono" style="white-space: nowrap;">${mailText}</td>
          </tr>
        `;
      })
      .join("");
  } catch {
    if (reqId !== eventsRequestSeq) return;
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--c-amber);">${tr("网络连接异常，事件日志加载失败", "Network error loading events")}</td></tr>`;
  }
}

// ---------------- Manage, Installer & Settings Panel ----------------

function buildUninstallCommand(origin: string): string {
  return `curl -fsSL ${origin}/install-agent.sh | sudo sh -s -- --uninstall`;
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
      `curl -fsSL ${origin}/install-agent.sh | sudo sh -s -- \\\n` +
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
  } else if (sub === "notify") {
    renderSystemCheatsheet();
    void loadNotifySettingsForm();
  } else if (sub === "system") {
    renderSystemCheatsheet();
    void loadNotifySettingsForm();
    void loadAndRenderPasskeys();
  }
}

// ---------------- WebAuthn / Passkey Helpers ----------------

function bytesToB64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64UrlToBytes(b64u: string): Uint8Array {
  const pad = (4 - (b64u.length % 4)) % 4;
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isWebAuthnSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator.credentials?.create === "function"
  );
}

function setPasskeyMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("passkey-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function renderPasskeysList(): void {
  const listEl = $("passkeys-list");
  if (!isWebAuthnSupported()) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("当前浏览器或非 HTTPS 环境不支持 WebAuthn Passkey。", "WebAuthn Passkey requires HTTPS or localhost in a modern browser.")}</div>`;
    ($("btn-register-passkey") as HTMLButtonElement).disabled = true;
    return;
  }
  ($("btn-register-passkey") as HTMLButtonElement).disabled = false;

  if (passkeysCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未绑定任何 Passkey。点击上方按钮即可绑定 Touch ID / Face ID / Windows Hello / YubiKey。", "No Passkeys registered yet. Click above to bind Touch ID / Face ID / Windows Hello / YubiKey.")}</div>`;
    return;
  }

  listEl.innerHTML = passkeysCache
    .map((pk) => {
      const algName = pk.alg === -8 ? "Ed25519" : "ES256 (P-256)";
      const usedTxt = pk.last_used_at > 0 ? fmtAgo(pk.last_used_at, serverTimeSec) : "—";
      return `
        <div class="qp-manage-row">
          <div class="qp-manage-row-info">
            <div class="qp-manage-row-title">
              <strong>🔑 ${esc(pk.label)}</strong>
              <span class="qp-mini-pill">${algName}</span>
            </div>
            <div class="qp-manage-meta qp-mono">
              <span>ID: ${esc(pk.hint)}</span>
              <span>${tr("最近使用", "Last used")}: ${esc(usedTxt)}</span>
            </div>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action qp-mini-danger" data-delete-passkey="${esc(pk.id)}">${tr("移除", "Remove")}</button>
          </div>
        </div>
      `;
    })
    .join("");
}

async function loadAndRenderPasskeys(): Promise<void> {
  try {
    const resp = await fetch("/api/v1/auth/passkeys");
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as { ok: boolean; passkeys: PasskeyPublicItem[] };
    passkeysCache = data.passkeys || [];
    try {
      if (passkeysCache.length > 0) localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      else localStorage.removeItem(PASSKEY_HINT_STORAGE_KEY);
    } catch {
      // ignore
    }
    renderPasskeysList();
  } catch {
    // ignore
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
  renderProjectLinks();
  const fleetEl = $("sys-agent-fleet-ver");
  if (serversCache.length === 0) {
    fleetEl.textContent = tr("尚未接入节点", "No nodes yet");
    return;
  }
  const reported = serversCache.filter((s) => Boolean((s.agent_version || "").trim()));
  if (reported.length === 0) {
    fleetEl.textContent = tr(
      `0/${serversCache.length} 已上报版本`,
      `0/${serversCache.length} reported`
    );
    return;
  }
  const outdated = reported.filter(
    (s) => compareSemver(s.agent_version || "0.0.0", workerVersion) < 0
  );
  if (outdated.length === 0) {
    fleetEl.textContent = tr(
      `✓ ${reported.length}/${serversCache.length} 已对齐 v${workerVersion}`,
      `✓ ${reported.length}/${serversCache.length} on v${workerVersion}`
    );
  } else {
    fleetEl.textContent = tr(
      `⚠ ${outdated.length} 台可升级至 v${workerVersion}（共 ${reported.length} 台已上报）`,
      `⚠ ${outdated.length} upgradable to v${workerVersion} (${reported.length} reported)`
    );
  }
}

function isSafeHttpsUrl(raw: string, allowedPrefix: string): boolean {
  return typeof raw === "string" && raw.startsWith(allowedPrefix) && raw.length <= 256;
}

function renderProjectLinks(): void {
  const ghLink = $("link-proj-github") as HTMLAnchorElement;
  const relLink = $("link-proj-releases") as HTMLAnchorElement;
  const docsLink = $("link-proj-docs") as HTMLAnchorElement;
  const checkBtn = $("btn-check-update") as HTMLButtonElement;

  if (isSafeHttpsUrl(projectMeta.repo_url, "https://github.com/")) {
    ghLink.href = projectMeta.repo_url;
  }
  if (isSafeHttpsUrl(projectMeta.releases_url, "https://github.com/")) {
    relLink.href = projectMeta.releases_url;
  }
  if (isSafeHttpsUrl(projectMeta.docs_url, "https://")) {
    docsLink.href = projectMeta.docs_url;
  }
  checkBtn.hidden = !projectMeta.update_check_enabled;
}

function renderUpdateCheckPanel(res: UpdateCheckResponse | null, loading = false): void {
  const panel = $("sys-update-panel");
  panel.classList.remove("is-available", "is-error");
  panel.replaceChildren();

  if (loading) {
    const head = document.createElement("div");
    head.className = "qp-update-head";
    const title = document.createElement("span");
    title.className = "qp-update-title";
    title.textContent = tr(
      "正在通过 Cloudflare 边缘匿名检查 GitHub 最新稳定版...",
      "Checking latest stable GitHub release anonymously via Cloudflare Edge..."
    );
    head.appendChild(title);
    panel.appendChild(head);
    panel.hidden = false;
    return;
  }

  if (!res) {
    panel.hidden = true;
    return;
  }

  if (!res.enabled) {
    const head = document.createElement("div");
    head.className = "qp-update-head";
    const title = document.createElement("span");
    title.className = "qp-update-title";
    title.textContent = tr(
      "已通过环境变量 UPDATE_CHECK_ENABLED=false 禁用更新检查",
      "Update checks disabled via UPDATE_CHECK_ENABLED=false"
    );
    head.appendChild(title);
    panel.appendChild(head);
    panel.hidden = false;
    return;
  }

  if (!res.ok) {
    panel.classList.add("is-error");
    const head = document.createElement("div");
    head.className = "qp-update-head";
    const title = document.createElement("span");
    title.className = "qp-update-title";
    title.textContent = tr(
      `⚠ 检查更新失败：${res.error || "网络异常"}`,
      `⚠ Update check failed: ${res.error || "Network error"}`
    );
    head.appendChild(title);
    panel.appendChild(head);
    panel.hidden = false;
    return;
  }

  const head = document.createElement("div");
  head.className = "qp-update-head";
  const title = document.createElement("span");
  title.className = "qp-update-title";

  if (res.update_available) {
    panel.classList.add("is-available");
    title.textContent = tr(
      `⬆ 发现新稳定版 v${res.latest_version}（当前 v${res.current_version}）`,
      `⬆ New stable release v${res.latest_version} (current v${res.current_version})`
    );
  } else {
    title.textContent = tr(
      `✓ 当前已是最新稳定版 (v${res.current_version})`,
      `✓ Up to date with latest stable release (v${res.current_version})`
    );
  }
  head.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "qp-update-meta";
  if (res.published_at) {
    const datePart = res.published_at.slice(0, 10);
    const dateSpan = document.createElement("span");
    dateSpan.className = "qp-mono";
    dateSpan.textContent = tr(`发布于 ${datePart}`, `Published ${datePart}`);
    meta.appendChild(dateSpan);
  }
  if (isSafeHttpsUrl(res.release_url, "https://github.com/")) {
    const link = document.createElement("a");
    link.href = res.release_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = tr("查看 Release 详情 ↗", "View Release Notes ↗");
    meta.appendChild(link);
  }
  if (res.cached) {
    const cacheTag = document.createElement("span");
    cacheTag.textContent = tr("· 边缘缓存", "· Cached");
    meta.appendChild(cacheTag);
  }
  head.appendChild(meta);
  panel.appendChild(head);

  if (Array.isArray(res.summary_lines) && res.summary_lines.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "qp-update-notes";
    for (const line of res.summary_lines.slice(0, 5)) {
      const li = document.createElement("li");
      li.textContent = line;
      ul.appendChild(li);
    }
    panel.appendChild(ul);
  }

  if (res.update_available) {
    const cmds = document.createElement("div");
    cmds.className = "qp-update-cmds";

    const workerCmdText = "cd worker && pnpm run upgrade";
    const workerBlock = document.createElement("div");
    workerBlock.className = "qp-cmd-mini";
    const workerHead = document.createElement("div");
    workerHead.className = "qp-cmd-mini-head";
    const workerLbl = document.createElement("span");
    workerLbl.textContent = tr(
      "步骤 1：升级 Worker 与同源二进制（自动先跑 D1 迁移与单测；CF Git 部署同步 Fork 即可）",
      "Step 1: Upgrade Worker & binaries (auto D1 migrations + tests; or sync Fork on CF Git)"
    );
    const workerCopyBtn = document.createElement("button");
    workerCopyBtn.type = "button";
    workerCopyBtn.className = "qp-mini-action";
    workerCopyBtn.textContent = tr("复制命令", "Copy");
    workerCopyBtn.addEventListener("click", () => {
      void copyTextWithFeedback(workerCopyBtn, workerCmdText);
    });
    workerHead.appendChild(workerLbl);
    workerHead.appendChild(workerCopyBtn);
    const workerPre = document.createElement("pre");
    workerPre.className = "qp-code-block qp-code-compact";
    workerPre.textContent = workerCmdText;
    workerBlock.appendChild(workerHead);
    workerBlock.appendChild(workerPre);
    cmds.appendChild(workerBlock);

    const agentCmdText = buildUpgradeCommand(getScriptOrigin());
    const agentBlock = document.createElement("div");
    agentBlock.className = "qp-cmd-mini";
    const agentHead = document.createElement("div");
    agentHead.className = "qp-cmd-mini-head";
    const agentLbl = document.createElement("span");
    agentLbl.textContent = tr(
      "步骤 2：各节点无感原地升级 Agent（保留现有 Token 与配置）",
      "Step 2: In-place upgrade Agent on hosts (preserves token & agent.env)"
    );
    const agentCopyBtn = document.createElement("button");
    agentCopyBtn.type = "button";
    agentCopyBtn.className = "qp-mini-action";
    agentCopyBtn.textContent = tr("复制命令", "Copy");
    agentCopyBtn.addEventListener("click", () => {
      void copyTextWithFeedback(agentCopyBtn, agentCmdText);
    });
    agentHead.appendChild(agentLbl);
    agentHead.appendChild(agentCopyBtn);
    const agentPre = document.createElement("pre");
    agentPre.className = "qp-code-block qp-code-compact";
    agentPre.textContent = agentCmdText;
    agentBlock.appendChild(agentHead);
    agentBlock.appendChild(agentPre);
    cmds.appendChild(agentBlock);

    panel.appendChild(cmds);
  }

  panel.hidden = false;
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
      const statusLabel =
        s.status === "online"
          ? tr("在线", "Online")
          : s.status === "offline"
            ? tr("离线", "Offline")
            : tr("待接入", "Pending");
      const verBadge = s.agent_version
        ? `<span class="qp-mini-pill">${esc(s.agent_version)}</span>`
        : `<span class="qp-mini-pill">${tr("未上报", "Pending")}</span>`;
      const freshBadge = hasFresh
        ? `<span class="qp-mini-pill qp-mini-pill-fresh">${tr("新 Token 待复制", "New Token")}</span>`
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
            <button type="button" class="qp-mini-action" data-open-script="${esc(s.id)}">${tr("部署 / 升级脚本", "Install / Upgrade")}</button>
            <button type="button" class="qp-mini-action" data-edit-manage="${esc(s.id)}">${tr("编辑参数", "Edit")}</button>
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
      `curl -fsSL ${origin}/install-agent.sh | sudo sh -s -- \\\n` +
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
      wecomTag.textContent = tr("⚠ 面板密文失效", "⚠ Vault Decrypt Err");
      wecomTag.classList.add("qp-tag-warn");
    } else if (b.has_wecom) {
      wecomTag.textContent =
        b.wecom_source === "panel"
          ? tr(`✓ 面板加密 (${b.wecom_hint || "已存"})`, `✓ Vault (${b.wecom_hint || "saved"})`)
          : tr("✓ 环境变量 Secret", "✓ CF Secret");
      wecomTag.classList.add("qp-tag-ok");
    } else {
      wecomTag.textContent = tr("未配置", "Not set");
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
      tgTag.textContent = tr("⚠ 面板密文失效", "⚠ Vault Decrypt Err");
      tgTag.classList.add("qp-tag-warn");
    } else if (b.has_telegram) {
      const tokSrc = b.tg_token_source || "env";
      const chatSrc = b.tg_chat_id_source || "env";
      if (tokSrc === "panel" && chatSrc === "panel") {
        tgTag.textContent = tr(`✓ 面板加密 (${b.tg_token_hint || "已存"})`, `✓ Vault (${b.tg_token_hint || "saved"})`);
      } else if (tokSrc === "env" && chatSrc === "env") {
        tgTag.textContent = tr("✓ 环境变量 Secret", "✓ CF Secret");
      } else {
        tgTag.textContent = tr("✓ 面板 + 环境变量", "✓ Vault + CF Secret");
      }
      tgTag.classList.add("qp-tag-ok");
    } else if (!b.has_tg_token && !b.has_tg_chat_id) {
      tgTag.textContent = tr("未配置", "Not set");
    } else if (!b.has_tg_token) {
      tgTag.textContent = tr("缺少 Bot Token", "Missing Bot Token");
    } else {
      tgTag.textContent = tr("缺少 Chat ID", "Missing Chat ID");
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

    // 3. Extra zero-dependency channels (Bark / Feishu / DingTalk / Discord / Ntfy)
    const extraUiMap: Array<{
      key: ExtraVaultChannelKey;
      tagId: string;
      barId: string;
      noteId: string;
      secLabel?: string;
    }> = [
      { key: "bark", tagId: "tag-bark-status", barId: "bark-vault-bar", noteId: "bark-vault-note" },
      { key: "feishu", tagId: "tag-feishu-status", barId: "feishu-vault-bar", noteId: "feishu-vault-note", secLabel: "加签密钥" },
      { key: "dingtalk", tagId: "tag-dingtalk-status", barId: "dingtalk-vault-bar", noteId: "dingtalk-vault-note", secLabel: "SEC加签" },
      { key: "discord", tagId: "tag-discord-status", barId: "discord-vault-bar", noteId: "discord-vault-note" },
      { key: "ntfy", tagId: "tag-ntfy-status", barId: "ntfy-vault-bar", noteId: "ntfy-vault-note", secLabel: "Access Token" },
    ];
    for (const item of extraUiMap) {
      const st = b.extra_channels?.[item.key];
      const tagEl = $(item.tagId);
      const barEl = $(item.barId);
      const noteEl = $(item.noteId);
      tagEl.classList.remove("qp-tag-ok", "qp-tag-warn");
      if (!st) {
        tagEl.textContent = tr("未配置", "Not set");
        barEl.hidden = true;
        continue;
      }
      if (st.decrypt_error && !st.configured) {
        tagEl.textContent = tr("⚠ 面板密文失效", "⚠ Vault Decrypt Err");
        tagEl.classList.add("qp-tag-warn");
      } else if (st.configured) {
        const secPart = st.has_secret && item.secLabel ? ` + ${item.secLabel}` : "";
        tagEl.textContent =
          st.source === "panel"
            ? tr(`✓ 面板加密 (${st.hint || "已存"}${secPart})`, `✓ Vault (${st.hint || "saved"}${secPart})`)
            : tr(`✓ 环境变量 Secret${secPart}`, `✓ CF Secret${secPart}`);
        tagEl.classList.add("qp-tag-ok");
      } else {
        tagEl.textContent = tr("未配置", "Not set");
      }

      const showVault =
        st.source === "panel" ||
        st.secret_source === "panel" ||
        Boolean(st.decrypt_error) ||
        Boolean(st.secret_decrypt_error);
      barEl.hidden = !showVault;
      if (showVault) {
        const chunks: string[] = [];
        if (st.decrypt_error) chunks.push("⚠ 地址密文失效");
        else if (st.source === "panel") chunks.push(`地址 ${st.hint || "已加密"}`);
        if (st.secret_decrypt_error) chunks.push("⚠ 附加密钥密文失效");
        else if (st.secret_source === "panel" && item.secLabel) {
          chunks.push(`${item.secLabel} ${st.secret_hint || "已加密"}`);
        }
        const fb = st.has_env ? "（清除后将回退到 CF Secret）" : "";
        noteEl.textContent = `面板加密存储：${chunks.join(" · ")}${fb}`;
      }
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

  const weeklyEnabled = ($("cfg-weekly-digest") as HTMLInputElement).checked;
  const weeklyUpdateCheck = $("cfg-weekly-digest-updates") as HTMLInputElement;
  weeklyUpdateCheck.disabled = !weeklyEnabled || !projectMeta.update_check_enabled;
  $("wrap-weekly-digest-updates").hidden = !projectMeta.update_check_enabled;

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

  const barkEnabled = ($("cfg-notify-bark") as HTMLInputElement).checked;
  const feishuEnabled = ($("cfg-notify-feishu") as HTMLInputElement).checked;
  const dingtalkEnabled = ($("cfg-notify-dingtalk") as HTMLInputElement).checked;
  const discordEnabled = ($("cfg-notify-discord") as HTMLInputElement).checked;
  const ntfyEnabled = ($("cfg-notify-ntfy") as HTMLInputElement).checked;
  const draftBarkUrl = ($("cfg-bark-url") as HTMLInputElement).value.trim();
  const draftFeishuUrl = ($("cfg-feishu-url") as HTMLInputElement).value.trim();
  const draftDingtalkUrl = ($("cfg-dingtalk-url") as HTMLInputElement).value.trim();
  const draftDiscordUrl = ($("cfg-discord-url") as HTMLInputElement).value.trim();
  const draftNtfyUrl = ($("cfg-ntfy-url") as HTMLInputElement).value.trim();

  const issues: string[] = [];
  if (
    provider === "none" &&
    !wecomEnabled &&
    !telegramEnabled &&
    !barkEnabled &&
    !feishuEnabled &&
    !dingtalkEnabled &&
    !discordEnabled &&
    !ntfyEnabled
  ) {
    issues.push("当前未启用任何告警通道（请至少选择一种邮件驱动，或勾选企微 / TG / Bark / 飞书 / 钉钉 / Discord / Ntfy）");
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

  const extraChecks: Array<{
    key: ExtraVaultChannelKey;
    label: string;
    on: boolean;
    draft: string;
  }> = [
    { key: "bark", label: "Bark", on: barkEnabled, draft: draftBarkUrl },
    { key: "feishu", label: "飞书", on: feishuEnabled, draft: draftFeishuUrl },
    { key: "dingtalk", label: "钉钉", on: dingtalkEnabled, draft: draftDingtalkUrl },
    { key: "discord", label: "Discord", on: discordEnabled, draft: draftDiscordUrl },
    { key: "ntfy", label: "Ntfy", on: ntfyEnabled, draft: draftNtfyUrl },
  ];
  for (const ec of extraChecks) {
    const st = cachedBindings?.extra_channels?.[ec.key];
    if (ec.on && st && !st.configured && !ec.draft) {
      issues.push(
        st.decrypt_error
          ? `${ec.label} 面板密文已失效，请展开重新填写并保存`
          : `已勾选 ${ec.label} 但尚未配置推送地址（请在下方展开加密填写）`
      );
    }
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
  if (health) lastCronHealth = health;
  const h = health ?? lastCronHealth;
  const hourlyEl = $("cron-last-hourly");
  const dailyEl = $("cron-last-daily");
  const badgeEl = $("cron-health-badge");
  if (!hourlyEl || !dailyEl || !badgeEl) return;

  const lastHourly = h?.last_hourly_rollup || 0;
  const lastDaily = (h?.last_daily_maint || "").trim();

  hourlyEl.textContent =
    lastHourly > 0
      ? `${fmtTimeCN(lastHourly, true)} (UTC+8)`
      : tr("等待首个整点触发", "Awaiting first hourly rollup");
  dailyEl.textContent = lastDaily || tr("等待每日 09:00 后触发", "Awaiting daily 09:00 run");
  const weeklyEl = document.getElementById("cron-last-weekly");
  if (weeklyEl) {
    const lastWeekly = (h?.last_weekly_digest || "").trim();
    weeklyEl.textContent = lastWeekly
      ? tr(`✓ 周一游标 ${lastWeekly}`, `✓ Mon cursor ${lastWeekly}`)
      : tr("待周一触发或手动发送", "Awaiting Mon 09:00 or manual");
  }

  const staleSec = lastHourly > 0 ? Math.max(0, serverTimeSec - lastHourly) : Infinity;
  const subDot = document.getElementById("subtab-cron-dot");
  if (lastHourly > 0 && staleSec <= 7500) {
    badgeEl.textContent = tr("● 运行正常", "● Healthy");
    badgeEl.className = "qp-status-pill qp-status-online";
    if (subDot) subDot.className = "qp-subtab-dot is-ok";
  } else if (lastHourly > 0) {
    badgeEl.textContent = tr(
      `⚠ 距上次归档已 ${Math.round(staleSec / 3600)}h`,
      `⚠ Stale (${Math.round(staleSec / 3600)}h ago)`
    );
    badgeEl.className = "qp-status-pill qp-status-offline";
    if (subDot) subDot.className = "qp-subtab-dot is-warn";
  } else {
    badgeEl.textContent = tr("○ 待首次归档", "○ Pending first rollup");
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
      if (data.project) {
        projectMeta = data.project;
        renderProjectLinks();
      }
      customReportOrigin = (data.notify.customReportOrigin || "").trim().replace(/\/+$/, "");
      cachedBindings = data.bindings || null;
      savedTgApiBase = (data.notify.tgApiBase || "").trim().replace(/\/+$/, "");

      // Preserve unsaved user drafts across manage sub-tab switches unless explicitly forced
      if (force || !notifyFormDirty || !notifySettingsLoaded) {
        ($("cfg-notify-enabled") as HTMLInputElement).checked = data.notify.enabled;
        ($("cfg-alert-locale") as HTMLSelectElement).value =
          data.notify.alertLocale === "en" ? "en" : "zh";
        ($("cfg-notify-provider") as HTMLSelectElement).value = data.notify.provider || "console";
        ($("cfg-notify-from") as HTMLInputElement).value = data.notify.emailFrom || "";
        ($("cfg-notify-to") as HTMLInputElement).value = data.notify.emailTo || "";
        ($("cfg-notify-wecom") as HTMLInputElement).checked = Boolean(data.notify.wecomEnabled);
        ($("cfg-notify-telegram") as HTMLInputElement).checked = Boolean(data.notify.telegramEnabled);
        ($("cfg-notify-bark") as HTMLInputElement).checked = Boolean(data.notify.barkEnabled);
        ($("cfg-notify-feishu") as HTMLInputElement).checked = Boolean(data.notify.feishuEnabled);
        ($("cfg-notify-dingtalk") as HTMLInputElement).checked = Boolean(data.notify.dingtalkEnabled);
        ($("cfg-notify-discord") as HTMLInputElement).checked = Boolean(data.notify.discordEnabled);
        ($("cfg-notify-ntfy") as HTMLInputElement).checked = Boolean(data.notify.ntfyEnabled);
        ($("cfg-weekly-digest") as HTMLInputElement).checked = Boolean(
          data.notify.weeklyDigestEnabled
        );
        ($("cfg-weekly-digest-updates") as HTMLInputElement).checked = Boolean(
          data.notify.weeklyDigestCheckUpdates
        );
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-bark-url") as HTMLInputElement).value = "";
        ($("cfg-feishu-url") as HTMLInputElement).value = "";
        ($("cfg-feishu-secret") as HTMLInputElement).value = "";
        ($("cfg-dingtalk-url") as HTMLInputElement).value = "";
        ($("cfg-dingtalk-secret") as HTMLInputElement).value = "";
        ($("cfg-discord-url") as HTMLInputElement).value = "";
        ($("cfg-ntfy-url") as HTMLInputElement).value = "";
        ($("cfg-ntfy-token") as HTMLInputElement).value = "";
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
        [
          "cfg-wecom-url",
          "cfg-tg-token",
          "cfg-bark-url",
          "cfg-feishu-url",
          "cfg-feishu-secret",
          "cfg-dingtalk-url",
          "cfg-dingtalk-secret",
          "cfg-discord-url",
          "cfg-ntfy-url",
          "cfg-ntfy-token",
        ].forEach(resetSecretVisibility);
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
  const changed = activeTab !== tab;
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('[role="tab"][data-tab]').forEach((btn) => {
    const sel = btn.dataset.tab === tab;
    btn.setAttribute("aria-selected", String(sel));
  });
  $("panel-overview").hidden = tab !== "overview";
  $("panel-events").hidden = tab !== "events";
  $("panel-manage").hidden = tab !== "manage";

  if (changed && window.scrollY > 80) {
    window.scrollTo(0, 0);
  }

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
  const lbl = autoRefreshPaused
    ? tr("继续自动刷新", "Resume auto-refresh")
    : tr("暂停自动刷新", "Pause auto-refresh");
  toggleBtn.setAttribute("aria-label", lbl);
  toggleBtn.title = lbl;
  pauseIcon.hidden = autoRefreshPaused;
  playIcon.hidden = !autoRefreshPaused;
  $("refresh-label").textContent = autoRefreshPaused ? tr("已暂停", "Paused") : `${countdownSec}s`;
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
    lastOverviewData = data;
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
  (["detail-dialog", "editor-dialog", "script-dialog", "fx-dialog"] as const).forEach((dlgId) => {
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
  $("finops-strip").innerHTML = "";
  $("finops-strip").hidden = true;
  $("servers-tbody").innerHTML = "";
  $("manage-nodes-list").innerHTML = "";
  $("events-tbody").innerHTML = "";
  [
    "cfg-wecom-url",
    "cfg-tg-token",
    "cfg-bark-url",
    "cfg-feishu-url",
    "cfg-feishu-secret",
    "cfg-dingtalk-url",
    "cfg-dingtalk-secret",
    "cfg-discord-url",
    "cfg-ntfy-url",
    "cfg-ntfy-token",
    "cfg-tg-chat-id",
    "cfg-tg-api-base",
    "cfg-custom-report-origin",
  ].forEach((id) => {
    ($(id) as HTMLInputElement).value = "";
  });
  [
    "cfg-wecom-url",
    "cfg-tg-token",
    "cfg-bark-url",
    "cfg-feishu-url",
    "cfg-feishu-secret",
    "cfg-dingtalk-url",
    "cfg-dingtalk-secret",
    "cfg-discord-url",
    "cfg-ntfy-url",
    "cfg-ntfy-token",
  ].forEach(resetSecretVisibility);
  setNotifyMsg("", "ok");
  setBackupMsg("", "ok");

  $("app-shell").hidden = true;
  $("auth-view").hidden = false;
  const passkeyLoginBtn = $("btn-passkey-login") as HTMLButtonElement;
  passkeyLoginBtn.hidden = !isWebAuthnSupported() || !passwordConfigured;

  const banner = $("auth-dev-banner");
  if (isDefaultDev) {
    banner.innerHTML = tr(
      '当前为本地调试模式，默认口令为 <code>quietpulse-dev-admin</code>（正式上线请使用 <code>wrangler secret put ADMIN_PASSWORD</code>）。',
      'Local Dev Mode: default password is <code>quietpulse-dev-admin</code> (run <code>wrangler secret put ADMIN_PASSWORD</code> before production).'
    );
    banner.hidden = false;
  } else if (!passwordConfigured) {
    banner.innerHTML = tr(
      '生产环境已自动锁定：尚未配置管理员密码，请先在本机终端执行 <code>npx wrangler secret put ADMIN_PASSWORD</code> 后刷新登录。',
      'Production Locked (Fail-Closed): run <code>npx wrangler secret put ADMIN_PASSWORD</code> first, then refresh.'
    );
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

  // FinOps FX adjustment dialog trigger
  $("finops-strip").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-open-fx]");
    if (!btn) return;
    const fx = loadCustomFxRates();
    ($("fx-usd") as HTMLInputElement).value = String(fx.USD);
    ($("fx-eur") as HTMLInputElement).value = String(fx.EUR);
    ($("fx-hkd") as HTMLInputElement).value = String(fx.HKD);
    ($("fx-gbp") as HTMLInputElement).value = String(fx.GBP);
    ($("fx-jpy") as HTMLInputElement).value = String(fx.JPY);
    const dlg = $("fx-dialog") as HTMLDialogElement;
    if (!dlg.open) dlg.showModal();
  });

  // Cards Grid: mute / edit / script / trend button / card surface click
  cardsEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const muteBtn = target.closest<HTMLElement>("[data-mute-id]");
    if (muteBtn) {
      e.stopPropagation();
      const mins = Number(muteBtn.dataset.muteMins || "60");
      void setServerMuteMinutes(muteBtn.dataset.muteId || "", mins);
      return;
    }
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

  // Detail dialog: mute controls, retry history & inline Agent upgrade command copy
  detailDlg.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const muteBtn = target.closest<HTMLElement>("[data-detail-mute]");
    if (muteBtn && detailServerId) {
      const mins = Number(muteBtn.dataset.detailMute || "0");
      void setServerMuteMinutes(detailServerId, mins);
      return;
    }
    if (target.closest("[data-retry-history]")) {
      void loadDetailHistory();
      return;
    }
    const upgradeBtn = target.closest<HTMLElement>("[data-copy-upgrade]");
    if (upgradeBtn) {
      void copyTextWithFeedback(upgradeBtn, buildUpgradeCommand(getScriptOrigin()));
    }
  });

  // Passkeys list delete button delegation
  $("passkeys-list").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-delete-passkey]");
    if (!btn || btn.disabled) return;
    const credId = btn.dataset.deletePasskey || "";
    if (!credId) return;
    if (!window.confirm(tr("确定要移除该 Passkey 硬件密钥吗？", "Remove this Passkey credential?"))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/auth/passkeys/${encodeURIComponent(credId)}`, {
        method: "DELETE",
      });
      if (resp.ok) {
        setPasskeyMsg(tr("✓ 已移除 Passkey", "✓ Passkey removed"), "ok");
        await loadAndRenderPasskeys();
      }
    } finally {
      btn.disabled = false;
    }
  });
}

function toggleUiLanguage(): void {
  const next = isEn() ? "zh" : "en";
  setLocaleChoice(next);
  syncLiveControlUi();
  if (lastOverviewData && !$("app-shell").hidden) {
    renderHeroKpis(lastOverviewData);
    renderServersView();
    if (activeTab === "events") {
      void loadAndRenderEvents();
    }
    if (activeTab === "manage") {
      renderManagePanel();
      renderNotifyBindingWarning();
      if (activeManageSubtab === "system") {
        renderCronHealth();
        renderPasskeysList();
        if (lastUpdateCheck) renderUpdateCheckPanel(lastUpdateCheck);
      }
    }
    const detailDlg = $("detail-dialog") as HTMLDialogElement;
    if (detailDlg.open && detailServerId) {
      const srv = serversCache.find((s) => s.id === detailServerId);
      if (srv) renderDetailHeaderAndSpecs(srv);
      void loadDetailHistory();
    }
  }
}

// ---------------- Bootstrap & Event Wiring ----------------

async function bootstrap(): Promise<void> {
  applyStaticDomTranslations();
  initThemeControls();
  $("btn-lang-toggle").addEventListener("click", toggleUiLanguage);
  $("btn-auth-lang").addEventListener("click", toggleUiLanguage);
  setupDialogEnhancements($("detail-dialog") as HTMLDialogElement);
  setupDialogEnhancements($("editor-dialog") as HTMLDialogElement);
  setupDialogEnhancements($("script-dialog") as HTMLDialogElement);
  setupDialogEnhancements($("fx-dialog") as HTMLDialogElement);
  wireDelegatedContainers();

  // Offline FinOps FX Rate Form
  $("fx-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const nextFx = {
      USD: Math.max(0.01, Number(($("fx-usd") as HTMLInputElement).value) || DEFAULT_FX_RATES_TO_CNY.USD),
      EUR: Math.max(0.01, Number(($("fx-eur") as HTMLInputElement).value) || DEFAULT_FX_RATES_TO_CNY.EUR),
      HKD: Math.max(0.01, Number(($("fx-hkd") as HTMLInputElement).value) || DEFAULT_FX_RATES_TO_CNY.HKD),
      GBP: Math.max(0.01, Number(($("fx-gbp") as HTMLInputElement).value) || DEFAULT_FX_RATES_TO_CNY.GBP),
      JPY: Math.max(0.001, Number(($("fx-jpy") as HTMLInputElement).value) || DEFAULT_FX_RATES_TO_CNY.JPY),
    };
    try {
      localStorage.setItem(FX_STORAGE_KEY, JSON.stringify(nextFx));
    } catch {
      // ignore storage errors
    }
    renderFinOpsStrip(serversCache);
    void closeDialogSmooth($("fx-dialog") as HTMLDialogElement);
  });
  $("btn-fx-reset").addEventListener("click", () => {
    try {
      localStorage.removeItem(FX_STORAGE_KEY);
    } catch {
      // ignore
    }
    ($("fx-usd") as HTMLInputElement).value = String(DEFAULT_FX_RATES_TO_CNY.USD);
    ($("fx-eur") as HTMLInputElement).value = String(DEFAULT_FX_RATES_TO_CNY.EUR);
    ($("fx-hkd") as HTMLInputElement).value = String(DEFAULT_FX_RATES_TO_CNY.HKD);
    ($("fx-gbp") as HTMLInputElement).value = String(DEFAULT_FX_RATES_TO_CNY.GBP);
    ($("fx-jpy") as HTMLInputElement).value = String(DEFAULT_FX_RATES_TO_CNY.JPY);
    renderFinOpsStrip(serversCache);
  });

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

  // On-demand anonymous upstream stable release check (via Cloudflare Worker edge, zero browser external fetch)
  $("btn-check-update").addEventListener("click", async () => {
    const btn = $("btn-check-update") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    renderUpdateCheckPanel(null, true);
    try {
      const resp = await fetch("/api/v1/system/update-check?force=1");
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      const data = (await resp.json().catch(() => ({
        ok: false,
        enabled: true,
        error: `HTTP ${resp.status}`,
      }))) as UpdateCheckResponse;
      lastUpdateCheck = data;
      renderUpdateCheckPanel(data, false);
    } catch {
      lastUpdateCheck = {
        ok: false,
        enabled: true,
        repo: projectMeta.repo,
        repo_url: projectMeta.repo_url,
        releases_url: projectMeta.releases_url,
        docs_url: projectMeta.docs_url,
        current_version: workerVersion,
        latest_version: "",
        latest_tag: "",
        update_available: false,
        published_at: "",
        release_url: projectMeta.releases_url,
        release_name: "",
        summary_lines: [],
        checked_at: Math.floor(Date.now() / 1000),
        cached: false,
        error: tr("请求失败，请检查网络连接", "Request failed, please check your connection"),
      };
      renderUpdateCheckPanel(lastUpdateCheck, false);
    } finally {
      btn.disabled = false;
    }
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
    "cfg-alert-locale",
    "cfg-notify-provider",
    "cfg-notify-from",
    "cfg-notify-to",
    "cfg-notify-wecom",
    "cfg-notify-telegram",
    "cfg-notify-bark",
    "cfg-notify-feishu",
    "cfg-notify-dingtalk",
    "cfg-notify-discord",
    "cfg-notify-ntfy",
    "cfg-weekly-digest",
    "cfg-weekly-digest-updates",
    "cfg-wecom-url",
    "cfg-tg-token",
    "cfg-tg-chat-id",
    "cfg-tg-api-base",
    "cfg-bark-url",
    "cfg-feishu-url",
    "cfg-feishu-secret",
    "cfg-dingtalk-url",
    "cfg-dingtalk-secret",
    "cfg-discord-url",
    "cfg-ntfy-url",
    "cfg-ntfy-token",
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
  (
    [
      ["cfg-notify-bark", "bark", "bark-cred-details"],
      ["cfg-notify-feishu", "feishu", "feishu-cred-details"],
      ["cfg-notify-dingtalk", "dingtalk", "dingtalk-cred-details"],
      ["cfg-notify-discord", "discord", "discord-cred-details"],
      ["cfg-notify-ntfy", "ntfy", "ntfy-cred-details"],
    ] as Array<[string, ExtraVaultChannelKey, string]>
  ).forEach(([chkId, key, detailsId]) => {
    $(chkId).addEventListener("change", () => {
      const checked = ($(chkId) as HTMLInputElement).checked;
      if (checked && !cachedBindings?.extra_channels?.[key]?.configured) {
        ($(detailsId) as HTMLDetailsElement).open = true;
      }
    });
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

  // Clear panel-stored Bark / Feishu / DingTalk / Discord / Ntfy credentials
  (
    [
      {
        btnId: "btn-clear-bark",
        label: "Bark",
        key: "bark" as ExtraVaultChannelKey,
        body: { clearBarkWebhook: true },
        inputs: ["cfg-bark-url"],
      },
      {
        btnId: "btn-clear-feishu",
        label: "飞书",
        key: "feishu" as ExtraVaultChannelKey,
        body: { clearFeishuWebhook: true, clearFeishuSignSecret: true },
        inputs: ["cfg-feishu-url", "cfg-feishu-secret"],
      },
      {
        btnId: "btn-clear-dingtalk",
        label: "钉钉",
        key: "dingtalk" as ExtraVaultChannelKey,
        body: { clearDingtalkWebhook: true, clearDingtalkSignSecret: true },
        inputs: ["cfg-dingtalk-url", "cfg-dingtalk-secret"],
      },
      {
        btnId: "btn-clear-discord",
        label: "Discord",
        key: "discord" as ExtraVaultChannelKey,
        body: { clearDiscordWebhook: true },
        inputs: ["cfg-discord-url"],
      },
      {
        btnId: "btn-clear-ntfy",
        label: "Ntfy",
        key: "ntfy" as ExtraVaultChannelKey,
        body: { clearNtfyTopic: true, clearNtfyToken: true },
        inputs: ["cfg-ntfy-url", "cfg-ntfy-token"],
      },
    ] as const
  ).forEach((cfg) => {
    $(cfg.btnId).addEventListener("click", async () => {
      const btn = $(cfg.btnId) as HTMLButtonElement;
      if (btn.disabled) return;
      const hasEnv = cachedBindings?.extra_channels?.[cfg.key]?.has_env;
      const fb = hasEnv
        ? `清除后将自动回退使用 Cloudflare 环境变量中的 ${cfg.label} Secret。`
        : `清除后需重新填写或配置 Cloudflare Secret 才能继续推送 ${cfg.label} 告警。`;
      if (!window.confirm(`确定要清除面板中加密保存的 ${cfg.label} 凭证吗？\n${fb}`)) return;

      btn.disabled = true;
      try {
        const resp = await fetch("/api/v1/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(cfg.body),
        });
        const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
          error?: string;
        };
        if (resp.ok && res.ok) {
          if (res.bindings) cachedBindings = res.bindings;
          cfg.inputs.forEach((inId) => {
            ($(inId) as HTMLInputElement).value = "";
            resetSecretVisibility(inId);
          });
          setNotifyMsg(`✓ 已清除面板中保存的 ${cfg.label} 凭证`, "ok");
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
    const barkWebhookUrl = ($("cfg-bark-url") as HTMLInputElement).value.trim();
    const feishuWebhookUrl = ($("cfg-feishu-url") as HTMLInputElement).value.trim();
    const feishuSignSecret = ($("cfg-feishu-secret") as HTMLInputElement).value.trim();
    const dingtalkWebhookUrl = ($("cfg-dingtalk-url") as HTMLInputElement).value.trim();
    const dingtalkSignSecret = ($("cfg-dingtalk-secret") as HTMLInputElement).value.trim();
    const discordWebhookUrl = ($("cfg-discord-url") as HTMLInputElement).value.trim();
    const ntfyTopicUrl = ($("cfg-ntfy-url") as HTMLInputElement).value.trim();
    const ntfyToken = ($("cfg-ntfy-token") as HTMLInputElement).value.trim();

    const payload: Record<string, unknown> = {
      enabled: ($("cfg-notify-enabled") as HTMLInputElement).checked,
      alertLocale: ($("cfg-alert-locale") as HTMLSelectElement).value === "en" ? "en" : "zh",
      provider,
      wecomEnabled: ($("cfg-notify-wecom") as HTMLInputElement).checked,
      telegramEnabled: ($("cfg-notify-telegram") as HTMLInputElement).checked,
      barkEnabled: ($("cfg-notify-bark") as HTMLInputElement).checked,
      feishuEnabled: ($("cfg-notify-feishu") as HTMLInputElement).checked,
      dingtalkEnabled: ($("cfg-notify-dingtalk") as HTMLInputElement).checked,
      discordEnabled: ($("cfg-notify-discord") as HTMLInputElement).checked,
      ntfyEnabled: ($("cfg-notify-ntfy") as HTMLInputElement).checked,
      weeklyDigestEnabled: ($("cfg-weekly-digest") as HTMLInputElement).checked,
      weeklyDigestCheckUpdates: ($("cfg-weekly-digest-updates") as HTMLInputElement).checked,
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
    if (barkWebhookUrl) payload.barkWebhookUrl = barkWebhookUrl;
    if (feishuWebhookUrl) payload.feishuWebhookUrl = feishuWebhookUrl;
    if (feishuSignSecret) payload.feishuSignSecret = feishuSignSecret;
    if (dingtalkWebhookUrl) payload.dingtalkWebhookUrl = dingtalkWebhookUrl;
    if (dingtalkSignSecret) payload.dingtalkSignSecret = dingtalkSignSecret;
    if (discordWebhookUrl) payload.discordWebhookUrl = discordWebhookUrl;
    if (ntfyTopicUrl) payload.ntfyTopicUrl = ntfyTopicUrl;
    if (ntfyToken) payload.ntfyToken = ntfyToken;

    const anyNewSecret = Boolean(
      wecomWebhookUrl ||
        tgBotToken ||
        barkWebhookUrl ||
        feishuWebhookUrl ||
        feishuSignSecret ||
        dingtalkWebhookUrl ||
        dingtalkSignSecret ||
        discordWebhookUrl ||
        ntfyTopicUrl ||
        ntfyToken
    );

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
        [
          "cfg-wecom-url",
          "cfg-tg-token",
          "cfg-bark-url",
          "cfg-feishu-url",
          "cfg-feishu-secret",
          "cfg-dingtalk-url",
          "cfg-dingtalk-secret",
          "cfg-discord-url",
          "cfg-ntfy-url",
          "cfg-ntfy-token",
        ].forEach((inId) => {
          ($(inId) as HTMLInputElement).value = "";
          resetSecretVisibility(inId);
        });
        ($("cfg-tg-chat-id") as HTMLInputElement).value = res.notify?.tgChatId || "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = res.notify?.tgApiBase || "";
        ($("cfg-alert-locale") as HTMLSelectElement).value =
          res.notify?.alertLocale === "en" ? "en" : "zh";
        ($("cfg-weekly-digest") as HTMLInputElement).checked = Boolean(
          res.notify?.weeklyDigestEnabled
        );
        ($("cfg-weekly-digest-updates") as HTMLInputElement).checked = Boolean(
          res.notify?.weeklyDigestCheckUpdates
        );
        ($("cfg-res-alerts-enabled") as HTMLInputElement).checked = Boolean(
          res.notify?.resourceAlertsEnabled
        );
        ($("cfg-res-cpu-pct") as HTMLInputElement).value = String(res.notify?.cpuAlertPct ?? 90);
        ($("cfg-res-cpu-min") as HTMLInputElement).value = String(res.notify?.cpuAlertMinutes ?? 5);
        ($("cfg-res-disk-pct") as HTMLInputElement).value = String(res.notify?.diskAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(res.notify?.swapAlertPct ?? 85);
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          res.notify?.customReportOrigin || "";
        notifyFormDirty = false;
        notifySettingsLoaded = true;
        setNotifyMsg(
          anyNewSecret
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

  $("btn-send-digest").addEventListener("click", async () => {
    const digestBtn = $("btn-send-digest") as HTMLButtonElement;
    if (digestBtn.disabled) return;
    if (notifyFormDirty) {
      setNotifyMsg("⚠ 表单存在未保存的修改，请先点击「保存通知设置」落库后再发送周报", "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    digestBtn.disabled = true;
    setNotifyMsg("正在汇总近 7 日真实采样可用率与续费清单并推送周报...", "info");
    try {
      const resp = await fetch("/api/v1/notify/digest", { method: "POST" });
      const data = (await resp.json().catch(() => null)) as {
        ok: boolean;
        error?: string;
        result?: { sent: boolean; channel: string; error?: string; summary: string };
      } | null;
      if (data?.ok && data.result?.sent) {
        setNotifyMsg(
          `✓ 健康周报已通过 [${data.result.channel}] 发出：${data.result.summary}`,
          "ok"
        );
      } else {
        setNotifyMsg(
          `⚠ 周报发送未完成：${data?.error || data?.result?.error || "请检查已启用通道或先接入至少一台节点"}`,
          "warn"
        );
      }
    } catch {
      setNotifyMsg("⚠ 周报请求发送失败，请检查网络连接", "error");
    } finally {
      digestBtn.disabled = false;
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

  // Register new WebAuthn Passkey in System & Security subtab
  $("btn-register-passkey").addEventListener("click", async () => {
    const btn = $("btn-register-passkey") as HTMLButtonElement;
    if (btn.disabled || !isWebAuthnSupported()) return;
    btn.disabled = true;
    setPasskeyMsg(tr("请在系统弹窗中验证指纹 / Face ID / 安全密钥...", "Follow your browser prompt to verify Touch ID / Face ID / Security Key..."), "info");
    try {
      const label = ($("passkey-label-input") as HTMLInputElement).value.trim();
      const optResp = await fetch("/api/v1/auth/passkeys/register-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      });
      const optData = (await optResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        challenge_id?: string;
        options?: {
          challenge: string;
          rp: { name: string; id: string };
          user: { id: string; name: string; displayName: string };
          pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
          timeout: number;
          attestation: AttestationConveyancePreference;
          authenticatorSelection: AuthenticatorSelectionCriteria;
          excludeCredentials: Array<{ type: "public-key"; id: string }>;
        };
        error?: string;
      };
      if (!optResp.ok || !optData.ok || !optData.options || !optData.challenge_id) {
        setPasskeyMsg(`⚠ ${optData.error || tr("获取注册挑战失败", "Failed to start registration")}`, "error");
        return;
      }

      const pubOpts: PublicKeyCredentialCreationOptions = {
        challenge: b64UrlToBytes(optData.options.challenge) as BufferSource,
        rp: optData.options.rp,
        user: {
          id: b64UrlToBytes(optData.options.user.id) as BufferSource,
          name: optData.options.user.name,
          displayName: optData.options.user.displayName,
        },
        pubKeyCredParams: optData.options.pubKeyCredParams,
        timeout: optData.options.timeout,
        attestation: optData.options.attestation,
        authenticatorSelection: optData.options.authenticatorSelection,
        excludeCredentials: (optData.options.excludeCredentials || []).map((c) => ({
          type: "public-key" as const,
          id: b64UrlToBytes(c.id) as BufferSource,
        })),
      };

      const cred = (await navigator.credentials.create({ publicKey: pubOpts })) as PublicKeyCredential | null;
      if (!cred) {
        setPasskeyMsg(tr("已取消绑定", "Registration cancelled"), "warn");
        return;
      }
      const attResp = cred.response as AuthenticatorAttestationResponse;
      const verifyResp = await fetch("/api/v1/auth/passkeys/register-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challenge_id: optData.challenge_id,
          id: bytesToB64Url(cred.rawId),
          client_data_json: bytesToB64Url(attResp.clientDataJSON),
          attestation_object: bytesToB64Url(attResp.attestationObject),
          label,
        }),
      });
      const verifyData = (await verifyResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        passkeys?: PasskeyPublicItem[];
        error?: string;
      };
      if (!verifyResp.ok || !verifyData.ok) {
        setPasskeyMsg(`⚠ ${verifyData.error || tr("Passkey 校验未通过", "Passkey verification failed")}`, "error");
        return;
      }
      ($("passkey-label-input") as HTMLInputElement).value = "";
      passkeysCache = verifyData.passkeys || [];
      try {
        localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      } catch {
        // ignore
      }
      renderPasskeysList();
      setPasskeyMsg(
        tr("✓ Passkey 硬件密钥已成功绑定，下次可使用免密解锁！", "✓ Passkey bound! You can now unlock without typing a password."),
        "ok"
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        setPasskeyMsg(tr("已取消或超时未完成系统生物识别验证", "Passkey prompt cancelled or timed out"), "warn");
      } else {
        setPasskeyMsg(tr("⚠ Passkey 绑定异常，请确认当前使用 HTTPS 域名访问", "⚠ Passkey failed; ensure HTTPS domain access"), "error");
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Passkey passwordless login on Lock Screen
  $("btn-passkey-login").addEventListener("click", async () => {
    const btn = $("btn-passkey-login") as HTMLButtonElement;
    const errEl = $("auth-error");
    if (btn.disabled || !isWebAuthnSupported()) return;
    btn.disabled = true;
    errEl.hidden = true;
    try {
      const optResp = await fetch("/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const optData = (await optResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        challenge_id?: string;
        options?: {
          challenge: string;
          rpId: string;
          timeout: number;
          userVerification: UserVerificationRequirement;
          allowCredentials: Array<{ type: "public-key"; id: string }>;
        };
        error?: string;
      };
      if (!optResp.ok || !optData.ok || !optData.options || !optData.challenge_id) {
        errEl.textContent = optData.error || tr("尚未绑定 Passkey，请先使用口令登录", "No Passkey registered yet; sign in with password first");
        errEl.hidden = false;
        return;
      }

      const getOpts: PublicKeyCredentialRequestOptions = {
        challenge: b64UrlToBytes(optData.options.challenge) as BufferSource,
        rpId: optData.options.rpId,
        timeout: optData.options.timeout,
        userVerification: optData.options.userVerification,
        allowCredentials: (optData.options.allowCredentials || []).map((c) => ({
          type: "public-key" as const,
          id: b64UrlToBytes(c.id) as BufferSource,
        })),
      };

      const assertion = (await navigator.credentials.get({ publicKey: getOpts })) as PublicKeyCredential | null;
      if (!assertion) return;
      const assertResp = assertion.response as AuthenticatorAssertionResponse;

      const verifyResp = await fetch("/api/v1/auth/passkey/login-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challenge_id: optData.challenge_id,
          id: bytesToB64Url(assertion.rawId),
          authenticator_data: bytesToB64Url(assertResp.authenticatorData),
          client_data_json: bytesToB64Url(assertResp.clientDataJSON),
          signature: bytesToB64Url(assertResp.signature),
        }),
      });
      const verifyData = (await verifyResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        error?: string;
      };
      if (!verifyResp.ok || !verifyData.ok) {
        errEl.textContent = verifyData.error || tr("Passkey 验证失败", "Passkey verification failed");
        errEl.hidden = false;
        return;
      }
      ($("auth-password") as HTMLInputElement).value = "";
      showAppShell();
      await refreshOverview();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "NotAllowedError")) {
        errEl.textContent = tr("Passkey 验证中断或当前域名不匹配", "Passkey verification aborted or domain mismatch");
        errEl.hidden = false;
      }
    } finally {
      btn.disabled = false;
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
