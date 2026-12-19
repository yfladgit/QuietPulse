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

export function hasWeComBinding(env: Env): boolean {
  return Boolean((env.WECOM_WEBHOOK_URL || "").trim());
}

export function hasTelegramBinding(env: Env): boolean {
  return Boolean((env.TG_BOT_TOKEN || "").trim() && (env.TG_CHAT_ID || "").trim());
}

export function defaultNotifySettings(env: Env): RuntimeNotifySettings {
  return {
    provider: (env.ALERT_EMAIL_PROVIDER || "console").trim(),
    emailFrom: (env.ALERT_EMAIL_FROM || "pulse@example.com").trim(),
    emailTo: (env.ALERT_EMAIL_TO || "").trim(),
    enabled: true,
    wecomEnabled: hasWeComBinding(env),
    telegramEnabled: hasTelegramBinding(env),
  };
}

export function mergeNotifySettings(
  env: Env,
  rawJson?: string | null
): RuntimeNotifySettings {
  const defaults = defaultNotifySettings(env);
  if (!rawJson) return defaults;
  try {
    const parsed = JSON.parse(rawJson) as Partial<RuntimeNotifySettings>;
    return {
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
    };
  } catch {
    return defaults;
  }
}

export function evaluateNotifyConfigStatus(
  cfg: RuntimeNotifySettings,
  env: Env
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

  if (cfg.wecomEnabled && !hasWeComBinding(env)) {
    issues.push("未配置 WECOM_WEBHOOK_URL");
  }
  if (cfg.telegramEnabled) {
    const hasTok = Boolean((env.TG_BOT_TOKEN || "").trim());
    const hasChat = Boolean((env.TG_CHAT_ID || "").trim());
    if (!hasTok && !hasChat) issues.push("未配置 TG_BOT_TOKEN / TG_CHAT_ID");
    else if (!hasTok) issues.push("未配置 TG_BOT_TOKEN");
    else if (!hasChat) issues.push("未配置 TG_CHAT_ID");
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
        const errTxt = await resp.text();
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
        const errTxt = await resp.text();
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
    return {
      sent: false,
      channel: provider || "email",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function sendWeComAlert(env: Env, msg: AlertMessage): Promise<ChannelDeliveryResult> {
  const webhookUrl = (env.WECOM_WEBHOOK_URL || "").trim();
  if (!webhookUrl) {
    return { sent: false, channel: "wecom", error: "Missing WECOM_WEBHOOK_URL secret" };
  }
  if (!webhookUrl.startsWith("https://")) {
    return { sent: false, channel: "wecom", error: "WECOM_WEBHOOK_URL must use https://" };
  }

  try {
    const resp = await fetch(webhookUrl, {
      method: "POST",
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
      return { sent: false, channel: "wecom", error: `HTTP ${resp.status}: ${raw.slice(0, 140)}` };
    }
    try {
      const parsed = JSON.parse(raw) as { errcode?: number; errmsg?: string };
      if (parsed.errcode !== undefined && parsed.errcode !== 0) {
        return {
          sent: false,
          channel: "wecom",
          error: `errcode ${parsed.errcode}: ${(parsed.errmsg || "WeCom rejected payload").slice(0, 120)}`,
        };
      }
    } catch {
      // Some proxies return plain 200 OK
    }
    return { sent: true, channel: "wecom" };
  } catch (err) {
    const safeErr = (err instanceof Error ? err.message : String(err)).replace(webhookUrl, "<redacted>");
    return { sent: false, channel: "wecom", error: safeErr };
  }
}

async function sendTelegramAlert(env: Env, msg: AlertMessage): Promise<ChannelDeliveryResult> {
  const token = (env.TG_BOT_TOKEN || "").trim();
  const chatId = (env.TG_CHAT_ID || "").trim();
  if (!token || !chatId) {
    return { sent: false, channel: "telegram", error: "Missing TG_BOT_TOKEN or TG_CHAT_ID secret" };
  }
  const apiBase = ((env.TG_API_BASE || "").trim() || "https://api.telegram.org").replace(/\/+$/, "");
  if (!apiBase.startsWith("https://")) {
    return { sent: false, channel: "telegram", error: "TG_API_BASE must use https://" };
  }

  try {
    const resp = await fetch(`${apiBase}/bot${token}/sendMessage`, {
      method: "POST",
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
      let desc = raw.slice(0, 140);
      try {
        const parsed = JSON.parse(raw) as { description?: string };
        if (parsed.description) desc = parsed.description.slice(0, 140);
      } catch {
        // use raw snippet
      }
      return { sent: false, channel: "telegram", error: `HTTP ${resp.status}: ${desc}` };
    }
    try {
      const parsed = JSON.parse(raw) as { ok?: boolean; description?: string };
      if (parsed.ok === false) {
        return {
          sent: false,
          channel: "telegram",
          error: (parsed.description || "Telegram API returned ok=false").slice(0, 140),
        };
      }
    } catch {
      // ignore
    }
    return { sent: true, channel: "telegram" };
  } catch (err) {
    const safeErr = (err instanceof Error ? err.message : String(err)).replaceAll(token, "<redacted>");
    return { sent: false, channel: "telegram", error: safeErr };
  }
}

/**
 * Dispatches alert notifications across all enabled channels in parallel:
 * - Primary Email driver (cf_email / resend / brevo / console / none)
 * - Phase 2 IM channels: WeCom Robot Webhook & Telegram Bot API
 */
export async function dispatchAlert(
  env: Env,
  msg: AlertMessage,
  forceSend = false
): Promise<NotifyResult> {
  const cfg = await loadRuntimeNotifySettings(env);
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
    tasks.push(sendWeComAlert(env, msg));
  }
  if (cfg.telegramEnabled) {
    tasks.push(sendTelegramAlert(env, msg));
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
