import {
  buildCardSparklineSvg,
  buildRadialGaugeSvg,
  renderInteractiveCpuChart,
  renderInteractiveTrafficChart,
} from "./charts";
import {
  DEFAULT_FX_RATES_TO_CNY,
  billingModeLabel,
  buildBatchUpgradeCommand,
  buildBillingHistoryCsv,
  buildRenewalsIcs,
  buildUpgradeCommand,
  bytesPerTrafficGB,
  compareSemver,
  computeFleetFinOpsSummary,
  computeServerRemainingValue,
  copyTextWithFeedback,
  currencySymbol,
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
  parseTagInput,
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
  BillingCycleHistoryItem,
  CfUsageResponse,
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
  ReadOnlyTokenItem,
  ServerAlertOverrides,
  SettingsResponse,
  UpdateCheckResponse,
} from "./types";

// Application State
let serversCache: ClientServer[] = [];
let lastOverviewData: OverviewResponse | null = null;
let passkeysCache: PasskeyPublicItem[] = [];
let roTokensCache: ReadOnlyTokenItem[] = [];
let freshRoToken: { token: string; label: string } | null = null;
let cfUsageCache: CfUsageResponse | null = null;
const PASSKEY_HINT_STORAGE_KEY = "qp-passkey-bound";
let serverTimeSec = Math.floor(Date.now() / 1000);
let workerVersion = "1.6.0";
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
let activeTag = "";
let activeBatchUpgradeTag = "";
let searchQuery = "";
let manageSearchQuery = "";
let viewMode: "cards" | "table" = "cards";
let isDraggingCard = false;
let activeEventCat = "all";
let activeEventNode = "all";
let scriptServerId = "";
const freshPlainTokens = new Map<string, string>(); // In-memory only right after create/rotate
let freshEnrollToken: {
  id: string;
  key: string;
  hint: string;
  presetName: string;
  presetTags?: string[];
  expiresAt: number;
} | null = null;
let pendingEnrollTokens: EnrollTokenItem[] = [];
let cachedBindings: NotifyBindings | null = null;
let notifyFormDirty = false;
let notifySettingsLoaded = false;
let savedTgApiBase = "";
let savedSmtpHost = "";
let savedSmtpPort = 465;

const DEFAULT_CUSTOM_WEBHOOK_TEMPLATE = [
  "{",
  '  "title": "{{subject}}",',
  '  "server": "{{server}}",',
  '  "server_id": "{{server_id}}",',
  '  "severity": "{{severity}}",',
  '  "summary": "{{summary}}",',
  '  "content": "{{details_md}}",',
  '  "time": "{{time}}"',
  "}",
].join("\n");

const SMTP_PRESETS: Record<string, { host: string; port: number; security: "tls" | "starttls" }> = {
  qq: { host: "smtp.qq.com", port: 465, security: "tls" },
  "163": { host: "smtp.163.com", port: 465, security: "tls" },
  exmail: { host: "smtp.exmail.qq.com", port: 465, security: "tls" },
  aliyun: { host: "smtp.qiye.aliyun.com", port: 465, security: "tls" },
  gmail: { host: "smtp.gmail.com", port: 465, security: "tls" },
  outlook: { host: "smtp.office365.com", port: 587, security: "starttls" },
  fastmail: { host: "smtp.fastmail.com", port: 465, security: "tls" },
};

const WEBHOOK_PRESETS: Record<
  string,
  { contentType: "application/json" | "application/x-www-form-urlencoded"; template: string }
> = {
  serverchan: {
    contentType: "application/x-www-form-urlencoded",
    template: "title={{subject}}&desp={{summary}}%0A%0A{{details_md}}",
  },
  gotify: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        title: "{{severity_emoji}} {{subject}}",
        message: "{{summary}}\n\n{{details_md}}",
        priority: 5,
      },
      null,
      2
    ),
  },
  wxpusher: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        summary: "{{subject}}",
        content: "### {{subject}}\n\n**{{server}}** (`{{server_id}}`)\n\n{{summary}}\n\n{{details_md}}",
        contentType: 3,
      },
      null,
      2
    ),
  },
  pushplus: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        title: "{{subject}}",
        content: "### {{subject}}\n\n{{summary}}\n\n{{details_md}}",
        template: "markdown",
      },
      null,
      2
    ),
  },
  slack: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        text: "{{severity_emoji}} *{{subject}}*\n> {{summary}}\n{{details_md}}",
      },
      null,
      2
    ),
  },
  generic: {
    contentType: "application/json",
    template: DEFAULT_CUSTOM_WEBHOOK_TEMPLATE,
  },
};
let settingsLoadPromise: Promise<void> | null = null;
let enrollLoadPromise: Promise<void> | null = null;

const CPU_SCALE_STORAGE_KEY = "qp-cpu-scale";
let cpuChartScale: "fixed" | "auto" = "fixed";
let detailHistoryCache: {
  points: HistoryPoint[];
  includeDate: boolean;
  unitBase: 1000 | 1024;
} | null = null;
let detailServerId = "";
let detailRange: "24h" | "7d" | "30d" | "90d" = "24h";
let detailBillingRows: BillingCycleHistoryItem[] = [];
let detailBillingLoadedFor = "";
let historyReqSeq = 0;
let historyAbortCtrl: AbortController | null = null;
let countdownSec = 30;
let autoRefreshPaused = false;
let isRefreshingOverview = false;

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function isDemoMode(): boolean {
  return Boolean((window as unknown as { __QP_DEMO_MODE__?: boolean }).__QP_DEMO_MODE__);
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
  if (active.dataset.cardMenu) return `${prefix}[data-card-menu="${cssEscapeAttr(active.dataset.cardMenu)}"]`;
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

  currentThemeMode = mode;
  const cycleBtn = document.getElementById("btn-theme-cycle");
  if (cycleBtn) {
    cycleBtn.querySelectorAll<SVGElement>("[data-theme-icon]").forEach((svg) => {
      svg.toggleAttribute("hidden", svg.getAttribute("data-theme-icon") !== mode);
    });
    const label =
      mode === "system"
        ? tr("主题：跟随系统", "Theme: system")
        : mode === "light"
          ? tr("主题：浅色", "Theme: light")
          : tr("主题：深色", "Theme: dark");
    cycleBtn.title = label;
    cycleBtn.setAttribute("aria-label", label);
  }
}

let currentThemeMode: "system" | "light" | "dark" = "system";

function initThemeControls(): void {
  let initial: "system" | "light" | "dark" = "system";
  try {
    const saved = localStorage.getItem("qp-color-scheme");
    if (saved === "light" || saved === "dark") initial = saved;
  } catch {
    // ignore storage errors
  }
  applyThemeChoice(initial);

  document.getElementById("btn-theme-cycle")?.addEventListener("click", () => {
    const order = ["system", "light", "dark"] as const;
    applyThemeChoice(order[(order.indexOf(currentThemeMode) + 1) % order.length]);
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

function collectUniqueTags(servers: ClientServer[]): Array<{ tag: string; key: string; count: number }> {
  const map = new Map<string, { tag: string; key: string; count: number }>();
  for (const s of servers) {
    const seenOnNode = new Set<string>();
    for (const raw of s.tags || []) {
      const tag = String(raw || "").trim();
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seenOnNode.has(key)) continue;
      seenOnNode.add(key);
      const cur = map.get(key);
      if (cur) cur.count += 1;
      else map.set(key, { tag, key, count: 1 });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

function serverHasTag(s: ClientServer, tagKey: string): boolean {
  if (!tagKey) return true;
  return (s.tags || []).some((t) => t.toLowerCase() === tagKey);
}

function getActiveTagLabel(servers: ClientServer[]): string {
  if (!activeTag) return "";
  const match = collectUniqueTags(servers).find((item) => item.key === activeTag);
  return match ? match.tag : "";
}

function renderTagFilterBar(servers: ClientServer[]): void {
  const bar = $("tag-filter-bar");
  const tags = collectUniqueTags(servers);
  if (tags.length === 0) {
    activeTag = "";
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  if (activeTag && !tags.some((t) => t.key === activeTag)) {
    activeTag = "";
  }
  bar.hidden = false;
  bar.innerHTML = [
    `<button type="button" class="qp-tag-pill ${activeTag === "" ? "active" : ""}" data-tag-key="">${tr("全部标签", "All tags")} <span class="qp-pill-count">${servers.length}</span></button>`,
    ...tags.map(
      (t) =>
        `<button type="button" class="qp-tag-pill ${activeTag === t.key ? "active" : ""}" data-tag-key="${esc(t.key)}">#${esc(t.tag)} <span class="qp-pill-count">${t.count}</span></button>`
    ),
  ].join("");
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderFinOpsStrip(servers: ClientServer[], tagScopeLabel = ""): void {
  const strip = $("finops-strip");
  if (!servers || servers.length === 0) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }

  const fx = loadCustomFxRates();
  const fin = computeFleetFinOpsSummary(servers, fx);
  const hasAnyExpiry = servers.some((s) => /^\d{4}-\d{2}-\d{2}$/.test((s.expiry_date || "").trim()));
  if (fin.pricedCount === 0 && fin.freeCount === 0 && fin.renewals30dCount === 0 && !hasAnyExpiry) {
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
      ${tagScopeLabel ? `<span class="qp-kpi-scope-tag">#${esc(tagScopeLabel)}</span>` : ""}
      <span class="qp-finops-item">
        <span>${tr("月均成本", "Monthly cost")}</span>
        <strong>¥${fin.monthlyTotalCny.toFixed(2)}</strong>
      </span>
      <span class="qp-finops-item" title="${esc(tr(
        `${fin.pricedCount}台计费${fin.freeCount > 0 ? ` + ${fin.freeCount}台免费` : ""}${fin.unlabeledCount > 0 ? ` · ${fin.unlabeledCount}台未标价` : ""}`,
        `${fin.pricedCount} paid${fin.freeCount > 0 ? ` + ${fin.freeCount} free` : ""}${fin.unlabeledCount > 0 ? ` · ${fin.unlabeledCount} unlabeled` : ""}`
      ))}">
        <span>${tr("年成本", "Yearly")}</span>
        <strong>¥${fin.yearlyTotalCny.toFixed(0)}</strong>
      </span>
      ${
        fin.remainingCount > 0
          ? `<span class="qp-finops-item" title="${esc(tr(
              `按剩余有效天数折算 ${fin.remainingCount} 台未过期付费节点当前剩余价值（参考估值）`,
              `Amortized remaining value across ${fin.remainingCount} active paid node(s)`
            ))}">
              <span>${tr("剩余价值", "Remaining value")}</span>
              <strong>≈ ¥${fin.remainingTotalCny.toFixed(0)}</strong>
            </span>`
          : ""
      }
      <span class="qp-finops-item ${fin.renewals30dCount > 0 ? "is-warn" : ""}" title="${esc(renewalTooltip)}">
        <span>${tr("30 天内续费", "Renewals in 30d")}</span>
        <strong>${esc(renewalText)}</strong>
      </span>
    </div>
    <div class="qp-finops-actions">
      ${
        hasAnyExpiry
          ? `<button type="button" class="qp-mini-action qp-mini-quiet" data-export-ics="1" title="${esc(tr("导出含 7 天/1 天提醒的 RFC 5545 日历文件（纯前端生成，不含 Token 与备注）", "Export RFC 5545 calendar with 7d/1d alarms (client-side, no secrets or notes)"))}">${tr("导出续费日历 .ics", "Export .ics")}</button>`
          : ""
      }
      <button type="button" class="qp-mini-action qp-mini-quiet" data-open-fx="1" title="USD=${fx.USD} · EUR=${fx.EUR} · HKD=${fx.HKD}">${tr("汇率", "FX rates")}</button>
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
  const allSrvs = data.servers;
  const tagScopeLabel = getActiveTagLabel(allSrvs);
  if (activeTag && !tagScopeLabel) {
    activeTag = "";
  }
  const srvs = activeTag ? allSrvs.filter((s) => serverHasTag(s, activeTag)) : allSrvs;
  renderFinOpsStrip(srvs, tagScopeLabel);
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
  const notifyIssue =
    notify.enabled && notify.config_ready === false && notify.config_issue
      ? notify.config_issue
      : notify.enabled && !notify.email_to && notify.provider !== "console" && notify.provider !== "none"
        ? tr("未配置收件邮箱", "Missing recipient email")
        : "";

  // D1 quota is platform metadata, not fleet health: surface it on the System page instead.
  const d1El = document.getElementById("sys-d1-usage");
  if (d1El) {
    if (cfUsageCache?.enabled && cfUsageCache.usage) {
      const u = cfUsageCache.usage;
      d1El.textContent = tr(
        `写入 ${u.d1_writes_pct}% · 读取 ${u.d1_reads_pct}%（真实 · UTC ${u.date_utc}）`,
        `Writes ${u.d1_writes_pct}% · Reads ${u.d1_reads_pct}% (Live · UTC ${u.date_utc})`
      );
    } else {
      d1El.textContent = tr(
        `写入 ${d1.writes_pct}% · 读取 ${d1.reads_pct}%（估算 · 免费额度/日）`,
        `Writes ${d1.writes_pct}% · Reads ${d1.reads_pct}% (Est. · free tier / day)`
      );
    }
  }

  const attention = srvs.filter(needsAttention);
  const attnNames = attention.slice(0, 2).map((s) => esc(s.name)).join(tr("、", ", "));
  const attnMore = attention.length > 2 ? tr(` 等 ${attention.length} 台`, ` +${attention.length - 2}`) : "";
  const unit = (n: number) => tr(`${n} 台`, `${n}`);

  $("kpi-strip").innerHTML = `
    <div class="qp-kpi-card">
      <span class="qp-kpi-label">${tr("在线", "Online")}${tagScopeLabel ? `<span class="qp-kpi-scope-tag">#${esc(tagScopeLabel)}</span>` : ""}</span>
      <div class="qp-kpi-val">${online}<span class="qp-kpi-unit">/ ${total}</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${onlineRatio}%; background: var(--c-emerald);"></div>
        ${offline > 0 ? `<div class="qp-mini-fill" style="inline-size: ${(offline / Math.max(1, total)) * 100}%; background: var(--c-rose);"></div>` : ""}
      </div>
      <div class="qp-kpi-foot">
        <span>${tr(`海外 ${overseasOnline}/${overseasTotal} · 国内 ${cnOnline}/${cnTotal}`, `Overseas ${overseasOnline}/${overseasTotal} · China ${cnOnline}/${cnTotal}`)}</span>
        ${offline > 0 ? `<span class="qp-kpi-bad">${tr(`${offline} 台离线`, `${offline} offline`)}</span>` : ""}
      </div>
    </div>

    <div class="qp-kpi-card">
      <span class="qp-kpi-label">${tr("实时吞吐", "Throughput")}</span>
      <div class="qp-kpi-val qp-kpi-val-sm">
        <span class="qp-rate-rx">↓</span> ${fmtRate(totalRxRate)}
      </div>
      <div class="qp-kpi-foot">
        <span class="qp-mono"><span class="qp-rate-tx">↑</span> ${fmtRate(totalTxRate)}</span>
        <span>${tr("近 1 分钟", "last 1 min")}</span>
      </div>
    </div>

    <div class="qp-kpi-card">
      <span class="qp-kpi-label">${tr("本月流量", "Monthly traffic")}${excludedCount > 0 ? `<span class="qp-kpi-note" title="${tr(`${excludedCount} 台未计入流量池`, `${excludedCount} excluded from pool`)}">ⓘ</span>` : ""}</span>
      <div class="qp-kpi-val">${totalBillableText}<span class="qp-kpi-unit">/ ${totalQuotaGB} GB</span></div>
      <div class="qp-mini-track">
        <div class="qp-mini-fill" style="inline-size: ${poolPct.toFixed(1)}%; background: var(--c-cyan);"></div>
      </div>
      <div class="qp-kpi-foot">
        <span>${tr("最高", "Top")}: ${topTrafficNode ? esc(topTrafficNode.name) : "—"}</span>
        <span class="qp-mono">${topTrafficNode ? `${topTrafficNode.traffic_pct}%` : "0%"}</span>
      </div>
    </div>

    <button type="button" class="qp-kpi-card qp-kpi-action ${attention.length > 0 ? "is-attn" : ""}" data-kpi-filter="attention">
      <span class="qp-kpi-label">${tr("需关注", "Needs attention")}</span>
      <div class="qp-kpi-val">${attention.length > 0 ? unit(attention.length) : tr("无", "None")}</div>
      <div class="qp-kpi-foot">
        <span>${attention.length > 0 ? `${attnNames}${attnMore}` : tr("所有节点运行正常", "All nodes healthy")}</span>
        ${notifyIssue ? `<span class="qp-kpi-bad" data-jump-notify="1" title="${esc(notifyIssue)}">${tr("通知未配置", "Alerts not set")}</span>` : ""}
      </div>
    </button>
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
    ...(s.tags || []),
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
  renderTagFilterBar(all);
  const tagScoped = activeTag ? all.filter((s) => serverHasTag(s, activeTag)) : all;
  const overseas = tagScoped.filter((s) => !s.is_domestic);
  const domestic = tagScoped.filter((s) => s.is_domestic);
  const attention = tagScoped.filter(needsAttention);
  const fleetAttention = all.filter(needsAttention);

  $("nav-badge-nodes").textContent = String(all.length);
  $("cnt-all").textContent = String(tagScoped.length);
  $("cnt-overseas").textContent = String(overseas.length);
  $("cnt-domestic").textContent = String(domestic.length);
  $("cnt-attention").textContent = String(attention.length);

  const alertBadge = $("nav-badge-alerts");
  if (fleetAttention.length > 0) {
    alertBadge.hidden = false;
    alertBadge.textContent = String(fleetAttention.length);
    alertBadge.style.color = "var(--warn-fg)";
  } else {
    alertBadge.hidden = true;
  }

  let list = tagScoped;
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
      ? tr(`没有匹配“${qText}”的节点`, `No nodes match "${qText}"`)
      : tr("当前筛选下没有节点", "No nodes in this filter");
    searchEmptyEl.hidden = false;
    cardsEl.hidden = true;
    tableEl.hidden = true;
    return;
  }

  searchEmptyEl.hidden = true;
  cardsEl.hidden = viewMode !== "cards";
  tableEl.hidden = viewMode !== "table";

  const pctOf = (used: number, total: number) =>
    total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0;
  // Single disk metric used by both cards & table: the fullest mount (most actionable),
  // pairing its exact used/total bytes so the percentage and capacity subtitle always match.
  const diskSummaryOf = (s: ClientServer) => {
    let pct = pctOf(s.disk_used_bytes, s.disk_total_bytes);
    let used = s.disk_used_bytes;
    let total = s.disk_total_bytes;
    const mounts = (s.disk_mounts || []).filter((m) => m.total_bytes > 0);
    for (const m of mounts) {
      const mp = pctOf(m.used_bytes, m.total_bytes);
      if (mp > pct) {
        pct = mp;
        used = m.used_bytes;
        total = m.total_bytes;
      }
    }
    const title =
      mounts.length > 1
        ? mounts
            .map(
              (m) =>
                `${m.path} ${fmtBytesCompact(m.used_bytes)}/${fmtBytesCompact(m.total_bytes)} (${pctOf(m.used_bytes, m.total_bytes).toFixed(0)}%)`
            )
            .join(" · ")
        : "";
    return { pct, used, total, title };
  };
  const expiryInfo = (s: ClientServer) => {
    const price = s.price_label ? ` · ${esc(s.price_label)}` : "";
    const autoBadge = s.auto_renew ? ` <span class="qp-autorenew-pill" title="${tr("已开启到期自动顺延", "Auto-extend enabled")}">↻</span>` : "";
    if (s.days_until_expiry === null) {
      return { text: `${tr("长期", "No expiry")}${price}`, html: `${tr("长期", "No expiry")}${price}`, short: tr("长期", "No expiry"), level: "" };
    }
    const d = s.days_until_expiry;
    const short =
      d < 0
        ? tr(`已过期 ${Math.abs(d)} 天`, `${Math.abs(d)}d overdue`)
        : d === 0
          ? tr("今天到期", "Due today")
          : tr(`${d} 天后到期`, `Due in ${d}d`);
    return {
      text: `${short}${price}${s.auto_renew ? tr(" · 自动续费", " · Auto-renew") : ""}`,
      html: `${short}${price}${autoBadge}`,
      short,
      level: d <= 7 ? "warn" : d <= 30 ? "soon" : "",
    };
  };

  cardsEl.innerHTML = list
    .map((s) => {
      const isOff = s.status === "offline";
      const isPending = s.status === "pending";
      const warnState = !isOff && !isPending && needsAttention(s);
      const cardState = isOff ? "offline" : isPending ? "pending" : warnState ? "warn" : "ok";
      const noData = isOff || isPending;

      const memPct = pctOf(s.mem_used_bytes, s.mem_total_bytes);
      const disk = diskSummaryOf(s);

      const statusHtml = isOff
        ? `<span class="qp-status-pill qp-status-offline">${tr("离线", "Offline")} · ${fmtAgo(s.last_seen_at, serverTimeSec)}</span>`
        : isPending
          ? `<span class="qp-status-pill qp-status-pending">${tr("等待接入", "Pending")}</span>`
          : `<span class="qp-status-dot" title="${tr("最近上报", "Last report")}">${fmtAgo(s.last_seen_at, serverTimeSec)}</span>`;

      const quotaFillClass = s.traffic_pct >= 92 ? "crit" : s.traffic_pct >= 80 ? "warn" : "";
      const exp = expiryInfo(s);

      const regionText = `${esc(s.region_code || "VPS")}${s.region_label ? ` · ${esc(s.region_label)}` : ""}`;
      const subInfo = isPending
        ? tr("在主机上运行安装命令即可上线", "Run the install command on the host")
        : `${esc(shortOsName(s.os_info))} · ${tr("运行", "up")} ${fmtUptime(s.uptime_sec)}`;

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
        chipParts.push(`<span class="qp-res-alert-chip muted">${tr(`已静音 · 剩 ${esc(muteRem)}`, `Muted · ${esc(muteRem)} left`)}</span>`);
      }
      if ((s.oom_kills || 0) > 0) {
        chipParts.push(`<span class="qp-res-alert-chip crit">${tr("内核 OOM", "Kernel OOM")} ×${s.oom_kills}</span>`);
      }
      if ((s.disk_ro_mounts || []).length > 0 && ((s.resource_alert_mask || 0) & 64) === 0) {
        chipParts.push(`<span class="qp-res-alert-chip crit">${tr("只读 FS", "RO FS")}: ${esc((s.disk_ro_mounts || []).join(","))}</span>`);
      }
      for (const a of resAlerts) {
        const isCritChip = a === "文件系统只读" || a === "Read-Only FS";
        chipParts.push(`<span class="qp-res-alert-chip${isCritChip ? " crit" : ""}">${esc(a)}</span>`);
      }
      const resAlertStripHtml =
        chipParts.length > 0 ? `<div class="qp-res-alert-strip">${chipParts.join("")}</div>` : "";

      const nodeTags = (s.tags || []).filter(Boolean);
      const nodeTagsHtml =
        nodeTags.length > 0
          ? `<div class="qp-node-tags">${nodeTags
              .slice(0, 4)
              .map((tg) => `<span class="qp-node-tag">#${esc(tg)}</span>`)
              .join("")}${nodeTags.length > 4 ? `<span class="qp-node-tag">+${nodeTags.length - 4}</span>` : ""}</div>`
          : "";

      const ring = (title: string, pct: number, sub: string, tip = "") => `
        <div class="qp-ring-item"${tip ? ` title="${esc(tip)}"` : ""}>
          ${buildRadialGaugeSvg(noData ? 0 : pct, gaugeStrokeColor(pct))}
          <div class="qp-ring-meta">
            <span class="qp-ring-title">${title}</span>
            <span class="qp-ring-val">${noData ? "—" : `${pct.toFixed(0)}%`}</span>
            <span class="qp-ring-sub">${sub}</span>
          </div>
        </div>`;

      return `
        <article class="qp-node-card" data-state="${cardState}" data-server-id="${esc(s.id)}" data-detail-id="${esc(s.id)}">
          <div class="qp-node-head">
            <div class="qp-node-title">
              <h2 class="qp-node-name" title="${esc(s.name)}">${esc(s.name)}</h2>
              ${s.notes && !isPending ? `<span class="qp-node-info" title="${esc(s.notes)}" aria-label="${tr("备注", "Notes")}: ${esc(s.notes)}">ⓘ</span>` : ""}
            </div>
            <div class="qp-node-top-right">
              ${statusHtml}
              <button type="button" class="qp-drag-handle" data-drag-id="${esc(s.id)}" aria-label="${tr(`拖动或按方向键调整 ${esc(s.name)} 排序`, `Reorder ${esc(s.name)}`)}" title="${tr("拖动排序", "Drag to reorder")}">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>
              </button>
            </div>
            <div class="qp-node-sub-row">
              <span class="qp-node-loc ${regionEmblemClass(s.region_code)}" title="${regionText}">${regionText}</span>
              <span class="qp-node-sub" title="${subInfo}">${subInfo}</span>
            </div>
            ${nodeTagsHtml}
          </div>

          <div class="qp-rings-row">
            ${ring("CPU", s.cpu_pct, noData ? "" : `load ${s.load_1.toFixed(2)}`)}
            ${ring(tr("内存", "RAM"), memPct, noData ? "" : `${fmtBytesCompact(s.mem_used_bytes)} / ${fmtBytesCompact(s.mem_total_bytes)}`)}
            ${ring(tr("磁盘", "Disk"), disk.pct, noData ? "" : `${fmtBytesCompact(disk.used)} / ${fmtBytesCompact(disk.total)}`, noData ? "" : disk.title)}
          </div>

          <div class="qp-spark-wrap">
            <div class="qp-spark-head" title="${tr(`近期 CPU 峰值 ${latestCpuPeak}%`, `Recent CPU peak ${latestCpuPeak}%`)}">
              <span>${tr("CPU 走势", "CPU trend")}</span>
              <span class="qp-rate-badges" title="${tr(`实时速率 · 近期 CPU 峰值 ${latestCpuPeak}%`, `Live rate · Recent CPU peak ${latestCpuPeak}%`)}">
                <span class="qp-rate-rx">↓ ${isOff ? "0 B/s" : fmtRate(s.rx_rate_bps)}</span>
                <span class="qp-rate-tx">↑ ${isOff ? "0 B/s" : fmtRate(s.tx_rate_bps)}</span>
              </span>
            </div>
            ${buildCardSparklineSvg(s.id, s.sparkline, isOff)}
          </div>

          <div class="qp-traffic-box">
            <div class="qp-quota-row">
              <span class="qp-quota-label">${tr("本月流量", "This month")}</span>
              <span class="qp-mono qp-quota-val ${s.traffic_pct >= 80 ? "is-warn" : ""}" title="${billingModeLabel(s.billing_mode)} · ${
                s.traffic_unit_base === 1000 ? "1000 (GB)" : "1024 (GiB)"
              } · ${
                s.billing_cycle_type === "rolling_days"
                  ? tr(`每 ${s.billing_cycle_days || 30} 天滚动重置`, `rolling ${s.billing_cycle_days || 30}d reset`)
                  : tr(`每月 ${s.billing_reset_day} 日重置`, `resets on day ${s.billing_reset_day}`)
              }${s.exclude_from_total ? tr(" · 不计入总池", " · excluded from pool") : ""}">
                ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${unitLabel}
              </span>
            </div>
            <div class="qp-quota-bar" title="${tr(`已用 ${s.traffic_pct}%，${s.days_until_reset} 天后重置`, `${s.traffic_pct}% used, resets in ${s.days_until_reset}d`)}">
              <div class="qp-quota-fill ${quotaFillClass}" style="inline-size: ${s.traffic_pct}%"></div>
            </div>
          </div>

          ${resAlertStripHtml}

          <div class="qp-node-foot">
            <span class="qp-expiry-chip ${exp.level}" title="${esc(exp.text)}">${exp.html}</span>
            <button type="button" class="qp-card-more" data-card-menu="${esc(s.id)}" data-muted="${isMuted ? "1" : "0"}" aria-haspopup="menu" aria-label="${tr(`${esc(s.name)} 的更多操作`, `More actions for ${esc(s.name)}`)}" title="${tr("更多操作", "More")}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
            </button>
          </div>
        </article>
      `;
    })
    .join("");

  $("servers-tbody").innerHTML = list
    .map((s) => {
      const isOff = s.status === "offline";
      const isPending = s.status === "pending";
      const warnState = !isOff && !isPending && needsAttention(s);
      const rowState = isOff ? "offline" : isPending ? "pending" : warnState ? "warn" : "ok";
      const noData = isOff || isPending;
      const memPct = Math.round(pctOf(s.mem_used_bytes, s.mem_total_bytes));
      const diskPct = Math.round(diskSummaryOf(s).pct);
      const exp = expiryInfo(s);
      const muteRem = fmtMuteRemaining(s.muted_until, serverTimeSec);
      const meterAttr = (pctVal: number) => {
        if (noData) return "";
        const clamped = Math.max(0, Math.min(100, pctVal));
        const colorPart =
          clamped >= 90
            ? "--meter-c: var(--c-rose);"
            : clamped >= 75
              ? "--meter-c: var(--c-amber);"
              : "";
        return ` style="--pct: ${clamped.toFixed(1)}%; ${colorPart}"`;
      };
      const meterCls = noData ? "" : " qp-td-meter";

      return `
        <tr class="clickable" data-state="${rowState}" data-detail-id="${esc(s.id)}">
          <td data-label="${tr("节点", "Node")}" class="qp-td-lead">
            <div class="qp-td-main">
              <strong>${esc(s.name)}</strong>
              <span class="qp-muted-xs"> ${esc(s.region_code)}${s.region_label ? ` · ${esc(s.region_label)}` : ""}</span>
              ${
                (s.tags || []).length > 0
                  ? `<div class="qp-node-tags">${(s.tags || [])
                      .slice(0, 3)
                      .map((tg) => `<span class="qp-node-tag">#${esc(tg)}</span>`)
                      .join("")}</div>`
                  : ""
              }
            </div>
          </td>
          <td data-label="${tr("状态", "Status")}" class="qp-nowrap-cell">
            <span class="qp-td-status">
              <span class="qp-td-dot ${isOff ? "is-offline" : isPending ? "is-pending" : "is-online"}" aria-hidden="true"></span>
              <span>${isOff ? tr("离线", "Offline") : isPending ? tr("等待接入", "Pending") : tr("在线", "Online")}</span>
            </span>
            <span class="qp-muted-xs qp-mono"> ${fmtAgo(s.last_seen_at, serverTimeSec)}</span>
            ${muteRem ? `<span class="qp-muted-xs"> · ${tr("已静音", "muted")}</span>` : ""}
          </td>
          <td data-label="CPU" class="num qp-mono qp-nowrap-cell${meterCls}"${meterAttr(s.cpu_pct)}>${noData ? "—" : `${s.cpu_pct.toFixed(1)}%`}</td>
          <td data-label="${tr("内存", "Memory")}" class="num qp-mono qp-nowrap-cell${meterCls}"${meterAttr(memPct)}>${noData ? "—" : `${memPct}%`}</td>
          <td data-label="${tr("磁盘", "Disk")}" class="num qp-mono qp-nowrap-cell${meterCls}"${meterAttr(diskPct)}>${noData ? "—" : `${diskPct}%`}</td>
          <td data-label="${tr("实时速率", "Live Rate")}" class="num qp-mono qp-rate-cell">↓${noData ? "0 B/s" : fmtRate(s.rx_rate_bps)} ↑${noData ? "0 B/s" : fmtRate(s.tx_rate_bps)}</td>
          <td data-label="${tr("本月流量", "Monthly Traffic")}" class="qp-mono qp-nowrap-cell">
            <span class="${s.traffic_pct >= 80 ? "qp-txt-warn" : ""}">
              ${fmtGB(s.cycle_billable_bytes, s.traffic_unit_base)} / ${s.monthly_quota_gb} ${trafficUnitLabel(s.traffic_unit_base)} (${s.traffic_pct}%)
            </span>
          </td>
          <td data-label="${tr("到期", "Expiry")}" class="num qp-nowrap-cell ${exp.level === "warn" ? "qp-txt-warn" : ""}">${exp.short}</td>
          <td data-label="${tr("操作", "Actions")}" class="num">
            <button type="button" class="qp-card-more" data-card-menu="${esc(s.id)}" data-muted="${muteRem ? "1" : "0"}" aria-haspopup="menu" aria-label="${tr(`${esc(s.name)} 的更多操作`, `More actions for ${esc(s.name)}`)}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
            </button>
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
    announceReorder(tr(`已将 ${movedServer.name} 移至第 ${newPos} 位`, `Moved ${movedServer.name} to position ${newPos}`));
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
      ? tr(`离线 · ${fmtAgo(srv.last_seen_at, serverTimeSec)}`, `Offline · ${fmtAgo(srv.last_seen_at, serverTimeSec)}`)
      : srv.status === "pending"
        ? tr("等待接入", "Pending")
        : tr(`在线 · ${fmtAgo(srv.last_seen_at, serverTimeSec)}`, `Online · ${fmtAgo(srv.last_seen_at, serverTimeSec)}`);

  const subParts = [`ID: ${srv.id}`];
  if (srv.tags && srv.tags.length > 0) {
    subParts.push(srv.tags.map((tg) => `#${tg}`).join(" "));
  }
  if (srv.notes) subParts.push(srv.notes);
  $("detail-subtitle").textContent = subParts.join(" · ");

  const muteRem = fmtMuteRemaining(srv.muted_until, serverTimeSec);
  const muteBox = $("detail-mute-controls");
  if (muteRem) {
    muteBox.innerHTML = `
      <button type="button" class="qp-btn qp-btn-ghost qp-btn-sm qp-mini-muted-active" data-detail-mute="0" title="${tr("恢复该节点的告警推送", "Resume alert delivery for this node")}">
        ${tr(`已静音 (${esc(muteRem)}) · 解除`, `Muted (${esc(muteRem)}) · Unmute`)}
      </button>
    `;
  } else {
    muteBox.innerHTML = `
      <button type="button" class="qp-mini-action" data-detail-mute="60" title="${tr("暂停告警推送 1 小时", "Mute alerts for 1 hour")}">${tr("静音 1h", "Mute 1h")}</button>
      <button type="button" class="qp-mini-action" data-detail-mute="360" title="${tr("暂停告警推送 6 小时", "Mute alerts for 6 hours")}">6h</button>
      <button type="button" class="qp-mini-action" data-detail-mute="1440" title="${tr("暂停告警推送 24 小时", "Mute alerts for 24 hours")}">24h</button>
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
    : `<span class="qp-spec-muted">${tr("待升级 Agent 获取", "Upgrade agent to report")}</span>`;

  const memHtml =
    srv.mem_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.mem_used_bytes)} / ${fmtBytesCompact(srv.mem_total_bytes)}</span> <span class="qp-spec-muted">(${memPct.toFixed(1)}%)</span>`
      : `<span class="qp-spec-muted">—</span>`;

  const swapHtml =
    srv.swap_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.swap_used_bytes)} / ${fmtBytesCompact(srv.swap_total_bytes)}</span> <span class="qp-spec-muted">(${swapPct.toFixed(1)}%)</span>`
      : srv.status === "pending"
        ? `<span class="qp-spec-muted">—</span>`
        : `<span class="qp-spec-muted">${tr("未启用", "Off")}</span>`;

  const diskMountsHtml =
    srv.disk_mounts && srv.disk_mounts.length > 1
      ? `<div class="qp-mount-chips" style="margin-top:0.28rem;">${srv.disk_mounts
          .map((m) => {
            const mp = m.total_bytes > 0 ? Math.min(100, (m.used_bytes / m.total_bytes) * 100) : 0;
            const inPart = typeof m.inode_pct === "number" && m.inode_pct > 0 ? ` · Inode ${m.inode_pct.toFixed(0)}%` : "";
            const roPart = m.read_only ? " · RO" : "";
            const chipCls = m.read_only ? "crit" : mp >= 85 || (m.inode_pct || 0) >= 85 ? "warn" : "";
            return `<span class="qp-mount-chip ${chipCls}">${esc(m.path)} ${fmtBytesCompact(m.used_bytes)}/${fmtBytesCompact(m.total_bytes)} (${mp.toFixed(0)}%${inPart}${roPart})</span>`;
          })
          .join("")}</div>`
      : "";

  const inodePct = typeof srv.disk_inode_pct === "number" ? srv.disk_inode_pct : 0;
  const roMounts = srv.disk_ro_mounts || [];
  const inodeSuffix =
    inodePct > 0
      ? ` <span class="${inodePct >= 85 ? "qp-spec-warn" : "qp-spec-muted"}">· Inode ${inodePct.toFixed(1)}%</span>`
      : "";
  const roSuffix =
    roMounts.length > 0
      ? ` <span class="qp-res-alert-chip crit" style="font-size:0.68rem;">${tr("只读", "RO")}: ${esc(roMounts.join(", "))}</span>`
      : "";

  const diskHtml =
    srv.disk_total_bytes > 0
      ? `<span class="qp-nowrap">${fmtBytesCompact(srv.disk_used_bytes)} / ${fmtBytesCompact(srv.disk_total_bytes)}</span> <span class="qp-spec-muted">(${diskPct.toFixed(1)}%)</span>${inodeSuffix}${roSuffix}${diskMountsHtml}`
      : `<span class="qp-spec-muted">—</span>`;

  const tcpHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : (srv.tcp_inuse || 0) > 0 || (srv.tcp_tw || 0) > 0
      ? `${srv.tcp_inuse || 0} ${tr("活跃", "active")} <span class="qp-spec-muted">· ${srv.tcp_tw || 0} TIME_WAIT${srv.tcp_orphan ? ` · ${srv.tcp_orphan} Orphan` : ""}</span>`
      : `<span class="qp-spec-muted">${tr("0（或待升级 v1.4+ Agent）", "0 (or upgrade to v1.4+ agent)")}</span>`;

  const verRaw = (srv.agent_version || "").trim();
  const isPreV14 = Boolean(verRaw && compareSemver(verRaw, "1.4.0") < 0);
  const oomRaw = typeof srv.oom_kills === "number" ? srv.oom_kills : -1;
  const oomHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : oomRaw < 0 || (isPreV14 && oomRaw === 0)
      ? `<span class="qp-spec-muted">${tr("待升级 v1.4+ Agent", "Upgrade to v1.4+ agent")}</span>`
      : oomRaw > 0
        ? `<span class="qp-spec-warn">${tr(`本次启动发生 ${oomRaw} 次 OOM`, `${oomRaw} OOM kill(s) since boot`)}</span>`
        : `0 <span class="qp-spec-muted">(${tr("正常", "none")})</span>`;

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
          ? ` <button type="button" class="qp-mini-action qp-mini-action-inline" data-copy-upgrade="1" title="${tr("复制升级命令", "Copy upgrade command")}">${tr(`升级至 v${esc(workerVersion)}`, `Upgrade to v${esc(workerVersion)}`)}</button>`
          : ""
      }`
    : `<span class="qp-spec-muted">${tr("等待上报", "Pending")}</span>`;

  const stealPct = typeof srv.cpu_steal_pct === "number" ? srv.cpu_steal_pct : 0;
  const iowaitPct = typeof srv.cpu_iowait_pct === "number" ? srv.cpu_iowait_pct : 0;
  const stealHtml = isOffOrPending
    ? `<span class="qp-spec-muted">—</span>`
    : `<span class="${stealPct >= 5 ? "qp-spec-warn" : ""}">Steal ${stealPct.toFixed(1)}%${stealPct >= 5 ? tr(" (争抢)", " (contention)") : ""}</span> <span class="${iowaitPct >= 15 ? "qp-spec-warn" : "qp-spec-muted"}">· IO Wait ${iowaitPct.toFixed(1)}%${iowaitPct >= 15 ? tr(" (磁盘瓶颈)", " (I/O bound)") : ""}</span>`;
  const tempRowHtml =
    !isOffOrPending && typeof srv.temp_c === "number" && Number.isFinite(srv.temp_c)
      ? `<dt>${tr("硬件温度", "Temp")}</dt><dd><span class="${srv.temp_c >= 80 ? "qp-spec-warn" : ""}">${srv.temp_c.toFixed(1)} °C</span></dd>`
      : "";
  const unitLabel = trafficUnitLabel(srv.traffic_unit_base);
  const unitBaseTag = srv.traffic_unit_base === 1000 ? "1000" : "1024";
  const tzLabel = fmtTzOffset(srv.billing_tz_offset_min);

  const virtLabel = fmtVirtLabel(srv.virt_type);
  const runtimeHtml = `${virtLabel ? `${esc(virtLabel)} · ` : ""}${tr("已运行", "Up")} ${fmtUptime(srv.uptime_sec)}`;

  let nicHtml: string;
  if (hasNicDrift(srv.primary_nic, srv.detected_nic)) {
    nicHtml = `<span>${esc(srv.detected_nic)}</span> <span class="qp-spec-warn">${tr(`（与预设 ${esc(srv.primary_nic)} 不一致，请更新 agent.env）`, `(differs from ${esc(srv.primary_nic)}; update agent.env)`)}</span>`;
  } else if (srv.primary_nic && srv.detected_nic) {
    nicHtml = `${esc(srv.detected_nic)} <span class="qp-spec-muted">(${tr("已匹配", "matched")})</span>`;
  } else if (srv.primary_nic) {
    nicHtml = `${esc(srv.primary_nic)} <span class="qp-spec-muted">(${tr("预设", "configured")})</span>`;
  } else {
    nicHtml = `${esc(srv.detected_nic || tr("自动识别", "Auto"))} <span class="qp-spec-muted">(${tr("自动", "auto")})</span>`;
  }

  let expiryHtml = `${tr("长期", "No expiry")}${srv.price_label ? ` · ${esc(srv.price_label)}` : ""}`;
  if (srv.expiry_date && srv.days_until_expiry !== null) {
    const isWarn = srv.days_until_expiry <= 7;
    const remTxt =
      srv.days_until_expiry < 0
        ? tr(`已过期 ${Math.abs(srv.days_until_expiry)} 天`, `${Math.abs(srv.days_until_expiry)}d overdue`)
        : tr(`剩余 ${srv.days_until_expiry} 天`, `${srv.days_until_expiry}d left`);
    const priceSuffix = srv.price_label ? ` · ${esc(srv.price_label)}` : "";
    const autoSuffix = srv.auto_renew
      ? ` <span class="qp-spec-badge">${tr("自动顺延", "Auto-renew")}</span>`
      : "";
    const remVal = computeServerRemainingValue(srv, loadCustomFxRates());
    const remValSuffix =
      remVal && remVal.valueCny > 0
        ? ` <span class="qp-seg qp-spec-muted">· ${tr("剩余估值", "Rem. value")} ≈ ${
            remVal.currency !== "CNY"
              ? `${currencySymbol(remVal.currency)}${remVal.valueInCurrency.toFixed(2)} (¥${remVal.valueCny.toFixed(0)})`
              : `¥${remVal.valueCny.toFixed(2)}`
          }</span>`
        : "";
    expiryHtml = `<span class="qp-seg ${isWarn ? "qp-spec-warn" : ""}">${esc(srv.expiry_date)} (${remTxt})</span>${priceSuffix ? ` <span class="qp-seg ${isWarn ? "qp-spec-warn" : ""}">${priceSuffix.trim()}</span>` : ""}${autoSuffix}${remValSuffix}`;
  }

  const cycleDescHtml =
    srv.billing_cycle_type === "rolling_days"
      ? tr(
          `每 ${srv.billing_cycle_days || 30} 天滚动${srv.billing_anchor_date ? ` (锚点 ${esc(srv.billing_anchor_date)})` : ""}`,
          `Rolling ${srv.billing_cycle_days || 30}d${srv.billing_anchor_date ? ` (anchor ${esc(srv.billing_anchor_date)})` : ""}`
        )
      : tr(`${srv.billing_reset_day}日重置`, `Day ${srv.billing_reset_day}`);

  $("detail-specs-grid").innerHTML = `
    <section class="qp-spec-card" aria-label="${tr("硬件与系统", "Hardware & System")}">
      <h3 class="qp-spec-title">${tr("硬件与系统", "Hardware & System")}</h3>
      <dl class="qp-spec-list">
        <dt>${tr("处理器", "CPU")}</dt>
        <dd class="qp-spec-sans">${cpuModelHtml}</dd>
        <dt>${tr("规格", "Cores")}</dt>
        <dd><span class="qp-seg">${srv.cpu_cores || 1} vCPU</span>${srv.arch ? ` <span class="qp-seg qp-spec-muted">· ${esc(srv.arch)}</span>` : ""}</dd>
        <dt>${tr("内存", "Memory")}</dt>
        <dd>${memHtml}</dd>
        <dt>Swap</dt>
        <dd>${swapHtml}</dd>
        <dt>${tr("磁盘", "Disk")}</dt>
        <dd>${diskHtml}</dd>
        <dt>${tr("系统", "OS")}</dt>
        <dd class="qp-spec-sans">${esc(srv.os_info || "—")}</dd>
        <dt>${tr("内核", "Kernel")}</dt>
        <dd class="qp-spec-sans">${esc(srv.kernel_info || "—")}</dd>
        <dt>${tr("负载", "Load")}</dt>
        <dd>${loadHtml}</dd>
        <dt>Steal / IO Wait</dt>
        <dd>${stealHtml}</dd>
        ${tempRowHtml}
        <dt>${tr("TCP 连接", "TCP")}</dt>
        <dd>${tcpHtml}</dd>
        <dt>${tr("内核 OOM", "OOM")}</dt>
        <dd>${oomHtml}</dd>
      </dl>
    </section>

    <section class="qp-spec-card" aria-label="${tr("Agent 与计费", "Agent & Billing")}">
      <h3 class="qp-spec-title">${tr("Agent 与计费", "Agent & Billing")}</h3>
      <dl class="qp-spec-list">
        <dt>Agent</dt>
        <dd>${agentVerHtml} <span class="qp-seg qp-spec-muted">· ${srv.report_interval_sec}s</span></dd>
        <dt>${tr("运行环境", "Runtime")}</dt>
        <dd class="qp-spec-sans">${runtimeHtml}</dd>
        <dt>${tr("网卡", "NIC")}</dt>
        <dd>${nicHtml}</dd>
        <dt>${tr("离线阈值", "Offline alert")}</dt>
        <dd><span class="qp-seg">${srv.is_domestic ? tr("国内", "China") : tr("海外", "Overseas")}</span> <span class="qp-seg qp-spec-muted">· ${Math.round(srv.offline_threshold_sec / 60)}m</span></dd>
        <dt>${tr("计费模式", "Billing")}</dt>
        <dd>
          <span class="qp-seg">${billingModeLabel(srv.billing_mode)}</span>
          <span class="qp-seg qp-spec-muted">· ${cycleDescHtml}</span>
          <span class="qp-seg qp-spec-muted">· ${tzLabel} · ${unitBaseTag}${srv.exclude_from_total ? tr(" · 不计入总池", " · excl.") : ""}</span>
        </dd>
        <dt>${tr("本期用量", "Usage")}</dt>
        <dd>
          <span class="qp-seg">${fmtGB(srv.cycle_billable_bytes, srv.traffic_unit_base)} / ${srv.monthly_quota_gb} ${unitLabel}</span>
          <span class="qp-seg qp-spec-muted">(↓${fmtGB(srv.cycle_rx_bytes, srv.traffic_unit_base)} / ↑${fmtGB(srv.cycle_tx_bytes, srv.traffic_unit_base)})</span>
        </dd>
        <dt>${tr("到期", "Expiry")}</dt>
        <dd>${expiryHtml}</dd>
        <dt>Boot ID</dt>
        <dd class="qp-break-all">${esc(srv.boot_id || "—")}</dd>
      </dl>
    </section>
  `;
}

async function loadDetailBillingHistory(serverId: string): Promise<void> {
  const box = $("detail-billing-box");
  const meta = $("detail-billing-meta");
  const csvBtn = $("btn-export-billing-csv");
  csvBtn.hidden = true;
  meta.textContent = tr("加载归档周期中…", "Loading billing archive…");
  box.innerHTML = "";

  try {
    const resp = await fetch(`/api/v1/servers/${encodeURIComponent(serverId)}/billing-history?limit=12`);
    if (detailServerId !== serverId) return;
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      meta.textContent = tr(`加载失败 (HTTP ${resp.status})`, `Failed to load (HTTP ${resp.status})`);
      return;
    }
    const data = (await resp.json()) as {
      ok: boolean;
      cycles?: BillingCycleHistoryItem[];
    };
    if (detailServerId !== serverId) return;
    const cycles = Array.isArray(data.cycles) ? data.cycles : [];
    detailBillingRows = cycles;
    detailBillingLoadedFor = serverId;

    if (cycles.length === 0) {
      meta.textContent = tr(
        "暂无已结转的历史账单周期（跨账单重置日后自动归档保留 24 周期）",
        "No archived cycles yet (saved automatically on billing rollover, up to 24 cycles)"
      );
      box.innerHTML = "";
      return;
    }

    meta.textContent = tr(
      `共 ${cycles.length} 个已归档账单周期`,
      `${cycles.length} archived billing cycle(s)`
    );
    csvBtn.hidden = false;
    box.innerHTML = `
      <table class="qp-table qp-stack-table">
        <thead>
          <tr>
            <th>${tr("周期起始", "Cycle")}</th>
            <th class="num">${tr("计费已用 / 配额", "Billable / Quota")}</th>
            <th class="num">${tr("下行 RX / 上行 TX", "RX / TX")}</th>
            <th>${tr("配额使用率", "Usage")}</th>
            <th class="num">${tr("口径", "Mode")}</th>
          </tr>
        </thead>
        <tbody>
          ${cycles
            .map((c) => {
              const uBase = c.unit_base === 1000 ? 1000 : 1024;
              const uLbl = trafficUnitLabel(uBase);
              const qBytes = c.quota_gb * bytesPerTrafficGB(uBase);
              const pct = qBytes > 0 ? Math.min(100, Math.round((c.billable_bytes / qBytes) * 1000) / 10) : 0;
              const fillCls = pct >= 95 ? "crit" : pct >= 80 ? "warn" : "";
              return `
                <tr>
                  <td data-label="${tr("周期起始", "Cycle")}" class="qp-mono">${esc(c.cycle_key)}</td>
                  <td data-label="${tr("计费已用 / 配额", "Billable / Quota")}" class="num qp-mono">${fmtGB(c.billable_bytes, uBase)} / ${c.quota_gb} ${uLbl}</td>
                  <td data-label="${tr("下行 RX / 上行 TX", "RX / TX")}" class="num qp-mono qp-muted-xs">↓${fmtGB(c.rx_bytes, uBase)} / ↑${fmtGB(c.tx_bytes, uBase)} ${uLbl}</td>
                  <td data-label="${tr("配额使用率", "Usage")}">
                    <span class="qp-billing-bar-wrap">
                      <span class="qp-billing-bar-track"><span class="qp-billing-bar-fill ${fillCls}" style="inline-size: ${pct}%"></span></span>
                      <span class="qp-mono qp-muted-xs">${pct.toFixed(1)}%</span>
                    </span>
                  </td>
                  <td data-label="${tr("口径", "Mode")}" class="num qp-muted-xs">${esc(billingModeLabel(c.billing_mode))}</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  } catch {
    if (detailServerId !== serverId) return;
    meta.textContent = tr("网络异常，加载失败", "Network error");
  }
}

async function openDetailDialog(serverId: string): Promise<void> {
  const srv = serversCache.find((s) => s.id === serverId);
  if (!srv) return;
  const changed = detailServerId !== serverId;
  detailServerId = serverId;
  renderDetailHeaderAndSpecs(srv);

  if (changed) {
    detailBillingRows = [];
    detailBillingLoadedFor = "";
    ($("detail-billing-details") as HTMLDetailsElement).open = false;
    $("detail-billing-box").innerHTML = "";
    $("detail-billing-meta").textContent = "";
    $("btn-export-billing-csv").hidden = true;
  }

  const dlg = $("detail-dialog") as HTMLDialogElement;
  if (!dlg.open) dlg.showModal();
  await loadDetailHistory();
}

function renderChartLoadError(message: string): void {
  const html = `
    <div class="qp-chart-error">
      <span>${esc(message)}</span>
      <button type="button" class="qp-mini-action" data-retry-history="1">${tr("重试", "Retry")}</button>
    </div>
  `;
  $("chart-cpu-box").innerHTML = html;
  $("chart-net-box").innerHTML = html;
  $("detail-source-tag").textContent = tr("加载失败", "Failed");
  $("chart-load-readout").textContent = message;
  $("chart-net-readout").textContent = message;
}

function syncCpuScaleUi(): void {
  const btn = $("cpu-scale-toggle") as HTMLButtonElement;
  btn.setAttribute("aria-pressed", cpuChartScale === "auto" ? "true" : "false");
}

function initCpuScaleControl(): void {
  try {
    const saved = localStorage.getItem(CPU_SCALE_STORAGE_KEY);
    if (saved === "auto" || saved === "fixed") {
      cpuChartScale = saved;
    }
  } catch {
    // ignore storage errors
  }
  syncCpuScaleUi();
}

function renderDetailChartsFromCache(): void {
  if (!detailHistoryCache) return;
  const { points, includeDate, unitBase } = detailHistoryCache;
  renderInteractiveCpuChart(
    $("chart-cpu-box"),
    $("chart-load-readout"),
    points,
    includeDate,
    cpuChartScale
  );
  renderInteractiveTrafficChart(
    $("chart-net-box"),
    $("chart-net-readout"),
    points,
    includeDate,
    unitBase
  );
}

async function loadDetailHistory(nocache = false): Promise<void> {
  const reqSeq = ++historyReqSeq;
  if (historyAbortCtrl) {
    historyAbortCtrl.abort();
  }
  const ctrl = new AbortController();
  historyAbortCtrl = ctrl;
  detailHistoryCache = null;

  $("chart-cpu-box").innerHTML = `<div class="qp-muted-xs">${tr("加载中…", "Loading…")}</div>`;
  $("chart-net-box").innerHTML = `<div class="qp-muted-xs">${tr("加载中…", "Loading…")}</div>`;

  try {
    const qs = nocache ? `range=${detailRange}&nocache=1` : `range=${detailRange}`;
    const resp = await fetch(
      `/api/v1/servers/${encodeURIComponent(detailServerId)}/history?${qs}`,
      { signal: ctrl.signal }
    );
    if (reqSeq !== historyReqSeq) return;

    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      renderChartLoadError(tr(`加载失败 (HTTP ${resp.status})`, `Failed to load (HTTP ${resp.status})`));
      return;
    }
    const data = (await resp.json()) as {
      ok: boolean;
      source: string;
      granularity: string;
      points: HistoryPoint[];
    };
    if (reqSeq !== historyReqSeq) return;

    const srcEl = $("detail-source-tag");
    const shortGran = (data.granularity || "").split(" ")[0] || data.granularity;
    srcEl.textContent = tr(`${shortGran} · ${data.points.length} 点`, `${shortGran} · ${data.points.length} pts`);
    srcEl.title = `${data.source} · ${data.granularity} · ${data.points.length}`;
    const includeDate = detailRange !== "24h";
    const activeSrv = serversCache.find((s) => s.id === detailServerId);
    const unitBase: 1000 | 1024 = activeSrv?.traffic_unit_base === 1000 ? 1000 : 1024;
    detailHistoryCache = { points: data.points, includeDate, unitBase };
    renderDetailChartsFromCache();
  } catch (err) {
    if (reqSeq !== historyReqSeq) return;
    if (err instanceof DOMException && err.name === "AbortError") return;
    renderChartLoadError(tr("网络异常，加载失败", "Network error"));
  }
}

// ---------------- Events Stream Panel ----------------

function syncEventNodeFilterOptions(): void {
  const sel = document.getElementById("ev-node-filter") as HTMLSelectElement | null;
  if (!sel) return;
  const prev = activeEventNode;
  const opts = [
    `<option value="all">${tr("全部节点", "All nodes")}</option>`,
    ...serversCache.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`),
  ];
  sel.innerHTML = opts.join("");
  if (prev !== "all" && serversCache.some((s) => s.id === prev)) {
    sel.value = prev;
  } else {
    activeEventNode = "all";
    sel.value = "all";
  }
}

function eventDayBucket(tsSec: number, nowSec: number): "today" | "yesterday" | "earlier" {
  const dayOf = (s: number) => Math.floor((s + 8 * 3600) / 86400);
  const diff = dayOf(nowSec) - dayOf(tsSec);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return "earlier";
}

async function loadAndRenderEvents(): Promise<void> {
  syncEventNodeFilterOptions();
  const tbody = $("events-tbody");
  const reqId = ++eventsRequestSeq;
  if (!tbody.children.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--fg-muted);">${tr("加载中…", "Loading…")}</td></tr>`;
  }
  try {
    const resp = await fetch(`/api/v1/events?category=${encodeURIComponent(activeEventCat)}&limit=120`);
    if (reqId !== eventsRequestSeq) return;
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--warn-fg);">${tr(`加载失败 (HTTP ${resp.status})`, `Failed to load (HTTP ${resp.status})`)}</td></tr>`;
      return;
    }
    const data = (await resp.json()) as { ok: boolean; events: EventRecord[] };
    if (reqId !== eventsRequestSeq) return;

    const list = (data.events || []).filter(
      (e) => activeEventNode === "all" || e.server_id === activeEventNode
    );

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2.5rem; color: var(--fg-muted);">${tr("暂无匹配记录", "No matching events")}</td></tr>`;
      return;
    }

    const catLabel: Record<string, [string, string]> = {
      offline: ["离线", "Offline"],
      recovery: ["恢复", "Recovered"],
      jitter_healed: ["抖动", "Jitter"],
      traffic: ["流量", "Traffic"],
      resource: ["资源", "Resource"],
      expiry: ["续费", "Renewal"],
      reboot: ["重启", "Reboot"],
      system: ["系统", "System"],
    };
    const bucketLabel: Record<"today" | "yesterday" | "earlier", [string, string]> = {
      today: ["今天", "Today"],
      yesterday: ["昨天", "Yesterday"],
      earlier: ["更早", "Earlier"],
    };

    let lastBucket = "";
    const rows: string[] = [];
    for (const e of list) {
      const bucket = eventDayBucket(e.ts, serverTimeSec);
      if (bucket !== lastBucket) {
        lastBucket = bucket;
        const [zhB, enB] = bucketLabel[bucket];
        rows.push(`<tr class="qp-ev-group-row"><td colspan="5">${tr(zhB, enB)}</td></tr>`);
      }

      const mailText =
        e.notified === 1
          ? `<span class="qp-txt-ok" title="${esc(e.notify_channel)}">${tr("已推送", "Sent")}</span> <span class="qp-muted-xs">${esc(e.notify_channel.split(/[,\s]+/).filter(Boolean).join(" · "))}</span>`
          : e.notified === -1
            ? `<span class="qp-txt-bad" title="${esc(e.notify_channel)}">${tr("失败", "Failed")}</span>`
            : e.notify_channel === "quiet_hours"
              ? `<span class="qp-muted-xs" title="${tr("免打扰时段内仅记日志不外发", "Suppressed by Quiet Hours (logged only)")}">${tr("免打扰", "Quiet")}</span>`
              : `<span class="qp-muted-xs">${tr("仅记录", "Logged")}</span>`;

      const pair = catLabel[e.category] || [e.category, e.category];
      const sevClass =
        e.severity === "critical" ? "crit" : e.severity === "warn" ? "warn" : e.severity === "ok" ? "ok" : "info";

      rows.push(`
        <tr>
          <td data-label="${tr("时间", "Time")}" class="qp-mono qp-muted-cell" style="white-space: nowrap;">${fmtTimeCN(e.ts, bucket === "earlier")}</td>
          <td data-label="${tr("节点", "Node")}" style="font-weight: 600; white-space: nowrap;">${esc(e.server_name)}</td>
          <td data-label="${tr("类型", "Type")}" style="white-space: nowrap;">
            <span class="qp-ev-tag ${sevClass}">${tr(pair[0], pair[1])}</span>
          </td>
          <td data-label="${tr("详情", "Details")}" class="qp-event-detail-cell"><strong class="qp-ev-title">${esc(e.title)}</strong><span class="qp-ev-detail">${esc(e.detail)}</span></td>
          <td data-label="${tr("推送", "Delivery")}" class="num" style="white-space: nowrap;">${mailText}</td>
        </tr>
      `);
    }
    tbody.innerHTML = rows.join("");
  } catch {
    if (reqId !== eventsRequestSeq) return;
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--warn-fg);">${tr("网络异常，加载失败", "Network error")}</td></tr>`;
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
    target.status === "online"
      ? tr("在线", "Online")
      : target.status === "offline"
        ? tr("离线", "Offline")
        : tr("等待接入", "Pending");

  const verPart = target.agent_version ? ` · v${target.agent_version}` : "";
  $("script-dialog-sub").textContent = `${target.id} · Token ${target.token_hint}${verPart}`;

  const plainToken = freshPlainTokens.get(target.id);
  const banner = $("script-mode-banner");
  const copyBtn = $("btn-copy-cmd");

  if (plainToken) {
    banner.classList.add("is-fresh");
    $("installer-title").textContent = tr("安装命令（含新 Token）", "Install command (new token)");
    $("installer-token-note").textContent = tr(
      "离开页面后不再明文显示 Token，请及时复制。",
      "This token won't be shown again after you leave the page."
    );
    const lbl = tr("复制安装命令", "Copy install command");
    copyBtn.textContent = lbl;
    copyBtn.dataset.origLabel = lbl;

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
    $("installer-title").textContent = tr("升级命令（保留现有 Token）", "Upgrade command (keeps existing token)");
    $("installer-token-note").textContent = tr(
      "保留主机现有配置。如需重新安装或更换凭证，请点击下方「轮换 Token」。",
      "Keeps existing host config. Click Rotate Token below to generate a fresh install command."
    );
    const lbl = tr("复制升级命令", "Copy upgrade command");
    copyBtn.textContent = lbl;
    copyBtn.dataset.origLabel = lbl;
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
  $("subnav-actions").hidden = sub !== "nodes";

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
    void loadAndRenderReadOnlyTokens();
    void loadAndRenderCfUsage(false);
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
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" style="color: var(--c-cyan); flex: none;"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m11 12 9.5-9.5M17 6l3 3M14 9l2.5 2.5"/></svg>
              <strong>${esc(pk.label)}</strong>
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

function setPasskeyPasswordInvalid(input: HTMLInputElement, invalid: boolean): void {
  input.setAttribute("aria-invalid", invalid ? "true" : "false");
  if (invalid) {
    input.setAttribute("aria-describedby", "passkey-msg");
  } else {
    input.removeAttribute("aria-describedby");
  }
}

function isValidUnpaddedBase64Url(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length % 4 !== 1 &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

async function syncAcceptedPasskeys(
  rpId: string | undefined,
  userId: string | undefined,
  list: PasskeyPublicItem[]
): Promise<void> {
  if (isDemoMode() || !window.isSecureContext) return;
  const pkc = window.PublicKeyCredential as unknown as
    | {
        signalAllAcceptedCredentials?: (opts: {
          rpId: string;
          userId: string;
          allAcceptedCredentialIds: string[];
        }) => Promise<void>;
      }
    | undefined;
  if (!pkc || typeof pkc.signalAllAcceptedCredentials !== "function") return;
  const ids = list.map((c) => c.id);
  if (!rpId || !isValidUnpaddedBase64Url(userId) || !ids.every(isValidUnpaddedBase64Url)) {
    return;
  }
  try {
    await pkc.signalAllAcceptedCredentials({
      rpId,
      userId,
      allAcceptedCredentialIds: ids,
    });
  } catch (err) {
    console.warn("[QuietPulse] Passkey Signal API sync warning:", err);
  }
}

async function loadAndRenderPasskeys(): Promise<void> {
  try {
    const resp = await fetch("/api/v1/auth/passkeys");
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as {
      ok: boolean;
      rp_id?: string;
      user_id?: string;
      passkeys: PasskeyPublicItem[];
    };
    passkeysCache = data.passkeys || [];
    try {
      if (passkeysCache.length > 0) localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      else localStorage.removeItem(PASSKEY_HINT_STORAGE_KEY);
    } catch {
      // ignore
    }
    renderPasskeysList();
    void syncAcceptedPasskeys(data.rp_id, data.user_id, passkeysCache);
  } catch {
    // ignore
  }
}

// ---------------- Read-Only API Tokens & iOS Scriptable Widget ----------------

function setRoTokenMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("ro-token-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function setRoPasswordInvalid(input: HTMLInputElement, invalid: boolean): void {
  input.setAttribute("aria-invalid", invalid ? "true" : "false");
  if (invalid) input.setAttribute("aria-describedby", "ro-token-msg");
  else input.removeAttribute("aria-describedby");
}

function buildScriptableWidgetCode(origin: string, token = "qpro_replace_with_your_readonly_token"): string {
  const safeOrigin = (origin || "https://pulse.example.com").replace(/\/+$/, "");
  const lang = isEn() ? "en" : "zh";
  return [
    "// QuietPulse iOS Scriptable Widget (Zero Dependencies)",
    "// Full source: https://github.com/yfladgit/QuietPulse/blob/main/docs/widgets/quietpulse-scriptable.js",
    `const CONFIG = {`,
    `  BASE_URL: ${JSON.stringify(safeOrigin)},`,
    `  READONLY_TOKEN: ${JSON.stringify(token)},`,
    `  PINNED_SERVER_ID: "",`,
    `  CF_ACCESS_CLIENT_ID: "",`,
    `  CF_ACCESS_CLIENT_SECRET: "",`,
    `  LANG: ${JSON.stringify(lang)},`,
    `};`,
    `const IS_EN = CONFIG.LANG === "en";`,
    `const PINNED = (args.widgetParameter || CONFIG.PINNED_SERVER_ID || "").trim();`,
    `const C = {`,
    `  bg: Color.dynamic(new Color("#ffffff"), new Color("#0f172a")),`,
    `  card: Color.dynamic(new Color("#f1f5f9"), new Color("#1e293b")),`,
    `  fg: Color.dynamic(new Color("#0f172a"), new Color("#f8fafc")),`,
    `  muted: Color.dynamic(new Color("#64748b"), new Color("#94a3b8")),`,
    `  ok: new Color("#10b981"), warn: new Color("#f59e0b"), crit: new Color("#f43f5e"), cyan: new Color("#06b6d4"),`,
    `};`,
    `async function run() {`,
    `  const req = new Request(CONFIG.BASE_URL.replace(/\\/+$/, "") + "/api/v1/overview");`,
    `  req.timeoutInterval = 10;`,
    `  const headers = { Authorization: "Bearer " + CONFIG.READONLY_TOKEN.trim(), Accept: "application/json" };`,
    `  if (CONFIG.CF_ACCESS_CLIENT_ID && CONFIG.CF_ACCESS_CLIENT_SECRET) {`,
    `    headers["CF-Access-Client-Id"] = CONFIG.CF_ACCESS_CLIENT_ID.trim();`,
    `    headers["CF-Access-Client-Secret"] = CONFIG.CF_ACCESS_CLIENT_SECRET.trim();`,
    `  }`,
    `  req.headers = headers;`,
    `  const w = new ListWidget(); w.backgroundColor = C.bg; w.url = CONFIG.BASE_URL; w.setPadding(12, 14, 12, 14);`,
    `  try {`,
    `    const data = await req.loadJSON();`,
    `    if (!data || !data.ok || !Array.isArray(data.servers)) throw new Error("HTTP " + (req.response?.statusCode || 0));`,
    `    const srvs = data.servers;`,
    `    const on = srvs.filter((s) => s.status === "online").length;`,
    `    const off = srvs.filter((s) => s.status === "offline").length;`,
    `    const head = w.addStack(); head.centerAlignContent();`,
    `    const t = head.addText("QuietPulse"); t.font = Font.boldSystemFont(13); t.textColor = C.fg; head.addSpacer();`,
    `    const st = head.addText(on + "/" + srvs.length); st.font = Font.boldMonospacedSystemFont(12); st.textColor = off > 0 ? C.crit : C.ok;`,
    `    w.addSpacer(8);`,
    `    const ordered = [...srvs].sort((a, b) => (PINNED && a.id === PINNED ? -1 : PINNED && b.id === PINNED ? 1 : (a.status === "offline" ? -1 : 0) - (b.status === "offline" ? -1 : 0)));`,
    `    const maxRows = config.widgetFamily === "small" ? 2 : 3;`,
    `    for (const s of ordered.slice(0, maxRows)) {`,
    `      const row = w.addStack(); row.centerAlignContent(); row.setPadding(4, 6, 4, 6); row.backgroundColor = C.card; row.cornerRadius = 6;`,
    `      const dot = row.addText("●"); dot.font = Font.systemFont(9); dot.textColor = s.status === "offline" ? C.crit : (s.traffic_pct >= 85 ? C.warn : C.ok); row.addSpacer(5);`,
    `      const nm = row.addText(s.name); nm.font = Font.semiboldSystemFont(11); nm.textColor = C.fg; nm.lineLimit = 1; row.addSpacer();`,
    `      const mem = s.mem_total_bytes > 0 ? Math.round((s.mem_used_bytes / s.mem_total_bytes) * 100) : 0;`,
    `      const val = row.addText(s.status === "offline" ? (IS_EN ? "OFF" : "离线") : ("C" + Math.round(s.cpu_pct || 0) + "% M" + mem + "% " + Math.round(s.traffic_pct || 0) + "%"));`,
    `      val.font = Font.mediumMonospacedSystemFont(10); val.textColor = s.status === "offline" ? C.crit : C.muted;`,
    `      w.addSpacer(4);`,
    `    }`,
    `  } catch (e) {`,
    `    const err = w.addText((IS_EN ? "QuietPulse error: " : "QuietPulse 获取失败: ") + String(e.message || e));`,
    `    err.font = Font.mediumSystemFont(11); err.textColor = C.warn;`,
    `  }`,
    `  if (config.runsInWidget) Script.setWidget(w); else await w.presentMedium();`,
    `  Script.complete();`,
    `}`,
    `run();`,
  ].join("\n");
}

function renderRoTokenScopePicker(): void {
  const box = $("ro-token-scope-list");
  if (serversCache.length === 0) {
    box.innerHTML = `<span class="qp-muted-xs">${tr("暂无可选节点（签发后默认覆盖全部节点）", "No nodes yet (token defaults to all nodes)")}</span>`;
    return;
  }
  const checked = new Set(
    Array.from(box.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')).map(
      (el) => el.value
    )
  );
  box.innerHTML = serversCache
    .map(
      (s) => `
        <label class="qp-ro-scope-item" title="${esc(s.id)}">
          <input type="checkbox" value="${esc(s.id)}" ${checked.has(s.id) ? "checked" : ""} />
          <span>${esc(s.name)}</span>
        </label>
      `
    )
    .join("");
}

function renderReadOnlyTokensList(): void {
  renderRoTokenScopePicker();
  const freshBox = $("ro-token-fresh-box");
  if (freshRoToken) {
    freshBox.hidden = false;
    $("ro-token-fresh-pre").textContent = freshRoToken.token;
  } else {
    freshBox.hidden = true;
    $("ro-token-fresh-pre").textContent = "";
  }

  const listEl = $("ro-tokens-list");
  if (roTokensCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未签发任何只读令牌。可用于 iOS Scriptable 小组件或只读状态集成。", "No read-only tokens yet. Issue one for iOS Scriptable widgets or read-only integrations.")}</div>`;
    return;
  }

  listEl.innerHTML = roTokensCache
    .map((tk) => {
      const scopeTag = tk.include_notes
        ? `<span class="qp-mini-pill">${tr("含备注", "With notes")}</span>`
        : `<span class="qp-mini-pill">${tr("脱敏只读", "Redacted RO")}</span>`;
      const allowed = Array.isArray(tk.allowed_server_ids) ? tk.allowed_server_ids : [];
      const nodeScopeTag =
        allowed.length > 0
          ? `<span class="qp-mini-pill" title="${esc(allowed.join(", "))}">${tr(`限 ${allowed.length} 台节点`, `${allowed.length} node(s)`)}</span>`
          : `<span class="qp-mini-pill">${tr("全部节点", "All nodes")}</span>`;
      const createdTxt = tk.created_at > 0 ? fmtTimeCN(tk.created_at, true) : "—";
      return `
        <div class="qp-manage-row">
          <div class="qp-manage-row-info">
            <div class="qp-manage-row-title">
              <strong>${esc(tk.label)}</strong>
              ${scopeTag}
              ${nodeScopeTag}
              ${scopeTag}
            </div>
            <div class="qp-manage-meta qp-mono">
              <span>${esc(tk.hint)}</span>
              <span>${tr("签发于", "Issued")}: ${esc(createdTxt)}</span>
            </div>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action qp-mini-danger" data-delete-ro-token="${esc(tk.id)}">${tr("吊销", "Revoke")}</button>
          </div>
        </div>
      `;
    })
    .join("");
}

async function loadAndRenderReadOnlyTokens(): Promise<void> {
  try {
    const resp = await fetch("/api/v1/auth/ro-tokens");
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as { ok: boolean; tokens: ReadOnlyTokenItem[] };
    roTokensCache = data.tokens || [];
    renderReadOnlyTokensList();
  } catch {
    // ignore
  }
}

// ---------------- Optional Cloudflare Real Usage Panel ----------------

function setCfUsageMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("cf-usage-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function fmtCompactInt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function renderCfUsagePanel(data?: CfUsageResponse | null): void {
  if (data !== undefined) cfUsageCache = data;
  const cur = cfUsageCache;
  const badge = $("cf-usage-badge");
  const barsEl = $("cf-usage-bars");
  const vaultBar = $("cf-usage-vault-bar");
  const vaultNote = $("cf-usage-vault-note");

  if (!cur) {
    badge.textContent = tr("未启用", "Off");
    badge.className = "qp-status-pill qp-status-pending";
    barsEl.hidden = true;
    barsEl.innerHTML = "";
    vaultBar.hidden = true;
    return;
  }

  const cfg = cur.config;
  ($("cfg-cf-usage-enabled") as HTMLInputElement).checked = Boolean(cfg.enabled);
  ($("cfg-cf-account-id") as HTMLInputElement).value = cfg.accountId || "";
  ($("cfg-cf-database-id") as HTMLInputElement).value = cfg.databaseId || "";
  ($("cfg-cf-script-name") as HTMLInputElement).value = cfg.scriptName || "";

  const showVault = Boolean(cfg.has_token || cfg.token_decrypt_error);
  vaultBar.hidden = !showVault;
  if (showVault) {
    vaultNote.textContent = cfg.token_decrypt_error
      ? tr("面板 Token 密文失效，请重新保存或清除", "Stored API token cannot be decrypted; re-save or clear")
      : tr(`已加密保存 API Token：${cfg.token_hint || "已存"}`, `API Token saved in vault: ${cfg.token_hint || "saved"}`);
  }

  if (!cur.enabled) {
    badge.textContent = tr("未启用", "Off");
    badge.className = "qp-status-pill qp-status-pending";
    barsEl.hidden = true;
    barsEl.innerHTML = "";
    setCfUsageMsg("", "ok");
  } else if (cur.error || !cur.usage) {
    badge.textContent = tr("待检查", "Check");
    badge.className = "qp-status-pill qp-status-offline";
    barsEl.hidden = true;
    barsEl.innerHTML = "";
    setCfUsageMsg(cur.error || tr("暂未获取到真实用量数据", "Live usage unavailable"), "warn");
  } else {
    const u = cur.usage;
    badge.textContent = u.cached
      ? tr(`真实用量 (缓存 · ${u.date_utc})`, `Live (cached · ${u.date_utc})`)
      : tr(`真实用量 (UTC ${u.date_utc})`, `Live (UTC ${u.date_utc})`);
    badge.className = "qp-status-pill qp-status-online";
    setCfUsageMsg("", "ok");

    const mkBar = (title: string, used: number, limit: number, pct: number, sub: string) => {
      const clamped = Math.max(0, Math.min(100, pct));
      const cls = clamped >= 90 ? "crit" : clamped >= 75 ? "warn" : "";
      return `
        <div class="qp-cf-bar-card">
          <div class="qp-cf-bar-head">
            <span>${esc(title)}</span>
            <strong class="qp-mono">${clamped.toFixed(2)}%</strong>
          </div>
          <div class="qp-quota-bar">
            <div class="qp-quota-fill ${cls}" style="inline-size: ${clamped}%;"></div>
          </div>
          <div class="qp-cf-bar-meta qp-mono">${fmtCompactInt(used)} / ${fmtCompactInt(limit)}${sub ? ` · ${esc(sub)}` : ""}</div>
        </div>
      `;
    };

    barsEl.innerHTML = [
      mkBar(
        tr("D1 今日读取行数", "D1 Rows Read (UTC)"),
        u.d1_rows_read,
        u.d1_rows_read_limit,
        u.d1_reads_pct,
        `${fmtCompactInt(u.d1_read_queries)} ${tr("次查询", "queries")}`
      ),
      mkBar(
        tr("D1 今日写入行数", "D1 Rows Written (UTC)"),
        u.d1_rows_written,
        u.d1_rows_written_limit,
        u.d1_writes_pct,
        `${fmtCompactInt(u.d1_write_queries)} ${tr("次写入", "queries")}`
      ),
      mkBar(
        tr("Workers 今日请求数", "Workers Requests (UTC)"),
        u.worker_requests,
        u.worker_requests_limit,
        u.worker_requests_pct,
        u.worker_errors > 0 ? `${u.worker_errors} ${tr("异常", "errors")}` : tr("0 异常", "0 errors")
      ),
    ].join("");
    barsEl.hidden = false;
  }

  if (lastOverviewData) {
    renderHeroKpis(lastOverviewData);
  }
}

async function loadAndRenderCfUsage(force = false): Promise<void> {
  try {
    const resp = await fetch(`/api/v1/system/cf-usage${force ? "?force=1" : ""}`);
    if (resp.status === 401) {
      showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as CfUsageResponse;
    renderCfUsagePanel(data);
  } catch {
    // ignore transient error
  }
}

function renderSystemCheatsheet(): void {
  const origin = getScriptOrigin();
  $("sys-upgrade-pre").textContent = buildUpgradeCommand(origin);

  const sel = $("sys-batch-tag-filter") as HTMLSelectElement;
  const tags = collectUniqueTags(serversCache);
  const opts = [
    `<option value="">${tr("示例主机 (host1 host2)", "Sample (host1 host2)")}</option>`,
    ...(serversCache.length > 0
      ? [`<option value="__all__">${tr(`全部节点 (${serversCache.length})`, `All nodes (${serversCache.length})`)}</option>`]
      : []),
    ...tags.map(
      (t) =>
        `<option value="tag:${esc(t.key)}">#${esc(t.tag)} (${t.count})</option>`
    ),
  ];
  sel.innerHTML = opts.join("");
  if (
    activeBatchUpgradeTag &&
    Array.from(sel.options).some((opt) => opt.value === activeBatchUpgradeTag)
  ) {
    sel.value = activeBatchUpgradeTag;
  } else {
    activeBatchUpgradeTag = "";
    sel.value = "";
  }

  let targetHosts: string[] | undefined;
  if (activeBatchUpgradeTag === "__all__") {
    targetHosts = serversCache.map((s) => s.id);
  } else if (activeBatchUpgradeTag.startsWith("tag:")) {
    const tagKey = activeBatchUpgradeTag.slice(4);
    targetHosts = serversCache.filter((s) => serverHasTag(s, tagKey)).map((s) => s.id);
  }
  $("sys-batch-upgrade-pre").textContent = buildBatchUpgradeCommand(origin, targetHosts);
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
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未添加节点，可使用上方「一键接入」或右上角「+ 手动添加」。", "No nodes yet. Use Quick Enroll above or Add Manually.")}</div>`;
    return;
  }

  const q = manageSearchQuery.trim().toLowerCase();
  const visible = q
    ? serversCache.filter((s) => {
        const hay = `${s.name} ${s.id} ${s.region_code} ${s.region_label} ${s.agent_version || ""} ${(s.tags || []).join(" ")} ${s.notes || ""}`.toLowerCase();
        return hay.includes(q);
      })
    : serversCache;

  if (visible.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr(`未找到匹配「${esc(manageSearchQuery.trim())}」的节点。`, `No nodes match "${esc(manageSearchQuery.trim())}".`)}</div>`;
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
            : tr("等待接入", "Pending");
      const verBadge = s.agent_version
        ? `<span class="qp-mini-pill">v${esc(s.agent_version)}</span>`
        : `<span class="qp-mini-pill">${tr("未上报", "Pending")}</span>`;
      const freshBadge = hasFresh
        ? `<span class="qp-mini-pill qp-mini-pill-fresh">${tr("新 Token", "New Token")}</span>`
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
                ${(s.tags || []).slice(0, 3).map((tg) => `<span class="qp-node-tag">#${esc(tg)}</span>`).join("")}
              </div>
              <div class="qp-manage-meta qp-mono">
                <span>${esc(s.id)}</span>
                <span>Token ${esc(s.token_hint)}</span>
              </div>
            </div>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action" data-open-script="${esc(s.id)}">${tr("安装 / 升级", "Install / Upgrade")}</button>
            <button type="button" class="qp-mini-action" data-edit-manage="${esc(s.id)}">${tr("编辑", "Edit")}</button>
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
      ? tr(` · 预设名: ${freshEnrollToken.presetName}`, ` · Name: ${freshEnrollToken.presetName}`)
      : "";
    const tagInfo =
      freshEnrollToken.presetTags && freshEnrollToken.presetTags.length > 0
        ? ` · ${freshEnrollToken.presetTags.map((tg) => `#${tg}`).join(" ")}`
        : "";
    $("enroll-cmd-meta").textContent = tr(
      `指纹 ${freshEnrollToken.hint}${presetInfo}${tagInfo} · 有效至 ${expStr}`,
      `Key ${freshEnrollToken.hint}${presetInfo}${tagInfo} · Expires ${expStr}`
    );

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
      const label = t.preset_name ? `${esc(t.preset_name)} · ` : "";
      const tagSuffix =
        t.preset_tags && t.preset_tags.length > 0
          ? ` · ${t.preset_tags.map((tg) => `#${esc(tg)}`).join(" ")}`
          : "";
      return `
        <div class="qp-manage-row">
          <div>
            <strong class="qp-mono">${esc(t.hint)}</strong>
            <span class="qp-muted-xs"> (${label}${tr(`剩 ${remMin} 分钟`, `${remMin}m left`)}${tagSuffix})</span>
          </div>
          <div class="qp-btn-row">
            <button type="button" class="qp-mini-action" data-revoke-enroll="${esc(t.id)}">${tr("作废", "Revoke")}</button>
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
    btn.textContent = tr("显示", "Show");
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
      wecomTag.textContent = tr("密文失效", "Decrypt err");
      wecomTag.classList.add("qp-tag-warn");
    } else if (b.has_wecom) {
      wecomTag.textContent =
        b.wecom_source === "panel"
          ? tr(`已配置 (${b.wecom_hint || "已存"})`, `Vault (${b.wecom_hint || "saved"})`)
          : "CF Secret";
      wecomTag.classList.add("qp-tag-ok");
    } else {
      wecomTag.textContent = tr("未配置", "Not set");
    }

    const showWecomVault = b.wecom_source === "panel" || Boolean(b.wecom_decrypt_error);
    wecomVaultBar.hidden = !showWecomVault;
    if (showWecomVault) {
      const fallbackNote = b.wecom_has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret if cleared)") : "";
      wecomVaultNote.textContent = b.wecom_decrypt_error
        ? tr(`面板密文无法解密，请重新保存或清除${fallbackNote}`, `Stored secret cannot be decrypted; re-save or clear${fallbackNote}`)
        : tr(`已加密保存：${b.wecom_hint || "已存"}${fallbackNote}`, `Saved in vault: ${b.wecom_hint || "saved"}${fallbackNote}`);
    }

    // 2. Telegram badge + vault status bar
    tgTag.classList.remove("qp-tag-ok", "qp-tag-warn");
    if (b.tg_token_decrypt_error && !b.has_tg_token) {
      tgTag.textContent = tr("密文失效", "Decrypt err");
      tgTag.classList.add("qp-tag-warn");
    } else if (b.has_telegram) {
      const tokSrc = b.tg_token_source || "env";
      const chatSrc = b.tg_chat_id_source || "env";
      if (tokSrc === "panel" && chatSrc === "panel") {
        tgTag.textContent = tr(`已配置 (${b.tg_token_hint || "已存"})`, `Vault (${b.tg_token_hint || "saved"})`);
      } else if (tokSrc === "env" && chatSrc === "env") {
        tgTag.textContent = "CF Secret";
      } else {
        tgTag.textContent = tr("已配置 + Secret", "Vault + Secret");
      }
      tgTag.classList.add("qp-tag-ok");
    } else if (!b.has_tg_token && !b.has_tg_chat_id) {
      tgTag.textContent = tr("未配置", "Not set");
    } else if (!b.has_tg_token) {
      tgTag.textContent = tr("缺 Token", "No token");
    } else {
      tgTag.textContent = tr("缺 Chat ID", "No chat ID");
    }

    tgChatInput.placeholder =
      b.tg_chat_id_source === "env"
        ? tr("由 Cloudflare Secret 提供（留空沿用）", "Set via CF Secret (leave empty to keep)")
        : "-1001234567890";

    const hasTgPanelVault =
      b.tg_token_source === "panel" ||
      b.tg_chat_id_source === "panel" ||
      b.tg_api_base_source === "panel" ||
      Boolean(b.tg_token_decrypt_error);
    tgVaultBar.hidden = !hasTgPanelVault;
    if (hasTgPanelVault) {
      const parts: string[] = [];
      if (b.tg_token_decrypt_error) parts.push(tr("Token 密文失效", "Token decrypt error"));
      else if (b.tg_token_source === "panel") parts.push(`Token ${b.tg_token_hint || tr("已存", "saved")}`);
      if (b.tg_chat_id_source === "panel") parts.push(tr("Chat ID 已保存", "Chat ID saved"));
      if (b.tg_api_base_source === "panel") parts.push(tr("反代已保存", "Proxy saved"));
      const fallbackNote =
        b.tg_token_has_env || b.tg_chat_id_has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)") : "";
      tgVaultNote.textContent = `${tr("已保存", "Saved")}: ${parts.join(" · ")}${fallbackNote}`;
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
      { key: "feishu", tagId: "tag-feishu-status", barId: "feishu-vault-bar", noteId: "feishu-vault-note", secLabel: tr("签名", "Secret") },
      { key: "dingtalk", tagId: "tag-dingtalk-status", barId: "dingtalk-vault-bar", noteId: "dingtalk-vault-note", secLabel: tr("加签", "SEC") },
      { key: "discord", tagId: "tag-discord-status", barId: "discord-vault-bar", noteId: "discord-vault-note" },
      { key: "ntfy", tagId: "tag-ntfy-status", barId: "ntfy-vault-bar", noteId: "ntfy-vault-note", secLabel: "Token" },
      {
        key: "custom_webhook",
        tagId: "tag-webhook-status",
        barId: "webhook-vault-bar",
        noteId: "webhook-vault-note",
        secLabel: tr("请求头密钥", "Header"),
      },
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
        tagEl.textContent = tr("密文失效", "Decrypt err");
        tagEl.classList.add("qp-tag-warn");
      } else if (st.configured) {
        const secPart = st.has_secret && item.secLabel ? ` + ${item.secLabel}` : "";
        tagEl.textContent =
          st.source === "panel"
            ? tr(`已配置 (${st.hint || "已存"}${secPart})`, `Vault (${st.hint || "saved"}${secPart})`)
            : `CF Secret${secPart}`;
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
        if (st.decrypt_error) chunks.push(tr("地址密文失效", "URL decrypt err"));
        else if (st.source === "panel") chunks.push(`${tr("地址", "URL")} ${st.hint || tr("已存", "saved")}`);
        if (st.secret_decrypt_error) chunks.push(tr("密钥密文失效", "Secret decrypt err"));
        else if (st.secret_source === "panel" && item.secLabel) {
          chunks.push(`${item.secLabel} ${st.secret_hint || tr("已存", "saved")}`);
        }
        const fb = st.has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)") : "";
        noteEl.textContent = `${tr("已加密保存", "Saved")}: ${chunks.join(" · ")}${fb}`;
      }
    }

    // 4. Direct SMTP vault status bar
    const smtpVaultBar = $("smtp-vault-bar");
    const smtpVaultNote = $("smtp-vault-note");
    const showSmtpVault = b.smtp_pass_source === "panel" || Boolean(b.smtp_pass_decrypt_error);
    smtpVaultBar.hidden = !showSmtpVault;
    if (showSmtpVault) {
      const fb = b.smtp_pass_has_env
        ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)")
        : "";
      smtpVaultNote.textContent = b.smtp_pass_decrypt_error
        ? tr(
            `SMTP 授权码密文失效，请重新保存或清除${fb}`,
            `Stored SMTP password cannot be decrypted; re-save or clear${fb}`
          )
        : tr(
            `已加密保存 SMTP 密码：${b.smtp_pass_hint || "已存"}${fb}`,
            `SMTP password saved in vault: ${b.smtp_pass_hint || "saved"}${fb}`
          );
    }
  }

  // Hide AND disable From/To email fields when email channel is disabled (`none`) so native HTML5
  // constraint validation never blocks pure-IM submission on hidden email inputs.
  const isNoEmail = provider === "none";
  const isSmtp = provider === "smtp";
  const emailAddrRow = document.getElementById("email-addr-row");
  if (emailAddrRow) {
    emailAddrRow.hidden = isNoEmail;
  }
  ($("cfg-notify-from") as HTMLInputElement).disabled = isNoEmail;
  ($("cfg-notify-to") as HTMLInputElement).disabled = isNoEmail;

  const emailTplWrap = $("email-template-wrap");
  emailTplWrap.hidden = isNoEmail || provider === "console";
  ($("cfg-email-template") as HTMLSelectElement).disabled = isNoEmail || provider === "console";

  $("smtp-config-box").hidden = !isSmtp;
  (["cfg-smtp-preset", "cfg-smtp-host", "cfg-smtp-port", "cfg-smtp-security", "cfg-smtp-user", "cfg-smtp-pass"] as const).forEach(
    (id) => {
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = !isSmtp;
    }
  );

  const weeklyEnabled = ($("cfg-weekly-digest") as HTMLInputElement).checked;
  const weeklyUpdateCheck = $("cfg-weekly-digest-updates") as HTMLInputElement;
  weeklyUpdateCheck.disabled = !weeklyEnabled || !projectMeta.update_check_enabled;
  $("wrap-weekly-digest-updates").hidden = !projectMeta.update_check_enabled;

  const resEnabled = ($("cfg-res-alerts-enabled") as HTMLInputElement).checked;
  ([
    "cfg-res-cpu-pct",
    "cfg-res-cpu-min",
    "cfg-res-disk-pct",
    "cfg-res-inode-pct",
    "cfg-res-swap-pct",
    "cfg-res-tcp-inuse",
    "cfg-res-tcp-tw",
  ] as const).forEach((id) => {
    ($(id) as HTMLInputElement).disabled = !resEnabled;
  });

  const quietEnabled = ($("cfg-quiet-enabled") as HTMLInputElement).checked;
  (["cfg-quiet-start", "cfg-quiet-end", "cfg-quiet-tz", "cfg-quiet-allow-critical"] as const).forEach(
    (id) => {
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = !quietEnabled;
    }
  );

  const notifySubBadge = document.getElementById("subtab-notify-badge");
  const dirtyBadge = document.getElementById("notify-dirty-badge");
  if (dirtyBadge) dirtyBadge.hidden = !notifyFormDirty;

  const barkEnabled = ($("cfg-notify-bark") as HTMLInputElement).checked;
  const feishuEnabled = ($("cfg-notify-feishu") as HTMLInputElement).checked;
  const dingtalkEnabled = ($("cfg-notify-dingtalk") as HTMLInputElement).checked;
  const discordEnabled = ($("cfg-notify-discord") as HTMLInputElement).checked;
  const ntfyEnabled = ($("cfg-notify-ntfy") as HTMLInputElement).checked;
  const webhookEnabled = ($("cfg-notify-webhook") as HTMLInputElement).checked;

  // Render live enabled-channel summary in the right sticky aside
  const asideSummary = document.getElementById("notify-active-summary");
  if (asideSummary) {
    if (!enabled) {
      asideSummary.innerHTML = `<span class="qp-aside-chip muted">${tr("全局推送已关闭", "Delivery paused")}</span>`;
    } else {
      const activeNames: string[] = [];
      if (provider === "cf_email") activeNames.push(tr("邮件 (CF)", "Email (CF)"));
      else if (provider === "smtp") activeNames.push("SMTP");
      else if (provider === "resend") activeNames.push("Resend");
      else if (provider === "brevo") activeNames.push("Brevo");
      else if (provider === "console") activeNames.push(tr("仅日志", "Log only"));
      if (wecomEnabled) activeNames.push(tr("企业微信", "WeCom"));
      if (telegramEnabled) activeNames.push("Telegram");
      if (barkEnabled) activeNames.push("Bark");
      if (feishuEnabled) activeNames.push(tr("飞书", "Feishu"));
      if (dingtalkEnabled) activeNames.push(tr("钉钉", "DingTalk"));
      if (discordEnabled) activeNames.push("Discord");
      if (ntfyEnabled) activeNames.push("Ntfy");
      if (webhookEnabled) activeNames.push(tr("自定义 Webhook", "Custom Webhook"));
      if (quietEnabled) {
        const qs = ($("cfg-quiet-start") as HTMLInputElement).value || "01:00";
        const qe = ($("cfg-quiet-end") as HTMLInputElement).value || "07:00";
        activeNames.push(tr(`免打扰 ${qs}-${qe}`, `Quiet ${qs}-${qe}`));
      }
      asideSummary.innerHTML =
        activeNames.length > 0
          ? activeNames.map((n) => `<span class="qp-aside-chip">${esc(n)}</span>`).join("")
          : `<span class="qp-aside-chip warn">${tr("未启用任何渠道", "No channels enabled")}</span>`;
    }
  }

  if (!enabled) {
    warnEl.hidden = true;
    if (notifySubBadge) {
      notifySubBadge.textContent = tr("已关闭", "Off");
      notifySubBadge.classList.remove("qp-subtab-badge-warn");
      notifySubBadge.hidden = false;
    }
    return;
  }

  const draftBarkUrl = ($("cfg-bark-url") as HTMLInputElement).value.trim();
  const draftFeishuUrl = ($("cfg-feishu-url") as HTMLInputElement).value.trim();
  const draftDingtalkUrl = ($("cfg-dingtalk-url") as HTMLInputElement).value.trim();
  const draftDiscordUrl = ($("cfg-discord-url") as HTMLInputElement).value.trim();
  const draftNtfyUrl = ($("cfg-ntfy-url") as HTMLInputElement).value.trim();
  const draftWebhookUrl = ($("cfg-webhook-url") as HTMLInputElement).value.trim();

  const issues: string[] = [];
  if (
    provider === "none" &&
    !wecomEnabled &&
    !telegramEnabled &&
    !barkEnabled &&
    !feishuEnabled &&
    !dingtalkEnabled &&
    !discordEnabled &&
    !ntfyEnabled &&
    !webhookEnabled
  ) {
    issues.push(
      tr(
        "当前未启用任何告警通道（请至少选择一种邮件驱动，或勾选任一即时通讯 / Webhook 通道）",
        "no alert channel is enabled (choose an email provider or enable at least one chat/webhook channel)"
      )
    );
  }

  if (provider !== "none" && provider !== "console") {
    if (cachedBindings) {
      if (provider === "cf_email" && !cachedBindings.has_cf_send_email) {
        issues.push(
          tr(
            "Worker 尚未配置 SEND_EMAIL 绑定（请在 wrangler.jsonc 添加 send_email 并重新部署）",
            "SEND_EMAIL binding is missing on Worker (add send_email in wrangler.jsonc and redeploy)"
          )
        );
      } else if (provider === "smtp") {
        const draftSmtpHost = ($("cfg-smtp-host") as HTMLInputElement).value.trim().toLowerCase();
        const draftSmtpPort = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
        const draftSmtpUser = ($("cfg-smtp-user") as HTMLInputElement).value.trim();
        const draftSmtpPass = ($("cfg-smtp-pass") as HTMLInputElement).value;
        const hasHost = Boolean(draftSmtpHost || cachedBindings.smtp_has_env_host);
        const hasUser = Boolean(draftSmtpUser || cachedBindings.smtp_has_env_user);
        const hasPass = Boolean(draftSmtpPass || cachedBindings.has_smtp_pass);
        if (!hasHost) {
          issues.push(tr("未填写 SMTP 服务器地址", "SMTP host is empty"));
        }
        if (!hasUser) {
          issues.push(tr("未填写 SMTP 用户名", "SMTP username is empty"));
        }
        if (!hasPass) {
          issues.push(
            cachedBindings.smtp_pass_decrypt_error
              ? tr("SMTP 面板授权码密文失效，请重新填写并保存", "stored SMTP password cannot be decrypted; re-enter and save")
              : tr("未填写 SMTP 密码/授权码", "SMTP password / app token is empty")
          );
        }
        if (
          cachedBindings.smtp_pass_source === "panel" &&
          draftSmtpHost &&
          (draftSmtpHost !== savedSmtpHost || draftSmtpPort !== savedSmtpPort) &&
          !draftSmtpPass
        ) {
          issues.push(
            tr(
              "变更 SMTP 服务器或端口时，保存需同次重新填写密码/授权码",
              "re-enter SMTP password when changing SMTP host or port"
            )
          );
        }
      } else if (provider === "resend" && !cachedBindings.has_resend_key) {
        issues.push(
          tr(
            "未检测到 RESEND_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）",
            "RESEND_API_KEY secret is not configured"
          )
        );
      } else if (provider === "brevo" && !cachedBindings.has_brevo_key) {
        issues.push(
          tr(
            "未检测到 BREVO_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）",
            "BREVO_API_KEY secret is not configured"
          )
        );
      }
    }
    if (!emailTo) {
      issues.push(tr("尚未填写收件地址", "recipient email (To) is empty"));
    }
    if (!emailFrom) {
      issues.push(tr("尚未填写发件地址", "sender email (From) is empty"));
    }
  }

  if (wecomEnabled && cachedBindings && !cachedBindings.has_wecom && !draftWecomUrl) {
    issues.push(
      cachedBindings.wecom_decrypt_error
        ? tr(
            "企业微信面板密文已因密钥变更失效，请展开重新填写 Webhook 并保存",
            "WeCom stored webhook cannot be decrypted; re-enter and save"
          )
        : tr(
            "已勾选企业微信但尚未配置 Webhook（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 WECOM_WEBHOOK_URL）",
            "WeCom is enabled without a webhook URL"
          )
    );
  }
  if (telegramEnabled && cachedBindings) {
    const hasTokEffective = Boolean(cachedBindings.has_tg_token) || Boolean(draftTgToken);
    const hasChatEffective =
      Boolean(cachedBindings.tg_chat_id_has_env) || Boolean(draftTgChatId);
    if (!hasTokEffective && !hasChatEffective) {
      issues.push(
        tr(
          "已勾选 Telegram 但尚未配置 Bot Token 与 Chat ID（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 Secret）",
          "Telegram is enabled without a Bot Token or Chat ID"
        )
      );
    } else if (!hasTokEffective) {
      issues.push(
        cachedBindings.tg_token_decrypt_error
          ? tr(
              "Telegram 面板 Bot Token 密文已失效，请展开重新填写并保存",
              "Telegram stored Bot Token cannot be decrypted; re-enter and save"
            )
          : tr(
              "已勾选 Telegram 但缺少 Bot Token（可在下方展开填写或配置 TG_BOT_TOKEN Secret）",
              "Telegram is missing a Bot Token"
            )
      );
    } else if (!hasChatEffective) {
      issues.push(
        tr(
          "已勾选 Telegram 但缺少目标 Chat ID（可在下方展开填写或配置 TG_CHAT_ID Secret）",
          "Telegram is missing a Chat ID"
        )
      );
    }
  }

  // Mirror server-side P0-2 anti-exfiltration guardrail for custom TG proxy changes
  const isCustomDraftBase = Boolean(draftTgApiBase && draftTgApiBase !== "https://api.telegram.org");
  if (isCustomDraftBase && draftTgApiBase !== savedTgApiBase && !draftTgToken) {
    issues.push(
      tr(
        "变更自定义 Telegram API 反代基址时，保存需同次重新填写 Bot Token",
        "re-enter Bot Token when changing the custom Telegram API proxy URL"
      )
    );
  }

  const extraChecks: Array<{
    key: ExtraVaultChannelKey;
    label: string;
    on: boolean;
    draft: string;
  }> = [
    { key: "bark", label: "Bark", on: barkEnabled, draft: draftBarkUrl },
    { key: "feishu", label: tr("飞书", "Feishu"), on: feishuEnabled, draft: draftFeishuUrl },
    { key: "dingtalk", label: tr("钉钉", "DingTalk"), on: dingtalkEnabled, draft: draftDingtalkUrl },
    { key: "discord", label: "Discord", on: discordEnabled, draft: draftDiscordUrl },
    { key: "ntfy", label: "Ntfy", on: ntfyEnabled, draft: draftNtfyUrl },
    { key: "custom_webhook", label: tr("自定义 Webhook", "Custom Webhook"), on: webhookEnabled, draft: draftWebhookUrl },
  ];
  for (const ec of extraChecks) {
    const st = cachedBindings?.extra_channels?.[ec.key];
    if (ec.on && st && !st.configured && !ec.draft) {
      issues.push(
        st.decrypt_error
          ? tr(
              `${ec.label} 面板密文已失效，请展开重新填写并保存`,
              `${ec.label} stored credential cannot be decrypted; re-enter and save`
            )
          : tr(
              `已勾选 ${ec.label} 但尚未配置推送地址（请在下方展开加密填写）`,
              `${ec.label} is enabled without a webhook / push URL`
            )
      );
    }
  }

  if (issues.length === 0) {
    warnEl.hidden = true;
    if (notifySubBadge) notifySubBadge.hidden = true;
    return;
  }

  warnEl.textContent = tr(`请补齐配置：${issues.join("；")}。`, `Incomplete settings: ${issues.join("; ")}.`);
  warnEl.hidden = false;
  if (notifySubBadge) {
    notifySubBadge.textContent = tr("待补齐", "Check");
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
      ? tr(`已发送 · ${lastWeekly}`, `Sent · ${lastWeekly}`)
      : tr("尚未发送", "Not sent yet");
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
      savedSmtpHost = (data.notify.smtpHost || "").trim().toLowerCase();
      savedSmtpPort = Number(data.notify.smtpPort || 465);

      // Preserve unsaved user drafts across manage sub-tab switches unless explicitly forced
      if (force || !notifyFormDirty || !notifySettingsLoaded) {
        ($("cfg-notify-enabled") as HTMLInputElement).checked = data.notify.enabled;
        ($("cfg-alert-locale") as HTMLSelectElement).value =
          data.notify.alertLocale === "en" ? "en" : "zh";
        ($("cfg-notify-provider") as HTMLSelectElement).value = data.notify.provider || "console";
        ($("cfg-email-template") as HTMLSelectElement).value =
          data.notify.emailTemplate || "plain_standard";
        ($("cfg-smtp-preset") as HTMLSelectElement).value = "";
        ($("cfg-smtp-host") as HTMLInputElement).value = data.notify.smtpHost || "";
        ($("cfg-smtp-port") as HTMLSelectElement).value = String(data.notify.smtpPort || 465);
        ($("cfg-smtp-security") as HTMLSelectElement).value =
          data.notify.smtpSecurity === "starttls" ? "starttls" : "tls";
        ($("cfg-smtp-user") as HTMLInputElement).value = data.notify.smtpUser || "";
        ($("cfg-smtp-pass") as HTMLInputElement).value = "";
        ($("cfg-notify-from") as HTMLInputElement).value = data.notify.emailFrom || "";
        ($("cfg-notify-to") as HTMLInputElement).value = data.notify.emailTo || "";
        ($("cfg-notify-wecom") as HTMLInputElement).checked = Boolean(data.notify.wecomEnabled);
        ($("cfg-notify-telegram") as HTMLInputElement).checked = Boolean(data.notify.telegramEnabled);
        ($("cfg-notify-bark") as HTMLInputElement).checked = Boolean(data.notify.barkEnabled);
        ($("cfg-notify-feishu") as HTMLInputElement).checked = Boolean(data.notify.feishuEnabled);
        ($("cfg-notify-dingtalk") as HTMLInputElement).checked = Boolean(data.notify.dingtalkEnabled);
        ($("cfg-notify-discord") as HTMLInputElement).checked = Boolean(data.notify.discordEnabled);
        ($("cfg-notify-ntfy") as HTMLInputElement).checked = Boolean(data.notify.ntfyEnabled);
        ($("cfg-notify-webhook") as HTMLInputElement).checked = Boolean(
          data.notify.customWebhookEnabled
        );
        ($("cfg-webhook-preset") as HTMLSelectElement).value = "";
        ($("cfg-webhook-content-type") as HTMLSelectElement).value =
          data.notify.customWebhookContentType === "application/x-www-form-urlencoded"
            ? "application/x-www-form-urlencoded"
            : "application/json";
        ($("cfg-webhook-template") as HTMLTextAreaElement).value =
          data.notify.customWebhookBodyTemplate || DEFAULT_CUSTOM_WEBHOOK_TEMPLATE;
        ($("cfg-webhook-header-name") as HTMLInputElement).value =
          data.notify.customWebhookHeaderName || "";
        ($("cfg-webhook-url") as HTMLInputElement).value = "";
        ($("cfg-webhook-header-value") as HTMLInputElement).value = "";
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
        ($("cfg-res-inode-pct") as HTMLInputElement).value = String(data.notify.inodeAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(data.notify.swapAlertPct ?? 85);
        ($("cfg-res-tcp-inuse") as HTMLInputElement).value = String(
          data.notify.tcpInuseAlertThreshold ?? 0
        );
        ($("cfg-res-tcp-tw") as HTMLInputElement).value = String(
          data.notify.tcpTwAlertThreshold ?? 0
        );
        ($("cfg-quiet-enabled") as HTMLInputElement).checked = Boolean(
          data.notify.quietHoursEnabled
        );
        ($("cfg-quiet-start") as HTMLInputElement).value = data.notify.quietHoursStart || "01:00";
        ($("cfg-quiet-end") as HTMLInputElement).value = data.notify.quietHoursEnd || "07:00";
        const qTzSel = $("cfg-quiet-tz") as HTMLSelectElement;
        const qTzVal = String(
          typeof data.notify.quietHoursTzOffsetMin === "number"
            ? data.notify.quietHoursTzOffsetMin
            : 480
        );
        if (!Array.from(qTzSel.options).some((opt) => opt.value === qTzVal)) {
          const customOpt = document.createElement("option");
          customOpt.value = qTzVal;
          customOpt.textContent = `${fmtTzOffset(Number(qTzVal))} ${tr("(自定义)", "(custom)")}`;
          qTzSel.appendChild(customOpt);
        }
        qTzSel.value = qTzVal;
        ($("cfg-quiet-allow-critical") as HTMLInputElement).checked =
          data.notify.quietHoursAllowCritical !== false;
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          data.notify.customReportOrigin || "";
        [
          "cfg-smtp-pass",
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
          "cfg-webhook-url",
          "cfg-webhook-header-value",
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
        const whStatus = cachedBindings?.extra_channels?.custom_webhook;
        if (
          whStatus &&
          ((data.notify.customWebhookEnabled && !whStatus.configured) || whStatus.decrypt_error)
        ) {
          ($("webhook-cred-details") as HTMLDetailsElement).open = true;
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

function syncEditorBillingFields(): void {
  const isRolling = ($("ed-cycle-type") as HTMLSelectElement).value === "rolling_days";
  $("ed-reset-day-wrap").hidden = isRolling;
  $("ed-rolling-row").hidden = !isRolling;
  ($("ed-reset-day") as HTMLInputElement).required = !isRolling;
  const autoRenewOn = ($("ed-auto-renew") as HTMLInputElement).checked;
  $("ed-auto-renew-step-wrap").hidden = !autoRenewOn;
}

function openEditorDialog(serverId = ""): void {
  const dlg = $("editor-dialog") as HTMLDialogElement;
  const errEl = $("editor-error");
  errEl.hidden = true;

  const existing = serverId ? serversCache.find((s) => s.id === serverId) : undefined;
  ($("ed-mode") as HTMLInputElement).value = existing ? "edit" : "create";
  $("editor-title").textContent = existing
    ? tr(`编辑 · ${existing.name}`, `Edit · ${existing.name}`)
    : tr("添加节点", "Add Node");

  const idInput = $("ed-id") as HTMLInputElement;
  idInput.disabled = Boolean(existing);
  idInput.value = existing?.id || "";

  ($("ed-name") as HTMLInputElement).value = existing?.name || "";
  ($("ed-region-code") as HTMLInputElement).value = existing?.region_code || "JP";
  ($("ed-region-label") as HTMLInputElement).value = existing?.region_label || "";
  ($("ed-domestic") as HTMLSelectElement).value = existing?.is_domestic ? "1" : "0";
  ($("ed-billing-mode") as HTMLSelectElement).value = existing?.billing_mode || "bidirectional";
  ($("ed-cycle-type") as HTMLSelectElement).value =
    existing?.billing_cycle_type === "rolling_days" ? "rolling_days" : "monthly";
  ($("ed-reset-day") as HTMLInputElement).value = String(existing?.billing_reset_day ?? 1);
  ($("ed-cycle-days") as HTMLInputElement).value = String(existing?.billing_cycle_days ?? 30);
  ($("ed-anchor-date") as HTMLInputElement).value = existing?.billing_anchor_date || "";
  ($("ed-quota-gb") as HTMLInputElement).value = String(existing?.monthly_quota_gb ?? 1000);
  ($("ed-unit-base") as HTMLSelectElement).value = String(existing?.traffic_unit_base === 1000 ? 1000 : 1024);
  const tzSel = $("ed-tz-offset") as HTMLSelectElement;
  const tzVal = String(
    typeof existing?.billing_tz_offset_min === "number" ? existing.billing_tz_offset_min : 480
  );
  if (!Array.from(tzSel.options).some((opt) => opt.value === tzVal)) {
    const customOpt = document.createElement("option");
    customOpt.value = tzVal;
    customOpt.textContent = `${fmtTzOffset(Number(tzVal))} ${tr("(自定义)", "(custom)")}`;
    tzSel.appendChild(customOpt);
  }
  tzSel.value = tzVal;
  ($("ed-exclude-total") as HTMLInputElement).checked = Boolean(existing?.exclude_from_total);
  ($("ed-expiry-date") as HTMLInputElement).value = existing?.expiry_date || "";
  ($("ed-price-label") as HTMLInputElement).value = existing?.price_label || "";
  ($("ed-auto-renew") as HTMLInputElement).checked = Boolean(existing?.auto_renew);
  ($("ed-auto-renew-months") as HTMLSelectElement).value = String(existing?.auto_renew_months ?? 1);
  ($("ed-manual-gb") as HTMLInputElement).value = "";
  ($("ed-interval-sec") as HTMLInputElement).value = String(existing?.report_interval_sec ?? 60);
  ($("ed-threshold-min") as HTMLInputElement).value = String(
    Math.max(1, Math.round((existing?.offline_threshold_sec ?? 180) / 60))
  );
  ($("ed-nic") as HTMLInputElement).value = existing?.primary_nic || "";
  ($("ed-tags") as HTMLInputElement).value = (existing?.tags || []).join(", ");
  ($("ed-notes") as HTMLInputElement).value = existing?.notes || "";
  ($("ed-sort-order") as HTMLInputElement).value = existing ? String(existing.sort_order ?? 0) : "";

  const ov: ServerAlertOverrides = existing?.alert_overrides || {};
  ($("ed-ov-cpu") as HTMLInputElement).value =
    typeof ov.cpu_pct === "number" ? String(ov.cpu_pct) : "";
  ($("ed-ov-disk") as HTMLInputElement).value =
    typeof ov.disk_pct === "number" ? String(ov.disk_pct) : "";
  ($("ed-ov-swap") as HTMLInputElement).value =
    typeof ov.swap_pct === "number" ? String(ov.swap_pct) : "";
  ($("ed-ov-inode") as HTMLInputElement).value =
    typeof ov.inode_pct === "number" ? String(ov.inode_pct) : "";
  ($("ed-ov-tcp-inuse") as HTMLInputElement).value =
    typeof ov.tcp_inuse === "number" ? String(ov.tcp_inuse) : "";
  ($("ed-ov-tcp-tw") as HTMLInputElement).value =
    typeof ov.tcp_tw === "number" ? String(ov.tcp_tw) : "";
  ($("ed-ov-rofs") as HTMLSelectElement).value =
    typeof ov.rofs_enabled === "boolean" ? (ov.rofs_enabled ? "1" : "0") : "";
  ($("ed-ov-oom") as HTMLSelectElement).value =
    typeof ov.oom_enabled === "boolean" ? (ov.oom_enabled ? "1" : "0") : "";
  ($("ed-overrides-details") as HTMLDetailsElement).open = Object.keys(ov).length > 0;
  syncEditorBillingFields();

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

let lastAuthBannerState: "none" | "dev" | "unconfigured" = "none";

function renderAuthDevBanner(): void {
  const banner = $("auth-dev-banner");
  if (lastAuthBannerState === "dev") {
    banner.innerHTML = tr(
      '当前为本地调试模式，默认口令为 <code>quietpulse-dev-admin</code>（正式上线请使用 <code>wrangler secret put ADMIN_PASSWORD</code>）。',
      'Local Dev Mode: default password is <code>quietpulse-dev-admin</code> (run <code>wrangler secret put ADMIN_PASSWORD</code> before production).'
    );
    banner.hidden = false;
  } else if (lastAuthBannerState === "unconfigured") {
    banner.innerHTML = tr(
      '生产环境已自动锁定：尚未配置管理员密码，请先在本机终端执行 <code>npx wrangler secret put ADMIN_PASSWORD</code> 后刷新登录。',
      'Production Locked (Fail-Closed): run <code>npx wrangler secret put ADMIN_PASSWORD</code> first, then refresh.'
    );
    banner.hidden = false;
  } else {
    banner.hidden = true;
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
  passkeysCache = [];
  roTokensCache = [];
  freshRoToken = null;
  cfUsageCache = null;
  serversCache = [];
  cachedBindings = null;
  scriptServerId = "";
  detailServerId = "";
  detailBillingRows = [];
  detailBillingLoadedFor = "";
  activeTag = "";
  activeBatchUpgradeTag = "";
  notifyFormDirty = false;
  notifySettingsLoaded = false;
  savedTgApiBase = "";
  savedSmtpHost = "";
  savedSmtpPort = 465;
  customReportOrigin = "";
  lastOverviewFetchedAtMs = 0;

  $("installer-pre").textContent = "";
  $("enroll-cmd-pre").textContent = "";
  $("enroll-cmd-box").hidden = true;
  $("enroll-pending-wrap").hidden = true;
  $("enroll-pending-list").innerHTML = "";
  $("passkeys-list").innerHTML = "";
  $("ro-tokens-list").innerHTML = "";
  $("ro-token-scope-list").innerHTML = "";
  ($("ro-token-scope-details") as HTMLDetailsElement).open = false;
  $("ro-token-fresh-box").hidden = true;
  $("ro-token-fresh-pre").textContent = "";
  $("cf-usage-bars").hidden = true;
  $("cf-usage-bars").innerHTML = "";
  $("cards-grid").innerHTML = "";
  $("tag-filter-bar").innerHTML = "";
  $("tag-filter-bar").hidden = true;
  $("finops-strip").innerHTML = "";
  $("finops-strip").hidden = true;
  ($("detail-billing-details") as HTMLDetailsElement).open = false;
  $("detail-billing-box").innerHTML = "";
  $("detail-billing-meta").textContent = "";
  $("btn-export-billing-csv").hidden = true;
  $("servers-tbody").innerHTML = "";
  $("manage-nodes-list").innerHTML = "";
  $("events-tbody").innerHTML = "";
  [
    "passkey-password-input",
    "passkey-label-input",
    "ro-token-password-input",
    "ro-token-label-input",
    "cfg-cf-account-id",
    "cfg-cf-database-id",
    "cfg-cf-script-name",
    "cfg-cf-usage-token",
    "cfg-smtp-host",
    "cfg-smtp-user",
    "cfg-smtp-pass",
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
    "cfg-webhook-url",
    "cfg-webhook-header-name",
    "cfg-webhook-header-value",
    "cfg-webhook-template",
    "cfg-tg-chat-id",
    "cfg-tg-api-base",
    "cfg-custom-report-origin",
  ].forEach((id) => {
    ($(id) as HTMLInputElement).value = "";
  });
  setPasskeyPasswordInvalid($("passkey-password-input") as HTMLInputElement, false);
  setRoPasswordInvalid($("ro-token-password-input") as HTMLInputElement, false);
  [
    "cfg-cf-usage-token",
    "cfg-smtp-pass",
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
    "cfg-webhook-url",
    "cfg-webhook-header-value",
  ].forEach(resetSecretVisibility);
  setPasskeyMsg("", "ok");
  setRoTokenMsg("", "ok");
  setCfUsageMsg("", "ok");
  setNotifyMsg("", "ok");
  setBackupMsg("", "ok");

  $("app-shell").hidden = true;
  $("auth-view").hidden = false;
  const passkeyLoginBtn = $("btn-passkey-login") as HTMLButtonElement;
  passkeyLoginBtn.hidden = isDemoMode() || !isWebAuthnSupported() || !passwordConfigured;

  lastAuthBannerState = isDefaultDev ? "dev" : !passwordConfigured ? "unconfigured" : "none";
  renderAuthDevBanner();
  setTimeout(() => (isDemoMode() ? $("auth-submit") : ($("auth-password") as HTMLInputElement)).focus(), 50);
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

  // KPI shortcuts: "needs attention" card -> attention filter; notify warning -> channel settings
  kpiEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLElement>("[data-jump-notify]");
    if (btn) {
      e.stopPropagation();
      switchTab("manage", "notify");
      setTimeout(() => ($("cfg-notify-provider") as HTMLSelectElement).focus(), 60);
      return;
    }
    const kpi = target?.closest<HTMLElement>("[data-kpi-filter]");
    if (kpi) {
      document.querySelector<HTMLButtonElement>(`[data-filter="${kpi.dataset.kpiFilter}"]`)?.click();
      const targetRegion = viewMode === "table" ? $("table-region") : $("cards-grid");
      targetRegion.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });

  // Shared popover menus (add-node chooser + per-card overflow)
  // Uses CSS Anchor Positioning when supported + JS viewport-aware fallback, plus focusgroup/keyboard fallback.
  const cardMenu = $("card-menu") as HTMLElement & {
    showPopover(opts?: { source?: HTMLElement }): void;
    hidePopover(): void;
  };
  const addMenu = $("add-menu") as HTMLElement & { hidePopover(): void };
  const addTrigger = $("btn-add-menu") as HTMLButtonElement;
  let cardMenuServerId = "";
  let cardMenuTrigger: HTMLElement | null = null;
  const supportsAnchor =
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("position-area", "block-end");
  const supportsToggleSource = typeof ToggleEvent !== "undefined" && "source" in ToggleEvent.prototype;

  const placeMenu = (menu: HTMLElement, anchor: HTMLElement) => {
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth || 220;
    const h = menu.offsetHeight || 160;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
    const below = r.bottom + 6;
    const top = below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };

  // Focusgroup fallback for browsers without native focusgroup="menu"
  if (!("focusGroup" in HTMLElement.prototype)) {
    document.querySelectorAll<HTMLElement>('[focusgroup~="menu"]').forEach((group) => {
      group.setAttribute("role", "menu");
      group.querySelectorAll<HTMLButtonElement>("button:not([role])").forEach((item) => {
        item.setAttribute("role", "menuitem");
      });
      group.addEventListener(
        "keydown",
        (ev) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
          const items = Array.from(group.querySelectorAll<HTMLButtonElement>("button")).filter(
            (b) => !b.disabled && !b.hidden
          );
          if (!items.length) return;
          const idx = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            ev.key === "Home"
              ? 0
              : ev.key === "End"
                ? items.length - 1
                : idx < 0
                  ? 0
                  : (idx + (ev.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          items[next].focus({ preventScroll: true });
        },
        true
      );
    });
  }

  let enterAddOnOpen = false;
  addTrigger.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "Enter" || ev.key === " ") {
      enterAddOnOpen = true;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (!addMenu.matches(":popover-open")) addTrigger.click();
        else addMenu.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      }
    }
  });
  addMenu.addEventListener("toggle", (ev) => {
    const opened = (ev as ToggleEvent).newState === "open";
    addTrigger.setAttribute("aria-expanded", String(opened));
    if (opened) {
      if (!supportsAnchor) placeMenu(addMenu, addTrigger);
      if (enterAddOnOpen) {
        enterAddOnOpen = false;
        addMenu.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      }
    }
  });
  addMenu.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".qp-menu-item")) addMenu.hidePopover();
  });

  const openCardMenu = (trigger: HTMLElement, fromKeyboard = false) => {
    cardMenuServerId = trigger.dataset.cardMenu || "";
    cardMenuTrigger = trigger;
    const muted = trigger.dataset.muted === "1";
    const muteItem = cardMenu.querySelector<HTMLElement>('[data-card-action="mute"]');
    if (muteItem) {
      muteItem.textContent = muted ? tr("解除静音", "Unmute alerts") : tr("静音 1 小时", "Mute alerts for 1h");
      muteItem.dataset.muteMins = muted ? "0" : "60";
    }
    if (supportsAnchor && supportsToggleSource) {
      cardMenu.style.left = "";
      cardMenu.style.top = "";
      cardMenu.showPopover({ source: trigger });
    } else {
      cardMenu.showPopover();
      placeMenu(cardMenu, trigger);
    }
    if (fromKeyboard) {
      cardMenu.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    }
  };
  cardMenu.addEventListener("toggle", (ev) => {
    const opened = (ev as ToggleEvent).newState === "open";
    if (cardMenuTrigger) cardMenuTrigger.setAttribute("aria-expanded", String(opened));
    if (!opened && cardMenuTrigger && document.activeElement === document.body) {
      cardMenuTrigger.focus({ preventScroll: true });
    }
  });
  cardMenu.addEventListener("click", (ev) => {
    const item = (ev.target as HTMLElement).closest<HTMLElement>("[data-card-action]");
    if (!item || !cardMenuServerId) return;
    const id = cardMenuServerId;
    cardMenu.hidePopover();
    const act = item.dataset.cardAction;
    if (act === "mute") void setServerMuteMinutes(id, Number(item.dataset.muteMins || "60"));
    else if (act === "edit") openEditorDialog(id);
    else if (act === "script") openScriptDialog(id);
    else if (act === "trend") void openDetailDialog(id);
  });
  window.addEventListener("resize", () => {
    try {
      if (cardMenu.matches(":popover-open")) cardMenu.hidePopover();
      if (addMenu.matches(":popover-open")) addMenu.hidePopover();
    } catch {
      // not open
    }
  });

  // FinOps FX adjustment dialog & RFC 5545 Renewal Calendar (.ics) export
  $("finops-strip").addEventListener("click", (e) => {
    const icsBtn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-export-ics]");
    if (icsBtn) {
      const scopeServers = activeTag
        ? serversCache.filter((s) => serverHasTag(s, activeTag))
        : serversCache;
      const ics = buildRenewalsIcs(scopeServers, serverTimeSec);
      const suffix = activeTag ? `-${activeTag.replace(/[^a-z0-9_-]+/gi, "-")}` : "";
      downloadTextFile(`quietpulse-renewals${suffix}.ics`, ics, "text/calendar;charset=utf-8");
      return;
    }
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

  // Lazy-load billing cycle archive only when user expands the drawer (0 extra D1 reads otherwise)
  $("detail-billing-details").addEventListener("toggle", () => {
    const detailsEl = $("detail-billing-details") as HTMLDetailsElement;
    if (detailsEl.open && detailServerId && detailBillingLoadedFor !== detailServerId) {
      void loadDetailBillingHistory(detailServerId);
    }
  });

  $("btn-export-billing-csv").addEventListener("click", () => {
    if (!detailServerId || detailBillingRows.length === 0) return;
    const srv = serversCache.find((s) => s.id === detailServerId);
    const csv = buildBillingHistoryCsv(srv?.name || detailServerId, detailBillingRows);
    downloadTextFile(
      `quietpulse-billing-${detailServerId}.csv`,
      csv,
      "text/csv;charset=utf-8"
    );
  });

  // Cards Grid: mute / edit / script / trend button / card surface click
  cardsEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const moreBtn = target.closest<HTMLElement>("[data-card-menu]");
    if (moreBtn) {
      e.stopPropagation();
      openCardMenu(moreBtn, e.detail === 0);
      return;
    }
    if (target.closest(".qp-node-info")) return;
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
    const moreBtn = target.closest<HTMLElement>("[data-card-menu]");
    if (moreBtn) {
      e.stopPropagation();
      openCardMenu(moreBtn, e.detail === 0);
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
      void loadDetailHistory(true);
      return;
    }
    const upgradeBtn = target.closest<HTMLElement>("[data-copy-upgrade]");
    if (upgradeBtn) {
      void copyTextWithFeedback(upgradeBtn, buildUpgradeCommand(getScriptOrigin()));
    }
  });

  // Passkeys list delete button delegation (requires current admin password confirmation in production)
  const pkPwdInput = $("passkey-password-input") as HTMLInputElement;
  pkPwdInput.addEventListener("input", () => {
    setPasskeyPasswordInvalid(pkPwdInput, false);
  });

  $("passkeys-list").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-delete-passkey]");
    if (!btn || btn.disabled) return;
    const credId = btn.dataset.deletePasskey || "";
    if (!credId) return;
    const currentPassword = pkPwdInput.value;
    if (!isDemoMode() && !currentPassword) {
      setPasskeyPasswordInvalid(pkPwdInput, true);
      setPasskeyMsg(
        tr("请先在上方输入当前管理员口令，再点击移除 Passkey", "Enter your current admin password above before removing a Passkey"),
        "warn"
      );
      pkPwdInput.focus();
      return;
    }
    if (!window.confirm(tr("确定要移除该 Passkey 硬件密钥吗？", "Remove this Passkey credential?"))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/auth/passkeys/${encodeURIComponent(credId)}/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: currentPassword }),
      });
      const data = (await resp.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        code?: string;
        rp_id?: string;
        user_id?: string;
        passkeys?: PasskeyPublicItem[];
        error?: string;
      };
      if (resp.status === 401 && data.code !== "INVALID_PASSWORD") {
        showAuthScreen();
        return;
      }
      if (resp.ok && data.ok) {
        pkPwdInput.value = "";
        setPasskeyPasswordInvalid(pkPwdInput, false);
        setPasskeyMsg(tr("✓ 已移除 Passkey", "✓ Passkey removed"), "ok");
        passkeysCache = data.passkeys || [];
        try {
          if (passkeysCache.length > 0) localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
          else localStorage.removeItem(PASSKEY_HINT_STORAGE_KEY);
        } catch {
          // ignore
        }
        renderPasskeysList();
        void syncAcceptedPasskeys(data.rp_id, data.user_id, passkeysCache);
      } else {
        if (resp.status === 401 && data.code === "INVALID_PASSWORD") {
          setPasskeyPasswordInvalid(pkPwdInput, true);
          pkPwdInput.focus();
        }
        setPasskeyMsg(`⚠ ${data.error || tr("移除 Passkey 失败", "Failed to remove Passkey")}`, "error");
      }
    } finally {
      btn.disabled = false;
    }
  });
}

function toggleUiLanguage(): void {
  const next = isEn() ? "zh" : "en";
  setLocaleChoice(next);
  applyThemeChoice(currentThemeMode);
  syncLiveControlUi();
  if (!$("auth-view").hidden) {
    renderAuthDevBanner();
  }
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-secret]").forEach((btn) => {
    const showing = btn.getAttribute("aria-pressed") === "true";
    btn.textContent = showing ? tr("隐藏", "Hide") : tr("显示", "Show");
  });
  if (lastOverviewData && !$("app-shell").hidden) {
    renderHeroKpis(lastOverviewData);
    renderServersView();
    if (activeTab === "events") {
      void loadAndRenderEvents();
    } else {
      // Clear cached rows from previous locale so switching to Events never flashes stale text
      $("events-tbody").innerHTML = "";
    }
    if (activeTab === "manage") {
      renderManagePanel();
      renderEnrollSection();
      renderNotifyBindingWarning();
      if (activeManageSubtab === "system") {
        renderCronHealth();
        renderPasskeysList();
        renderReadOnlyTokensList();
        renderCfUsagePanel();
        if (lastUpdateCheck) renderUpdateCheckPanel(lastUpdateCheck);
      }
    }
    const detailDlg = $("detail-dialog") as HTMLDialogElement;
    if (detailDlg.open && detailServerId) {
      const srv = serversCache.find((s) => s.id === detailServerId);
      if (srv) renderDetailHeaderAndSpecs(srv);
      void loadDetailHistory();
    }
    const scriptDlg = $("script-dialog") as HTMLDialogElement;
    if (scriptDlg.open && scriptServerId) {
      renderScriptDialogContent(scriptServerId);
    }
  }
}

// ---------------- Bootstrap & Event Wiring ----------------

async function bootstrap(): Promise<void> {
  applyStaticDomTranslations();
  initThemeControls();
  initCpuScaleControl();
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
  $("btn-sys-copy-batch-upgrade").addEventListener("click", () => {
    void copyTextWithFeedback(
      $("btn-sys-copy-batch-upgrade"),
      buildBatchUpgradeCommand(getScriptOrigin())
    );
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
    setBackupMsg(tr("正在生成脱敏配置备份...", "Generating sanitized backup..."), "info");
    try {
      const resp = await fetch("/api/v1/backup/export");
      if (resp.status === 401) {
        showAuthScreen();
        return;
      }
      if (!resp.ok) {
        setBackupMsg(tr(`⚠ 导出失败 (HTTP ${resp.status})`, `⚠ Export failed (HTTP ${resp.status})`), "error");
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
      setBackupMsg(
        tr(
          `✓ 已导出脱敏备份 quietpulse-config-${stamp}.json（不含任何 Token 或密钥密文）`,
          `✓ Exported quietpulse-config-${stamp}.json (tokens and credentials excluded)`
        ),
        "ok"
      );
    } catch {
      setBackupMsg(tr("⚠ 导出失败，请检查网络连接", "⚠ Export failed; check your network connection"), "error");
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
      setBackupMsg(tr("⚠ 备份文件超过 256 KiB 上限，已拒绝读取", "⚠ Backup file exceeds the 256 KiB limit"), "error");
      return;
    }
    const importBtn = $("btn-import-backup") as HTMLButtonElement;
    importBtn.disabled = true;
    setBackupMsg(tr("正在校验并恢复配置...", "Validating and restoring configuration..."), "info");
    try {
      const rawText = await file.text();
      let parsed: { format?: string; servers?: unknown[] };
      try {
        parsed = JSON.parse(rawText) as { format?: string; servers?: unknown[] };
      } catch {
        setBackupMsg(tr("⚠ 文件不是合法的 JSON 格式", "⚠ File is not valid JSON"), "error");
        return;
      }
      if (parsed.format !== "quietpulse-backup-v1" || !Array.isArray(parsed.servers)) {
        setBackupMsg(
          tr(
            "⚠ 备份格式不匹配（仅支持 quietpulse-backup-v1 脱敏备份文件）",
            "⚠ Unsupported backup format (expected quietpulse-backup-v1)"
          ),
          "error"
        );
        return;
      }
      const ok = window.confirm(
        tr(
          `即将导入 ${parsed.servers.length} 条节点配置及非涉密通知设置。\n已有节点将按 ID 原地更新配置（保留原 Token 与流量记录），不存在的节点将新建并签发独立 Token。确定继续？`,
          `Import ${parsed.servers.length} node config(s) and non-secret notification settings?\nExisting nodes will be updated in place (preserving tokens and traffic); new nodes will be created with fresh tokens.`
        )
      );
      if (!ok) {
        setBackupMsg(tr("已取消导入", "Import cancelled"), "info");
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
        recalibration_ids?: string[];
        error?: string;
      };
      if (!resp.ok || !res.ok) {
        setBackupMsg(
          tr(`⚠ 导入失败：${res.error || `HTTP ${resp.status}`}`, `⚠ Import failed: ${res.error || `HTTP ${resp.status}`}`),
          "error"
        );
        return;
      }
      await refreshOverview();
      await loadNotifySettingsForm(true);
      if (res.recalibration_ids?.length) {
        const ids = res.recalibration_ids.join(", ");
        window.alert(tr(
          `以下节点的计费周期已变更，已保留原有累计。请按云商账单重新校准已用流量。\n${ids}`,
          `Billing cycles changed for these nodes. Existing usage was retained. Recalibrate usage using your provider's records.\n${ids}`
        ));
      }
      const createdNote =
        res.created && res.created > 0
          ? tr(
              `（新创建的 ${res.created} 台节点请前往「节点」查看或轮换 Token 后再部署 Agent）`,
              ` (open Nodes to view or rotate tokens for the ${res.created} new node(s))`
            )
          : "";
      setBackupMsg(
        tr(
          `✓ 导入完成：原地更新 ${res.updated ?? 0} 台，新建 ${res.created ?? 0} 台${res.notify_restored ? "，已恢复非涉密告警设置" : ""}${createdNote}`,
          `✓ Imported: updated ${res.updated ?? 0}, created ${res.created ?? 0}${res.notify_restored ? ", notification settings restored" : ""}${createdNote}`
        ),
        "ok"
      );
    } catch {
      setBackupMsg(tr("⚠ 导入请求失败，请检查网络连接", "⚠ Import request failed; check your network"), "error");
    } finally {
      importBtn.disabled = false;
    }
  });
  $("btn-run-cron-manage").addEventListener("click", async () => {
    const btn = $("btn-run-cron-manage") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = tr("巡检中…", "Running…");
    try {
      await fetch("/api/v1/cron/run", { method: "POST" });
      await refreshOverview();
      await loadNotifySettingsForm();
      btn.textContent = tr("✓ 已完成", "✓ Done");
    } catch {
      btn.textContent = tr("执行失败", "Failed");
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = tr("立即巡检", "Run Check Now")), 1800);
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

  // Tag group filter bar delegation
  $("tag-filter-bar").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-tag-key]");
    if (!btn) return;
    const key = btn.dataset.tagKey || "";
    activeTag = activeTag === key ? "" : key;
    if (lastOverviewData) renderHeroKpis(lastOverviewData);
    renderServersView();
  });

  // Batch upgrade tag group selector in System cheatsheet
  $("sys-batch-tag-filter").addEventListener("change", () => {
    activeBatchUpgradeTag = ($("sys-batch-tag-filter") as HTMLSelectElement).value;
    renderSystemCheatsheet();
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
    activeTag = "";
    document
      .querySelectorAll("[data-filter]")
      .forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.filter === "all"));
    if (lastOverviewData) renderHeroKpis(lastOverviewData);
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
      const presetTags = parseTagInput(($("enroll-preset-tags") as HTMLInputElement).value);
      const ttlMinutes = Number(($("enroll-ttl") as HTMLSelectElement).value || "30");
      const resp = await fetch("/api/v1/enroll-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ttl_minutes: ttlMinutes,
          preset_name: presetName,
          preset_tags: presetTags,
        }),
      });
      const res = (await resp.json()) as {
        ok: boolean;
        id?: string;
        enroll_key?: string;
        hint?: string;
        preset_name?: string;
        preset_tags?: string[];
        expires_at?: number;
      };
      if (resp.ok && res.ok && res.id && res.enroll_key) {
        freshEnrollToken = {
          id: res.id,
          key: res.enroll_key,
          hint: res.hint || "",
          presetName: res.preset_name || "",
          presetTags: res.preset_tags || [],
          expiresAt: res.expires_at || Math.floor(Date.now() / 1000) + ttlMinutes * 60,
        };
        ($("enroll-preset-name") as HTMLInputElement).value = "";
        ($("enroll-preset-tags") as HTMLInputElement).value = "";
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
  $("ed-cycle-type").addEventListener("change", syncEditorBillingFields);
  $("ed-auto-renew").addEventListener("change", syncEditorBillingFields);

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
      billing_cycle_type: ($("ed-cycle-type") as HTMLSelectElement).value,
      billing_reset_day: Number(($("ed-reset-day") as HTMLInputElement).value || "1"),
      billing_cycle_days: Number(($("ed-cycle-days") as HTMLInputElement).value || "30"),
      billing_anchor_date: ($("ed-anchor-date") as HTMLInputElement).value.trim(),
      monthly_quota_gb: Number(($("ed-quota-gb") as HTMLInputElement).value),
      traffic_unit_base: Number(($("ed-unit-base") as HTMLSelectElement).value) === 1000 ? 1000 : 1024,
      billing_tz_offset_min: Number(($("ed-tz-offset") as HTMLSelectElement).value),
      exclude_from_total: ($("ed-exclude-total") as HTMLInputElement).checked,
      expiry_date: ($("ed-expiry-date") as HTMLInputElement).value.trim(),
      price_label: ($("ed-price-label") as HTMLInputElement).value.trim(),
      auto_renew: ($("ed-auto-renew") as HTMLInputElement).checked,
      auto_renew_months: Number(($("ed-auto-renew-months") as HTMLSelectElement).value || "1"),
      report_interval_sec: Number(($("ed-interval-sec") as HTMLInputElement).value),
      offline_threshold_sec: Number(($("ed-threshold-min") as HTMLInputElement).value) * 60,
      primary_nic: ($("ed-nic") as HTMLInputElement).value.trim(),
      tags: parseTagInput(($("ed-tags") as HTMLInputElement).value),
      notes: ($("ed-notes") as HTMLInputElement).value.trim(),
    };
    const alertOverrides: ServerAlertOverrides = {};
    const numOvFields: Array<[string, keyof ServerAlertOverrides]> = [
      ["ed-ov-cpu", "cpu_pct"],
      ["ed-ov-disk", "disk_pct"],
      ["ed-ov-swap", "swap_pct"],
      ["ed-ov-inode", "inode_pct"],
      ["ed-ov-tcp-inuse", "tcp_inuse"],
      ["ed-ov-tcp-tw", "tcp_tw"],
    ];
    for (const [elId, key] of numOvFields) {
      const raw = ($(elId) as HTMLInputElement).value.trim();
      if (raw !== "") {
        (alertOverrides as Record<string, unknown>)[key] = Number(raw);
      }
    }
    const rofsOv = ($("ed-ov-rofs") as HTMLSelectElement).value;
    if (rofsOv === "0" || rofsOv === "1") alertOverrides.rofs_enabled = rofsOv === "1";
    const oomOv = ($("ed-ov-oom") as HTMLSelectElement).value;
    if (oomOv === "0" || oomOv === "1") alertOverrides.oom_enabled = oomOv === "1";
    payload.alert_overrides = alertOverrides;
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
        recalibration_required?: boolean;
      };
      if (!resp.ok || !res.ok) {
        errEl.textContent = res.error || tr("保存失败", "Failed to save");
        errEl.hidden = false;
        return;
      }

      if (res.id && res.token) {
        freshPlainTokens.set(res.id, res.token);
        scriptServerId = res.id;
      }

      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      if (res.recalibration_required) {
        window.alert(tr(
          "计费周期已保存。历史数据不足，已保留原有累计。请根据云商账单重新校准已用流量。",
          "Billing cycle saved. Existing usage was retained because historical data is incomplete. Recalibrate usage using your provider's records."
        ));
      }
      await refreshOverview();
      if (mode === "create" && res.id) {
        openScriptDialog(res.id);
      }
    } catch {
      errEl.textContent = tr("保存请求失败，请检查网络连接", "Save failed; check your network connection");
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
    if (!window.confirm(tr(`确定要永久删除节点 "${idVal}" 及其历史数据吗？`, `Permanently delete node "${idVal}" and its history?`))) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/servers/${encodeURIComponent(idVal)}`, { method: "DELETE" });
      if (!resp.ok) {
        const errEl = $("editor-error");
        errEl.textContent = tr("删除节点失败，请重试", "Failed to delete node, please retry");
        errEl.hidden = false;
        return;
      }
      freshPlainTokens.delete(idVal);
      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      await refreshOverview();
    } catch {
      const errEl = $("editor-error");
      errEl.textContent = tr("删除请求失败，请检查网络连接", "Delete failed; check your network connection");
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
    if (!window.confirm(tr("轮换后旧 Token 将立即失效，需在对应主机重新执行安装命令。确定继续？", "Rotating invalidates the current token immediately; re-run the install command on the host. Continue?"))) return;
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

  $("cpu-scale-toggle").addEventListener("click", () => {
    cpuChartScale = cpuChartScale === "auto" ? "fixed" : "auto";
    try {
      localStorage.setItem(CPU_SCALE_STORAGE_KEY, cpuChartScale);
    } catch {
      // ignore storage errors
    }
    syncCpuScaleUi();
    if (detailHistoryCache) {
      renderInteractiveCpuChart(
        $("chart-cpu-box"),
        $("chart-load-readout"),
        detailHistoryCache.points,
        detailHistoryCache.includeDate,
        cpuChartScale
      );
    }
  });

  if (typeof ResizeObserver === "function") {
    let chartResizeRaf = 0;
    let lastChartWidth = 0;
    const cpuBox = $("chart-cpu-box");
    const ro = new ResizeObserver(() => {
      const w = Math.round(cpuBox.clientWidth);
      if (!w || w === lastChartWidth || !detailHistoryCache) return;
      lastChartWidth = w;
      if (chartResizeRaf) cancelAnimationFrame(chartResizeRaf);
      chartResizeRaf = requestAnimationFrame(() => {
        chartResizeRaf = 0;
        const dlg = $("detail-dialog") as HTMLDialogElement;
        if (dlg.open && detailHistoryCache) {
          renderDetailChartsFromCache();
        }
      });
    });
    ro.observe(cpuBox);
  }

  document.querySelectorAll<HTMLButtonElement>(".range-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      detailRange = (btn.dataset.range || "24h") as typeof detailRange;
      document
        .querySelectorAll(".range-pill")
        .forEach((b) => b.classList.toggle("active", b === btn));
      void loadDetailHistory();
    });
  });

  // Event category pills, node filter & manual cron trigger
  document.querySelectorAll<HTMLButtonElement>(".ev-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeEventCat = btn.dataset.evcat || "all";
      document.querySelectorAll(".ev-pill").forEach((b) => b.classList.toggle("active", b === btn));
      void loadAndRenderEvents();
    });
  });

  document.getElementById("ev-node-filter")?.addEventListener("change", (ev) => {
    activeEventNode = (ev.target as HTMLSelectElement).value || "all";
    void loadAndRenderEvents();
  });

  $("btn-run-cron").addEventListener("click", async () => {
    const btn = $("btn-run-cron") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = tr("巡检中…", "Running…");
    try {
      await fetch("/api/v1/cron/run", { method: "POST" });
      await refreshOverview();
      await loadAndRenderEvents();
      btn.textContent = tr("✓ 已完成", "✓ Done");
    } catch {
      btn.textContent = tr("⚠ 执行失败", "⚠ Failed");
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = tr("立即巡检", "Run Check")), 1800);
    }
  });

  // Live binding/recipient validation & dirty-draft tracking in notification settings form
  [
    "cfg-notify-enabled",
    "cfg-alert-locale",
    "cfg-notify-provider",
    "cfg-email-template",
    "cfg-smtp-host",
    "cfg-smtp-port",
    "cfg-smtp-security",
    "cfg-smtp-user",
    "cfg-smtp-pass",
    "cfg-notify-from",
    "cfg-notify-to",
    "cfg-notify-wecom",
    "cfg-notify-telegram",
    "cfg-notify-bark",
    "cfg-notify-feishu",
    "cfg-notify-dingtalk",
    "cfg-notify-discord",
    "cfg-notify-ntfy",
    "cfg-notify-webhook",
    "cfg-webhook-content-type",
    "cfg-webhook-template",
    "cfg-webhook-header-name",
    "cfg-webhook-header-value",
    "cfg-webhook-url",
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
    "cfg-res-inode-pct",
    "cfg-res-swap-pct",
    "cfg-res-tcp-inuse",
    "cfg-res-tcp-tw",
    "cfg-quiet-enabled",
    "cfg-quiet-start",
    "cfg-quiet-end",
    "cfg-quiet-tz",
    "cfg-quiet-allow-critical",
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

  // Switching email provider to Direct SMTP auto-selects Card HTML when currently on default plain_standard
  $("cfg-notify-provider").addEventListener("change", () => {
    const prov = ($("cfg-notify-provider") as HTMLSelectElement).value;
    const tplSel = $("cfg-email-template") as HTMLSelectElement;
    if (prov === "smtp" && tplSel.value === "plain_standard") {
      tplSel.value = "card_html";
    }
    renderNotifyBindingWarning();
  });

  // Quick-fill SMTP provider presets & auto-sync port <-> encryption mode
  $("cfg-smtp-preset").addEventListener("change", () => {
    const presetKey = ($("cfg-smtp-preset") as HTMLSelectElement).value;
    if (!presetKey) return;
    const preset = SMTP_PRESETS[presetKey];
    if (preset) {
      ($("cfg-smtp-host") as HTMLInputElement).value = preset.host;
      ($("cfg-smtp-port") as HTMLSelectElement).value = String(preset.port);
      ($("cfg-smtp-security") as HTMLSelectElement).value = preset.security;
      notifyFormDirty = true;
      renderNotifyBindingWarning();
    } else if (presetKey === "custom") {
      ($("cfg-smtp-host") as HTMLInputElement).focus();
    }
  });
  $("cfg-smtp-port").addEventListener("change", () => {
    const port = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
    ($("cfg-smtp-security") as HTMLSelectElement).value = port === 465 ? "tls" : "starttls";
    renderNotifyBindingWarning();
  });
  $("cfg-smtp-security").addEventListener("change", () => {
    const sec = ($("cfg-smtp-security") as HTMLSelectElement).value;
    const portSel = $("cfg-smtp-port") as HTMLSelectElement;
    if (sec === "tls" && portSel.value !== "465") {
      portSel.value = "465";
    } else if (sec === "starttls" && portSel.value === "465") {
      portSel.value = "587";
    }
    renderNotifyBindingWarning();
  });

  // Quick-fill Custom Webhook template presets
  $("cfg-webhook-preset").addEventListener("change", () => {
    const presetKey = ($("cfg-webhook-preset") as HTMLSelectElement).value;
    const preset = WEBHOOK_PRESETS[presetKey];
    if (!preset) return;
    ($("cfg-webhook-content-type") as HTMLSelectElement).value = preset.contentType;
    ($("cfg-webhook-template") as HTMLTextAreaElement).value = preset.template;
    notifyFormDirty = true;
    renderNotifyBindingWarning();
  });

  // Clear panel-encrypted SMTP password
  $("btn-clear-smtp-pass").addEventListener("click", async () => {
    const btn = $("btn-clear-smtp-pass") as HTMLButtonElement;
    if (btn.disabled) return;
    const fb = cachedBindings?.smtp_pass_has_env
      ? tr("清除后将回退使用环境变量中的 SMTP_PASS。", "It will fall back to the SMTP_PASS environment secret.")
      : tr("清除后需重新填写授权码才能继续使用 SMTP 发送。", "You will need to re-enter an SMTP password to keep sending.");
    if (!window.confirm(tr(`确定清除已保存的 SMTP 密码/授权码吗？\n${fb}`, `Clear saved SMTP password?\n${fb}`))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearSmtpPass: true }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & { error?: string };
      if (resp.ok && res.ok) {
        if (res.bindings) cachedBindings = res.bindings;
        ($("cfg-smtp-pass") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-smtp-pass");
        setNotifyMsg(tr("✓ 已清除 SMTP 面板凭证", "✓ SMTP password cleared"), "ok");
        renderNotifyBindingWarning();
        void refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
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
      ["cfg-notify-webhook", "custom_webhook", "webhook-cred-details"],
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
      btn.textContent = showing ? tr("显示", "Show") : tr("隐藏", "Hide");
    });
  });

  // Clear panel-encrypted WeCom credential (falls back to Cloudflare Secret if present)
  $("btn-clear-wecom").addEventListener("click", async () => {
    const btn = $("btn-clear-wecom") as HTMLButtonElement;
    if (btn.disabled) return;
    const fallbackMsg = cachedBindings?.wecom_has_env
      ? tr("清除后将回退使用环境变量中的 WECOM_WEBHOOK_URL。", "It will fall back to the WECOM_WEBHOOK_URL environment secret.")
      : tr("清除后需重新填写才能继续推送企业微信告警。", "You will need to re-enter it to keep delivering WeCom alerts.");
    if (!window.confirm(tr(`确定清除已保存的企业微信 Webhook 吗？\n${fallbackMsg}`, `Clear the saved WeCom webhook?\n${fallbackMsg}`))) return;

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
        setNotifyMsg(tr("✓ 已清除企业微信凭证", "✓ WeCom credentials cleared"), "ok");
        renderNotifyBindingWarning();
        void refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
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
        ? tr("清除后将回退使用环境变量中的 Telegram Secret。", "It will fall back to Cloudflare Secrets.")
        : tr("清除后需重新填写才能继续推送 Telegram 告警。", "You will need to re-enter them to keep delivering Telegram alerts.");
    if (!window.confirm(tr(`确定清除已保存的 Telegram 凭证吗？\n${fallbackMsg}`, `Clear saved Telegram credentials?\n${fallbackMsg}`))) {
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
        setNotifyMsg(tr("✓ 已清除 Telegram 凭证", "✓ Telegram credentials cleared"), "ok");
        renderNotifyBindingWarning();
        void refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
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
      {
        btnId: "btn-clear-webhook",
        label: "自定义 Webhook",
        key: "custom_webhook" as ExtraVaultChannelKey,
        body: { clearCustomWebhookUrl: true, clearCustomWebhookHeaderValue: true },
        inputs: ["cfg-webhook-url", "cfg-webhook-header-value"],
      },
    ] as const
  ).forEach((cfg) => {
    $(cfg.btnId).addEventListener("click", async () => {
      const btn = $(cfg.btnId) as HTMLButtonElement;
      if (btn.disabled) return;
      const label =
        cfg.key === "feishu"
          ? tr("飞书", "Feishu")
          : cfg.key === "dingtalk"
            ? tr("钉钉", "DingTalk")
            : cfg.key === "custom_webhook"
              ? tr("自定义 Webhook", "Custom Webhook")
              : cfg.label;
      const hasEnv = cachedBindings?.extra_channels?.[cfg.key]?.has_env;
      const fb = hasEnv
        ? tr(`清除后将回退使用环境变量中的 ${label} Secret。`, `It will fall back to the ${label} environment secret.`)
        : tr(`清除后需重新填写才能继续推送 ${label} 告警。`, `You will need to re-enter it to keep delivering ${label} alerts.`);
      if (!window.confirm(tr(`确定清除已保存的 ${label} 凭证吗？\n${fb}`, `Clear saved ${label} credentials?\n${fb}`))) return;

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
          setNotifyMsg(tr(`✓ 已清除 ${label} 凭证`, `✓ ${label} credentials cleared`), "ok");
          renderNotifyBindingWarning();
          void refreshOverview();
        } else {
          setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
        }
      } catch {
        setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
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
    const emailTemplate = ($("cfg-email-template") as HTMLSelectElement).value;
    const smtpHost = ($("cfg-smtp-host") as HTMLInputElement).value.trim();
    const smtpPort = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
    const smtpSecurity = ($("cfg-smtp-security") as HTMLSelectElement).value;
    const smtpUser = ($("cfg-smtp-user") as HTMLInputElement).value.trim();
    const smtpPass = ($("cfg-smtp-pass") as HTMLInputElement).value;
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
    const customWebhookUrl = ($("cfg-webhook-url") as HTMLInputElement).value.trim();
    const customWebhookHeaderValue = ($("cfg-webhook-header-value") as HTMLInputElement).value.trim();

    const payload: Record<string, unknown> = {
      enabled: ($("cfg-notify-enabled") as HTMLInputElement).checked,
      alertLocale: ($("cfg-alert-locale") as HTMLSelectElement).value === "en" ? "en" : "zh",
      provider,
      emailTemplate,
      wecomEnabled: ($("cfg-notify-wecom") as HTMLInputElement).checked,
      telegramEnabled: ($("cfg-notify-telegram") as HTMLInputElement).checked,
      barkEnabled: ($("cfg-notify-bark") as HTMLInputElement).checked,
      feishuEnabled: ($("cfg-notify-feishu") as HTMLInputElement).checked,
      dingtalkEnabled: ($("cfg-notify-dingtalk") as HTMLInputElement).checked,
      discordEnabled: ($("cfg-notify-discord") as HTMLInputElement).checked,
      ntfyEnabled: ($("cfg-notify-ntfy") as HTMLInputElement).checked,
      customWebhookEnabled: ($("cfg-notify-webhook") as HTMLInputElement).checked,
      customWebhookContentType: ($("cfg-webhook-content-type") as HTMLSelectElement).value,
      customWebhookBodyTemplate: ($("cfg-webhook-template") as HTMLTextAreaElement).value,
      customWebhookHeaderName: ($("cfg-webhook-header-name") as HTMLInputElement).value.trim(),
      weeklyDigestEnabled: ($("cfg-weekly-digest") as HTMLInputElement).checked,
      weeklyDigestCheckUpdates: ($("cfg-weekly-digest-updates") as HTMLInputElement).checked,
      tgChatId,
      tgApiBase,
      resourceAlertsEnabled: ($("cfg-res-alerts-enabled") as HTMLInputElement).checked,
      cpuAlertPct: Number(($("cfg-res-cpu-pct") as HTMLInputElement).value),
      cpuAlertMinutes: Number(($("cfg-res-cpu-min") as HTMLInputElement).value),
      diskAlertPct: Number(($("cfg-res-disk-pct") as HTMLInputElement).value),
      inodeAlertPct: Number(($("cfg-res-inode-pct") as HTMLInputElement).value),
      swapAlertPct: Number(($("cfg-res-swap-pct") as HTMLInputElement).value),
      tcpInuseAlertThreshold: Number(($("cfg-res-tcp-inuse") as HTMLInputElement).value || "0"),
      tcpTwAlertThreshold: Number(($("cfg-res-tcp-tw") as HTMLInputElement).value || "0"),
      quietHoursEnabled: ($("cfg-quiet-enabled") as HTMLInputElement).checked,
      quietHoursStart: ($("cfg-quiet-start") as HTMLInputElement).value || "01:00",
      quietHoursEnd: ($("cfg-quiet-end") as HTMLInputElement).value || "07:00",
      quietHoursTzOffsetMin: Number(($("cfg-quiet-tz") as HTMLSelectElement).value || "480"),
      quietHoursAllowCritical: ($("cfg-quiet-allow-critical") as HTMLInputElement).checked,
      customReportOrigin: ($("cfg-custom-report-origin") as HTMLInputElement).value.trim(),
    };
    if (provider !== "none") {
      payload.emailFrom = ($("cfg-notify-from") as HTMLInputElement).value.trim();
      payload.emailTo = ($("cfg-notify-to") as HTMLInputElement).value.trim();
    }
    if (provider === "smtp") {
      payload.smtpHost = smtpHost;
      payload.smtpPort = smtpPort;
      payload.smtpSecurity = smtpSecurity;
      payload.smtpUser = smtpUser;
      if (smtpPass) payload.smtpPass = smtpPass;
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
    if (customWebhookUrl) payload.customWebhookUrl = customWebhookUrl;
    if (customWebhookHeaderValue) payload.customWebhookHeaderValue = customWebhookHeaderValue;

    const anyNewSecret = Boolean(
      (provider === "smtp" && smtpPass) ||
        wecomWebhookUrl ||
        tgBotToken ||
        barkWebhookUrl ||
        feishuWebhookUrl ||
        feishuSignSecret ||
        dingtalkWebhookUrl ||
        dingtalkSignSecret ||
        discordWebhookUrl ||
        ntfyTopicUrl ||
        ntfyToken ||
        customWebhookUrl ||
        customWebhookHeaderValue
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
        savedSmtpHost = (res.notify?.smtpHost || "").trim().toLowerCase();
        savedSmtpPort = Number(res.notify?.smtpPort || 465);
        customReportOrigin = (res.notify?.customReportOrigin || "").trim().replace(/\/+$/, "");
        // Clear write-only plaintext secret drafts from DOM immediately after encrypted save
        [
          "cfg-smtp-pass",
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
          "cfg-webhook-url",
          "cfg-webhook-header-value",
        ].forEach((inId) => {
          ($(inId) as HTMLInputElement).value = "";
          resetSecretVisibility(inId);
        });
        ($("cfg-email-template") as HTMLSelectElement).value =
          res.notify?.emailTemplate || "plain_standard";
        ($("cfg-smtp-host") as HTMLInputElement).value = res.notify?.smtpHost || "";
        ($("cfg-smtp-port") as HTMLSelectElement).value = String(res.notify?.smtpPort || 465);
        ($("cfg-smtp-security") as HTMLSelectElement).value =
          res.notify?.smtpSecurity === "starttls" ? "starttls" : "tls";
        ($("cfg-smtp-user") as HTMLInputElement).value = res.notify?.smtpUser || "";
        ($("cfg-webhook-content-type") as HTMLSelectElement).value =
          res.notify?.customWebhookContentType === "application/x-www-form-urlencoded"
            ? "application/x-www-form-urlencoded"
            : "application/json";
        ($("cfg-webhook-template") as HTMLTextAreaElement).value =
          res.notify?.customWebhookBodyTemplate || DEFAULT_CUSTOM_WEBHOOK_TEMPLATE;
        ($("cfg-webhook-header-name") as HTMLInputElement).value =
          res.notify?.customWebhookHeaderName || "";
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
        ($("cfg-res-inode-pct") as HTMLInputElement).value = String(res.notify?.inodeAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(res.notify?.swapAlertPct ?? 85);
        ($("cfg-res-tcp-inuse") as HTMLInputElement).value = String(
          res.notify?.tcpInuseAlertThreshold ?? 0
        );
        ($("cfg-res-tcp-tw") as HTMLInputElement).value = String(
          res.notify?.tcpTwAlertThreshold ?? 0
        );
        ($("cfg-quiet-enabled") as HTMLInputElement).checked = Boolean(
          res.notify?.quietHoursEnabled
        );
        ($("cfg-quiet-start") as HTMLInputElement).value = res.notify?.quietHoursStart || "01:00";
        ($("cfg-quiet-end") as HTMLInputElement).value = res.notify?.quietHoursEnd || "07:00";
        ($("cfg-quiet-tz") as HTMLSelectElement).value = String(
          typeof res.notify?.quietHoursTzOffsetMin === "number"
            ? res.notify.quietHoursTzOffsetMin
            : 480
        );
        ($("cfg-quiet-allow-critical") as HTMLInputElement).checked =
          res.notify?.quietHoursAllowCritical !== false;
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          res.notify?.customReportOrigin || "";
        notifyFormDirty = false;
        notifySettingsLoaded = true;
        const simSuffix = isDemoMode()
          ? tr("（演示：仅写入浏览器内存）", " (demo: browser memory only)")
          : "";
        setNotifyMsg(
          anyNewSecret
            ? tr(`✓ 已保存（新凭证已加密并清空输入框）${simSuffix}`, `✓ Saved (new credentials encrypted)${simSuffix}`)
            : tr(`✓ 已保存${simSuffix}`, `✓ Saved${simSuffix}`),
          "ok"
        );
        renderNotifyBindingWarning();
        renderSystemCheatsheet();
        renderEnrollSection();
        void refreshOverview();
      } else {
        setNotifyMsg(`⚠ ${res.error || tr("保存失败", "Failed to save")}`, "error");
      }
    } catch {
      setNotifyMsg(tr("⚠ 保存请求失败，请检查网络连接", "⚠ Save failed; check your network connection"), "error");
    } finally {
      saveBtn.disabled = false;
    }
  });

  $("btn-test-notify").addEventListener("click", async () => {
    const testBtn = $("btn-test-notify") as HTMLButtonElement;
    if (testBtn.disabled) return;
    if (notifyFormDirty) {
      setNotifyMsg(tr("有未保存的更改，请先点击「保存」后再发送测试。", "Save your changes before sending a test."), "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    testBtn.disabled = true;
    setNotifyMsg(tr("发送中…", "Sending…"), "info");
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
        setNotifyMsg(tr("测试通知响应异常，请重试", "Unexpected response, please retry"), "error");
        return;
      }
      if (data.result.sent && !data.result.error) {
        setNotifyMsg(
          isDemoMode()
            ? tr(`✓ 已模拟通过 [${data.result.channel}] 推送（仅内存模拟，未发送真实请求）`, `✓ Simulated test via [${data.result.channel}] (browser memory only, nothing sent)`)
            : tr(`✓ 已通过 [${data.result.channel}] 发出测试通知`, `✓ Test alert sent via [${data.result.channel}]`),
          "ok"
        );
      } else if (data.result.sent && data.result.error) {
        setNotifyMsg(
          tr(`部分通道已发出 [${data.result.channel}]：${data.result.error}`, `Partially sent [${data.result.channel}]: ${data.result.error}`),
          "warn"
        );
      } else {
        setNotifyMsg(
          tr(`发送失败 (${data.result.channel}): ${data.result.error || "请检查配置"}`, `Failed (${data.result.channel}): ${data.result.error || "Check channel config"}`),
          "error"
        );
      }
    } catch {
      setNotifyMsg(tr("网络异常，发送失败", "Network error"), "error");
    } finally {
      testBtn.disabled = false;
    }
  });

  $("btn-send-digest").addEventListener("click", async () => {
    const digestBtn = $("btn-send-digest") as HTMLButtonElement;
    if (digestBtn.disabled) return;
    if (notifyFormDirty) {
      setNotifyMsg(tr("有未保存的更改，请先点击「保存」后再发送周报。", "Save your changes before sending a digest."), "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    digestBtn.disabled = true;
    setNotifyMsg(tr("发送中…", "Sending…"), "info");
    try {
      const resp = await fetch("/api/v1/notify/digest", { method: "POST" });
      const data = (await resp.json().catch(() => null)) as {
        ok: boolean;
        error?: string;
        result?: { sent: boolean; channel: string; error?: string; summary: string };
      } | null;
      if (data?.ok && data.result?.sent) {
        setNotifyMsg(
          isDemoMode()
            ? tr(`✓ 已模拟推送周报 [${data.result.channel}]（仅内存模拟，未外发请求）`, `✓ Simulated weekly digest via [${data.result.channel}] (browser memory only)`)
            : tr(`✓ 周报已通过 [${data.result.channel}] 发出`, `✓ Weekly digest sent via [${data.result.channel}]`),
          "ok"
        );
      } else {
        setNotifyMsg(
          tr(`周报未发送：${data?.error || data?.result?.error || "请检查通道配置"}`, `Digest not sent: ${data?.error || data?.result?.error || "Check channel config"}`),
          "warn"
        );
      }
    } catch {
      setNotifyMsg(tr("网络异常，发送失败", "Network error"), "error");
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
  $("passkey-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("btn-register-passkey") as HTMLButtonElement;
    if (btn.disabled || !isWebAuthnSupported()) return;
    const pwdInput = $("passkey-password-input") as HTMLInputElement;
    const currentPassword = pwdInput.value;
    if (!isDemoMode() && !currentPassword) {
      setPasskeyPasswordInvalid(pwdInput, true);
      setPasskeyMsg(
        tr("请先输入当前管理员口令再绑定新 Passkey", "Enter your current admin password before adding a Passkey"),
        "warn"
      );
      pwdInput.focus();
      return;
    }
    btn.disabled = true;
    setPasskeyMsg(tr("请在系统弹窗中验证指纹 / Face ID / 安全密钥...", "Follow your browser prompt to verify Touch ID / Face ID / Security Key..."), "info");
    try {
      const label = ($("passkey-label-input") as HTMLInputElement).value.trim();
      const optResp = await fetch("/api/v1/auth/passkeys/register-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, current_password: currentPassword }),
      });
      const optData = (await optResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        code?: string;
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
      if (optResp.status === 401 && optData.code !== "INVALID_PASSWORD") {
        showAuthScreen();
        return;
      }
      if (!optResp.ok || !optData.ok || !optData.options || !optData.challenge_id) {
        if (optResp.status === 401 && optData.code === "INVALID_PASSWORD") {
          setPasskeyPasswordInvalid(pwdInput, true);
          pwdInput.focus();
        }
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
      if (verifyResp.status === 401) {
        showAuthScreen();
        return;
      }
      const verifyData = (await verifyResp.json().catch(() => ({ ok: false }))) as {
        ok: boolean;
        rp_id?: string;
        user_id?: string;
        passkeys?: PasskeyPublicItem[];
        error?: string;
      };
      if (!verifyResp.ok || !verifyData.ok) {
        setPasskeyMsg(`⚠ ${verifyData.error || tr("Passkey 校验未通过", "Passkey verification failed")}`, "error");
        return;
      }
      ($("passkey-label-input") as HTMLInputElement).value = "";
      pwdInput.value = "";
      setPasskeyPasswordInvalid(pwdInput, false);
      passkeysCache = verifyData.passkeys || [];
      try {
        localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      } catch {
        // ignore
      }
      renderPasskeysList();
      void syncAcceptedPasskeys(verifyData.rp_id, verifyData.user_id, passkeysCache);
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

  // Read-only API tokens list revoke delegation + form submit + copy handlers
  const roPwdInput = $("ro-token-password-input") as HTMLInputElement;
  roPwdInput.addEventListener("input", () => {
    setRoPasswordInvalid(roPwdInput, false);
  });

  $("ro-tokens-list").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-delete-ro-token]");
    if (!btn || btn.disabled) return;
    const tokenId = btn.dataset.deleteRoToken || "";
    if (!tokenId) return;
    const currentPassword = roPwdInput.value;
    if (!isDemoMode() && !currentPassword) {
      setRoPasswordInvalid(roPwdInput, true);
      setRoTokenMsg(
        tr("请先在上方输入当前管理员口令，再点击吊销令牌", "Enter your current admin password above before revoking a token"),
        "warn"
      );
      roPwdInput.focus();
      return;
    }
    if (!window.confirm(tr("吊销后使用该令牌的 Scriptable 小组件或脚本将立即失效。确定吊销？", "Revoking immediately invalidates any Scriptable widget or client using this token. Continue?"))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/auth/ro-tokens/${encodeURIComponent(tokenId)}/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: currentPassword }),
      });
      const data = (await resp.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        code?: string;
        tokens?: ReadOnlyTokenItem[];
        error?: string;
      };
      if (resp.status === 401 && data.code !== "INVALID_PASSWORD") {
        showAuthScreen();
        return;
      }
      if (resp.ok && data.ok) {
        roPwdInput.value = "";
        setRoPasswordInvalid(roPwdInput, false);
        roTokensCache = data.tokens || [];
        renderReadOnlyTokensList();
        setRoTokenMsg(tr("✓ 已吊销只读令牌", "✓ Read-only token revoked"), "ok");
      } else {
        if (resp.status === 401 && data.code === "INVALID_PASSWORD") {
          setRoPasswordInvalid(roPwdInput, true);
          roPwdInput.focus();
        }
        setRoTokenMsg(`⚠ ${data.error || tr("吊销失败", "Failed to revoke")}`, "error");
      }
    } catch {
      setRoTokenMsg(tr("网络异常，吊销失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  $("ro-token-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("btn-create-ro-token") as HTMLButtonElement;
    if (btn.disabled) return;
    const currentPassword = roPwdInput.value;
    if (!isDemoMode() && !currentPassword) {
      setRoPasswordInvalid(roPwdInput, true);
      setRoTokenMsg(
        tr("请先输入当前管理员口令再签发只读令牌", "Enter your current admin password before issuing a token"),
        "warn"
      );
      roPwdInput.focus();
      return;
    }
    btn.disabled = true;
    try {
      const label = ($("ro-token-label-input") as HTMLInputElement).value.trim();
      const includeNotes = ($("ro-token-include-notes") as HTMLInputElement).checked;
      const allowedServerIds = Array.from(
        $("ro-token-scope-list").querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')
      ).map((el) => el.value);
      const resp = await fetch("/api/v1/auth/ro-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label,
          include_notes: includeNotes,
          allowed_server_ids: allowedServerIds,
          current_password: currentPassword,
        }),
      });
      const data = (await resp.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        code?: string;
        token?: string;
        item?: ReadOnlyTokenItem;
        tokens?: ReadOnlyTokenItem[];
        error?: string;
      };
      if (resp.status === 401 && data.code !== "INVALID_PASSWORD") {
        showAuthScreen();
        return;
      }
      if (resp.ok && data.ok && data.token) {
        roPwdInput.value = "";
        setRoPasswordInvalid(roPwdInput, false);
        ($("ro-token-label-input") as HTMLInputElement).value = "";
        ($("ro-token-include-notes") as HTMLInputElement).checked = false;
        $("ro-token-scope-list")
          .querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
          .forEach((cb) => {
            cb.checked = false;
          });
        ($("ro-token-scope-details") as HTMLDetailsElement).open = false;
        freshRoToken = { token: data.token, label: data.item?.label || label || "Read-Only" };
        roTokensCache = data.tokens || [];
        renderReadOnlyTokensList();
        setRoTokenMsg(
          tr("✓ 已签发只读令牌（仅显示这一次，建议直接点上方「一键复制 Scriptable 脚本」）", "✓ Read-only token issued (shown once; use Copy pre-filled Scriptable code above)"),
          "ok"
        );
      } else {
        if (resp.status === 401 && data.code === "INVALID_PASSWORD") {
          setRoPasswordInvalid(roPwdInput, true);
          roPwdInput.focus();
        }
        setRoTokenMsg(`⚠ ${data.error || tr("签发失败", "Failed to issue token")}`, "error");
      }
    } catch {
      setRoTokenMsg(tr("网络异常，签发失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-copy-ro-token").addEventListener("click", () => {
    if (!freshRoToken?.token) return;
    void copyTextWithFeedback($("btn-copy-ro-token"), freshRoToken.token);
  });

  $("btn-copy-scriptable").addEventListener("click", () => {
    if (!freshRoToken?.token) return;
    const code = buildScriptableWidgetCode(window.location.origin, freshRoToken.token);
    void copyTextWithFeedback($("btn-copy-scriptable"), code);
  });

  $("btn-copy-scriptable-tpl").addEventListener("click", () => {
    const code = buildScriptableWidgetCode(window.location.origin);
    void copyTextWithFeedback($("btn-copy-scriptable-tpl"), code);
  });

  // Optional Cloudflare Real Usage Panel
  $("btn-refresh-cf-usage").addEventListener("click", async () => {
    const btn = $("btn-refresh-cf-usage") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await loadAndRenderCfUsage(true);
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-clear-cf-usage-token").addEventListener("click", async () => {
    const btn = $("btn-clear-cf-usage-token") as HTMLButtonElement;
    if (btn.disabled) return;
    if (!window.confirm(tr("确定清除已加密保存的 Cloudflare API Token 吗？", "Clear the saved Cloudflare API Token?"))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/system/cf-usage", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearToken: true, enabled: false }),
      });
      if (resp.ok) {
        ($("cfg-cf-usage-token") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-cf-usage-token");
        await loadAndRenderCfUsage(true);
        setCfUsageMsg(tr("✓ 已清除 API Token 并关闭真实用量查询", "✓ API Token cleared"), "ok");
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("cf-usage-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("btn-save-cf-usage") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    setCfUsageMsg(tr("保存并查询中…", "Saving and querying…"), "info");
    try {
      const payload: Record<string, unknown> = {
        enabled: ($("cfg-cf-usage-enabled") as HTMLInputElement).checked,
        accountId: ($("cfg-cf-account-id") as HTMLInputElement).value.trim(),
        databaseId: ($("cfg-cf-database-id") as HTMLInputElement).value.trim(),
        scriptName: ($("cfg-cf-script-name") as HTMLInputElement).value.trim(),
      };
      const rawTok = ($("cfg-cf-usage-token") as HTMLInputElement).value.trim();
      if (rawTok) payload.apiToken = rawTok;

      const resp = await fetch("/api/v1/system/cf-usage", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as { ok?: boolean; error?: string };
      if (!resp.ok || !res.ok) {
        setCfUsageMsg(`⚠ ${res.error || tr("保存失败", "Failed to save")}`, "error");
        return;
      }
      ($("cfg-cf-usage-token") as HTMLInputElement).value = "";
      resetSecretVisibility("cfg-cf-usage-token");
      await loadAndRenderCfUsage(true);
      if (!cfUsageCache?.error) {
        setCfUsageMsg(tr("✓ 已保存配置", "✓ Saved"), "ok");
      }
    } catch {
      setCfUsageMsg(tr("网络异常，保存失败", "Network error"), "error");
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
        errEl.textContent = res.error || tr("登录失败", "Sign-in failed");
        errEl.hidden = false;
        return;
      }
      ($("auth-password") as HTMLInputElement).value = "";
      showAppShell();
      await refreshOverview();
    } catch {
      errEl.textContent = tr("登录请求失败，请检查网络连接", "Sign-in failed; check your network connection");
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

  // Also refresh on iOS Safari / mobile PWA BFCache restoration where visibilitychange may not fire
  window.addEventListener("pageshow", (e) => {
    if (
      e.persisted &&
      !$("app-shell").hidden &&
      !autoRefreshPaused &&
      !isRefreshingOverview &&
      Date.now() - lastOverviewFetchedAtMs >= 5_000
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
