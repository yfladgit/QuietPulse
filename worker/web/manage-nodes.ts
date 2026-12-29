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

export function renderManagePanel(): void {
  const listEl = $("manage-nodes-list");
  $("subtab-nodes-count").textContent = String(appState.serversCache.length);
  renderSystemCheatsheet();

  if (appState.serversCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未添加节点，可使用上方「一键接入」或右上角「+ 手动添加」。", "No nodes yet. Use Quick Enroll above or Add Manually.")}</div>`;
    return;
  }

  const q = appState.manageSearchQuery.trim().toLowerCase();
  const visible = q
    ? appState.serversCache.filter((s) => {
        const hay = `${s.name} ${s.id} ${s.region_code} ${s.region_label} ${s.agent_version || ""} ${(s.tags || []).join(" ")} ${s.notes || ""}`.toLowerCase();
        return hay.includes(q);
      })
    : appState.serversCache;

  if (visible.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr(`未找到匹配「${esc(appState.manageSearchQuery.trim())}」的节点。`, `No nodes match "${esc(appState.manageSearchQuery.trim())}".`)}</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((s) => {
      const hasFresh = appState.freshPlainTokens.has(s.id);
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
