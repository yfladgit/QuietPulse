import { buildCardSparklineSvg, buildRadialGaugeSvg } from "./charts";
import {
  DEFAULT_FX_RATES_TO_CNY,
  OVERVIEW_SORT_KEYS,
  billingModeLabel,
  buildRenewalsIcs,
  bytesPerTrafficGB,
  computeFleetFinOpsSummary,
  computeTrafficBurnForecast,
  defaultSortDirForKey,
  describeResourceAlertMask,
  esc,
  fmtAgo,
  fmtBytesCompact,
  fmtGB,
  fmtMuteRemaining,
  fmtRate,
  fmtUptime,
  gaugeStrokeColor,
  needsAttention,
  regionEmblemClass,
  shortOsName,
  sortServersList,
  trafficUnitLabel,
  type OverviewSortKey,
} from "./format";
import { tr } from "./i18n";
import { openDetailDialog, openEditorDialog, openScriptDialog } from "./modals";
import { announceReorder, initCardReorderDelegation } from "./reorder";
import {
  $,
  FX_STORAGE_KEY,
  OVERVIEW_SORT_STORAGE_KEY,
  appState,
  closeDialogSmooth,
  collectUniqueTags,
  cssEscapeAttr,
  downloadTextFile,
  getActiveTagLabel,
  getScriptOrigin,
  loadCustomFxRates,
  serverHasTag,
  setServerMuteMinutes,
  shellHooks,
} from "./state";
import type { ClientServer, OverviewResponse } from "./types";

// ---------------- Focus Preservation Across Periodic DOM Refreshes ----------------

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

export function renderTagFilterBar(servers: ClientServer[]): void {
  const bar = $("tag-filter-bar");
  const tags = collectUniqueTags(servers);
  if (tags.length === 0) {
    appState.activeTag = "";
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  if (appState.activeTag && !tags.some((t) => t.key === appState.activeTag)) {
    appState.activeTag = "";
  }
  bar.hidden = false;
  bar.innerHTML = [
    `<button type="button" class="qp-tag-pill ${appState.activeTag === "" ? "active" : ""}" data-tag-key="">${tr("全部标签", "All tags")} <span class="qp-pill-count">${servers.length}</span></button>`,
    ...tags.map(
      (t) =>
        `<button type="button" class="qp-tag-pill ${appState.activeTag === t.key ? "active" : ""}" data-tag-key="${esc(t.key)}">#${esc(t.tag)} <span class="qp-pill-count">${t.count}</span></button>`
    ),
  ].join("");
}

export function renderFinOpsStrip(servers: ClientServer[], tagScopeLabel = ""): void {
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

export function renderHeroKpis(data: OverviewResponse): void {
  const allSrvs = data.servers;
  const tagScopeLabel = getActiveTagLabel(allSrvs);
  if (appState.activeTag && !tagScopeLabel) {
    appState.activeTag = "";
  }
  const srvs = appState.activeTag ? allSrvs.filter((s) => serverHasTag(s, appState.activeTag)) : allSrvs;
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
  const liveUsage = appState.cfUsageCache?.enabled ? appState.cfUsageCache.usage : null;
  const effectiveWritesPct = liveUsage ? liveUsage.d1_writes_pct : d1.writes_pct;
  const d1Level: "ok" | "warn" | "critical" =
    d1.warning_level === "critical" || effectiveWritesPct >= 90
      ? "critical"
      : d1.warning_level === "warn" || effectiveWritesPct >= 75
        ? "warn"
        : "ok";
  if (d1El) {
    d1El.classList.remove("qp-d1-usage-warn", "qp-d1-usage-crit");
    if (d1Level === "critical") d1El.classList.add("qp-d1-usage-crit");
    else if (d1Level === "warn") d1El.classList.add("qp-d1-usage-warn");
    if (liveUsage) {
      d1El.textContent = tr(
        `写入 ${liveUsage.d1_writes_pct}% · 读取 ${liveUsage.d1_reads_pct}%（真实 · UTC ${liveUsage.date_utc}）`,
        `Writes ${liveUsage.d1_writes_pct}% · Reads ${liveUsage.d1_reads_pct}% (Live · UTC ${liveUsage.date_utc})`
      );
    } else {
      d1El.textContent = tr(
        `写入 ${d1.writes_pct}% · 读取 ${d1.reads_pct}%（估算 · 免费额度/日）`,
        `Writes ${d1.writes_pct}% · Reads ${d1.reads_pct}% (Est. · free tier / day)`
      );
    }
  }
  const d1Banner = document.getElementById("sys-d1-guard-banner");
  if (d1Banner) {
    if (d1Level === "ok") {
      d1Banner.hidden = true;
      d1Banner.innerHTML = "";
    } else {
      const recSec = d1.recommended_interval_sec && d1.recommended_interval_sec >= 60 ? d1.recommended_interval_sec : 90;
      const tuneCmd = `curl -fsSL ${getScriptOrigin()}/install-agent.sh | sudo sh -s -- --upgrade-only --interval ${recSec}s`;
      d1Banner.hidden = false;
      d1Banner.classList.toggle("is-crit", d1Level === "critical");
      d1Banner.innerHTML = `
        <div class="qp-d1-guard-head">
          <strong>${
            d1Level === "critical"
              ? tr(
                  `D1 日写入预计 ${effectiveWritesPct}%（已逼近免费额度上限）`,
                  `D1 daily writes at ${effectiveWritesPct}% (near free tier cap)`
                )
              : tr(
                  `D1 日写入预计 ${effectiveWritesPct}%（建议放宽上报间隔）`,
                  `D1 daily writes at ${effectiveWritesPct}% (consider slower interval)`
                )
          }</strong>
          <button type="button" class="qp-mini-action" data-copy-d1-tune="${esc(tuneCmd)}">${tr("复制调参命令", "Copy command")}</button>
        </div>
        <p class="qp-muted-xs">${tr(
          `建议将部分节点上报间隔调整为 ${recSec}s（保留原 Token 与优选 IP，Agent 上报后自动同步间隔，且 Cron 自动维持 ≥3× 离线阈值防误报）：`,
          `Recommend tuning nodes to ${recSec}s (preserves Token & edge IPs; Agent auto-syncs interval and Cron enforces ≥3× offline floor):`
        )}</p>
        <pre class="qp-code-block qp-code-compact">${esc(tuneCmd)}</pre>
      `;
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

export function syncOverviewSortUi(): void {
  const sel = document.getElementById("overview-sort") as HTMLSelectElement | null;
  if (sel && sel.value !== appState.overviewSort) {
    sel.value = appState.overviewSort;
  }
  document.querySelectorAll<HTMLTableCellElement>("th[data-sort-col]").forEach((th) => {
    const colKey = th.dataset.sortCol as OverviewSortKey | undefined;
    if (colKey && colKey === appState.overviewSort) {
      th.setAttribute("aria-sort", appState.overviewSortDir === "asc" ? "ascending" : "descending");
    } else {
      th.removeAttribute("aria-sort");
    }
  });
}

export function initOverviewSortControl(): void {
  let savedKey: OverviewSortKey = "manual";
  try {
    const raw = localStorage.getItem(OVERVIEW_SORT_STORAGE_KEY) as OverviewSortKey | null;
    if (raw && OVERVIEW_SORT_KEYS.has(raw)) {
      savedKey = raw;
    }
  } catch {
    // ignore storage errors
  }
  appState.overviewSort = savedKey;
  appState.overviewSortDir = defaultSortDirForKey(savedKey);
  syncOverviewSortUi();
}

function setOverviewSort(key: OverviewSortKey, dir?: "asc" | "desc"): void {
  appState.overviewSort = key;
  appState.overviewSortDir = dir ?? defaultSortDirForKey(key);
  try {
    if (key === "manual") localStorage.removeItem(OVERVIEW_SORT_STORAGE_KEY);
    else localStorage.setItem(OVERVIEW_SORT_STORAGE_KEY, key);
  } catch {
    // ignore storage errors
  }
  syncOverviewSortUi();
  renderServersView();
}

export function renderServersView(): void {
  const savedFocus = captureServersFocusSelector();
  syncOverviewSortUi();

  const all = appState.serversCache;
  renderTagFilterBar(all);
  const tagScoped = appState.activeTag ? all.filter((s) => serverHasTag(s, appState.activeTag)) : all;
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
  if (appState.activeFilter === "overseas") list = overseas;
  else if (appState.activeFilter === "domestic") list = domestic;
  else if (appState.activeFilter === "attention") list = attention;

  if (appState.searchQuery.trim()) {
    list = list.filter((s) => matchesSearchQuery(s, appState.searchQuery));
  }

  list = sortServersList(list, appState.overviewSort, appState.overviewSortDir, appState.serverTimeSec);
  const isManualOrder = appState.overviewSort === "manual";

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
    const qText = appState.searchQuery.trim();
    $("search-empty-title").textContent = qText
      ? tr(`没有匹配“${qText}”的节点`, `No nodes match "${qText}"`)
      : tr("当前筛选下没有节点", "No nodes in this filter");
    searchEmptyEl.hidden = false;
    cardsEl.hidden = true;
    tableEl.hidden = true;
    return;
  }

  searchEmptyEl.hidden = true;
  cardsEl.hidden = appState.viewMode !== "cards";
  tableEl.hidden = appState.viewMode !== "table";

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
        ? `<span class="qp-status-pill qp-status-offline">${tr("离线", "Offline")} · ${fmtAgo(s.last_seen_at, appState.serverTimeSec)}</span>`
        : isPending
          ? `<span class="qp-status-pill qp-status-pending">${tr("等待接入", "Pending")}</span>`
          : `<span class="qp-status-dot" title="${tr("最近上报", "Last report")}">${fmtAgo(s.last_seen_at, appState.serverTimeSec)}</span>`;

      const quotaFillClass = s.traffic_pct >= 92 ? "crit" : s.traffic_pct >= 80 ? "warn" : "";
      const exp = expiryInfo(s);
      const burn = computeTrafficBurnForecast(s, appState.serverTimeSec);
      const burnWarnHtml =
        burn && burn.isAtRisk
          ? `<div class="qp-burn-warn">${
              burn.daysToCap === 0
                ? tr(`已触顶 · 预计 ~${Math.round(burn.projectedPct)}%`, `Capped · Est. ~${Math.round(burn.projectedPct)}%`)
                : tr(
                    `预计 ~${Math.round(burn.projectedPct)}% · 约 ${burn.daysToCap} 天触顶`,
                    `Est. ~${Math.round(burn.projectedPct)}% · ~${burn.daysToCap}d to cap`
                  )
            }</div>`
          : "";
      const dragDisabledAttr = isManualOrder ? "" : ' disabled aria-disabled="true"';
      const dragTitle = isManualOrder
        ? tr("拖动排序", "Drag to reorder")
        : tr("切回自定义顺序后可拖拽调序", "Switch back to Custom order to drag & reorder");

      const regionText = `${esc(s.region_code || "VPS")}${s.region_label ? ` · ${esc(s.region_label)}` : ""}`;
      const subInfo = isPending
        ? tr("在主机上运行安装命令即可上线", "Run the install command on the host")
        : `${esc(shortOsName(s.os_info))} · ${tr("运行", "up")} ${fmtUptime(s.uptime_sec)}`;

      const latestCpuPeak =
        s.sparkline.length > 0
          ? Math.max(...s.sparkline.map((p) => p.c)).toFixed(1)
          : s.cpu_pct.toFixed(1);
      const unitLabel = trafficUnitLabel(s.traffic_unit_base);
      const muteRem = fmtMuteRemaining(s.muted_until, appState.serverTimeSec);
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
              <button type="button" class="qp-drag-handle" data-drag-id="${esc(s.id)}"${dragDisabledAttr} aria-label="${tr(`拖动或按方向键调整 ${esc(s.name)} 排序`, `Reorder ${esc(s.name)}`)}" title="${dragTitle}">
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
            ${ring("CPU", s.cpu_pct, noData ? "—" : `load ${s.load_1.toFixed(2)}`)}
            ${ring(tr("内存", "RAM"), memPct, noData ? "—" : `${fmtBytesCompact(s.mem_used_bytes)} / ${fmtBytesCompact(s.mem_total_bytes)}`)}
            ${ring(tr("磁盘", "Disk"), disk.pct, noData ? "—" : `${fmtBytesCompact(disk.used)} / ${fmtBytesCompact(disk.total)}`, noData ? "" : disk.title)}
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
            ${burnWarnHtml}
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
      const burn = computeTrafficBurnForecast(s, appState.serverTimeSec);
      const tableBurnHtml =
        burn && burn.isAtRisk
          ? `<span class="qp-table-burn">${
              burn.daysToCap === 0
                ? tr(`已触顶 · 预计 ~${Math.round(burn.projectedPct)}%`, `Capped · ~${Math.round(burn.projectedPct)}%`)
                : tr(`预计 ~${Math.round(burn.projectedPct)}% · 约 ${burn.daysToCap} 天触顶`, `Est. ~${Math.round(burn.projectedPct)}% · ~${burn.daysToCap}d`)
            }</span>`
          : "";
      const muteRem = fmtMuteRemaining(s.muted_until, appState.serverTimeSec);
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
            <span class="qp-muted-xs qp-mono"> ${fmtAgo(s.last_seen_at, appState.serverTimeSec)}</span>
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
            ${tableBurnHtml}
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
  if (appState.overviewSort !== "manual") return;
  const visibleIds = Array.from(grid.children)
    .map((el) => (el as HTMLElement).dataset.serverId || "")
    .filter(Boolean);

  if (visibleIds.length === appState.serversCache.length) {
    const map = new Map(appState.serversCache.map((s) => [s.id, s]));
    appState.serversCache = visibleIds.map((id) => map.get(id)!).filter(Boolean);
  } else {
    const movedIdx = appState.serversCache.findIndex((s) => s.id === movedId);
    if (movedIdx >= 0) {
      const [moved] = appState.serversCache.splice(movedIdx, 1);
      const targetIdx = appState.serversCache.findIndex((s) => s.id === targetId);
      if (targetIdx >= 0) {
        appState.serversCache.splice(placeAfter ? targetIdx + 1 : targetIdx, 0, moved);
      } else {
        appState.serversCache.push(moved);
      }
    }
  }

  appState.serversCache.forEach((s, idx) => {
    s.sort_order = idx * 10;
  });

  const movedServer = appState.serversCache.find((s) => s.id === movedId);
  const newPos = appState.serversCache.findIndex((s) => s.id === movedId) + 1;
  if (movedServer && newPos > 0) {
    announceReorder(tr(`已将 ${movedServer.name} 移至第 ${newPos} 位`, `Moved ${movedServer.name} to position ${newPos}`));
  }

  try {
    await fetch("/api/v1/servers/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: appState.serversCache.map((s) => s.id) }),
    });
  } catch {
    // Next refresh will reconcile if offline
  }
}

export function wireOverviewEvents(): void {
  const cardsEl = $("cards-grid");
  const tbodyEl = $("servers-tbody");
  const kpiEl = $("kpi-strip");

  // KPI shortcuts: "needs attention" card -> attention filter; notify warning -> channel settings
  kpiEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLElement>("[data-jump-notify]");
    if (btn) {
      e.stopPropagation();
      shellHooks.switchTab("manage", "notify");
      setTimeout(() => ($("cfg-notify-provider") as HTMLSelectElement).focus(), 60);
      return;
    }
    const kpi = target?.closest<HTMLElement>("[data-kpi-filter]");
    if (kpi) {
      document.querySelector<HTMLButtonElement>(`[data-filter="${kpi.dataset.kpiFilter}"]`)?.click();
      const targetRegion = appState.viewMode === "table" ? $("table-region") : $("cards-grid");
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
      const scopeServers = appState.activeTag
        ? appState.serversCache.filter((s) => serverHasTag(s, appState.activeTag))
        : appState.serversCache;
      const ics = buildRenewalsIcs(scopeServers, appState.serverTimeSec);
      const suffix = appState.activeTag ? `-${appState.activeTag.replace(/[^a-z0-9_-]+/gi, "-")}` : "";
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
    renderFinOpsStrip(appState.serversCache);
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
    renderFinOpsStrip(appState.serversCache);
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
    if (card && !appState.isDraggingCard) {
      void openDetailDialog(card.dataset.detailId || "");
    }
  });

  initCardReorderDelegation(cardsEl, {
    isDragging: () => appState.isDraggingCard,
    isEnabled: () => appState.overviewSort === "manual",
    setDragging: (v) => {
      appState.isDraggingCard = v;
    },
    onCommit: commitServerOrderFromDom,
  });

  // Overview 8+1 sort selector & sortable comparison table headers
  initOverviewSortControl();
  $("overview-sort").addEventListener("change", () => {
    const raw = ($("overview-sort") as HTMLSelectElement).value as OverviewSortKey;
    const key: OverviewSortKey = OVERVIEW_SORT_KEYS.has(raw) ? raw : "manual";
    setOverviewSort(key);
    announceReorder(
      tr(
        `已切换排序方式`,
        `Updated sort order`
      )
    );
  });

  document.querySelectorAll<HTMLButtonElement>("button.qp-th-sort").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.sortKey as OverviewSortKey | undefined;
      if (!key || !OVERVIEW_SORT_KEYS.has(key)) return;
      const nextDir =
        appState.overviewSort === key
          ? appState.overviewSortDir === "desc"
            ? "asc"
            : "desc"
          : defaultSortDirForKey(key);
      setOverviewSort(key, nextDir);
      announceReorder(
        tr(
          `已按${btn.textContent?.trim() || key}${nextDir === "asc" ? "升序" : "降序"}排列`,
          `Sorted by ${btn.textContent?.trim() || key}, ${nextDir === "asc" ? "ascending" : "descending"}`
        )
      );
    });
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

  // Overview region filters
  document.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.activeFilter = (btn.dataset.filter || "all") as typeof appState.activeFilter;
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
    appState.activeTag = appState.activeTag === key ? "" : key;
    if (appState.lastOverviewData) renderHeroKpis(appState.lastOverviewData);
    renderServersView();
  });

  // Search by node name, region, ID, or notes (IME-safe)
  const searchInput = $("node-search") as HTMLInputElement;
  const clearSearchBtn = $("btn-clear-search");
  const syncSearch = () => {
    appState.searchQuery = searchInput.value;
    clearSearchBtn.hidden = appState.searchQuery.trim().length === 0;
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
    appState.searchQuery = "";
    clearSearchBtn.hidden = true;
    appState.activeFilter = "all";
    appState.activeTag = "";
    document
      .querySelectorAll("[data-filter]")
      .forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.filter === "all"));
    if (appState.lastOverviewData) renderHeroKpis(appState.lastOverviewData);
    renderServersView();
  });

  // Cards / Table switch
  $("mode-cards").addEventListener("click", () => {
    appState.viewMode = "cards";
    $("mode-cards").classList.add("active");
    $("mode-table").classList.remove("active");
    renderServersView();
  });
  $("mode-table").addEventListener("click", () => {
    appState.viewMode = "table";
    $("mode-table").classList.add("active");
    $("mode-cards").classList.remove("active");
    renderServersView();
  });

  // Quick single-use auto-enroll shortcut
  $("btn-quick-enroll").addEventListener("click", () => {
    shellHooks.switchTab("manage", "nodes");
    setTimeout(() => ($("enroll-preset-name") as HTMLInputElement).focus(), 50);
  });
}
