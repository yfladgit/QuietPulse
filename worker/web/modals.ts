import { renderInteractiveCpuChart, renderInteractiveTrafficChart } from "./charts";
import {
  billingModeLabel,
  buildBillingHistoryCsv,
  buildUpgradeCommand,
  bytesPerTrafficGB,
  compareSemver,
  computeServerRemainingValue,
  computeTrafficBurnForecast,
  copyTextWithFeedback,
  currencySymbol,
  esc,
  extendDateMonths,
  fmtAgo,
  fmtBytesCompact,
  fmtGB,
  fmtMuteRemaining,
  fmtTzOffset,
  fmtUptime,
  fmtVirtLabel,
  hasNicDrift,
  parseTagInput,
  regionEmblemClass,
  trafficUnitLabel,
} from "./format";
import { tr } from "./i18n";
import {
  $,
  CPU_SCALE_STORAGE_KEY,
  appState,
  buildUninstallCommand,
  closeDialogSmooth,
  downloadTextFile,
  getScriptOrigin,
  getWorkerVersion,
  loadCustomFxRates,
  setServerMuteMinutes,
  shellHooks,
} from "./state";
import type {
  BillingCycleHistoryItem,
  ClientServer,
  HistoryPoint,
  ServerAlertOverrides,
} from "./types";

// ---------------- Interactive Historical Charts Dialog ----------------

export function renderDetailHeaderAndSpecs(srv: ClientServer): void {
  const workerVersion = getWorkerVersion();
  const badge = $("detail-region-badge");
  badge.textContent = `${srv.region_code}${srv.region_label ? ` · ${srv.region_label}` : ""}`;
  badge.className = `qp-region-badge ${regionEmblemClass(srv.region_code)}`;

  $("detail-title").textContent = srv.name;
  const pill = $("detail-status-pill");
  pill.className = `qp-status-pill ${srv.status === "offline" ? "qp-status-offline" : srv.status === "pending" ? "qp-status-pending" : "qp-status-online"}`;
  pill.textContent =
    srv.status === "offline"
      ? tr(`离线 · ${fmtAgo(srv.last_seen_at, appState.serverTimeSec)}`, `Offline · ${fmtAgo(srv.last_seen_at, appState.serverTimeSec)}`)
      : srv.status === "pending"
        ? tr("等待接入", "Pending")
        : tr(`在线 · ${fmtAgo(srv.last_seen_at, appState.serverTimeSec)}`, `Online · ${fmtAgo(srv.last_seen_at, appState.serverTimeSec)}`);

  const subParts = [`ID: ${srv.id}`];
  if (srv.tags && srv.tags.length > 0) {
    subParts.push(srv.tags.map((tg) => `#${tg}`).join(" "));
  }
  if (srv.notes) subParts.push(srv.notes);
  $("detail-subtitle").textContent = subParts.join(" · ");

  const muteRem = fmtMuteRemaining(srv.muted_until, appState.serverTimeSec);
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

  const detailBurn = computeTrafficBurnForecast(srv, appState.serverTimeSec);
  const detailBurnSuffix = detailBurn
    ? detailBurn.isAtRisk
      ? ` <span class="qp-seg qp-spec-warn">· ${
          detailBurn.daysToCap === 0
            ? tr(`预计期末 ~${Math.round(detailBurn.projectedPct)}%（已触顶）`, `Est. ~${Math.round(detailBurn.projectedPct)}% (capped)`)
            : tr(
                `预计期末 ~${Math.round(detailBurn.projectedPct)}%（约 ${detailBurn.daysToCap} 天触顶）`,
                `Est. ~${Math.round(detailBurn.projectedPct)}% (~${detailBurn.daysToCap}d to cap)`
              )
        }</span>`
      : ` <span class="qp-seg qp-spec-muted">· ${tr(`预计期末 ~${Math.round(detailBurn.projectedPct)}%`, `Est. ~${Math.round(detailBurn.projectedPct)}%`)}</span>`
    : "";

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
          <span class="qp-seg qp-spec-muted">(↓${fmtGB(srv.cycle_rx_bytes, srv.traffic_unit_base)} / ↑${fmtGB(srv.cycle_tx_bytes, srv.traffic_unit_base)})</span>${detailBurnSuffix}
        </dd>
        <dt>${tr("到期", "Expiry")}</dt>
        <dd>${expiryHtml}</dd>
        <dt>Boot ID</dt>
        <dd class="qp-break-all">${esc(srv.boot_id || "—")}</dd>
      </dl>
    </section>
  `;
}

export async function loadDetailBillingHistory(serverId: string): Promise<void> {
  const box = $("detail-billing-box");
  const meta = $("detail-billing-meta");
  const csvBtn = $("btn-export-billing-csv");
  csvBtn.hidden = true;
  meta.textContent = tr("加载归档周期中…", "Loading billing archive…");
  box.innerHTML = "";

  try {
    const resp = await fetch(`/api/v1/servers/${encodeURIComponent(serverId)}/billing-history?limit=12`);
    if (appState.detailServerId !== serverId) return;
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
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
    if (appState.detailServerId !== serverId) return;
    const cycles = Array.isArray(data.cycles) ? data.cycles : [];
    appState.detailBillingRows = cycles;
    appState.detailBillingLoadedFor = serverId;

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
    if (appState.detailServerId !== serverId) return;
    meta.textContent = tr("网络异常，加载失败", "Network error");
  }
}

export async function openDetailDialog(serverId: string): Promise<void> {
  const srv = appState.serversCache.find((s) => s.id === serverId);
  if (!srv) return;
  const changed = appState.detailServerId !== serverId;
  appState.detailServerId = serverId;
  renderDetailHeaderAndSpecs(srv);

  if (changed) {
    appState.detailBillingRows = [];
    appState.detailBillingLoadedFor = "";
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

export function syncCpuScaleUi(): void {
  const btn = $("cpu-scale-toggle") as HTMLButtonElement;
  btn.setAttribute("aria-pressed", appState.cpuChartScale === "auto" ? "true" : "false");
}

export function initCpuScaleControl(): void {
  try {
    const saved = localStorage.getItem(CPU_SCALE_STORAGE_KEY);
    if (saved === "auto" || saved === "fixed") {
      appState.cpuChartScale = saved;
    }
  } catch {
    // ignore storage errors
  }
  syncCpuScaleUi();
}

export function renderDetailChartsFromCache(): void {
  if (!appState.detailHistoryCache) return;
  const { points, includeDate, unitBase } = appState.detailHistoryCache;
  renderInteractiveCpuChart(
    $("chart-cpu-box"),
    $("chart-load-readout"),
    points,
    includeDate,
    appState.cpuChartScale
  );
  renderInteractiveTrafficChart(
    $("chart-net-box"),
    $("chart-net-readout"),
    points,
    includeDate,
    unitBase
  );
}

export async function loadDetailHistory(nocache = false): Promise<void> {
  const reqSeq = ++appState.historyReqSeq;
  if (appState.historyAbortCtrl) {
    appState.historyAbortCtrl.abort();
  }
  const ctrl = new AbortController();
  appState.historyAbortCtrl = ctrl;
  appState.detailHistoryCache = null;

  $("chart-cpu-box").innerHTML = `<div class="qp-muted-xs">${tr("加载中…", "Loading…")}</div>`;
  $("chart-net-box").innerHTML = `<div class="qp-muted-xs">${tr("加载中…", "Loading…")}</div>`;

  try {
    const qs = nocache ? `range=${appState.detailRange}&nocache=1` : `range=${appState.detailRange}`;
    const resp = await fetch(
      `/api/v1/servers/${encodeURIComponent(appState.detailServerId)}/history?${qs}`,
      { signal: ctrl.signal }
    );
    if (reqSeq !== appState.historyReqSeq) return;

    if (resp.status === 401) {
      shellHooks.showAuthScreen();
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
    if (reqSeq !== appState.historyReqSeq) return;

    const srcEl = $("detail-source-tag");
    const shortGran = (data.granularity || "").split(" ")[0] || data.granularity;
    srcEl.textContent = tr(`${shortGran} · ${data.points.length} 点`, `${shortGran} · ${data.points.length} pts`);
    srcEl.title = `${data.source} · ${data.granularity} · ${data.points.length}`;
    const includeDate = appState.detailRange !== "24h";
    const activeSrv = appState.serversCache.find((s) => s.id === appState.detailServerId);
    const unitBase: 1000 | 1024 = activeSrv?.traffic_unit_base === 1000 ? 1000 : 1024;
    appState.detailHistoryCache = { points: data.points, includeDate, unitBase };
    renderDetailChartsFromCache();
  } catch (err) {
    if (reqSeq !== appState.historyReqSeq) return;
    if (err instanceof DOMException && err.name === "AbortError") return;
    renderChartLoadError(tr("网络异常，加载失败", "Network error"));
  }
}

// ---------------- Script / Install Dialog ----------------

export function renderScriptDialogContent(serverId: string): boolean {
  const target = appState.serversCache.find((s) => s.id === serverId);
  if (!target) return false;

  appState.scriptServerId = target.id;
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

  const plainToken = appState.freshPlainTokens.get(target.id);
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

export function openScriptDialog(serverId: string): void {
  if (!renderScriptDialogContent(serverId)) return;
  const dlg = $("script-dialog") as HTMLDialogElement;
  if (!dlg.open) dlg.showModal();
}

// ---------------- Add / Edit Server Dialog ----------------

export function syncEditorBillingFields(): void {
  const isRolling = ($("ed-cycle-type") as HTMLSelectElement).value === "rolling_days";
  $("ed-reset-day-wrap").hidden = isRolling;
  $("ed-rolling-row").hidden = !isRolling;
  ($("ed-reset-day") as HTMLInputElement).required = !isRolling;
  const autoRenewOn = ($("ed-auto-renew") as HTMLInputElement).checked;
  $("ed-auto-renew-step-wrap").hidden = !autoRenewOn;
}

export function openEditorDialog(serverId = ""): void {
  const dlg = $("editor-dialog") as HTMLDialogElement;
  const errEl = $("editor-error");
  errEl.hidden = true;

  const existing = serverId ? appState.serversCache.find((s) => s.id === serverId) : undefined;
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

export function wireModalEvents(): void {
  const detailDlg = $("detail-dialog");

  // Lazy-load billing cycle archive only when user expands the drawer (0 extra D1 reads otherwise)
  $("detail-billing-details").addEventListener("toggle", () => {
    const detailsEl = $("detail-billing-details") as HTMLDetailsElement;
    if (
      detailsEl.open &&
      appState.detailServerId &&
      appState.detailBillingLoadedFor !== appState.detailServerId
    ) {
      void loadDetailBillingHistory(appState.detailServerId);
    }
  });

  $("btn-export-billing-csv").addEventListener("click", () => {
    if (!appState.detailServerId || appState.detailBillingRows.length === 0) return;
    const srv = appState.serversCache.find((s) => s.id === appState.detailServerId);
    const csv = buildBillingHistoryCsv(srv?.name || appState.detailServerId, appState.detailBillingRows);
    downloadTextFile(
      `quietpulse-billing-${appState.detailServerId}.csv`,
      csv,
      "text/csv;charset=utf-8"
    );
  });

  // Detail dialog: mute controls, retry history & inline Agent upgrade command copy
  detailDlg.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const muteBtn = target.closest<HTMLElement>("[data-detail-mute]");
    if (muteBtn && appState.detailServerId) {
      const mins = Number(muteBtn.dataset.detailMute || "0");
      void setServerMuteMinutes(appState.detailServerId, mins);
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

  // Add server triggers
  ["btn-quick-add", "btn-empty-add", "btn-manage-add"].forEach((id) => {
    $(id).addEventListener("click", () => openEditorDialog(""));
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
        appState.freshPlainTokens.set(res.id, res.token);
        appState.scriptServerId = res.id;
      }

      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      if (res.recalibration_required) {
        window.alert(
          tr(
            "计费周期已保存。历史数据不足，已保留原有累计。请根据云商账单重新校准已用流量。",
            "Billing cycle saved. Existing usage was retained because historical data is incomplete. Recalibrate usage using your provider's records."
          )
        );
      }
      await shellHooks.refreshOverview();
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
      appState.freshPlainTokens.delete(idVal);
      await closeDialogSmooth($("editor-dialog") as HTMLDialogElement);
      await shellHooks.refreshOverview();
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
    const id = appState.scriptServerId;
    if (!id) return;
    await closeDialogSmooth($("script-dialog") as HTMLDialogElement);
    openEditorDialog(id);
  });

  $("btn-rotate-token").addEventListener("click", async () => {
    const btn = $("btn-rotate-token") as HTMLButtonElement;
    if (btn.disabled || !appState.scriptServerId) return;
    if (!window.confirm(tr("轮换后旧 Token 将立即失效，需在对应主机重新执行安装命令。确定继续？", "Rotating invalidates the current token immediately; re-run the install command on the host. Continue?"))) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`/api/v1/servers/${encodeURIComponent(appState.scriptServerId)}/rotate-token`, {
        method: "POST",
      });
      const res = (await resp.json().catch(() => ({ ok: false, id: "" }))) as {
        ok: boolean;
        id: string;
        token?: string;
      };
      if (resp.ok && res.ok && res.token) {
        appState.freshPlainTokens.set(res.id, res.token);
        await shellHooks.refreshOverview();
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

  $("btn-copy-uninstall").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-copy-uninstall"), buildUninstallCommand(getScriptOrigin()));
  });

  // Detail dialog range pills & quick edit shortcut
  $("btn-detail-edit").addEventListener("click", async () => {
    const id = appState.detailServerId;
    if (!id) return;
    await closeDialogSmooth($("detail-dialog") as HTMLDialogElement);
    openEditorDialog(id);
  });

  $("cpu-scale-toggle").addEventListener("click", () => {
    appState.cpuChartScale = appState.cpuChartScale === "auto" ? "fixed" : "auto";
    try {
      localStorage.setItem(CPU_SCALE_STORAGE_KEY, appState.cpuChartScale);
    } catch {
      // ignore storage errors
    }
    syncCpuScaleUi();
    if (appState.detailHistoryCache) {
      renderInteractiveCpuChart(
        $("chart-cpu-box"),
        $("chart-load-readout"),
        appState.detailHistoryCache.points,
        appState.detailHistoryCache.includeDate,
        appState.cpuChartScale
      );
    }
  });

  if (typeof ResizeObserver === "function") {
    let chartResizeRaf = 0;
    let lastChartWidth = 0;
    const cpuBox = $("chart-cpu-box");
    const ro = new ResizeObserver(() => {
      const w = Math.round(cpuBox.clientWidth);
      if (!w || w === lastChartWidth || !appState.detailHistoryCache) return;
      lastChartWidth = w;
      if (chartResizeRaf) cancelAnimationFrame(chartResizeRaf);
      chartResizeRaf = requestAnimationFrame(() => {
        chartResizeRaf = 0;
        const dlg = $("detail-dialog") as HTMLDialogElement;
        if (dlg.open && appState.detailHistoryCache) {
          renderDetailChartsFromCache();
        }
      });
    });
    ro.observe(cpuBox);
  }

  document.querySelectorAll<HTMLButtonElement>(".range-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.detailRange = (btn.dataset.range || "24h") as typeof appState.detailRange;
      document
        .querySelectorAll(".range-pill")
        .forEach((b) => b.classList.toggle("active", b === btn));
      void loadDetailHistory();
    });
  });
}
