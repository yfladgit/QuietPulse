import {
  buildUpgradeCommand,
  copyTextWithFeedback,
  esc,
  fmtTimeCN,
  parseTagInput,
} from "./format";
import { tr } from "./i18n";
import { renderSystemCheatsheet } from "./manage-system";
import { openEditorDialog, openScriptDialog } from "./modals";
import { $, appState, getScriptOrigin, shellHooks } from "./state";
import type { EnrollTokenItem } from "./types";

export function setManageBatchMsg(
  text: string,
  tone: "ok" | "warn" | "error" | "info" = "ok"
): void {
  const note = $("manage-batch-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

function getVisibleManageServers() {
  const q = appState.manageSearchQuery.trim().toLowerCase();
  if (!q) return appState.serversCache;
  return appState.serversCache.filter((s) => {
    const hay = `${s.name} ${s.id} ${s.region_code} ${s.region_label} ${s.agent_version || ""} ${(s.tags || []).join(" ")} ${s.notes || ""}`.toLowerCase();
    return hay.includes(q);
  });
}

export function syncManageBatchUi(): void {
  const validIds = new Set(appState.serversCache.map((s) => s.id));
  for (const id of Array.from(appState.selectedManageNodeIds)) {
    if (!validIds.has(id)) appState.selectedManageNodeIds.delete(id);
  }

  const visible = getVisibleManageServers();
  const selectBar = $("manage-select-bar");
  const batchBar = $("manage-batch-bar");
  const selectAllEl = $("manage-select-all") as HTMLInputElement;
  const countEl = $("manage-selected-count");

  if (appState.serversCache.length === 0) {
    selectBar.hidden = true;
    batchBar.hidden = true;
    return;
  }

  selectBar.hidden = false;
  const selectedTotal = appState.selectedManageNodeIds.size;
  const visibleSelected = visible.filter((s) => appState.selectedManageNodeIds.has(s.id)).length;

  selectAllEl.disabled = visible.length === 0;
  selectAllEl.checked = visible.length > 0 && visibleSelected === visible.length;
  selectAllEl.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;

  countEl.textContent =
    selectedTotal > 0
      ? tr(`已选 ${selectedTotal} / ${appState.serversCache.length} 台`, `${selectedTotal} / ${appState.serversCache.length} selected`)
      : tr(`共 ${visible.length} 台`, `${visible.length} node(s)`);

  batchBar.hidden = selectedTotal === 0;
}

export function renderManagePanel(): void {
  const listEl = $("manage-nodes-list");
  $("subtab-nodes-count").textContent = String(appState.serversCache.length);
  renderSystemCheatsheet();
  syncManageBatchUi();

  if (appState.serversCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未添加节点，可使用上方「一键接入」或右上角「+ 手动添加」。", "No nodes yet. Use Quick Enroll above or Add Manually.")}</div>`;
    return;
  }

  const visible = getVisibleManageServers();

  if (visible.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr(`未找到匹配「${esc(appState.manageSearchQuery.trim())}」的节点。`, `No nodes match "${esc(appState.manageSearchQuery.trim())}".`)}</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((s) => {
      const hasFresh = appState.freshPlainTokens.has(s.id);
      const isSelected = appState.selectedManageNodeIds.has(s.id);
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
        <div class="qp-manage-row ${hasFresh || isSelected ? "selected" : ""}">
          <div class="qp-manage-row-main">
            <label class="qp-check-hit">
              <input type="checkbox" class="qp-check-input" data-select-node="${esc(s.id)}" ${isSelected ? "checked" : ""} aria-label="${esc(tr(`选择节点 ${s.name}`, `Select node ${s.name}`))}" />
            </label>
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
                <span>${s.report_interval_sec}s / ${Math.round(s.offline_threshold_sec / 60)}m</span>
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

export async function loadEnrollTokens(): Promise<void> {
  if (appState.enrollLoadPromise) return appState.enrollLoadPromise;
  appState.enrollLoadPromise = (async () => {
    try {
      const resp = await fetch("/api/v1/enroll-tokens");
      if (resp.status === 401) {
        shellHooks.showAuthScreen();
        return;
      }
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        ok: boolean;
        server_time?: number;
        tokens: EnrollTokenItem[];
      };
      appState.pendingEnrollTokens = data.tokens || [];
      if (data.server_time) appState.serverTimeSec = data.server_time;

      if (
        appState.freshEnrollToken &&
        !appState.pendingEnrollTokens.some((t) => t.id === appState.freshEnrollToken!.id)
      ) {
        appState.freshEnrollToken = null;
      }
      renderEnrollSection();
    } catch {
      // ignore transient poll error
    } finally {
      appState.enrollLoadPromise = null;
    }
  })();
  return appState.enrollLoadPromise;
}

export function renderEnrollSection(): void {
  const cmdBox = $("enroll-cmd-box");
  if (appState.freshEnrollToken) {
    cmdBox.hidden = false;
    const origin = getScriptOrigin();
    const expStr = fmtTimeCN(appState.freshEnrollToken.expiresAt, true);
    const presetInfo = appState.freshEnrollToken.presetName
      ? tr(` · 预设名: ${appState.freshEnrollToken.presetName}`, ` · Name: ${appState.freshEnrollToken.presetName}`)
      : "";
    const tagInfo =
      appState.freshEnrollToken.presetTags && appState.freshEnrollToken.presetTags.length > 0
        ? ` · ${appState.freshEnrollToken.presetTags.map((tg) => `#${tg}`).join(" ")}`
        : "";
    $("enroll-cmd-meta").textContent = tr(
      `指纹 ${appState.freshEnrollToken.hint}${presetInfo}${tagInfo} · 有效至 ${expStr}`,
      `Key ${appState.freshEnrollToken.hint}${presetInfo}${tagInfo} · Expires ${expStr}`
    );

    $("enroll-cmd-pre").textContent =
      `curl -fsSL ${origin}/install-agent.sh | sudo sh -s -- \\\n` +
      `  --enroll-key "${appState.freshEnrollToken.key}"`;
  } else {
    cmdBox.hidden = true;
  }

  const wrap = $("enroll-pending-wrap");
  const listEl = $("enroll-pending-list");
  if (!appState.pendingEnrollTokens.length) {
    wrap.hidden = true;
    listEl.innerHTML = "";
    return;
  }

  wrap.hidden = false;
  listEl.innerHTML = appState.pendingEnrollTokens
    .map((t) => {
      const remMin = Math.max(1, Math.ceil((t.expires_at - appState.serverTimeSec) / 60));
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

export function wireManageNodesEvents(): void {
  const manageListEl = $("manage-nodes-list");
  const enrollPendingEl = $("enroll-pending-list");

  // Manage Panel fleet list -> checkbox selection, centered Script Modal or Editor Dialog
  manageListEl.addEventListener("change", (e) => {
    const cb = (e.target as HTMLElement | null)?.closest<HTMLInputElement>("[data-select-node]");
    if (!cb) return;
    const id = cb.dataset.selectNode || "";
    if (!id) return;
    if (cb.checked) appState.selectedManageNodeIds.add(id);
    else appState.selectedManageNodeIds.delete(id);
    const row = cb.closest(".qp-manage-row");
    if (row) row.classList.toggle("selected", cb.checked || appState.freshPlainTokens.has(id));
    syncManageBatchUi();
  });

  $("manage-select-all").addEventListener("change", () => {
    const checked = ($("manage-select-all") as HTMLInputElement).checked;
    const visible = getVisibleManageServers();
    for (const s of visible) {
      if (checked) appState.selectedManageNodeIds.add(s.id);
      else appState.selectedManageNodeIds.delete(s.id);
    }
    renderManagePanel();
  });

  $("btn-batch-clear").addEventListener("click", () => {
    appState.selectedManageNodeIds.clear();
    setManageBatchMsg("", "ok");
    renderManagePanel();
  });

  const runBatchAction = async (
    btn: HTMLButtonElement,
    payload: Record<string, unknown>,
    successMsg: (updated: number) => string
  ): Promise<boolean> => {
    const serverIds = Array.from(appState.selectedManageNodeIds);
    if (serverIds.length === 0) {
      setManageBatchMsg(tr("请先勾选至少 1 台节点", "Select at least one node first"), "warn");
      return false;
    }
    if (btn.disabled) return false;
    btn.disabled = true;
    setManageBatchMsg(tr("正在批量提交…", "Applying batch update…"), "info");
    try {
      const resp = await fetch("/api/v1/servers/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, server_ids: serverIds }),
      });
      if (resp.status === 401) {
        shellHooks.showAuthScreen();
        return false;
      }
      const res = (await resp.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        updated?: number;
        error?: string;
      };
      if (!resp.ok || !res.ok) {
        setManageBatchMsg(`⚠ ${res.error || tr("批量操作失败", "Batch action failed")}`, "error");
        return false;
      }
      await shellHooks.refreshOverview();
      setManageBatchMsg(successMsg(res.updated ?? serverIds.length), "ok");
      return true;
    } catch {
      setManageBatchMsg(tr("⚠ 网络异常，批量操作失败", "⚠ Network error"), "error");
      return false;
    } finally {
      btn.disabled = false;
    }
  };

  $("btn-batch-mute").addEventListener("click", async () => {
    const minutes = Number(($("batch-mute-min") as HTMLSelectElement).value || "0");
    await runBatchAction(
      $("btn-batch-mute") as HTMLButtonElement,
      { action: "mute", minutes },
      (n) =>
        minutes > 0
          ? tr(`✓ 已对 ${n} 台节点开启静音`, `✓ Muted ${n} node(s)`)
          : tr(`✓ 已对 ${n} 台节点解除静音`, `✓ Unmuted ${n} node(s)`)
    );
  });

  $("btn-batch-add-tags").addEventListener("click", async () => {
    const input = $("batch-tags-input") as HTMLInputElement;
    const tags = parseTagInput(input.value);
    if (tags.length === 0) {
      setManageBatchMsg(tr("请先输入至少 1 个标签", "Enter at least one tag"), "warn");
      input.focus();
      return;
    }
    const ok = await runBatchAction(
      $("btn-batch-add-tags") as HTMLButtonElement,
      { action: "add_tags", tags },
      (n) => tr(`✓ 已为 ${n} 台节点追加标签`, `✓ Added tag(s) to ${n} node(s)`)
    );
    if (ok) input.value = "";
  });

  $("btn-batch-remove-tags").addEventListener("click", async () => {
    const input = $("batch-tags-input") as HTMLInputElement;
    const tags = parseTagInput(input.value);
    if (tags.length === 0) {
      setManageBatchMsg(tr("请先输入要移除的标签", "Enter tag(s) to remove"), "warn");
      input.focus();
      return;
    }
    const ok = await runBatchAction(
      $("btn-batch-remove-tags") as HTMLButtonElement,
      { action: "remove_tags", tags },
      (n) => tr(`✓ 已从 ${n} 台节点移除标签`, `✓ Removed tag(s) from ${n} node(s)`)
    );
    if (ok) input.value = "";
  });

  $("btn-batch-timing").addEventListener("click", async () => {
    const intRaw = ($("batch-interval-sec") as HTMLInputElement).value.trim();
    const thRaw = ($("batch-threshold-min") as HTMLInputElement).value.trim();
    if (!intRaw && !thRaw) {
      setManageBatchMsg(
        tr("请填写上报间隔（秒）或离线阈值（分钟）", "Enter report interval (s) or offline threshold (min)"),
        "warn"
      );
      return;
    }
    const payload: Record<string, unknown> = { action: "update_timing" };
    if (intRaw) payload.report_interval_sec = Number(intRaw);
    if (thRaw) payload.offline_threshold_sec = Number(thRaw) * 60;
    const ok = await runBatchAction(
      $("btn-batch-timing") as HTMLButtonElement,
      payload,
      (n) =>
        tr(
          `✓ 已更新 ${n} 台节点间隔/阈值元数据（如需改 Agent 实际采集频率，请在主机执行 --upgrade-only --interval）`,
          `✓ Updated timing metadata for ${n} node(s)`
        )
    );
    if (ok) {
      ($("batch-interval-sec") as HTMLInputElement).value = "";
      ($("batch-threshold-min") as HTMLInputElement).value = "";
    }
  });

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
    if (appState.freshEnrollToken?.id === id) appState.freshEnrollToken = null;
    await loadEnrollTokens();
  });

  // Manage Panel inline fleet search (IME-safe)
  const manageSearchInput = $("manage-node-search") as HTMLInputElement;
  const clearManageSearchBtn = $("btn-clear-manage-search");
  const syncManageSearch = () => {
    appState.manageSearchQuery = manageSearchInput.value;
    clearManageSearchBtn.hidden = appState.manageSearchQuery.trim().length === 0;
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

  // Global upgrade copy button in manage subnav
  $("btn-copy-global-upgrade").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-copy-global-upgrade"), buildUpgradeCommand(getScriptOrigin()));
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
        appState.freshEnrollToken = {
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
    if (!appState.freshEnrollToken) return;
    const btn = $("btn-revoke-fresh-enroll") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fetch(`/api/v1/enroll-tokens/${encodeURIComponent(appState.freshEnrollToken.id)}`, {
        method: "DELETE",
      });
      appState.freshEnrollToken = null;
      await loadEnrollTokens();
    } finally {
      btn.disabled = false;
    }
  });
}
