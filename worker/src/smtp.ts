/**
 * Zero-dependency RFC 5321 / 3207 / 4954 SMTP client over Cloudflare Workers `cloudflare:sockets`.
 *
 * Security invariants:
 * - Only allows encrypted ports 465 (implicit TLS), 587 and 2525 (STARTTLS); explicitly rejects port 25.
 * - Rejects private/local hostnames and raw IP literals (anti-SSRF).
 * - Sanitizes all SMTP command envelope values against CRLF/angle-bracket injection.
 * - Releases stream reader/writer locks and clears pre-TLS buffers before `startTls()` (RFC 3207).
 * - Applies RFC 5321 dot-stuffing on DATA payload and enforces a hard 12-second total deadline.
 */

export type SmtpSecurity = "tls" | "starttls";

export const ALLOWED_SMTP_PORTS = new Set<number>([465, 587, 2525]);

export interface SmtpSocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  closed?: Promise<void>;
  close(): Promise<void>;
  startTls(): SmtpSocketLike;
}

export type SmtpConnectFn = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "starttls"; allowHalfOpen: boolean }
) => SmtpSocketLike;

export interface SmtpSendParams {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  pass: string;
  from: string;
  to: string;
  rawMime: string;
  timeoutMs?: number;
  connectFn?: SmtpConnectFn;
}

const MAX_SMTP_RESPONSE_BYTES = 32 * 1024;
const DEFAULT_SMTP_TIMEOUT_MS = 12_000;

export function isAllowedSmtpHost(hostname: string): boolean {
  const h = (hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253 || !h.includes(".") || h.includes("..") || h.startsWith(".")) return false;
  if (h.includes(":") || h.startsWith("[") || h.endsWith("]")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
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

export function validateSmtpHost(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed) return { ok: true, value: "" };
  if (!isAllowedSmtpHost(trimmed)) {
    return {
      ok: false,
      error: "SMTP 服务器地址仅允许公网域名（如 smtp.qq.com），禁止 IP 字面量与内网域名",
    };
  }
  return { ok: true, value: trimmed };
}

export function validateSmtpPort(
  raw: unknown,
  fallback = 465
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: fallback };
  }
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) {
    return { ok: false, error: "SMTP 端口必须是有效数字" };
  }
  if (n === 25) {
    return {
      ok: false,
      error: "Cloudflare Workers 禁止直连明文 25 端口，请使用 465 (SSL/TLS) 或 587 / 2525 (STARTTLS)",
    };
  }
  if (!ALLOWED_SMTP_PORTS.has(n)) {
    return {
      ok: false,
      error: "SMTP 端口仅允许加密提交端口 465 (SSL/TLS)、587 或 2525 (STARTTLS)",
    };
  }
  return { ok: true, value: n };
}

export function normalizeSmtpSecurity(raw: unknown, port = 465): SmtpSecurity {
  if (raw === "tls" || raw === "starttls") return raw;
  return port === 465 ? "tls" : "starttls";
}

export function validateSmtpSecurityForPort(
  port: number,
  security: SmtpSecurity
): { ok: true } | { ok: false; error: string } {
  if (port === 465 && security !== "tls") {
    return { ok: false, error: "端口 465 仅支持 SSL/TLS (隐式加密)，请将加密方式设为 SSL/TLS" };
  }
  if ((port === 587 || port === 2525) && security !== "starttls") {
    return { ok: false, error: `端口 ${port} 仅支持 STARTTLS，请将加密方式设为 STARTTLS` };
  }
  return { ok: true };
}

export function validateSmtpUser(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, value: "" };
  if (trimmed.length > 254 || /[\r\n]/.test(trimmed)) {
    return { ok: false, error: "SMTP 用户名格式不合法或长度超出限制" };
  }
  return { ok: true, value: trimmed };
}

export function validateSmtpPassword(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw) {
    return { ok: false, error: "SMTP 密码/授权码不能为空" };
  }
  if (raw.length > 256 || /[\r\n]/.test(raw)) {
    return { ok: false, error: "SMTP 密码/授权码包含非法换行符或长度超限" };
  }
  const hint = raw.length >= 8 ? `...${raw.slice(-4)}` : "***";
  return { ok: true, value: raw, hint };
}

function sanitizeSmtpAddr(raw: string): string {
  return (raw || "").replace(/[\r\n<>]+/g, "").trim();
}

function encodeBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

/**
 * RFC 5321 §4.5.2 transparency dot-stuffing + CRLF normalization.
 */
export function dotStuffSmtpData(rawMime: string): string {
  const normalized = (rawMime || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
  const stuffed = normalized.replace(/(^|\r\n)\./g, "$1..");
  return stuffed.endsWith("\r\n") ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`;
}

function redactSmtpError(text: string, secrets: string[]): string {
  let out = text || "";
  const uniq = Array.from(new Set(secrets.filter((s) => s.length >= 4))).sort(
    (a, b) => b.length - a.length
  );
  for (const s of uniq) {
    out = out.replaceAll(s, "<redacted>");
  }
  return out;
}

class SmtpLineSession {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private decoder = new TextDecoder();
  private encoder = new TextEncoder();
  private buffer = "";
  private closed = false;

  constructor(private socket: SmtpSocketLike) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async writeLine(line: string): Promise<void> {
    await this.writer.write(this.encoder.encode(`${line}\r\n`));
  }

  async writeRaw(raw: string): Promise<void> {
    await this.writer.write(this.encoder.encode(raw));
  }

  async readResponse(): Promise<{ code: number; lines: string[]; text: string }> {
    const lines: string[] = [];
    let totalBytes = 0;

    while (true) {
      const nlIdx = this.buffer.indexOf("\n");
      if (nlIdx !== -1) {
        const line = this.buffer.slice(0, nlIdx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nlIdx + 1);
        lines.push(line);

        const m = /^(\d{3})([ -])/.exec(line);
        if (m && m[2] === " ") {
          return { code: Number(m[1]), lines, text: lines.join(" | ") };
        }
        if (/^\d{3}$/.test(line)) {
          return { code: Number(line), lines, text: lines.join(" | ") };
        }
        continue;
      }

      const { value, done } = await this.reader.read();
      if (done) {
        throw new Error(
          lines.length > 0
            ? `SMTP 连接提前断开 (${lines.join(" | ").slice(0, 120)})`
            : "SMTP 连接被对端提前关闭"
        );
      }
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_SMTP_RESPONSE_BYTES) {
          throw new Error("SMTP 服务器响应体积超出安全上限");
        }
        this.buffer += this.decoder.decode(value, { stream: true });
      }
    }
  }

  async upgradeToStartTls(): Promise<void> {
    // RFC 3207: discard any pipelined plaintext buffer before TLS upgrade and release stream locks first
    this.buffer = "";
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.reader.releaseLock();
    } catch {
      // ignore
    }
    try {
      this.writer.releaseLock();
    } catch {
      // ignore
    }
    try {
      await this.socket.close();
    } catch {
      // ignore
    }
  }
}

async function resolveDefaultConnectFn(): Promise<SmtpConnectFn> {
  const mod = (await import("cloudflare:sockets")) as { connect: SmtpConnectFn };
  if (!mod || typeof mod.connect !== "function") {
    throw new Error("当前运行时不支持 cloudflare:sockets TCP 出站能力");
  }
  return mod.connect;
}

function parseEhloCapabilities(lines: string[]): {
  supportsStartTls: boolean;
  authPlain: boolean;
  authLogin: boolean;
} {
  let supportsStartTls = false;
  let authPlain = false;
  let authLogin = false;
  for (const rawLine of lines) {
    const body = rawLine.replace(/^\d{3}[ -]/, "").trim().toUpperCase();
    if (body === "STARTTLS") supportsStartTls = true;
    if (body.startsWith("AUTH ") || body.startsWith("AUTH=")) {
      const mechs = body.slice(5).split(/[\s=]+/).filter(Boolean);
      if (mechs.includes("PLAIN")) authPlain = true;
      if (mechs.includes("LOGIN")) authLogin = true;
    }
  }
  return { supportsStartTls, authPlain, authLogin };
}

export async function sendSmtpMail(params: SmtpSendParams): Promise<void> {
  const hostCheck = validateSmtpHost(params.host);
  if (!hostCheck.ok || !hostCheck.value) {
    throw new Error(hostCheck.ok ? "SMTP 服务器地址不能为空" : hostCheck.error);
  }
  const portCheck = validateSmtpPort(params.port, params.port);
  if (!portCheck.ok) {
    throw new Error(portCheck.error);
  }
  const secCheck = validateSmtpSecurityForPort(portCheck.value, params.security);
  if (!secCheck.ok) {
    throw new Error(secCheck.error);
  }
  const userCheck = validateSmtpUser(params.user);
  if (!userCheck.ok) {
    throw new Error(userCheck.error);
  }
  const passCheck = validateSmtpPassword(params.pass);
  if (!passCheck.ok) {
    throw new Error(passCheck.error);
  }

  const safeFrom = sanitizeSmtpAddr(params.from);
  const safeTo = sanitizeSmtpAddr(params.to);
  if (!safeFrom || !safeFrom.includes("@")) {
    throw new Error("SMTP 发件人地址格式无效");
  }
  if (!safeTo || !safeTo.includes("@")) {
    throw new Error("SMTP 收件人地址格式无效");
  }

  const ehloRaw = safeFrom.split("@")[1] || "quietpulse.local";
  const ehloDomain = ehloRaw.replace(/[^a-zA-Z0-9.-]/g, "") || "quietpulse.local";
  const plainToken = encodeBase64Utf8(`\u0000${userCheck.value}\u0000${passCheck.value}`);
  const passB64 = encodeBase64Utf8(passCheck.value);
  const secretsToRedact = [passCheck.value, plainToken, passB64];

  const connectFn = params.connectFn || (await resolveDefaultConnectFn());
  const timeoutMs = Math.max(1000, Math.min(30_000, params.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS));

  let session: SmtpLineSession | null = null;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const runSmtp = async (): Promise<void> => {
    const socket = connectFn(
      { hostname: hostCheck.value, port: portCheck.value },
      {
        secureTransport: params.security === "tls" ? "on" : "starttls",
        allowHalfOpen: false,
      }
    );
    session = new SmtpLineSession(socket);

    const greeting = await session.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP 握手失败 (${greeting.code}): ${greeting.text.slice(0, 140)}`);
    }

    await session.writeLine(`EHLO ${ehloDomain}`);
    let ehlo = await session.readResponse();
    if (ehlo.code !== 250) {
      throw new Error(`SMTP EHLO 失败 (${ehlo.code}): ${ehlo.text.slice(0, 140)}`);
    }
    let caps = parseEhloCapabilities(ehlo.lines);

    if (params.security === "starttls") {
      await session.writeLine("STARTTLS");
      const tlsResp = await session.readResponse();
      if (tlsResp.code !== 220) {
        throw new Error(`SMTP STARTTLS 升级失败 (${tlsResp.code}): ${tlsResp.text.slice(0, 140)}`);
      }
      await session.upgradeToStartTls();
      await session.writeLine(`EHLO ${ehloDomain}`);
      ehlo = await session.readResponse();
      if (ehlo.code !== 250) {
        throw new Error(`SMTP STARTTLS 后 EHLO 失败 (${ehlo.code}): ${ehlo.text.slice(0, 140)}`);
      }
      caps = parseEhloCapabilities(ehlo.lines);
    }

    // Authenticate (AUTH PLAIN preferred; automatic fallback to AUTH LOGIN for QQ/163/Outlook compatibility)
    if (userCheck.value) {
      let authed = false;
      const tryLoginFirst = caps.authLogin && !caps.authPlain;

      if (!tryLoginFirst) {
        await session.writeLine(`AUTH PLAIN ${plainToken}`);
        const authRes = await session.readResponse();
        if (authRes.code === 235) {
          authed = true;
        } else if (authRes.code !== 500 && authRes.code !== 502 && authRes.code !== 504 && !caps.authLogin) {
          throw new Error(`SMTP AUTH PLAIN 认证失败 (${authRes.code}): ${authRes.text.slice(0, 140)}`);
        }
      }

      if (!authed) {
        await session.writeLine("AUTH LOGIN");
        const r1 = await session.readResponse();
        if (r1.code !== 334) {
          throw new Error(`SMTP AUTH LOGIN 握手失败 (${r1.code}): ${r1.text.slice(0, 140)}`);
        }
        await session.writeLine(encodeBase64Utf8(userCheck.value));
        const r2 = await session.readResponse();
        if (r2.code !== 334) {
          throw new Error(`SMTP 用户名校验失败 (${r2.code}): ${r2.text.slice(0, 140)}`);
        }
        await session.writeLine(passB64);
        const r3 = await session.readResponse();
        if (r3.code !== 235) {
          throw new Error(`SMTP 认证失败 (${r3.code}): ${r3.text.slice(0, 140)}`);
        }
      }
    }

    await session.writeLine(`MAIL FROM:<${safeFrom}>`);
    const mailResp = await session.readResponse();
    if (mailResp.code !== 250) {
      throw new Error(`SMTP MAIL FROM 被拒绝 (${mailResp.code}): ${mailResp.text.slice(0, 140)}`);
    }

    await session.writeLine(`RCPT TO:<${safeTo}>`);
    const rcptResp = await session.readResponse();
    if (rcptResp.code !== 250 && rcptResp.code !== 251) {
      throw new Error(`SMTP RCPT TO 被拒绝 (${rcptResp.code}): ${rcptResp.text.slice(0, 140)}`);
    }

    await session.writeLine("DATA");
    const dataInit = await session.readResponse();
    if (dataInit.code !== 354) {
      throw new Error(`SMTP DATA 指令被拒绝 (${dataInit.code}): ${dataInit.text.slice(0, 140)}`);
    }

    await session.writeRaw(dotStuffSmtpData(params.rawMime));
    const dataDone = await session.readResponse();
    if (dataDone.code !== 250) {
      throw new Error(`SMTP 投递正文被拒绝 (${dataDone.code}): ${dataDone.text.slice(0, 140)}`);
    }

    try {
      await session.writeLine("QUIT");
    } catch {
      // ignore graceful QUIT error after 250 OK
    }
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      void session?.close();
      reject(new Error(`SMTP 连接或发送超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
  });

  try {
    await Promise.race([runSmtp(), timeoutPromise]);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSmtpError(rawMsg, secretsToRedact));
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
    if (session) await (session as SmtpLineSession).close();
  }
}
