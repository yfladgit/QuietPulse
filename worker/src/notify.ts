import { decryptVaultSecret, readBoundedPrefixText } from "./auth";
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
export type AlertLocale = "zh" | "en";

export function normalizeAlertLocale(raw?: unknown): AlertLocale {
  return raw === "en" ? "en" : "zh";
}

export interface RuntimeNotifySettings {
  provider: string; // cf_email | resend | brevo | console | none
  emailFrom: string;
  emailTo: string;
  enabled: boolean;
  alertLocale: AlertLocale;
  wecomEnabled: boolean;
  telegramEnabled: boolean;
  tgChatId: string;
  tgApiBase: string;
  barkEnabled: boolean;
  feishuEnabled: boolean;
  dingtalkEnabled: boolean;
  discordEnabled: boolean;
  ntfyEnabled: boolean;
  weeklyDigestEnabled: boolean;
  weeklyDigestCheckUpdates: boolean;
  resourceAlertsEnabled: boolean;
  cpuAlertPct: number;
  cpuAlertMinutes: number;
  diskAlertPct: number;
  swapAlertPct: number;
  customReportOrigin: string;
}

export interface StoredVaultItem {
  enc?: string;
  hint?: string;
  secretEnc?: string;
  secretHint?: string;
}

export type ExtraVaultChannelKey = "bark" | "feishu" | "dingtalk" | "discord" | "ntfy";

/**
 * Internal persistence model stored in kv_meta('notify_settings').
 * Encrypted fields MUST NEVER be serialized into public API responses.
 */
export interface StoredNotifySettings extends RuntimeNotifySettings {
  wecomWebhookEnc?: string;
  wecomWebhookHint?: string;
  tgBotTokenEnc?: string;
  tgBotTokenHint?: string;
  extraVault?: Partial<Record<ExtraVaultChannelKey, StoredVaultItem>>;
}

export type NotifyCredentialSource = "panel" | "env" | "none";

export interface ResolvedExtraChannelCred {
  primaryUrl: string;
  source: NotifyCredentialSource;
  hint: string;
  hasEnv: boolean;
  decryptError: boolean;
  secondarySecret: string;
  secondarySource: NotifyCredentialSource;
  secondaryHint: string;
  secondaryHasEnv: boolean;
  secondaryDecryptError: boolean;
}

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
  extra: Record<ExtraVaultChannelKey, ResolvedExtraChannelCred>;
}

export interface ExtraChannelBindingStatus {
  configured: boolean;
  source: NotifyCredentialSource;
  hint: string;
  has_env: boolean;
  decrypt_error: boolean;
  has_secret: boolean;
  secret_source: NotifyCredentialSource;
  secret_hint: string;
  secret_has_env: boolean;
  secret_decrypt_error: boolean;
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
  extra_channels: Record<ExtraVaultChannelKey, ExtraChannelBindingStatus>;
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

const EXTRA_CHANNEL_KEYS: readonly ExtraVaultChannelKey[] = [
  "bark",
  "feishu",
  "dingtalk",
  "discord",
  "ntfy",
];

const EXTRA_CHANNEL_LABELS: Record<ExtraVaultChannelKey, string> = {
  bark: "Bark",
  feishu: "飞书",
  dingtalk: "钉钉",
  discord: "Discord",
  ntfy: "Ntfy",
};

export function sanitizeEmailHeader(input: string): string {
  return (input || "").replace(/[\r\n<>]+/g, "").trim();
}

export function isValidNotifyProvider(provider: string): provider is NotifyProvider {
  return (VALID_NOTIFY_PROVIDERS as readonly string[]).includes(provider);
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

export function validateBarkWebhookUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Bark 推送地址不能为空" };
  }
  if (trimmed.length > 384) {
    return { ok: false, error: "Bark 推送地址长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "Bark 推送地址格式不合法（如 https://api.day.app/<DeviceKey>）" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, error: "Bark 推送地址必须使用 https://" };
  }
  if (u.username || u.password || u.search || u.hash) {
    return { ok: false, error: "Bark 推送地址不能包含认证凭据、查询参数或片段" };
  }
  if (!isAllowedPublicProxyHost(u.hostname)) {
    return { ok: false, error: "Bark 推送域名仅允许公网 HTTPS 域名（禁止 IP 字面量与内网域名）" };
  }
  const cleanPath = u.pathname.replace(/\/+$/, "");
  const segs = cleanPath.split("/").filter(Boolean);
  if (segs.length === 0 || segs.length > 4) {
    return { ok: false, error: "Bark 推送地址缺少有效的 DeviceKey 路径段（如 https://api.day.app/YourKey）" };
  }
  const deviceKey = segs[segs.length - 1];
  if (deviceKey.toLowerCase() === "push" || !/^[A-Za-z0-9_-]{8,128}$/.test(deviceKey)) {
    return { ok: false, error: "Bark DeviceKey 格式无效（请填写形如 https://api.day.app/<DeviceKey> 的地址）" };
  }
  const hostLower = u.hostname.toLowerCase();
  const hostPrefix = hostLower === "api.day.app" ? "" : `${hostLower}/`;
  return {
    ok: true,
    value: `${u.origin}${cleanPath}`,
    hint: `${hostPrefix}...${deviceKey.slice(-4)}`,
  };
}

export function validateFeishuWebhookUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "飞书 Webhook URL 不能为空" };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: "飞书 Webhook URL 长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "飞书 Webhook URL 格式不合法" };
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) {
    return { ok: false, error: "飞书 Webhook URL 必须为纯净 https:// 官方地址" };
  }
  const host = u.hostname.toLowerCase();
  if ((host !== "open.feishu.cn" && host !== "open.larksuite.com") || (u.port !== "" && u.port !== "443")) {
    return {
      ok: false,
      error: "仅允许官方飞书/Lark 机器人地址：https://open.feishu.cn/open-apis/bot/v2/hook/...",
    };
  }
  const m = /^\/open-apis\/bot\/v2\/hook\/([A-Za-z0-9_-]{8,128})$/.exec(u.pathname);
  if (!m) {
    return { ok: false, error: "飞书 Webhook 路径无效（应为 /open-apis/bot/v2/hook/<token>）" };
  }
  return {
    ok: true,
    value: `https://${host}/open-apis/bot/v2/hook/${m[1]}`,
    hint: `...${m[1].slice(-4)}`,
  };
}

export function validateDingTalkWebhookUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "钉钉 Webhook URL 不能为空" };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: "钉钉 Webhook URL 长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "钉钉 Webhook URL 格式不合法" };
  }
  if (u.protocol !== "https:" || u.username || u.password || u.hash) {
    return { ok: false, error: "钉钉 Webhook URL 必须使用 https://" };
  }
  if (
    u.hostname.toLowerCase() !== "oapi.dingtalk.com" ||
    (u.port !== "" && u.port !== "443") ||
    u.pathname !== "/robot/send"
  ) {
    return {
      ok: false,
      error: "仅允许官方钉钉机器人地址：https://oapi.dingtalk.com/robot/send?access_token=...",
    };
  }
  const token = (u.searchParams.get("access_token") || "").trim();
  if (!/^[A-Za-z0-9_-]{16,160}$/.test(token)) {
    return { ok: false, error: "钉钉 Webhook 缺少有效的 access_token 参数" };
  }
  return {
    ok: true,
    value: `https://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(token)}`,
    hint: `...${token.slice(-4)}`,
  };
}

export function validateSigningSecret(
  raw: string,
  label: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: `${label}加签密钥不能为空` };
  }
  if (trimmed.length < 6 || trimmed.length > 256 || /[\r\n\s]/.test(trimmed)) {
    return { ok: false, error: `${label}加签密钥格式不合法` };
  }
  return {
    ok: true,
    value: trimmed,
    hint: `...${trimmed.slice(-4)}`,
  };
}

export function validateDiscordWebhookUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Discord Webhook URL 不能为空" };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: "Discord Webhook URL 长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "Discord Webhook URL 格式不合法" };
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) {
    return { ok: false, error: "Discord Webhook URL 必须为纯净 https:// 官方地址" };
  }
  const host = u.hostname.toLowerCase();
  const allowedHosts = new Set([
    "discord.com",
    "discordapp.com",
    "ptb.discord.com",
    "canary.discord.com",
  ]);
  if (!allowedHosts.has(host) || (u.port !== "" && u.port !== "443")) {
    return {
      ok: false,
      error: "仅允许官方 Discord Webhook 地址：https://discord.com/api/webhooks/...",
    };
  }
  const m = /^\/api\/(?:v\d+\/)?webhooks\/(\d{15,24})\/([A-Za-z0-9_-]{24,160})$/.exec(u.pathname);
  if (!m) {
    return { ok: false, error: "Discord Webhook 路径无效（应为 /api/webhooks/<id>/<token>）" };
  }
  return {
    ok: true,
    value: `https://discord.com/api/webhooks/${m[1]}/${m[2]}`,
    hint: `...${m[2].slice(-4)}`,
  };
}

export function validateNtfyTopicUrl(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Ntfy 主题地址不能为空" };
  }
  if (trimmed.length > 384) {
    return { ok: false, error: "Ntfy 主题地址长度超出限制" };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "Ntfy 主题地址格式不合法（如 https://ntfy.sh/my-secret-topic）" };
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) {
    return { ok: false, error: "Ntfy 主题地址必须为纯净 https:// 地址（不含参数或认证凭据）" };
  }
  if (!isAllowedPublicProxyHost(u.hostname)) {
    return { ok: false, error: "Ntfy 仅允许公网 HTTPS 域名（禁止 IP 字面量与内网域名）" };
  }
  const cleanPath = u.pathname.replace(/\/+$/, "");
  const m = /^\/([A-Za-z0-9_-]{3,128})$/.exec(cleanPath);
  if (!m) {
    return { ok: false, error: "Ntfy 主题路径格式无效（如 https://ntfy.sh/my_topic_name）" };
  }
  const topic = m[1];
  const hostLower = u.hostname.toLowerCase();
  const suffix = topic.length > 4 ? `...${topic.slice(-4)}` : topic;
  return {
    ok: true,
    value: `${u.origin}/${topic}`,
    hint: `${hostLower}/${suffix}`,
  };
}

export function validateNtfyAccessToken(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Ntfy 访问令牌不能为空" };
  }
  if (trimmed.length < 8 || trimmed.length > 256 || /[\r\n\s]/.test(trimmed)) {
    return { ok: false, error: "Ntfy 访问令牌格式无效（如 tk_...）" };
  }
  return {
    ok: true,
    value: trimmed,
    hint: `...${trimmed.slice(-4)}`,
  };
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
    alertLocale: "zh",
    wecomEnabled: hasWeComBinding(env),
    telegramEnabled: hasTelegramBinding(env),
    tgChatId: "",
    tgApiBase: "",
    barkEnabled: Boolean((env.BARK_WEBHOOK_URL || "").trim()),
    feishuEnabled: Boolean((env.FEISHU_WEBHOOK_URL || "").trim()),
    dingtalkEnabled: Boolean((env.DINGTALK_WEBHOOK_URL || "").trim()),
    discordEnabled: Boolean((env.DISCORD_WEBHOOK_URL || "").trim()),
    ntfyEnabled: Boolean((env.NTFY_TOPIC_URL || "").trim()),
    weeklyDigestEnabled: false,
    weeklyDigestCheckUpdates: false,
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
    alertLocale: normalizeAlertLocale(s.alertLocale),
    wecomEnabled: s.wecomEnabled,
    telegramEnabled: s.telegramEnabled,
    tgChatId: s.tgChatId || "",
    tgApiBase: s.tgApiBase || "",
    barkEnabled: Boolean(s.barkEnabled),
    feishuEnabled: Boolean(s.feishuEnabled),
    dingtalkEnabled: Boolean(s.dingtalkEnabled),
    discordEnabled: Boolean(s.discordEnabled),
    ntfyEnabled: Boolean(s.ntfyEnabled),
    weeklyDigestEnabled: Boolean(s.weeklyDigestEnabled),
    weeklyDigestCheckUpdates: Boolean(s.weeklyDigestCheckUpdates),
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
      alertLocale: normalizeAlertLocale(parsed.alertLocale),
      wecomEnabled:
        typeof parsed.wecomEnabled === "boolean" ? parsed.wecomEnabled : defaults.wecomEnabled,
      telegramEnabled:
        typeof parsed.telegramEnabled === "boolean"
          ? parsed.telegramEnabled
          : defaults.telegramEnabled,
      tgChatId: typeof parsed.tgChatId === "string" ? parsed.tgChatId.trim() : "",
      tgApiBase: typeof parsed.tgApiBase === "string" ? parsed.tgApiBase.trim() : "",
      barkEnabled:
        typeof parsed.barkEnabled === "boolean" ? parsed.barkEnabled : defaults.barkEnabled,
      feishuEnabled:
        typeof parsed.feishuEnabled === "boolean" ? parsed.feishuEnabled : defaults.feishuEnabled,
      dingtalkEnabled:
        typeof parsed.dingtalkEnabled === "boolean"
          ? parsed.dingtalkEnabled
          : defaults.dingtalkEnabled,
      discordEnabled:
        typeof parsed.discordEnabled === "boolean"
          ? parsed.discordEnabled
          : defaults.discordEnabled,
      ntfyEnabled:
        typeof parsed.ntfyEnabled === "boolean" ? parsed.ntfyEnabled : defaults.ntfyEnabled,
      weeklyDigestEnabled:
        typeof parsed.weeklyDigestEnabled === "boolean"
          ? parsed.weeklyDigestEnabled
          : defaults.weeklyDigestEnabled,
      weeklyDigestCheckUpdates:
        typeof parsed.weeklyDigestCheckUpdates === "boolean"
          ? parsed.weeklyDigestCheckUpdates
          : defaults.weeklyDigestCheckUpdates,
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
    if (parsed.extraVault && typeof parsed.extraVault === "object" && !Array.isArray(parsed.extraVault)) {
      const cleanExtra: Partial<Record<ExtraVaultChannelKey, StoredVaultItem>> = {};
      for (const key of EXTRA_CHANNEL_KEYS) {
        const rawItem = parsed.extraVault[key];
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
        const item: StoredVaultItem = {};
        if (typeof rawItem.enc === "string" && rawItem.enc.trim()) {
          item.enc = rawItem.enc.trim();
          item.hint = typeof rawItem.hint === "string" ? rawItem.hint.trim() : "";
        }
        if (typeof rawItem.secretEnc === "string" && rawItem.secretEnc.trim()) {
          item.secretEnc = rawItem.secretEnc.trim();
          item.secretHint = typeof rawItem.secretHint === "string" ? rawItem.secretHint.trim() : "";
        }
        if (item.enc || item.secretEnc) {
          cleanExtra[key] = item;
        }
      }
      if (Object.keys(cleanExtra).length > 0) {
        out.extraVault = cleanExtra;
      }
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

function getEnvForExtraChannel(
  env: Env,
  key: ExtraVaultChannelKey
): { primary: string; secondary: string } {
  switch (key) {
    case "bark":
      return { primary: (env.BARK_WEBHOOK_URL || "").trim(), secondary: "" };
    case "feishu":
      return {
        primary: (env.FEISHU_WEBHOOK_URL || "").trim(),
        secondary: (env.FEISHU_SIGN_SECRET || "").trim(),
      };
    case "dingtalk":
      return {
        primary: (env.DINGTALK_WEBHOOK_URL || "").trim(),
        secondary: (env.DINGTALK_SIGN_SECRET || "").trim(),
      };
    case "discord":
      return { primary: (env.DISCORD_WEBHOOK_URL || "").trim(), secondary: "" };
    case "ntfy":
      return {
        primary: (env.NTFY_TOPIC_URL || "").trim(),
        secondary: (env.NTFY_TOKEN || "").trim(),
      };
  }
}

export function buildNotifyBindingsSnapshot(
  env: Env,
  creds: ResolvedNotifyCredentials
): NotifyBindingsSnapshot {
  const hasWecom = Boolean(creds.wecomWebhookUrl);
  const hasTgToken = Boolean(creds.tgBotToken);
  const hasTgChatId = Boolean(creds.tgChatId);
  const extraSnap = {} as Record<ExtraVaultChannelKey, ExtraChannelBindingStatus>;
  for (const key of EXTRA_CHANNEL_KEYS) {
    const c = creds.extra[key];
    extraSnap[key] = {
      configured: Boolean(c.primaryUrl),
      source: c.source,
      hint: c.hint,
      has_env: c.hasEnv,
      decrypt_error: c.decryptError,
      has_secret: Boolean(c.secondarySecret),
      secret_source: c.secondarySource,
      secret_hint: c.secondaryHint,
      secret_has_env: c.secondaryHasEnv,
      secret_decrypt_error: c.secondaryDecryptError,
    };
  }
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
    extra_channels: extraSnap,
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
  if (tgTokenSource === "panel" && stored.tgApiBase) {
    tgApiBase = stored.tgApiBase.replace(/\/+$/, "");
    tgApiBaseSource = "panel";
  } else if (envTgApiBase) {
    tgApiBase = envTgApiBase;
    tgApiBaseSource = "env";
  }

  const extra = {} as Record<ExtraVaultChannelKey, ResolvedExtraChannelCred>;
  for (const key of EXTRA_CHANNEL_KEYS) {
    const item = stored.extraVault?.[key];
    const envVals = getEnvForExtraChannel(env, key);

    let primaryUrl = "";
    let source: NotifyCredentialSource = "none";
    let hint = "";
    let decryptError = false;

    if (item?.enc) {
      const dec = await decryptVaultSecret(env, item.enc, allowDevFallback);
      if (dec.ok && dec.value.trim()) {
        primaryUrl = dec.value.trim();
        source = "panel";
        hint = item.hint || "";
      } else {
        decryptError = true;
        if (envVals.primary) {
          primaryUrl = envVals.primary;
          source = "env";
        }
      }
    } else if (envVals.primary) {
      primaryUrl = envVals.primary;
      source = "env";
    }

    let secondarySecret = "";
    let secondarySource: NotifyCredentialSource = "none";
    let secondaryHint = "";
    let secondaryDecryptError = false;

    // Bind secondary signing/access secret strictly to the same source tier unless primary is configured:
    // if primary comes from panel, prefer panel secret (do not mix panel Ntfy custom host with env NTFY_TOKEN!)
    if (item?.secretEnc) {
      const decSec = await decryptVaultSecret(env, item.secretEnc, allowDevFallback);
      if (decSec.ok && decSec.value.trim()) {
        if (source === "panel" || key !== "ntfy") {
          secondarySecret = decSec.value.trim();
          secondarySource = "panel";
          secondaryHint = item.secretHint || "";
        }
      } else {
        secondaryDecryptError = true;
        if (envVals.secondary && (source === "env" || key !== "ntfy")) {
          secondarySecret = envVals.secondary;
          secondarySource = "env";
        }
      }
    } else if (envVals.secondary && (source === "env" || key !== "ntfy")) {
      secondarySecret = envVals.secondary;
      secondarySource = "env";
    }

    extra[key] = {
      primaryUrl,
      source,
      hint,
      hasEnv: Boolean(envVals.primary),
      decryptError,
      secondarySecret,
      secondarySource,
      secondaryHint,
      secondaryHasEnv: Boolean(envVals.secondary),
      secondaryDecryptError,
    };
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
    extra,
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
  const anyExtraActive =
    cfg.barkEnabled ||
    cfg.feishuEnabled ||
    cfg.dingtalkEnabled ||
    cfg.discordEnabled ||
    cfg.ntfyEnabled;

  if (!emailActive && !cfg.wecomEnabled && !cfg.telegramEnabled && !anyExtraActive) {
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
    issues.push(creds?.wecomDecryptError ? "企业微信面板密文已失效，请重新保存" : "未配置企业微信 Webhook");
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

  const extraFlags: Record<ExtraVaultChannelKey, boolean> = {
    bark: Boolean(cfg.barkEnabled),
    feishu: Boolean(cfg.feishuEnabled),
    dingtalk: Boolean(cfg.dingtalkEnabled),
    discord: Boolean(cfg.discordEnabled),
    ntfy: Boolean(cfg.ntfyEnabled),
  };
  for (const key of EXTRA_CHANNEL_KEYS) {
    if (!extraFlags[key]) continue;
    const label = EXTRA_CHANNEL_LABELS[key];
    const hasVal = creds
      ? Boolean(creds.extra[key]?.primaryUrl)
      : Boolean(getEnvForExtraChannel(env, key).primary);
    if (!hasVal) {
      issues.push(
        creds?.extra[key]?.decryptError
          ? `${label} 面板密文已失效，请重新保存`
          : `未配置 ${label} 推送地址`
      );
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

function severityEmoji(sev: EventSeverity): string {
  return sev === "critical" ? "🚨" : sev === "warn" ? "⚠️" : sev === "ok" ? "✅" : "ℹ️";
}

function formatAlertText(msg: AlertMessage, loc: AlertLocale = "zh"): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  if (loc === "en") {
    return [
      `QuietPulse Alert Notification`,
      `====================================`,
      `Server : ${msg.serverName} (${msg.serverId})`,
      `Level  : ${msg.severity.toUpperCase()}`,
      `Time   : ${iso} (UTC+8)`,
      `Summary: ${msg.summary}`,
      ``,
      ...msg.details.map((d) => `• ${d}`),
      ``,
      `-- QuietPulse Edge Monitor`,
    ].join("\r\n");
  }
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

function formatCompactAlertBody(msg: AlertMessage, loc: AlertLocale = "zh"): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  if (loc === "en") {
    return [
      `Node: ${msg.serverName} (${msg.serverId})`,
      `Time: ${iso} (UTC+8)`,
      `Summary: ${msg.summary}`,
      ...msg.details.map((d) => `• ${d}`),
    ].join("\n");
  }
  return [
    `节点: ${msg.serverName} (${msg.serverId})`,
    `时间: ${iso} (UTC+8)`,
    `摘要: ${msg.summary}`,
    ...msg.details.map((d) => `• ${d}`),
  ].join("\n");
}

export function formatWeComMarkdown(msg: AlertMessage, loc: AlertLocale = "zh"): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  const color =
    msg.severity === "critical" || msg.severity === "warn"
      ? "warning"
      : msg.severity === "ok"
        ? "info"
        : "comment";
  if (loc === "en") {
    return [
      `### <font color="${color}">${msg.subject}</font>`,
      `> Server: **${msg.serverName}** (\`${msg.serverId}\`)`,
      `> Time: ${iso} (UTC+8)`,
      `> Summary: ${msg.summary}`,
      ``,
      ...msg.details.map((d) => `- ${d}`),
    ].join("\n");
  }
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

export function formatTelegramHtml(msg: AlertMessage, loc: AlertLocale = "zh"): string {
  const iso = formatShanghaiTime(msg.occurredAtSec);
  const icon = severityEmoji(msg.severity);
  if (loc === "en") {
    return [
      `${icon} <b>${escapeTgHtml(msg.subject)}</b>`,
      `Server: <b>${escapeTgHtml(msg.serverName)}</b> (<code>${escapeTgHtml(msg.serverId)}</code>)`,
      `Time: ${iso} (UTC+8)`,
      `Summary: ${escapeTgHtml(msg.summary)}`,
      ``,
      ...msg.details.map((d) => `• ${escapeTgHtml(d)}`),
    ].join("\n");
  }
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

async function hmacSha256Base64(keyBytes: Uint8Array, msgBytes: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, msgBytes as BufferSource);
  return encodeBase64Bytes(new Uint8Array(sig));
}

/**
 * Feishu custom bot HMAC-SHA256 signature:
 * HMAC key = `${timestampSec}\n${secret}`, message = empty byte array.
 */
export async function computeFeishuSign(timestampSec: number, secret: string): Promise<string> {
  const enc = new TextEncoder();
  return hmacSha256Base64(enc.encode(`${timestampSec}\n${secret}`), new Uint8Array(0));
}

/**
 * DingTalk custom robot HMAC-SHA256 signature:
 * HMAC key = `secret`, message = `${timestampMs}\n${secret}`.
 */
export async function computeDingTalkSign(timestampMs: number, secret: string): Promise<string> {
  const enc = new TextEncoder();
  return hmacSha256Base64(enc.encode(secret), enc.encode(`${timestampMs}\n${secret}`));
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
        const errTxt = redactSecrets(await readBoundedPrefixText(resp, 16 * 1024), [apiKey]);
        return {
          sent: false,
          channel: "resend",
          error: `HTTP ${resp.status}: ${errTxt.slice(0, 160)}`,
        };
      }
      await resp.body?.cancel().catch(() => undefined);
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
        const errTxt = redactSecrets(await readBoundedPrefixText(resp, 16 * 1024), [apiKey]);
        return {
          sent: false,
          channel: "brevo",
          error: `HTTP ${resp.status}: ${errTxt.slice(0, 160)}`,
        };
      }
      await resp.body?.cancel().catch(() => undefined);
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
  msg: AlertMessage,
  loc: AlertLocale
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
          content: formatWeComMarkdown(msg, loc),
        },
      }),
    });
    const raw = await readBoundedPrefixText(resp, 16 * 1024);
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
  msg: AlertMessage,
  loc: AlertLocale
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
        text: formatTelegramHtml(msg, loc),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const raw = await readBoundedPrefixText(resp, 16 * 1024);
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

async function sendBarkAlert(
  cred: ResolvedExtraChannelCred,
  msg: AlertMessage,
  loc: AlertLocale
): Promise<ChannelDeliveryResult> {
  const val = validateBarkWebhookUrl(cred.primaryUrl);
  if (!val.ok) {
    return {
      sent: false,
      channel: "bark",
      error: cred.decryptError
        ? "面板加密的 Bark 地址已失效，请重新保存"
        : val.error,
    };
  }
  const segs = new URL(val.value).pathname.split("/").filter(Boolean);
  const deviceKey = segs[segs.length - 1] || "";
  const level =
    msg.severity === "critical" || msg.severity === "warn" ? "timeSensitive" : "active";

  try {
    const resp = await fetch(val.value, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        title: `${severityEmoji(msg.severity)} ${msg.subject}`,
        body: formatCompactAlertBody(msg, loc),
        group: "QuietPulse",
        level,
      }),
    });
    const raw = await readBoundedPrefixText(resp, 16 * 1024);
    if (!resp.ok) {
      return {
        sent: false,
        channel: "bark",
        error: `HTTP ${resp.status}: ${redactSecrets(raw, [val.value, deviceKey]).slice(0, 140)}`,
      };
    }
    try {
      const parsed = JSON.parse(raw) as { code?: number; message?: string };
      if (parsed.code !== undefined && parsed.code !== 200) {
        return {
          sent: false,
          channel: "bark",
          error: `code ${parsed.code}: ${redactSecrets(parsed.message || "Bark rejected push", [val.value, deviceKey]).slice(0, 120)}`,
        };
      }
    } catch {
      // ignore plain 200
    }
    return { sent: true, channel: "bark" };
  } catch (err) {
    return {
      sent: false,
      channel: "bark",
      error: redactSecrets(err instanceof Error ? err.message : String(err), [val.value, deviceKey]),
    };
  }
}

async function sendFeishuAlert(
  cred: ResolvedExtraChannelCred,
  msg: AlertMessage,
  loc: AlertLocale
): Promise<ChannelDeliveryResult> {
  const val = validateFeishuWebhookUrl(cred.primaryUrl);
  if (!val.ok) {
    return {
      sent: false,
      channel: "feishu",
      error: cred.decryptError ? "面板加密的飞书 Webhook 已失效，请重新保存" : val.error,
    };
  }
  const hookToken = val.value.split("/").pop() || "";
  const iso = formatShanghaiTime(msg.occurredAtSec);
  const template =
    msg.severity === "critical"
      ? "red"
      : msg.severity === "warn"
        ? "orange"
        : msg.severity === "ok"
          ? "green"
          : "blue";

  const payload: Record<string, unknown> = {
    msg_type: "interactive",
    card: {
      header: {
        template,
        title: { tag: "plain_text", content: msg.subject },
      },
      elements: [
        {
          tag: "markdown",
          content: (
            loc === "en"
              ? [
                  `**Server**: ${msg.serverName} (\`${msg.serverId}\`)`,
                  `**Time**: ${iso} (UTC+8)`,
                  `**Summary**: ${msg.summary}`,
                  ...msg.details.map((d) => `- ${d}`),
                ]
              : [
                  `**服务器**：${msg.serverName} (\`${msg.serverId}\`)`,
                  `**时　间**：${iso} (UTC+8)`,
                  `**摘　要**：${msg.summary}`,
                  ...msg.details.map((d) => `- ${d}`),
                ]
          ).join("\n"),
        },
      ],
    },
  };

  if (cred.secondarySecret) {
    const tsSec = Math.floor(Date.now() / 1000);
    payload.timestamp = String(tsSec);
    payload.sign = await computeFeishuSign(tsSec, cred.secondarySecret);
  }

  try {
    const resp = await fetch(val.value, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const raw = await readBoundedPrefixText(resp, 16 * 1024);
    if (!resp.ok) {
      return {
        sent: false,
        channel: "feishu",
        error: `HTTP ${resp.status}: ${redactSecrets(raw, [val.value, hookToken, cred.secondarySecret]).slice(0, 140)}`,
      };
    }
    try {
      const parsed = JSON.parse(raw) as { code?: number; StatusCode?: number; msg?: string };
      const code = parsed.code ?? parsed.StatusCode;
      if (code !== undefined && code !== 0) {
        return {
          sent: false,
          channel: "feishu",
          error: `code ${code}: ${redactSecrets(parsed.msg || "Feishu rejected payload", [val.value, hookToken, cred.secondarySecret]).slice(0, 120)}`,
        };
      }
    } catch {
      // ignore
    }
    return { sent: true, channel: "feishu" };
  } catch (err) {
    return {
      sent: false,
      channel: "feishu",
      error: redactSecrets(err instanceof Error ? err.message : String(err), [
        val.value,
        hookToken,
        cred.secondarySecret,
      ]),
    };
  }
}

async function sendDingTalkAlert(
  cred: ResolvedExtraChannelCred,
  msg: AlertMessage,
  loc: AlertLocale
): Promise<ChannelDeliveryResult> {
  const val = validateDingTalkWebhookUrl(cred.primaryUrl);
  if (!val.ok) {
    return {
      sent: false,
      channel: "dingtalk",
      error: cred.decryptError ? "面板加密的钉钉 Webhook 已失效，请重新保存" : val.error,
    };
  }
  const accessToken = new URL(val.value).searchParams.get("access_token") || "";
  let targetUrl = val.value;
  if (cred.secondarySecret) {
    const tsMs = Date.now();
    const sign = await computeDingTalkSign(tsMs, cred.secondarySecret);
    targetUrl = `${val.value}&timestamp=${tsMs}&sign=${encodeURIComponent(sign)}`;
  }

  const iso = formatShanghaiTime(msg.occurredAtSec);
  const mdText = (
    loc === "en"
      ? [
          `### ${severityEmoji(msg.severity)} ${msg.subject}`,
          `- **Server**: ${msg.serverName} (\`${msg.serverId}\`)`,
          `- **Time**: ${iso} (UTC+8)`,
          `- **Summary**: ${msg.summary}`,
          ...msg.details.map((d) => `- ${d}`),
        ]
      : [
          `### ${severityEmoji(msg.severity)} ${msg.subject}`,
          `- **服务器**：${msg.serverName} (\`${msg.serverId}\`)`,
          `- **时　间**：${iso} (UTC+8)`,
          `- **摘　要**：${msg.summary}`,
          ...msg.details.map((d) => `- ${d}`),
        ]
  ).join("\n");

  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: {
          title: msg.subject,
          text: mdText,
        },
      }),
    });
    const raw = await readBoundedPrefixText(resp, 16 * 1024);
    if (!resp.ok) {
      return {
        sent: false,
        channel: "dingtalk",
        error: `HTTP ${resp.status}: ${redactSecrets(raw, [targetUrl, val.value, accessToken, cred.secondarySecret]).slice(0, 140)}`,
      };
    }
    try {
      const parsed = JSON.parse(raw) as { errcode?: number; errmsg?: string };
      if (parsed.errcode !== undefined && parsed.errcode !== 0) {
        return {
          sent: false,
          channel: "dingtalk",
          error: `errcode ${parsed.errcode}: ${redactSecrets(parsed.errmsg || "DingTalk rejected payload", [targetUrl, val.value, accessToken, cred.secondarySecret]).slice(0, 120)}`,
        };
      }
    } catch {
      // ignore
    }
    return { sent: true, channel: "dingtalk" };
  } catch (err) {
    return {
      sent: false,
      channel: "dingtalk",
      error: redactSecrets(err instanceof Error ? err.message : String(err), [
        targetUrl,
        val.value,
        accessToken,
        cred.secondarySecret,
      ]),
    };
  }
}

async function sendDiscordAlert(
  cred: ResolvedExtraChannelCred,
  msg: AlertMessage
): Promise<ChannelDeliveryResult> {
  const val = validateDiscordWebhookUrl(cred.primaryUrl);
  if (!val.ok) {
    return {
      sent: false,
      channel: "discord",
      error: cred.decryptError ? "面板加密的 Discord Webhook 已失效，请重新保存" : val.error,
    };
  }
  const hookToken = val.value.split("/").pop() || "";
  const color =
    msg.severity === "critical"
      ? 0xf43f5e
      : msg.severity === "warn"
        ? 0xf59e0b
        : msg.severity === "ok"
          ? 0x10b981
          : 0x06b6d4;

  try {
    const resp = await fetch(val.value, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "QuietPulse",
        embeds: [
          {
            title: `${severityEmoji(msg.severity)} ${msg.subject}`.slice(0, 250),
            description: [
              `**Server**: \`${msg.serverName}\` (\`${msg.serverId}\`)`,
              `**Summary**: ${msg.summary}`,
              ...msg.details.map((d) => `• ${d}`),
            ]
              .join("\n")
              .slice(0, 3800),
            color,
            timestamp: new Date(msg.occurredAtSec * 1000).toISOString(),
            footer: { text: "QuietPulse Edge Monitor" },
          },
        ],
      }),
    });
    if (!resp.ok) {
      const raw = await readBoundedPrefixText(resp, 16 * 1024);
      return {
        sent: false,
        channel: "discord",
        error: `HTTP ${resp.status}: ${redactSecrets(raw, [val.value, hookToken]).slice(0, 140)}`,
      };
    }
    await resp.body?.cancel().catch(() => undefined);
    return { sent: true, channel: "discord" };
  } catch (err) {
    return {
      sent: false,
      channel: "discord",
      error: redactSecrets(err instanceof Error ? err.message : String(err), [val.value, hookToken]),
    };
  }
}

async function sendNtfyAlert(
  cred: ResolvedExtraChannelCred,
  msg: AlertMessage,
  loc: AlertLocale
): Promise<ChannelDeliveryResult> {
  const val = validateNtfyTopicUrl(cred.primaryUrl);
  if (!val.ok) {
    return {
      sent: false,
      channel: "ntfy",
      error: cred.decryptError ? "面板加密的 Ntfy 主题已失效，请重新保存" : val.error,
    };
  }
  const u = new URL(val.value);
  const topic = u.pathname.replace(/^\/+|\/+$/g, "");
  const priority = msg.severity === "critical" ? 5 : msg.severity === "warn" ? 4 : 3;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
  };
  if (cred.secondarySecret) {
    headers.Authorization = `Bearer ${cred.secondarySecret}`;
  }

  // Publish UTF-8 JSON to origin root (`POST https://ntfy.sh`) so non-ASCII Chinese titles never trigger ByteString header errors
  try {
    const resp = await fetch(u.origin, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify({
        topic,
        title: msg.subject,
        message: formatCompactAlertBody(msg, loc),
        priority,
        tags: [
          msg.severity === "critical"
            ? "rotating_light"
            : msg.severity === "warn"
              ? "warning"
              : msg.severity === "ok"
                ? "white_check_mark"
                : "information_source",
        ],
      }),
    });
    if (!resp.ok) {
      const raw = await readBoundedPrefixText(resp, 16 * 1024);
      return {
        sent: false,
        channel: "ntfy",
        error: `HTTP ${resp.status}: ${redactSecrets(raw, [val.value, topic, cred.secondarySecret]).slice(0, 140)}`,
      };
    }
    await resp.body?.cancel().catch(() => undefined);
    return { sent: true, channel: "ntfy" };
  } catch (err) {
    return {
      sent: false,
      channel: "ntfy",
      error: redactSecrets(err instanceof Error ? err.message : String(err), [
        val.value,
        topic,
        cred.secondarySecret,
      ]),
    };
  }
}

/**
 * Dispatches alert notifications across all enabled channels in parallel:
 * - Primary Email driver (cf_email / resend / brevo / console / none)
 * - Multi-channel IM & Push: WeCom, Telegram, Bark, Feishu/Lark, DingTalk, Discord, Ntfy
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

  const loc = normalizeAlertLocale(cfg.alertLocale);
  const bodyText = formatAlertText(msg, loc);
  const provider = (cfg.provider || "").trim();

  const tasks: Promise<ChannelDeliveryResult>[] = [];
  if (provider !== "none") {
    tasks.push(sendPrimaryEmailAlert(env, cfg, msg, bodyText));
  }
  if (cfg.wecomEnabled) {
    tasks.push(sendWeComAlert(state.credentials, msg, loc));
  }
  if (cfg.telegramEnabled) {
    tasks.push(sendTelegramAlert(state.credentials, msg, loc));
  }
  if (cfg.barkEnabled) {
    tasks.push(sendBarkAlert(state.credentials.extra.bark, msg, loc));
  }
  if (cfg.feishuEnabled) {
    tasks.push(sendFeishuAlert(state.credentials.extra.feishu, msg, loc));
  }
  if (cfg.dingtalkEnabled) {
    tasks.push(sendDingTalkAlert(state.credentials.extra.dingtalk, msg, loc));
  }
  if (cfg.discordEnabled) {
    tasks.push(sendDiscordAlert(state.credentials.extra.discord, msg));
  }
  if (cfg.ntfyEnabled) {
    tasks.push(sendNtfyAlert(state.credentials.extra.ntfy, msg, loc));
  }

  if (tasks.length === 0) {
    return {
      sent: false,
      channel: "none",
      error: "未启用任何告警通道（邮件 / 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy）",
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
