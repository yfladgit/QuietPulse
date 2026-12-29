import { loadAndRenderEvents, wireEventsPanel } from "./events";
import { applyStaticDomTranslations, isEn, setLocaleChoice, tr } from "./i18n";
import {
  loadEnrollTokens,
  renderEnrollSection,
  renderManagePanel,
  setManageBatchMsg,
  wireManageNodesEvents,
} from "./manage-nodes";
import {
  loadNotifySettingsForm,
  renderCronHealth,
  renderNotifyBindingWarning,
  setNotifyMsg,
  wireManageNotifyEvents,
} from "./manage-notify";
import {
  loadAndRenderCfUsage,
  loadAndRenderPasskeys,
  loadAndRenderReadOnlyTokens,
  renderCfUsagePanel,
  renderPasskeysList,
  renderReadOnlyTokensList,
  renderSystemCheatsheet,
  renderUpdateCheckPanel,
  setBackupMsg,
  setCfUsageMsg,
  setPasskeyMsg,
  setPasskeyPasswordInvalid,
  setRoPasswordInvalid,
  setRoTokenMsg,
  wireManageSystemEvents,
} from "./manage-system";
import {
  initCpuScaleControl,
  loadDetailHistory,
  renderDetailHeaderAndSpecs,
  renderScriptDialogContent,
  wireModalEvents,
} from "./modals";
import { renderHeroKpis, renderServersView, wireOverviewEvents } from "./overview";
import {
  $,
  appState,
  b64UrlToBytes,
  bindWorkerVersion,
  bytesToB64Url,
  isDemoMode,
  isWebAuthnSupported,
  resetSecretVisibility,
  setupDialogEnhancements,
  shellHooks,
} from "./state";
import type { OverviewResponse } from "./types";

// Keep workerVersion anchored in app.ts for check-version.mjs & bump-version.mjs
let workerVersion = "1.6.1";
bindWorkerVersion(
  () => workerVersion,
  (next) => {
    workerVersion = next;
  }
);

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

  appState.currentThemeMode = mode;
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
    applyThemeChoice(order[(order.indexOf(appState.currentThemeMode) + 1) % order.length]);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === "qp-color-scheme") {
      const v = e.newValue;
      applyThemeChoice(v === "light" || v === "dark" ? v : "system");
    }
  });
}

// ---------------- Navigation & Shell Lifecycle ----------------

function switchManageSubtab(sub: "nodes" | "notify" | "system"): void {
  appState.activeManageSubtab = sub;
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
    if (!appState.notifySettingsLoaded) {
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

function switchTab(
  tab: "overview" | "events" | "manage",
  manageSubtab?: "nodes" | "notify" | "system"
): void {
  const changed = appState.activeTab !== tab;
  appState.activeTab = tab;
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
    switchManageSubtab(manageSubtab ?? appState.activeManageSubtab);
  }
}

function syncLiveControlUi(): void {
  const ctrl = $("live-ctrl");
  const toggleBtn = $("btn-toggle-live");
  const pauseIcon = $("icon-live-pause");
  const playIcon = $("icon-live-play");

  ctrl.classList.toggle("paused", appState.autoRefreshPaused);
  toggleBtn.setAttribute("aria-pressed", String(appState.autoRefreshPaused));
  const lbl = appState.autoRefreshPaused
    ? tr("继续自动刷新", "Resume auto-refresh")
    : tr("暂停自动刷新", "Pause auto-refresh");
  toggleBtn.setAttribute("aria-label", lbl);
  toggleBtn.title = lbl;
  pauseIcon.hidden = appState.autoRefreshPaused;
  playIcon.hidden = !appState.autoRefreshPaused;
  $("refresh-label").textContent = appState.autoRefreshPaused
    ? tr("已暂停", "Paused")
    : `${appState.countdownSec}s`;
}

async function refreshOverview(): Promise<boolean> {
  if (appState.isRefreshingOverview) return false;
  appState.isRefreshingOverview = true;
  try {
    const resp = await fetch("/api/v1/overview");
    if (resp.status === 401) {
      showAuthScreen();
      return false;
    }
    if (!resp.ok) return false;

    const data = (await resp.json()) as OverviewResponse;
    appState.lastOverviewData = data;
    appState.serversCache = data.servers || [];
    appState.serverTimeSec = data.server_time || Math.floor(Date.now() / 1000);
    if (data.worker_version) workerVersion = data.worker_version;
    if (typeof data.custom_report_origin === "string") {
      appState.customReportOrigin = data.custom_report_origin.trim().replace(/\/+$/, "");
    }
    appState.lastOverviewFetchedAtMs = Date.now();
    $("top-dev-warning").hidden = !data.default_dev_password;

    renderHeroKpis(data);
    renderServersView();
    const detailDlg = $("detail-dialog") as HTMLDialogElement;
    if (detailDlg.open && appState.detailServerId) {
      const latestSrv = appState.serversCache.find((s) => s.id === appState.detailServerId);
      if (latestSrv) renderDetailHeaderAndSpecs(latestSrv);
    }
    const scriptDlg = $("script-dialog") as HTMLDialogElement;
    if (scriptDlg.open && appState.scriptServerId) {
      renderScriptDialogContent(appState.scriptServerId);
    }
    if (appState.activeTab === "manage") {
      renderManagePanel();
      void loadEnrollTokens();
    }
    appState.countdownSec = 30;
    syncLiveControlUi();
    return true;
  } catch {
    appState.countdownSec = 30;
    syncLiveControlUi();
    return false;
  } finally {
    appState.isRefreshingOverview = false;
  }
}

function renderAuthDevBanner(): void {
  const banner = $("auth-dev-banner");
  if (appState.lastAuthBannerState === "dev") {
    banner.innerHTML = tr(
      '当前为本地调试模式，默认口令为 <code>quietpulse-dev-admin</code>（正式上线请使用 <code>wrangler secret put ADMIN_PASSWORD</code>）。',
      'Local Dev Mode: default password is <code>quietpulse-dev-admin</code> (run <code>wrangler secret put ADMIN_PASSWORD</code> before production).'
    );
    banner.hidden = false;
  } else if (appState.lastAuthBannerState === "unconfigured") {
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
  if (appState.historyAbortCtrl) {
    appState.historyAbortCtrl.abort();
    appState.historyAbortCtrl = null;
  }
  (["detail-dialog", "editor-dialog", "script-dialog", "fx-dialog"] as const).forEach((dlgId) => {
    const dlg = $(dlgId) as HTMLDialogElement;
    dlg.removeAttribute("data-closing");
    if (dlg.open) dlg.close();
  });

  // Scrub in-memory & DOM plaintext tokens, server telemetry, and unsaved secret drafts
  appState.freshPlainTokens.clear();
  appState.freshEnrollToken = null;
  appState.pendingEnrollTokens = [];
  appState.passkeysCache = [];
  appState.roTokensCache = [];
  appState.freshRoToken = null;
  appState.cfUsageCache = null;
  appState.serversCache = [];
  appState.cachedBindings = null;
  appState.scriptServerId = "";
  appState.detailServerId = "";
  appState.detailBillingRows = [];
  appState.detailBillingLoadedFor = "";
  appState.activeTag = "";
  appState.activeBatchUpgradeTag = "";
  appState.selectedManageNodeIds.clear();
  appState.eventsCache = [];
  appState.eventSearchQuery = "";
  appState.notifyFormDirty = false;
  appState.notifySettingsLoaded = false;
  appState.savedTgApiBase = "";
  appState.savedSmtpHost = "";
  appState.savedSmtpPort = 465;
  appState.customReportOrigin = "";
  appState.lastOverviewFetchedAtMs = 0;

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
  $("manage-select-bar").hidden = true;
  $("manage-batch-bar").hidden = true;
  setManageBatchMsg("", "ok");
  $("events-tbody").innerHTML = "";
  ($("ev-search") as HTMLInputElement).value = "";
  $("btn-clear-ev-search").hidden = true;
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

  appState.lastAuthBannerState = isDefaultDev ? "dev" : !passwordConfigured ? "unconfigured" : "none";
  renderAuthDevBanner();
  setTimeout(() => (isDemoMode() ? $("auth-submit") : ($("auth-password") as HTMLInputElement)).focus(), 50);
}

function showAppShell(): void {
  $("auth-view").hidden = true;
  $("app-shell").hidden = false;
}

function toggleUiLanguage(): void {
  const next = isEn() ? "zh" : "en";
  setLocaleChoice(next);
  applyThemeChoice(appState.currentThemeMode);
  syncLiveControlUi();
  if (!$("auth-view").hidden) {
    renderAuthDevBanner();
  }
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-secret]").forEach((btn) => {
    const showing = btn.getAttribute("aria-pressed") === "true";
    btn.textContent = showing ? tr("隐藏", "Hide") : tr("显示", "Show");
  });
  if (appState.lastOverviewData && !$("app-shell").hidden) {
    renderHeroKpis(appState.lastOverviewData);
    renderServersView();
    if (appState.activeTab === "events") {
      void loadAndRenderEvents();
    } else {
      $("events-tbody").innerHTML = "";
  ($("ev-search") as HTMLInputElement).value = "";
  $("btn-clear-ev-search").hidden = true;
    }
    if (appState.activeTab === "manage") {
      renderManagePanel();
      renderEnrollSection();
      renderNotifyBindingWarning();
      if (appState.activeManageSubtab === "system") {
        renderCronHealth();
        renderPasskeysList();
        renderReadOnlyTokensList();
        renderCfUsagePanel();
        if (appState.lastUpdateCheck) renderUpdateCheckPanel(appState.lastUpdateCheck);
      }
    }
    const detailDlg = $("detail-dialog") as HTMLDialogElement;
    if (detailDlg.open && appState.detailServerId) {
      const srv = appState.serversCache.find((s) => s.id === appState.detailServerId);
      if (srv) renderDetailHeaderAndSpecs(srv);
      void loadDetailHistory();
    }
    const scriptDlg = $("script-dialog") as HTMLDialogElement;
    if (scriptDlg.open && appState.scriptServerId) {
      renderScriptDialogContent(appState.scriptServerId);
    }
  }
}

// Register shell hooks for domain modules
shellHooks.showAuthScreen = showAuthScreen;
shellHooks.showAppShell = showAppShell;
shellHooks.refreshOverview = refreshOverview;
shellHooks.switchTab = switchTab;
shellHooks.switchManageSubtab = switchManageSubtab;
shellHooks.loadAndRenderEvents = loadAndRenderEvents;
shellHooks.renderHeroKpis = renderHeroKpis;
shellHooks.loadNotifySettingsForm = loadNotifySettingsForm;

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

  wireOverviewEvents();
  wireModalEvents();
  wireEventsPanel();
  wireManageNodesEvents();
  wireManageNotifyEvents();
  wireManageSystemEvents();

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

  // Manual refresh, pause/resume live polling, dev banner dismiss & Logout
  try {
    appState.autoRefreshPaused = localStorage.getItem("qp-live-paused") === "1";
  } catch {
    appState.autoRefreshPaused = false;
  }
  syncLiveControlUi();

  $("btn-dismiss-dev-warn")?.addEventListener("click", () => {
    $("top-dev-warning").hidden = true;
  });
  $("btn-refresh").addEventListener("click", () => void refreshOverview());
  $("btn-toggle-live").addEventListener("click", () => {
    appState.autoRefreshPaused = !appState.autoRefreshPaused;
    try {
      localStorage.setItem("qp-live-paused", appState.autoRefreshPaused ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    if (!appState.autoRefreshPaused) {
      appState.countdownSec = 30;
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
      !appState.autoRefreshPaused &&
      !appState.isRefreshingOverview &&
      Date.now() - appState.lastOverviewFetchedAtMs >= 15_000
    ) {
      void refreshOverview();
    }
  });

  // Also refresh on iOS Safari / mobile PWA BFCache restoration where visibilitychange may not fire
  window.addEventListener("pageshow", (e) => {
    if (
      e.persisted &&
      !$("app-shell").hidden &&
      !appState.autoRefreshPaused &&
      !appState.isRefreshingOverview &&
      Date.now() - appState.lastOverviewFetchedAtMs >= 5_000
    ) {
      void refreshOverview();
    }
  });

  // 30-second gentle polling timer (paused when user pauses live mode, drags cards, or request in flight)
  setInterval(() => {
    if (
      $("app-shell").hidden ||
      document.hidden ||
      appState.isDraggingCard ||
      appState.autoRefreshPaused ||
      appState.isRefreshingOverview
    ) {
      return;
    }
    appState.countdownSec -= 1;
    if (appState.countdownSec <= 0) {
      appState.countdownSec = 30;
      void refreshOverview();
    } else {
      $("refresh-label").textContent = `${appState.countdownSec}s`;
    }
  }, 1000);
}

void bootstrap();
