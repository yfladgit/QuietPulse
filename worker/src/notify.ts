import { decryptVaultSecret } from "./auth";
import type { Env, EventSeverity } from "./types";

export interface AlertMessage {
  serverId: string;
  serverName: string;
  severity: EventSeverity;
  subject: string;
  summary: string;
  details: string[];
  occurredAtSec: number;
}

export interface ChannelDeliveryResult {
  channel: string;
  sent: boolean;
  error?: string;
}

export interface NotifyResult {
  sent: boolean;
  channel: string;
  error?: string;
  channels?: ChannelDeliveryResult[];
}

export const VALID_NOTIFY_PROVIDERS = ["cf_email", "resend", "brevo", "console", "none"] as const;
export type NotifyProvider = (typeof VALID_NOTIFY_PROVIDERS)[number];

export interface RuntimeNotifySettings {
  provider: string; // cf_email | resend | brevo | console | none
  emailFrom: string;
  emailTo: string;
  enabled: boolean;
  wecomEnabled: boolean;
  telegramEnabled: boolean;
  tgChatId: string;
  tgApiBase: string;
  resourceAlertsEnabled: boolean;
  cpuAlertPct: number;
  cpuAlertMinutes: number;
  diskAlertPct: number;
  swapAlertPct: number;
  customReportOrigin: string;
}

/**
 * Internal persistence model stored in kv_meta('notify_settings').
 * Encrypted fields MUST NEVER be serialized into public API responses.
 */
export interface StoredNotifySettings extends RuntimeNotifySettings {
  wecomWebhookEnc?: string;
  wecomWebhookHint?: string;
  tgBotTokenEnc?: string;
  tgBotTokenHint?: string;
}

export type NotifyCredentialSource = "panel" | "env" | "none";

export interface ResolvedNotifyCredentials {
  wecomWebhookUrl: string;
  wecomSource: NotifyCredentialSource;
  wecomHint: string;
  wecomHasEnv: boolean;
  wecomDecryptError: boolean;
  tgBotToken: string;
  tgTokenSource: NotifyCredentialSource;
  tgTokenHint: string;
  tgTokenHasEnv: boolean;
  tgTokenDecryptError: boolean;
  tgChatId: string;
  tgChatIdSource: NotifyCredentialSource;
  tgChatIdHasEnv: boolean;
  tgApiBase: string;
  tgApiBaseSource: "panel" | "env" | "default";
}

export interface NotifyBindingsSnapshot {
  has_cf_send_email: boolean;
  has_resend_key: boolean;
  has_brevo_key: boolean;
  has_wecom: boolean;
  wecom_source: NotifyCredentialSource;
  wecom_hint: string;
  wecom_has_env: boolean;
  wecom_decrypt_error: boolean;
  has_telegram: boolean;
  has_tg_token: boolean;
  has_tg_chat_id: boolean;
  tg_token_source: NotifyCredentialSource;
  tg_token_hint: string;
  tg_token_has_env: boolean;
  tg_token_decrypt_error: boolean;
  tg_chat_id_source: NotifyCredentialSource;
  tg_chat_id_has_env: boolean;
  tg_api_base_source: "panel" | "env" | "default";
}

export interface LoadedNotifyState {
  stored: StoredNotifySettings;
  publicSettings: RuntimeNotifySettings;
  credentials: ResolvedNotifyCredentials;
  bindings: NotifyBindingsSnapshot;
}

export interface NotifyConfigStatus {
  ready: boolean;
  issue: string;
}

export function sanitizeEmailHeader(input: string): string {
  return (input || "").replace(/[\r\n<>]+/g, "").trim();
}

export function isValidNotifyProvider(provider: string): provider is NotifyProvider {
  return (VALID_NOTIFY_PROVIDERS as readonly string[]).includes(provider);
}

export function validateWeComWebhookUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "企业微信 Webhook URL 不能为空" };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: "企业微信 Webhook URL 长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "企业微信 Webhook URL 格式不合法" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, error: "企业微信 Webhook URL 必须使用 https://" };
  }
  if (u.username || u.password) {
    return { ok: false, error: "企业微信 Webhook URL 不允许包含认证凭据" };
  }
  if (
    u.hostname.toLowerCase() !== "qyapi.weixin.qq.com" ||
    (u.port !== "" && u.port !== "443") ||
    u.pathname !== "/cgi-bin/webhook/send"
  ) {
    return {
      ok: false,
      error: "仅允许官方企业微信机器人地址：https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
    };
  }
  const key = (u.searchParams.get("key") || "").trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    return { ok: false, error: "企业微信 Webhook 缺少有效的 key 参数" };
  }
  return {
    ok: true,
    value: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${encodeURIComponent(key)}`,
    hint: `...${key.slice(-4)}`,
  };
}

export function validateTelegramBotToken(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Telegram Bot Token 不能为空" };
  }
  if (trimmed.length > 128 || !/^\d{5,20}:[A-Za-z0-9_-]{20,80}$/.test(trimmed)) {
    return {
      ok: false,
      error: "Telegram Bot Token 格式无效（标准格式如 123456789:AAH...）",
    };
  }
  return {
    ok: true,
    value: trimmed,
    hint: `...${trimmed.slice(-4)}`,
  };
}

export function validateTelegramChatId(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > 64) {
    return { ok: false, error: "Telegram Chat ID 长度超出限制" };
  }
  if (!/^-?\d{5,20}$/.test(trimmed) && !/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(trimmed)) {
    return {
      ok: false,
      error: "Telegram Chat ID 格式无效（需为数字 ID、群组负数 ID 如 -100... 或 @频道用户名）",
    };
  }
  return { ok: true, value: trimmed };
}

export const OFFICIAL_TELEGRAM_API_BASE = "https://api.telegram.org";

export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text || "";
  const uniq = Array.from(
    new Set(
      secrets
        .map((s) => (s || "").trim())
        .filter((s) => s.length >= 4)
    )
  ).sort((a, b) => b.length - a.length);
  for (const secret of uniq) {
    out = out.replaceAll(secret, "<redacted>");
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        out = out.replaceAll(encoded, "<redacted>");
      }
    } catch {
      // ignore
    }
  }
  // Defensively scrub any echoed Telegram bot token path segment (even if partially formatted by a proxy)
  out = out.replace(/\/bot\d{5,20}:[A-Za-z0-9_-]{8,120}(?=\/|\s|$|["'&?])/g, "/bot<redacted>");
  return out;
}

function isAllowedPublicProxyHost(hostname: string): boolean {
  const h = (hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!h || !h.includes(".") || h.includes("..") || h.startsWith(".")) return false;
  if (h.includes(":") || h.startsWith("[") || h.endsWith("]")) return false; // Disallow raw IPv6 literals
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false; // Disallow raw IPv4 literals (anti-SSRF)
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".localdomain") ||
    h.endsWith(".internal") ||
    h.endsWith(".lan") ||
    h.endsWith(".arpa") ||
    h === "metadata.google.internal"
  ) {
    return false;
  }
  return /^[a-z0-9.-]+$/.test(h);
}

export function validateTelegramApiBase(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > 256) {
    return { ok: false, error: "Telegram API 基址长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "Telegram API 基址不是合法的 URL" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, error: "Telegram API 基址必须使用 https://" };
  }
  if (u.username || u.password || u.search || u.hash) {
    return { ok: false, error: "Telegram API 基址不能包含认证信息、查询参数或片段" };
  }
  if (!isAllowedPublicProxyHost(u.hostname)) {
    return {
      ok: false,
      error: "Telegram API 基址仅允许公网 HTTPS 域名（禁止 IP 字面量与内网域名）",
    };
  }
  const normalized = `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  return { ok: true, value: normalized };
}

export function hasWeComBinding(env: Env): boolean {
  return Boolean((env.WECOM_WEBHOOK_URL || "").trim());
}

export function hasTelegramBinding(env: Env): boolean {
  return Boolean((env.TG_BOT_TOKEN || "").trim() && (env.TG_CHAT_ID || "").trim());
}

export function validateCustomReportOrigin(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, value: "" };
  if (trimmed.length > 200 || /[\s"'`$\\]/.test(trimmed)) {
    return { ok: false, error: "自定义 Agent 上报域名包含非法字符或长度超限" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "自定义 Agent 上报域名不是合法的 URL（如 https://ingest.example.com）" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, error: "自定义 Agent 上报域名必须使用 https://" };
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    return { ok: false, error: "自定义 Agent 上报域名只能填写纯 Origin（如 https://ingest.example.com），不要带路径或参数" };
  }
  if (!isAllowedPublicProxyHost(u.hostname)) {
    return { ok: false, error: "自定义 Agent 上报域名仅允许公网 HTTPS 域名" };
  }
  return { ok: true, value: u.origin };
}

function clampThreshold(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function defaultNotifySettings(env: Env): RuntimeNotifySettings {
  return {
    provider: (env.ALERT_EMAIL_PROVIDER || "console").trim(),
    emailFrom: (env.ALERT_EMAIL_FROM || "pulse@example.com").trim(),
    emailTo: (env.ALERT_EMAIL_TO || "").trim(),
    enabled: true,
    wecomEnabled: hasWeComBinding(env),
    telegramEnabled: hasTelegramBinding(env),
    tgChatId: "",
    tgApiBase: "",
    resourceAlertsEnabled: false,
    cpuAlertPct: 90,
    cpuAlertMinutes: 5,
    diskAlertPct: 90,
    swapAlertPct: 85,
    customReportOrigin: "",
  };
}

export function extractPublicNotifySettings(s: StoredNotifySettings): RuntimeNotifySettings {
  return {
    provider: s.provider,
    emailFrom: s.emailFrom,
    emailTo: s.emailTo,
    enabled: s.enabled,
    wecomEnabled: s.wecomEnabled,
    telegramEnabled: s.telegramEnabled,
    tgChatId: s.tgChatId || "",
    tgApiBase: s.tgApiBase || "",
    resourceAlertsEnabled: Boolean(s.resourceAlertsEnabled),
    cpuAlertPct: clampThreshold(s.cpuAlertPct, 90, 50, 100),
    cpuAlertMinutes: clampThreshold(s.cpuAlertMinutes, 5, 2, 30),
    diskAlertPct: clampThreshold(s.diskAlertPct, 90, 60, 99),
    swapAlertPct: clampThreshold(s.swapAlertPct, 85, 50, 99),
    customReportOrigin: s.customReportOrigin || "",
  };
}

export function mergeStoredNotifySettings(
  env: Env,
  rawJson?: string | null
): StoredNotifySettings {
  const defaults = defaultNotifySettings(env);
  if (!rawJson) return { ...defaults };
  try {
    const parsed = JSON.parse(rawJson) as Partial<StoredNotifySettings>;
    const out: StoredNotifySettings = {
      provider: (parsed.provider || defaults.provider).trim(),
      emailFrom: (parsed.emailFrom || defaults.emailFrom).trim(),
      emailTo: (parsed.emailTo ?? defaults.emailTo).trim(),
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      wecomEnabled:
        typeof parsed.wecomEnabled === "boolean" ? parsed.wecomEnabled : defaults.wecomEnabled,
      telegramEnabled:
        typeof parsed.telegramEnabled === "boolean"
          ? parsed.telegramEnabled
          : defaults.telegramEnabled,
      tgChatId: typeof parsed.tgChatId === "string" ? parsed.tgChatId.trim() : "",
      tgApiBase: typeof parsed.tgApiBase === "string" ? parsed.tgApiBase.trim() : "",
      resourceAlertsEnabled:
        typeof parsed.resourceAlertsEnabled === "boolean"
          ? parsed.resourceAlertsEnabled
          : defaults.resourceAlertsEnabled,
      cpuAlertPct: clampThreshold(parsed.cpuAlertPct, defaults.cpuAlertPct, 50, 100),
      cpuAlertMinutes: clampThreshold(parsed.cpuAlertMinutes, defaults.cpuAlertMinutes, 2, 30),
      diskAlertPct: clampThreshold(parsed.diskAlertPct, defaults.diskAlertPct, 60, 99),
      swapAlertPct: clampThreshold(parsed.swapAlertPct, defaults.swapAlertPct, 50, 99),
      customReportOrigin:
        typeof parsed.customReportOrigin === "string" ? parsed.customReportOrigin.trim() : "",
    };
    if (typeof parsed.wecomWebhookEnc === "string" && parsed.wecomWebhookEnc.trim()) {
      out.wecomWebhookEnc = parsed.wecomWebhookEnc.trim();
      out.wecomWebhookHint =
        typeof parsed.wecomWebhookHint === "string" ? parsed.wecomWebhookHint.trim() : "";
    }
    if (typeof parsed.tgBotTokenEnc === "string" && parsed.tgBotTokenEnc.trim()) {
      out.tgBotTokenEnc = parsed.tgBotTokenEnc.trim();
      out.tgBotTokenHint =
        typeof parsed.tgBotTokenHint === "string" ? parsed.tgBotTokenHint.trim() : "";
    }
    return out;
  } catch {
    return { ...defaults };
  }
}

export function mergeNotifySettings(
  env: Env,
  rawJson?: string | null
): RuntimeNotifySettings {
  return extractPublicNotifySettings(mergeStoredNotifySettings(env, rawJson));
}

export function buildNotifyBindingsSnapshot(
  env: Env,
  creds: ResolvedNotifyCredentials
): NotifyBindingsSnapshot {
  const hasWecom = Boolean(creds.wecomWebhookUrl);
  const hasTgToken = Boolean(creds.tgBotToken);
  const hasTgChatId = Boolean(creds.tgChatId);
  return {
    has_cf_send_email: Boolean(env.SEND_EMAIL),
    has_resend_key: Boolean((env.RESEND_API_KEY || "").trim()),
    has_brevo_key: Boolean((env.BREVO_API_KEY || "").trim()),
    has_wecom: hasWecom,
    wecom_source: creds.wecomSource,
    wecom_hint: creds.wecomHint,
    wecom_has_env: creds.wecomHasEnv,
    wecom_decrypt_error: creds.wecomDecryptError,
    has_telegram: hasTgToken && hasTgChatId,
    has_tg_token: hasTgToken,
    has_tg_chat_id: hasTgChatId,
    tg_token_source: creds.tgTokenSource,
    tg_token_hint: creds.tgTokenHint,
    tg_token_has_env: creds.tgTokenHasEnv,
    tg_token_decrypt_error: creds.tgTokenDecryptError,
    tg_chat_id_source: creds.tgChatIdSource,
    tg_chat_id_has_env: creds.tgChatIdHasEnv,
    tg_api_base_source: creds.tgApiBaseSource,
  };
}

export async function resolveNotifyStateFromRaw(
  env: Env,
  rawJson?: string | null,
  allowDevFallback = true
): Promise<LoadedNotifyState> {
  const stored = mergeStoredNotifySettings(env, rawJson);
  const publicSettings = extractPublicNotifySettings(stored);

  const envWecom = (env.WECOM_WEBHOOK_URL || "").trim();
  const envTgToken = (env.TG_BOT_TOKEN || "").trim();
  const envTgChatId = (env.TG_CHAT_ID || "").trim();
  const envTgApiBase = (env.TG_API_BASE || "").trim().replace(/\/+$/, "");

  let wecomWebhookUrl = "";
  let wecomSource: NotifyCredentialSource = "none";
  let wecomHint = "";
  let wecomDecryptError = false;

  if (stored.wecomWebhookEnc) {
    const dec = await decryptVaultSecret(env, stored.wecomWebhookEnc, allowDevFallback);
    if (dec.ok && dec.value.trim()) {
      wecomWebhookUrl = dec.value.trim();
      wecomSource = "panel";
      wecomHint = stored.wecomWebhookHint || "";
    } else {
      wecomDecryptError = true;
      if (envWecom) {
        wecomWebhookUrl = envWecom;
        wecomSource = "env";
      }
    }
  } else if (envWecom) {
    wecomWebhookUrl = envWecom;
    wecomSource = "env";
  }

  let tgBotToken = "";
  let tgTokenSource: NotifyCredentialSource = "none";
  let tgTokenHint = "";
  let tgTokenDecryptError = false;

  if (stored.tgBotTokenEnc) {
    const dec = await decryptVaultSecret(env, stored.tgBotTokenEnc, allowDevFallback);
    if (dec.ok && dec.value.trim()) {
      tgBotToken = dec.value.trim();
      tgTokenSource = "panel";
      tgTokenHint = stored.tgBotTokenHint || "";
    } else {
      tgTokenDecryptError = true;
      if (envTgToken) {
        tgBotToken = envTgToken;
        tgTokenSource = "env";
      }
    }
  } else if (envTgToken) {
    tgBotToken = envTgToken;
    tgTokenSource = "env";
  }

  let tgChatId = "";
  let tgChatIdSource: NotifyCredentialSource = "none";
  if (stored.tgChatId) {
    tgChatId = stored.tgChatId;
    tgChatIdSource = "panel";
  } else if (envTgChatId) {
    tgChatId = envTgChatId;
    tgChatIdSource = "env";
  }

  let tgApiBase = OFFICIAL_TELEGRAM_API_BASE;
  let tgApiBaseSource: "panel" | "env" | "default" = "default";
  // Isolate Worker Secret TG_BOT_TOKEN from panel-configured proxy overrides:
  // panel `tgApiBase` only applies when the active Bot Token also comes from the panel vault.
  if (tgTokenSource === "panel" && stored.tgApiBase) {
    tgApiBase = stored.tgApiBase.replace(/\/+$/, "");
    tgApiBaseSource = "panel";
  } else if (envTgApiBase) {
    tgApiBase = envTgApiBase;
    tgApiBaseSource = "env";
  }

  const credentials: ResolvedNotifyCredentials = {
    wecomWebhookUrl,
    wecomSource,
    wecomHint,
    wecomHasEnv: Boolean(envWecom),
    wecomDecryptError,
    tgBotToken,
    tgTokenSource,
    tgTokenHint,
    tgTokenHasEnv: Boolean(envTgToken),
    tgTokenDecryptError,
    tgChatId,
    tgChatIdSource,
    tgChatIdHasEnv: Boolean(envTgChatId),
    tgApiBase,
    tgApiBaseSource,
  };

  return {
    stored,
    publicSettings,
    credentials,
    bindings: buildNotifyBindingsSnapshot(env, credentials),
  };
}

export async function loadResolvedNotifyState(
  env: Env,
  allowDevFallback = true
): Promise<LoadedNotifyState> {
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM kv_meta WHERE key = 'notify_settings'"
    ).first<{ value: string }>();
    return resolveNotifyStateFromRaw(env, row?.value, allowDevFallback);
  } catch {
    return resolveNotifyStateFromRaw(env, null, allowDevFallback);
  }
}

export function evaluateNotifyConfigStatus(
  cfg: RuntimeNotifySettings,
  env: Env,
  creds?: ResolvedNotifyCredentials
): NotifyConfigStatus {
  if (!cfg.enabled) {
    return { ready: true, issue: "" };
  }

  const provider = (cfg.provider || "").trim();
  if (!isValidNotifyProvider(provider)) {
    return { ready: false, issue: `未知通知驱动 (${provider || "空"})` };
  }

  const emailActive = provider !== "none";
  if (!emailActive && !cfg.wecomEnabled && !cfg.telegramEnabled) {
    return { ready: false, issue: "未启用任何告警通道" };
  }

  const issues: string[] = [];
  if (provider === "cf_email") {
    if (!env.SEND_EMAIL) issues.push("未绑定 SEND_EMAIL");
    if (!sanitizeEmailHeader(cfg.emailTo)) issues.push("未配置收件邮箱");
    if (!sanitizeEmailHeader(cfg.emailFrom)) issues.push("未配置发件地址");
  } else if (provider === "resend") {
    if (!(env.RESEND_API_KEY || "").trim()) issues.push("未配置 RESEND_API_KEY");
    if (!sanitizeEmailHeader(cfg.emailTo)) issues.push("未配置收件邮箱");
    if (!sanitizeEmailHeader(cfg.emailFrom)) issues.push("未配置发件地址");
  } else if (provider === "brevo") {
    if (!(env.BREVO_API_KEY || "").trim()) issues.push("未配置 BREVO_API_KEY");
    if (!sanitizeEmailHeader(cfg.emailTo)) issues.push("未配置收件邮箱");
    if (!sanitizeEmailHeader(cfg.emailFrom)) issues.push("未配置发件地址");
  }

  const hasWecom = creds ? Boolean(creds.wecomWebhookUrl) : hasWeComBinding(env);
  if (cfg.wecomEnabled && !hasWecom) {
    if (creds?.wecomDecryptError) {
      issues.push("企业微信面板密文已失效，请重新保存");
    } else {
      issues.push("未配置企业微信 Webhook");
    }
  }
  if (cfg.telegramEnabled) {
    const hasTok = creds ? Boolean(creds.tgBotToken) : Boolean((env.TG_BOT_TOKEN || "").trim());
    const hasChat = creds ? Boolean(creds.tgChatId) : Boolean((env.TG_CHAT_ID || "").trim());
    if (!hasTok && !hasChat) {
      issues.push(
        creds?.tgTokenDecryptError
          ? "Telegram 面板密文已失效且缺少 Chat ID"
          : "未配置 Telegram Bot Token / Chat ID"
      );
    } else if (!hasTok) {
      issues.push(
        creds?.tgTokenDecryptError
          ? "Telegram 面板密文已失效，请重新保存"
          : "未配置 Telegram Bot Token"
      );
    } else if (!hasChat) {
      issues.push("未配置 Telegram Chat ID");
    }
  }

  if (issues.length > 0) {
    return { ready: false, issue: issues.join(" · ") };
  }
  return { ready: true, issue: "" };
}

export async function loadRuntimeNotifySettings(env: Env): Promise<RuntimeNotifySettings> {
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM kv_meta WHERE key = 'notify_settings'"
    ).first<{ value: string }>();
    return mergeNotifySettings(env, row?.value);
  } catch {
    return defaultNotifySettings(env);
  }
}

function formatShanghaiTime(sec: number): string {
  return new Date((sec + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19);
}

function formatAlertText(msg: AlertMessage): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  return [
    `QuietPulse 监控通知`,
    `====================================`,
    `服务器: ${msg.serverName} (${msg.serverId})`,
    `级  别: ${msg.severity.toUpperCase()}`,
    `时  间: ${iso} (UTC+8)`,
    `摘  要: ${msg.summary}`,
    ``,
    ...msg.details.map((d) => `• ${d}`),
    ``,
    `-- QuietPulse Edge Monitor`,
  ].join("\r\n");
}

export function formatWeComMarkdown(msg: AlertMessage): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  const color =
    msg.severity === "critical" || msg.severity === "warn"
      ? "warning"
      : msg.severity === "ok"
        ? "info"
        : "comment";
  const lines = [
    `### <font color="${color}">${msg.subject}</font>`,
    `> 服务器：**${msg.serverName}** (\`${msg.serverId}\`)`,
    `> 时　间：${iso} (UTC+8)`,
    `> 摘　要：${msg.summary}`,
    ``,
    ...msg.details.map((d) => `- ${d}`),
  ];
  return lines.join("\n");
}

function escapeTgHtml(s: string): string {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatTelegramHtml(msg: AlertMessage): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  const icon =
    msg.severity === "critical"
      ? "🚨"
      : msg.severity === "warn"
        ? "⚠️"
        : msg.severity === "ok"
          ? "✅"
          : "ℹ️";
  const lines = [
    `${icon} <b>${escapeTgHtml(msg.subject)}</b>`,
    `服务器: <b>${escapeTgHtml(msg.serverName)}</b> (<code>${escapeTgHtml(msg.serverId)}</code>)`,
    `时间: ${iso} (UTC+8)`,
    `摘要: ${escapeTgHtml(msg.summary)}`,
    ``,
    ...msg.details.map((d) => `• ${escapeTgHtml(d)}`),
  ];
  return lines.join("\n");
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function encodeBase64Utf8(str: string): string {
  return encodeBase64Bytes(new TextEncoder().encode(str));
}

function encodeRfc2047Subject(subject: string): string {
  const clean = (subject || "").replace(/[\r\n]+/g, " ").trim();
  if (!clean) return "";
  const enc = new TextEncoder();
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of clean) {
    const chBytes = enc.encode(ch).length;
    if (cur && curBytes + chBytes > 36) {
      chunks.push(`=?UTF-8?B?${encodeBase64Utf8(cur)}?=`);
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur) {
    chunks.push(`=?UTF-8?B?${encodeBase64Utf8(cur)}?=`);
  }
  return chunks.join("\r\n ");
}

export function buildRawMimeEmail(
  from: string,
  to: string,
  subject: string,
  bodyText: string
): string {
  const safeFrom = sanitizeEmailHeader(from);
  const safeTo = sanitizeEmailHeader(to);
  const encodedSubject = encodeRfc2047Subject(subject);
  const fromDomain = safeFrom.includes("@") ? safeFrom.split("@")[1].trim() : "quietpulse.local";
  const msgId = `<${crypto.randomUUID()}@${fromDomain}>`;
  const dateHdr = new Date().toUTCString();
  const bodyB64 = encodeBase64Utf8(bodyText).replace(/(.{76})/g, "$1\r\n");

  return [
    `From: QuietPulse <${safeFrom}>`,
    `To: <${safeTo}>`,
    `Subject: ${encodedSubject}`,
    `Message-ID: ${msgId}`,
    `Date: ${dateHdr}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    bodyB64,
    ``,
  ].join("\r\n");
}

async function sendPrimaryEmailAlert(
  env: Env,
  cfg: RuntimeNotifySettings,
  msg: AlertMessage,
  bodyText: string
): Promise<ChannelDeliveryResult> {
  const provider = (cfg.provider || "").trim();
  const safeFrom = sanitizeEmailHeader(cfg.emailFrom);
  const safeTo = sanitizeEmailHeader(cfg.emailTo);

  try {
    if (provider === "cf_email") {
      if (!env.SEND_EMAIL) {
        return {
          sent: false,
          channel: "cf_email",
          error: "SEND_EMAIL binding not configured in wrangler.jsonc",
        };
      }
      if (!safeTo) {
        return { sent: false, channel: "cf_email", error: "Recipient emailTo is empty" };
      }
      const rawMime = buildRawMimeEmail(safeFrom, safeTo, msg.subject, bodyText);
      // Dynamic import of cloudflare:email so Node unit tests run cleanly without CF runtime loader
      const mod = (await import("cloudflare:email")) as {
        EmailMessage: new (from: string, to: string, raw: string) => unknown;
      };
      const emailMsg = new mod.EmailMessage(safeFrom, safeTo, rawMime);
      await env.SEND_EMAIL.send(emailMsg);
      return { sent: true, channel: "cf_email" };
    }

    if (provider === "resend") {
      const apiKey = (env.RESEND_API_KEY || "").trim();
      if (!apiKey || !safeTo) {
        return { sent: false, channel: "resend", error: "Missing RESEND_API_KEY or recipient" };
      }
      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: `QuietPulse <${safeFrom}>`,
          to: [safeTo],
          subject: msg.subject,
          text: bodyText,
        }),
      });
      if (!resp.ok) {
        const errTxt = redactSecrets(await resp.text(), [apiKey]);
        return {
          sent: false,
          channel: "resend",
          error: `HTTP ${resp.status}: ${errTxt.slice(0, 160)}`,
        };
      }
      return { sent: true, channel: "resend" };
    }

    if (provider === "brevo") {
      const apiKey = (env.BREVO_API_KEY || "").trim();
      if (!apiKey || !safeTo) {
        return { sent: false, channel: "brevo", error: "Missing BREVO_API_KEY or recipient" };
      }
      const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        redirect: "manual",
        headers: {
          "api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sender: { name: "QuietPulse", email: safeFrom },
          to: [{ email: safeTo }],
          subject: msg.subject,
          textContent: bodyText,
        }),
      });
      if (!resp.ok) {
        const errTxt = redactSecrets(await resp.text(), [apiKey]);
        return {
          sent: false,
          channel: "brevo",
          error: `HTTP ${resp.status}: ${errTxt.slice(0, 160)}`,
        };
      }
      return { sent: true, channel: "brevo" };
    }

    if (provider === "console") {
      console.log(`[QuietPulse Alert][console] ${msg.subject}\n${bodyText}`);
      return { sent: true, channel: "console" };
    }

    return {
      sent: false,
      channel: provider || "unknown",
      error: `Unsupported alert email provider: ${provider || "(empty)"}`,
    };
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), [
      env.RESEND_API_KEY,
      env.BREVO_API_KEY,
    ]);
    return {
      sent: false,
      channel: provider || "email",
      error: safeErr,
    };
  }
}

async function sendWeComAlert(
  creds: ResolvedNotifyCredentials,
  msg: AlertMessage
): Promise<ChannelDeliveryResult> {
  const webhookUrl = creds.wecomWebhookUrl;
  if (!webhookUrl) {
    return {
      sent: false,
      channel: "wecom",
      error: creds.wecomDecryptError
        ? "面板加密的 WeCom Webhook 已因密钥变更失效，请在面板重新保存"
        : "未配置企业微信 Webhook（可在面板或 Cloudflare Secret 配置）",
    };
  }
  if (!webhookUrl.startsWith("https://")) {
    return { sent: false, channel: "wecom", error: "WECOM_WEBHOOK_URL must use https://" };
  }

  let webhookKey = "";
  try {
    webhookKey = new URL(webhookUrl).searchParams.get("key") || "";
  } catch {
    // ignore
  }

  try {
    const resp = await fetch(webhookUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: {
          content: formatWeComMarkdown(msg),
        },
      }),
    });
    const raw = await resp.text();
    if (!resp.ok) {
      const safeRaw = redactSecrets(raw, [webhookUrl, webhookKey]);
      return {
        sent: false,
        channel: "wecom",
        error: `HTTP ${resp.status}: ${safeRaw.slice(0, 140)}`,
      };
    }
    try {
      const parsed = JSON.parse(raw) as { errcode?: number; errmsg?: string };
      if (parsed.errcode !== undefined && parsed.errcode !== 0) {
        const safeErrMsg = redactSecrets(parsed.errmsg || "WeCom rejected payload", [
          webhookUrl,
          webhookKey,
        ]);
        return {
          sent: false,
          channel: "wecom",
          error: `errcode ${parsed.errcode}: ${safeErrMsg.slice(0, 120)}`,
        };
      }
    } catch {
      // Some proxies return plain 200 OK
    }
    return { sent: true, channel: "wecom" };
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), [
      webhookUrl,
      webhookKey,
    ]);
    return { sent: false, channel: "wecom", error: safeErr };
  }
}

async function sendTelegramAlert(
  creds: ResolvedNotifyCredentials,
  msg: AlertMessage
): Promise<ChannelDeliveryResult> {
  const token = creds.tgBotToken;
  const chatId = creds.tgChatId;
  if (!token || !chatId) {
    return {
      sent: false,
      channel: "telegram",
      error:
        !token && creds.tgTokenDecryptError
          ? "面板加密的 Telegram Bot Token 已因密钥变更失效，请在面板重新保存"
          : "未配置 Telegram Bot Token 或 Chat ID（可在面板或 Cloudflare Secret 配置）",
    };
  }
  const apiBase = (creds.tgApiBase || OFFICIAL_TELEGRAM_API_BASE).replace(/\/+$/, "");
  if (!apiBase.startsWith("https://")) {
    return { sent: false, channel: "telegram", error: "TG_API_BASE must use https://" };
  }

  const endpointUrl = `${apiBase}/bot${token}/sendMessage`;
  try {
    const resp = await fetch(endpointUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: formatTelegramHtml(msg),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const raw = await resp.text();
    if (!resp.ok) {
      let desc = redactSecrets(raw, [endpointUrl, token]).slice(0, 140);
      try {
        const parsed = JSON.parse(raw) as { description?: string };
        if (parsed.description) {
          desc = redactSecrets(parsed.description, [endpointUrl, token]).slice(0, 140);
        }
      } catch {
        // use redacted raw snippet
      }
      return { sent: false, channel: "telegram", error: `HTTP ${resp.status}: ${desc}` };
    }
    try {
      const parsed = JSON.parse(raw) as { ok?: boolean; description?: string };
      if (parsed.ok === false) {
        const safeDesc = redactSecrets(parsed.description || "Telegram API returned ok=false", [
          endpointUrl,
          token,
        ]);
        return {
          sent: false,
          channel: "telegram",
          error: safeDesc.slice(0, 140),
        };
      }
    } catch {
      // ignore
    }
    return { sent: true, channel: "telegram" };
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), [
      endpointUrl,
      token,
    ]);
    return { sent: false, channel: "telegram", error: safeErr };
  }
}

/**
 * Dispatches alert notifications across all enabled channels in parallel:
 * - Primary Email driver (cf_email / resend / brevo / console / none)
 * - Phase 2 IM channels: WeCom Robot Webhook & Telegram Bot API (Panel AES-GCM Vault + Worker Secret dual-track)
 */
export async function dispatchAlert(
  env: Env,
  msg: AlertMessage,
  forceSend = false
): Promise<NotifyResult> {
  const state = await loadResolvedNotifyState(env, true);
  const cfg = state.publicSettings;
  if (!cfg.enabled && !forceSend) {
    return { sent: false, channel: "disabled" };
  }

  const bodyText = formatAlertText(msg);
  const provider = (cfg.provider || "").trim();

  const tasks: Promise<ChannelDeliveryResult>[] = [];
  if (provider !== "none") {
    tasks.push(sendPrimaryEmailAlert(env, cfg, msg, bodyText));
  }
  if (cfg.wecomEnabled) {
    tasks.push(sendWeComAlert(state.credentials, msg));
  }
  if (cfg.telegramEnabled) {
    tasks.push(sendTelegramAlert(state.credentials, msg));
  }

  if (tasks.length === 0) {
    return {
      sent: false,
      channel: "none",
      error: "未启用任何告警通道（邮件 / 企业微信 / Telegram）",
      channels: [],
    };
  }

  const results = await Promise.all(tasks);
  const succeeded = results.filter((r) => r.sent);
  const failed = results.filter((r) => !r.sent);

  if (succeeded.length > 0 && failed.length === 0) {
    return {
      sent: true,
      channel: succeeded.map((r) => r.channel).join("+"),
      channels: results,
    };
  }

  const failSummary = failed.map((f) => `${f.channel}: ${f.error || "发送失败"}`).join("; ");

  if (succeeded.length > 0) {
    console.error(`[QuietPulse Alert Partial Failure][${msg.serverId}]`, failSummary);
    return {
      sent: true,
      channel: succeeded.map((r) => r.channel).join("+"),
      error: `部分通道失败 (${failSummary})`,
      channels: results,
    };
  }

  return {
    sent: false,
    channel: failed.map((r) => r.channel).join("+"),
    error: failSummary,
    channels: results,
  };
}
