import {
  buildBatchUpgradeCommand,
  buildUpgradeCommand,
  compareSemver,
  copyTextWithFeedback,
  esc,
  fmtAgo,
  fmtTimeCN,
} from "./format";
import { isEn, tr } from "./i18n";
import {
  $,
  PASSKEY_HINT_STORAGE_KEY,
  appState,
  b64UrlToBytes,
  buildUninstallCommand,
  bytesToB64Url,
  collectUniqueTags,
  getScriptOrigin,
  getWorkerVersion,
  isDemoMode,
  isSafeHttpsUrl,
  isValidUnpaddedBase64Url,
  isWebAuthnSupported,
  resetSecretVisibility,
  serverHasTag,
  shellHooks,
} from "./state";
import type {
  CfUsageResponse,
  PasskeyPublicItem,
  ReadOnlyTokenItem,
  UpdateCheckResponse,
} from "./types";

// ---------------- WebAuthn / Passkey Helpers ----------------

export function setPasskeyMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("passkey-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

export function renderPasskeysList(): void {
  const listEl = $("passkeys-list");
  if (!isWebAuthnSupported()) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("当前浏览器或非 HTTPS 环境不支持 WebAuthn Passkey。", "WebAuthn Passkey requires HTTPS or localhost in a modern browser.")}</div>`;
    ($("btn-register-passkey") as HTMLButtonElement).disabled = true;
    return;
  }
  ($("btn-register-passkey") as HTMLButtonElement).disabled = false;

  if (appState.passkeysCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未绑定任何 Passkey。点击上方按钮即可绑定 Touch ID / Face ID / Windows Hello / YubiKey。", "No Passkeys registered yet. Click above to bind Touch ID / Face ID / Windows Hello / YubiKey.")}</div>`;
    return;
  }

  listEl.innerHTML = appState.passkeysCache
    .map((pk) => {
      const algName = pk.alg === -8 ? "Ed25519" : "ES256 (P-256)";
      const usedTxt = pk.last_used_at > 0 ? fmtAgo(pk.last_used_at, appState.serverTimeSec) : "—";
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

export function setPasskeyPasswordInvalid(input: HTMLInputElement, invalid: boolean): void {
  input.setAttribute("aria-invalid", invalid ? "true" : "false");
  if (invalid) {
    input.setAttribute("aria-describedby", "passkey-msg");
  } else {
    input.removeAttribute("aria-describedby");
  }
}

export async function syncAcceptedPasskeys(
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

export async function loadAndRenderPasskeys(): Promise<void> {
  try {
    const resp = await fetch("/api/v1/auth/passkeys");
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as {
      ok: boolean;
      rp_id?: string;
      user_id?: string;
      passkeys: PasskeyPublicItem[];
    };
    appState.passkeysCache = data.passkeys || [];
    try {
      if (appState.passkeysCache.length > 0) localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      else localStorage.removeItem(PASSKEY_HINT_STORAGE_KEY);
    } catch {
      // ignore
    }
    renderPasskeysList();
    void syncAcceptedPasskeys(data.rp_id, data.user_id, appState.passkeysCache);
  } catch {
    // ignore
  }
}

// ---------------- Read-Only API Tokens & iOS Scriptable Widget ----------------

export function setRoTokenMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("ro-token-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

export function setRoPasswordInvalid(input: HTMLInputElement, invalid: boolean): void {
  input.setAttribute("aria-invalid", invalid ? "true" : "false");
  if (invalid) input.setAttribute("aria-describedby", "ro-token-msg");
  else input.removeAttribute("aria-describedby");
}

function buildScriptableWidgetCode(
  origin: string,
  token = "qpro_replace_with_your_readonly_token"
): string {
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

export function renderRoTokenScopePicker(): void {
  const box = $("ro-token-scope-list");
  if (appState.serversCache.length === 0) {
    box.innerHTML = `<span class="qp-muted-xs">${tr("暂无可选节点（签发后默认覆盖全部节点）", "No nodes yet (token defaults to all nodes)")}</span>`;
    return;
  }
  const checked = new Set(
    Array.from(box.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')).map(
      (el) => el.value
    )
  );
  box.innerHTML = appState.serversCache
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

export function renderReadOnlyTokensList(): void {
  renderRoTokenScopePicker();
  const freshBox = $("ro-token-fresh-box");
  if (appState.freshRoToken) {
    freshBox.hidden = false;
    $("ro-token-fresh-pre").textContent = appState.freshRoToken.token;
  } else {
    freshBox.hidden = true;
    $("ro-token-fresh-pre").textContent = "";
  }

  const listEl = $("ro-tokens-list");
  if (appState.roTokensCache.length === 0) {
    listEl.innerHTML = `<div class="qp-muted-xs">${tr("尚未签发任何只读令牌。可用于 iOS Scriptable 小组件或只读状态集成。", "No read-only tokens yet. Issue one for iOS Scriptable widgets or read-only integrations.")}</div>`;
    return;
  }

  const nowSec = appState.serverTimeSec || Math.floor(Date.now() / 1000);
  listEl.innerHTML = appState.roTokensCache
    .map((tk) => {
      const scopeTag = tk.include_notes
        ? `<span class="qp-mini-pill">${tr("含备注", "With notes")}</span>`
        : `<span class="qp-mini-pill">${tr("脱敏只读", "Redacted RO")}</span>`;
      const allowed = Array.isArray(tk.allowed_server_ids) ? tk.allowed_server_ids : [];
      const nodeScopeTag =
        allowed.length > 0
          ? `<span class="qp-mini-pill" title="${esc(allowed.join(", "))}">${tr(`限 ${allowed.length} 台节点`, `${allowed.length} node(s)`)}</span>`
          : `<span class="qp-mini-pill">${tr("全部节点", "All nodes")}</span>`;
      let expiryTag = `<span class="qp-mini-pill">${tr("长期有效", "Never expires")}</span>`;
      if (typeof tk.expires_at === "number" && tk.expires_at > 0) {
        const expStr = fmtTimeCN(tk.expires_at, true);
        if (tk.expires_at <= nowSec) {
          expiryTag = `<span class="qp-mini-pill qp-mini-pill-danger" title="${esc(expStr)}">${tr("已过期", "Expired")}</span>`;
        } else {
          const remSec = tk.expires_at - nowSec;
          const remDays = Math.ceil(remSec / 86400);
          const cls = remDays <= 3 ? "qp-mini-pill qp-mini-pill-warn" : "qp-mini-pill";
          const txt = remSec < 86400 ? tr("< 1 天到期", "< 1d left") : tr(`剩 ${remDays} 天`, `${remDays}d left`);
          expiryTag = `<span class="${cls}" title="${esc(tr(`到期时间: ${expStr}`, `Expires: ${expStr}`))}">${txt}</span>`;
        }
      }
      const createdTxt = tk.created_at > 0 ? fmtTimeCN(tk.created_at, true) : "—";
      return `
        <div class="qp-manage-row">
          <div class="qp-manage-row-info">
            <div class="qp-manage-row-title">
              <strong>${esc(tk.label)}</strong>
              ${scopeTag}
              ${nodeScopeTag}
              ${expiryTag}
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

export async function loadAndRenderReadOnlyTokens(): Promise<void> {
  try {
    const resp = await fetch("/api/v1/auth/ro-tokens");
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as { ok: boolean; tokens: ReadOnlyTokenItem[] };
    appState.roTokensCache = data.tokens || [];
    renderReadOnlyTokensList();
  } catch {
    // ignore
  }
}

// ---------------- Optional Cloudflare Real Usage Panel ----------------

export function setCfUsageMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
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

export function renderCfUsagePanel(data?: CfUsageResponse | null): void {
  if (data !== undefined) appState.cfUsageCache = data;
  const cur = appState.cfUsageCache;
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

  if (appState.lastOverviewData) {
    shellHooks.renderHeroKpis(appState.lastOverviewData);
  }
}

export async function loadAndRenderCfUsage(force = false): Promise<void> {
  try {
    const resp = await fetch(`/api/v1/system/cf-usage${force ? "?force=1" : ""}`);
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
      return;
    }
    if (!resp.ok) return;
    const data = (await resp.json()) as CfUsageResponse;
    renderCfUsagePanel(data);
  } catch {
    // ignore transient error
  }
}

// ---------------- System Cheatsheet, Updates & Backup ----------------

export function renderProjectLinks(): void {
  const ghLink = $("link-proj-github") as HTMLAnchorElement;
  const relLink = $("link-proj-releases") as HTMLAnchorElement;
  const docsLink = $("link-proj-docs") as HTMLAnchorElement;
  const checkBtn = $("btn-check-update") as HTMLButtonElement;

  if (isSafeHttpsUrl(appState.projectMeta.repo_url, "https://github.com/")) {
    ghLink.href = appState.projectMeta.repo_url;
  }
  if (isSafeHttpsUrl(appState.projectMeta.releases_url, "https://github.com/")) {
    relLink.href = appState.projectMeta.releases_url;
  }
  if (isSafeHttpsUrl(appState.projectMeta.docs_url, "https://")) {
    docsLink.href = appState.projectMeta.docs_url;
  }
  checkBtn.hidden = !appState.projectMeta.update_check_enabled;
}

export function renderSystemVersionStatus(): void {
  const workerVersion = getWorkerVersion();
  $("sys-worker-ver").textContent = `v${workerVersion}`;
  renderProjectLinks();
  const fleetEl = $("sys-agent-fleet-ver");
  if (appState.serversCache.length === 0) {
    fleetEl.textContent = tr("尚未接入节点", "No nodes yet");
    return;
  }
  const reported = appState.serversCache.filter((s) => Boolean((s.agent_version || "").trim()));
  if (reported.length === 0) {
    fleetEl.textContent = tr(
      `0/${appState.serversCache.length} 已上报版本`,
      `0/${appState.serversCache.length} reported`
    );
    return;
  }
  const outdated = reported.filter(
    (s) => compareSemver(s.agent_version || "0.0.0", workerVersion) < 0
  );
  if (outdated.length === 0) {
    fleetEl.textContent = tr(
      `✓ ${reported.length}/${appState.serversCache.length} 已对齐 v${workerVersion}`,
      `✓ ${reported.length}/${appState.serversCache.length} on v${workerVersion}`
    );
  } else {
    fleetEl.textContent = tr(
      `⚠ ${outdated.length} 台可升级至 v${workerVersion}（共 ${reported.length} 台已上报）`,
      `⚠ ${outdated.length} upgradable to v${workerVersion} (${reported.length} reported)`
    );
  }
}

export function renderSystemCheatsheet(): void {
  const origin = getScriptOrigin();
  $("sys-upgrade-pre").textContent = buildUpgradeCommand(origin);

  const sel = $("sys-batch-tag-filter") as HTMLSelectElement;
  const tags = collectUniqueTags(appState.serversCache);
  const opts = [
    `<option value="">${tr("示例主机 (host1 host2)", "Sample (host1 host2)")}</option>`,
    ...(appState.serversCache.length > 0
      ? [`<option value="__all__">${tr(`全部节点 (${appState.serversCache.length})`, `All nodes (${appState.serversCache.length})`)}</option>`]
      : []),
    ...tags.map((t) => `<option value="tag:${esc(t.key)}">#${esc(t.tag)} (${t.count})</option>`),
  ];
  sel.innerHTML = opts.join("");
  if (
    appState.activeBatchUpgradeTag &&
    Array.from(sel.options).some((opt) => opt.value === appState.activeBatchUpgradeTag)
  ) {
    sel.value = appState.activeBatchUpgradeTag;
  } else {
    appState.activeBatchUpgradeTag = "";
    sel.value = "";
  }

  let targetHosts: string[] | undefined;
  if (appState.activeBatchUpgradeTag === "__all__") {
    targetHosts = appState.serversCache.map((s) => s.id);
  } else if (appState.activeBatchUpgradeTag.startsWith("tag:")) {
    const tagKey = appState.activeBatchUpgradeTag.slice(4);
    targetHosts = appState.serversCache.filter((s) => serverHasTag(s, tagKey)).map((s) => s.id);
  }
  $("sys-batch-upgrade-pre").textContent = buildBatchUpgradeCommand(origin, targetHosts);
  $("sys-uninstall-pre").textContent = buildUninstallCommand(origin);
  renderSystemVersionStatus();
}

export function renderUpdateCheckPanel(res: UpdateCheckResponse | null, loading = false): void {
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

export function setBackupMsg(text: string, tone: "ok" | "warn" | "error" | "info" = "ok"): void {
  const note = $("backup-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

export function wireManageSystemEvents(): void {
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
        shellHooks.showAuthScreen();
        return;
      }
      if (resp.ok && data.ok) {
        pkPwdInput.value = "";
        setPasskeyPasswordInvalid(pkPwdInput, false);
        setPasskeyMsg(tr("✓ 已移除 Passkey", "✓ Passkey removed"), "ok");
        appState.passkeysCache = data.passkeys || [];
        try {
          if (appState.passkeysCache.length > 0) localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
          else localStorage.removeItem(PASSKEY_HINT_STORAGE_KEY);
        } catch {
          // ignore
        }
        renderPasskeysList();
        void syncAcceptedPasskeys(data.rp_id, data.user_id, appState.passkeysCache);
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
        shellHooks.showAuthScreen();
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
        shellHooks.showAuthScreen();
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
      appState.passkeysCache = verifyData.passkeys || [];
      try {
        localStorage.setItem(PASSKEY_HINT_STORAGE_KEY, "1");
      } catch {
        // ignore
      }
      renderPasskeysList();
      void syncAcceptedPasskeys(verifyData.rp_id, verifyData.user_id, appState.passkeysCache);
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
        shellHooks.showAuthScreen();
        return;
      }
      if (resp.ok && data.ok) {
        roPwdInput.value = "";
        setRoPasswordInvalid(roPwdInput, false);
        appState.roTokensCache = data.tokens || [];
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
      const ttlDays = Number(($("ro-token-ttl") as HTMLSelectElement).value || "0");
      const includeNotes = ($("ro-token-include-notes") as HTMLInputElement).checked;
      const allowedServerIds = Array.from(
        $("ro-token-scope-list").querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')
      ).map((el) => el.value);
      const resp = await fetch("/api/v1/auth/ro-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label,
          ttl_days: ttlDays,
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
        shellHooks.showAuthScreen();
        return;
      }
      if (resp.ok && data.ok && data.token) {
        roPwdInput.value = "";
        setRoPasswordInvalid(roPwdInput, false);
        ($("ro-token-label-input") as HTMLInputElement).value = "";
        ($("ro-token-ttl") as HTMLSelectElement).value = "0";
        ($("ro-token-include-notes") as HTMLInputElement).checked = false;
        $("ro-token-scope-list")
          .querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
          .forEach((cb) => {
            cb.checked = false;
          });
        ($("ro-token-scope-details") as HTMLDetailsElement).open = false;
        appState.freshRoToken = { token: data.token, label: data.item?.label || label || "Read-Only" };
        appState.roTokensCache = data.tokens || [];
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
    if (!appState.freshRoToken?.token) return;
    void copyTextWithFeedback($("btn-copy-ro-token"), appState.freshRoToken.token);
  });

  $("btn-copy-scriptable").addEventListener("click", () => {
    if (!appState.freshRoToken?.token) return;
    const code = buildScriptableWidgetCode(window.location.origin, appState.freshRoToken.token);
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
      if (!appState.cfUsageCache?.error) {
        setCfUsageMsg(tr("✓ 已保存配置", "✓ Saved"), "ok");
      }
    } catch {
      setCfUsageMsg(tr("网络异常，保存失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // D1 quota guard banner copy delegation
  $("sys-d1-guard-banner").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-copy-d1-tune]");
    if (!btn) return;
    const cmd = btn.dataset.copyD1Tune || "";
    if (cmd) void copyTextWithFeedback(btn, cmd);
  });

  // System cheatsheet copy buttons & batch upgrade tag filter
  $("btn-sys-copy-upgrade").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-sys-copy-upgrade"), buildUpgradeCommand(getScriptOrigin()));
  });
  $("btn-sys-copy-batch-upgrade").addEventListener("click", () => {
    const cmd = $("sys-batch-upgrade-pre").textContent || buildBatchUpgradeCommand(getScriptOrigin());
    void copyTextWithFeedback($("btn-sys-copy-batch-upgrade"), cmd);
  });
  $("btn-sys-copy-uninstall").addEventListener("click", () => {
    void copyTextWithFeedback($("btn-sys-copy-uninstall"), buildUninstallCommand(getScriptOrigin()));
  });
  $("sys-batch-tag-filter").addEventListener("change", () => {
    appState.activeBatchUpgradeTag = ($("sys-batch-tag-filter") as HTMLSelectElement).value;
    renderSystemCheatsheet();
  });

  // On-demand anonymous upstream stable release check
  $("btn-check-update").addEventListener("click", async () => {
    const btn = $("btn-check-update") as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    renderUpdateCheckPanel(null, true);
    try {
      const resp = await fetch("/api/v1/system/update-check?force=1");
      if (resp.status === 401) {
        shellHooks.showAuthScreen();
        return;
      }
      const data = (await resp.json().catch(() => ({
        ok: false,
        enabled: true,
        error: `HTTP ${resp.status}`,
      }))) as UpdateCheckResponse;
      appState.lastUpdateCheck = data;
      renderUpdateCheckPanel(data, false);
    } catch {
      appState.lastUpdateCheck = {
        ok: false,
        enabled: true,
        repo: appState.projectMeta.repo,
        repo_url: appState.projectMeta.repo_url,
        releases_url: appState.projectMeta.releases_url,
        docs_url: appState.projectMeta.docs_url,
        current_version: getWorkerVersion(),
        latest_version: "",
        latest_tag: "",
        update_available: false,
        published_at: "",
        release_url: appState.projectMeta.releases_url,
        release_name: "",
        summary_lines: [],
        checked_at: Math.floor(Date.now() / 1000),
        cached: false,
        error: tr("请求失败，请检查网络连接", "Request failed, please check your connection"),
      };
      renderUpdateCheckPanel(appState.lastUpdateCheck, false);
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
        shellHooks.showAuthScreen();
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
        shellHooks.showAuthScreen();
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
      await shellHooks.refreshOverview();
      await shellHooks.loadNotifySettingsForm(true);
      if (res.recalibration_ids?.length) {
        const ids = res.recalibration_ids.join(", ");
        window.alert(
          tr(
            `以下节点的计费周期已变更，已保留原有累计。请按云商账单重新校准已用流量。\n${ids}`,
            `Billing cycles changed for these nodes. Existing usage was retained. Recalibrate usage using your provider's records.\n${ids}`
          )
        );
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
      await shellHooks.refreshOverview();
      await shellHooks.loadNotifySettingsForm();
      btn.textContent = tr("✓ 已完成", "✓ Done");
    } catch {
      btn.textContent = tr("执行失败", "Failed");
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = tr("立即巡检", "Run Check Now")), 1800);
    }
  });
}
