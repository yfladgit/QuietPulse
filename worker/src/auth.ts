import type { Env } from "./types";

const COOKIE_NAME = "qp_session";
const DEV_FALLBACK_PASSWORD = "quietpulse-dev-admin";

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const PASSKEY_OPT_WINDOW_MS = 10 * 60 * 1000;
const PASSKEY_OPT_MAX_REQUESTS = 12;
const MAX_TRACKED_LOGIN_IPS = 2048;

interface LoginAttemptRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

interface PasskeyOptionQuotaRecord {
  count: number;
  windowStart: number;
}

const loginAttempts = new Map<string, LoginAttemptRecord>();
const sensitiveActionAttempts = new Map<string, LoginAttemptRecord>();
const passkeyOptionQuotas = new Map<string, PasskeyOptionQuotaRecord>();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function expandIpv6Hextets(ip: string): string[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): string[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        // Embedded IPv4 tail (e.g. ::ffff:192.0.2.1)
        if (i !== tokens.length - 1) return null;
        const octets = tok.split(".");
        if (octets.length !== 4) return null;
        const nums = octets.map((o) => (/^\d{1,3}$/.test(o) ? Number(o) : -1));
        if (nums.some((n) => n < 0 || n > 255)) return null;
        out.push(((nums[0] << 8) | nums[1]).toString(16).padStart(4, "0"));
        out.push(((nums[2] << 8) | nums[3]).toString(16).padStart(4, "0"));
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(tok.padStart(4, "0"));
      } else {
        return null;
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<string>(missing).fill("0000"), ...right];
}

export function normalizeRateLimitIp(rawIp: string): string {
  let cleaned = (rawIp || "").trim().toLowerCase();
  if (!cleaned) return "local";

  // Strip bracketed IPv6 with optional trailing port: "[2001:db8::1]:443" -> "2001:db8::1"
  if (cleaned.startsWith("[")) {
    const closeIdx = cleaned.indexOf("]");
    if (closeIdx > 1) {
      cleaned = cleaned.slice(1, closeIdx);
    } else {
      cleaned = cleaned.replace(/^\[|\]$/g, "");
    }
  } else {
    // Strip trailing port from IPv4:port (e.g. "1.2.3.4:5678" -> "1.2.3.4")
    const ipv4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(cleaned);
    if (ipv4Port) {
      cleaned = ipv4Port[1];
    }
  }

  cleaned = cleaned.split("%")[0].trim();
  if (!cleaned) return "local";
  if (!cleaned.includes(":")) return cleaned;

  const hextets = expandIpv6Hextets(cleaned);
  if (!hextets) return cleaned;

  // Map IPv4-mapped IPv6 (::ffff:a.b.c.d) onto the equivalent IPv4 bucket
  if (
    hextets[0] === "0000" &&
    hextets[1] === "0000" &&
    hextets[2] === "0000" &&
    hextets[3] === "0000" &&
    hextets[4] === "0000" &&
    hextets[5] === "ffff"
  ) {
    const hi = parseInt(hextets[6], 16);
    const lo = parseInt(hextets[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  // Group IPv6 clients by /64 prefix so host-ID rotation within a /64 cannot flood or bypass rate limits
  return `${hextets.slice(0, 4).join(":")}::/64`;
}

export async function readBoundedJson(
  req: Request,
  maxBytes = 256 * 1024,
  opts?: { allowEmpty?: boolean }
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const clHdr = req.headers.get("Content-Length");
  if (clHdr) {
    const cl = Number(clHdr);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, status: 413, error: "请求体过大，超出安全限制" };
    }
  }
  let text: string;
  try {
    if (req.body && typeof req.body.getReader === "function") {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, status: 413, error: "请求体过大，超出安全限制" };
          }
          chunks.push(value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore if stream already closed/cancelled
        }
      }
      if (chunks.length === 0) {
        text = "";
      } else if (chunks.length === 1) {
        text = decoder.decode(chunks[0]);
      } else {
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        text = decoder.decode(merged);
      }
    } else {
      text = await req.text();
      if (encoder.encode(text).byteLength > maxBytes) {
        return { ok: false, status: 413, error: "请求体过大，超出安全限制" };
      }
    }
  } catch {
    return { ok: false, status: 400, error: "读取请求体失败" };
  }
  if (opts?.allowEmpty && text.trim() === "") {
    return { ok: true, data: {} };
  }
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, error: "请求体不是合法的 JSON" };
  }
}

export async function readBoundedPrefixText(
  resp: Response,
  maxBytes = 64 * 1024
): Promise<string> {
  if (maxBytes <= 0) {
    await resp.body?.cancel().catch(() => undefined);
    return "";
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (totalBytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - totalBytes;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already closed/cancelled
      }
    }
    if (chunks.length === 0) return "";
    let buf: Uint8Array;
    if (chunks.length === 1) {
      buf = chunks[0];
    } else {
      buf = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    // When truncated at maxBytes, decode with { stream: true } on a fresh decoder so any
    // split trailing multi-byte UTF-8 sequence is cleanly dropped instead of emitting U+FFFD.
    return truncated ? new TextDecoder().decode(buf, { stream: true }) : new TextDecoder().decode(buf);
  }
  const text = await resp.text();
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

export function getClientIp(req: Request): string {
  const cfIp = (req.headers.get("CF-Connecting-IP") || "").trim();
  if (cfIp) return normalizeRateLimitIp(cfIp);
  const xff = (req.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
  if (xff) return normalizeRateLimitIp(xff);
  return "local";
}

function pruneAttemptMap(map: Map<string, LoginAttemptRecord>, nowMs: number): void {
  if (map.size < MAX_TRACKED_LOGIN_IPS / 2) return;
  for (const [k, rec] of map) {
    if (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > LOGIN_WINDOW_MS) {
      map.delete(k);
    }
  }
  if (map.size >= MAX_TRACKED_LOGIN_IPS) {
    // Prefer evicting non-locked entries first so IP flooding cannot evict actively locked attackers
    for (const [k, rec] of map) {
      if (map.size < MAX_TRACKED_LOGIN_IPS) break;
      if (rec.lockedUntil <= nowMs) {
        map.delete(k);
      }
    }
  }
  while (map.size >= MAX_TRACKED_LOGIN_IPS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function checkAttemptRateLimit(
  map: Map<string, LoginAttemptRecord>,
  ip: string,
  nowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const rec = map.get(ip);
  if (!rec) return { allowed: true, retryAfterSec: 0 };
  if (rec.lockedUntil > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - nowMs) / 1000)),
    };
  }
  if (nowMs - rec.windowStart > LOGIN_WINDOW_MS) {
    map.delete(ip);
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordAttemptFailure(
  map: Map<string, LoginAttemptRecord>,
  ip: string,
  nowMs: number
): { locked: boolean; retryAfterSec: number; remainingAttempts: number } {
  pruneAttemptMap(map, nowMs);
  let rec = map.get(ip);
  if (!rec || (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > LOGIN_WINDOW_MS)) {
    rec = { failures: 0, windowStart: nowMs, lockedUntil: 0 };
  }
  rec.failures += 1;
  if (rec.failures >= LOGIN_MAX_FAILURES) {
    rec.lockedUntil = nowMs + LOGIN_LOCK_MS;
    map.set(ip, rec);
    return {
      locked: true,
      retryAfterSec: Math.ceil(LOGIN_LOCK_MS / 1000),
      remainingAttempts: 0,
    };
  }
  map.set(ip, rec);
  return {
    locked: false,
    retryAfterSec: 0,
    remainingAttempts: Math.max(0, LOGIN_MAX_FAILURES - rec.failures),
  };
}

export function checkLoginRateLimit(
  ip: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  return checkAttemptRateLimit(loginAttempts, ip, nowMs);
}

export function recordLoginFailure(
  ip: string,
  nowMs = Date.now()
): { locked: boolean; retryAfterSec: number; remainingAttempts: number } {
  return recordAttemptFailure(loginAttempts, ip, nowMs);
}

export function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip);
}

export function checkSensitiveActionRateLimit(
  ip: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  return checkAttemptRateLimit(sensitiveActionAttempts, ip, nowMs);
}

export function recordSensitiveActionFailure(
  ip: string,
  nowMs = Date.now()
): { locked: boolean; retryAfterSec: number; remainingAttempts: number } {
  return recordAttemptFailure(sensitiveActionAttempts, ip, nowMs);
}

export function clearSensitiveActionFailures(ip: string): void {
  sensitiveActionAttempts.delete(ip);
}

export function consumePasskeyChallengeQuota(
  ip: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  if (passkeyOptionQuotas.size >= MAX_TRACKED_LOGIN_IPS / 2) {
    for (const [k, rec] of passkeyOptionQuotas) {
      if (nowMs - rec.windowStart > PASSKEY_OPT_WINDOW_MS) {
        passkeyOptionQuotas.delete(k);
      }
    }
    while (passkeyOptionQuotas.size >= MAX_TRACKED_LOGIN_IPS) {
      const oldestKey = passkeyOptionQuotas.keys().next().value;
      if (oldestKey === undefined) break;
      passkeyOptionQuotas.delete(oldestKey);
    }
  }
  const existing = passkeyOptionQuotas.get(ip);
  if (!existing || nowMs - existing.windowStart > PASSKEY_OPT_WINDOW_MS) {
    passkeyOptionQuotas.set(ip, { count: 1, windowStart: nowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= PASSKEY_OPT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((existing.windowStart + PASSKEY_OPT_WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  existing.count += 1;
  passkeyOptionQuotas.set(ip, existing);
  return { allowed: true, retryAfterSec: 0 };
}

export function resetLoginRateLimiterForTest(): void {
  loginAttempts.clear();
  sensitiveActionAttempts.clear();
  passkeyOptionQuotas.clear();
}

export function isSameOriginRequest(
  req: Request,
  url: URL,
  requireOriginHeader = true
): boolean {
  const fetchSite = (req.headers.get("Sec-Fetch-Site") || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = (req.headers.get("Origin") || "").trim();
  if (!origin) {
    return !requireOriginHeader;
  }
  return origin === url.origin;
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bufToHex(buf);
}

export function randomHex(byteLen = 20): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return bufToHex(bytes.buffer);
}

function bufToHex(buf: ArrayBuffer): string {
  const arr = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function isLocalRequest(req?: Request): boolean {
  if (!req) return false;
  try {
    const host = new URL(req.url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function isAdminPasswordConfigured(env: Env): boolean {
  return (env.ADMIN_PASSWORD || "").trim().length > 0;
}

function getEffectivePassword(
  env: Env,
  allowDevFallback = false
): { password: string | null; isDefaultDev: boolean } {
  const configured = (env.ADMIN_PASSWORD || "").trim();
  if (configured.length > 0) {
    return { password: configured, isDefaultDev: false };
  }
  if (allowDevFallback) {
    return { password: DEV_FALLBACK_PASSWORD, isDefaultDev: true };
  }
  return { password: null, isDefaultDev: false };
}

function getSigningSecret(env: Env, allowDevFallback = false): string | null {
  const s = (env.SESSION_SECRET || "").trim();
  if (s.length > 0) return s;
  const { password } = getEffectivePassword(env, allowDevFallback);
  if (!password) return null;
  return `qp-hmac-v1:${password}`;
}

async function hmacSignHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return bufToHex(sig);
}

export async function verifyAdminPassword(
  env: Env,
  candidate: string,
  allowDevFallback = false
): Promise<boolean> {
  const { password } = getEffectivePassword(env, allowDevFallback);
  if (!password) return false;
  const [h1, h2] = await Promise.all([sha256Hex(password), sha256Hex(candidate || "")]);
  return timingSafeEqualStr(h1, h2);
}

export function isUsingDefaultDevPassword(env: Env, req?: Request): boolean {
  return !isAdminPasswordConfigured(env) && (req ? isLocalRequest(req) : true);
}

export async function createSessionCookie(
  env: Env,
  isHttps: boolean,
  allowDevFallback = false
): Promise<{ cookie: string; expiresAt: number }> {
  const secret = getSigningSecret(env, allowDevFallback);
  if (!secret) {
    throw new Error("ADMIN_PASSWORD is not configured");
  }
  const parsedTtl = Number((env.SESSION_TTL_HOURS || "").trim() || "720");
  const ttlHours =
    Number.isFinite(parsedTtl) && parsedTtl > 0
      ? Math.min(8760, Math.max(1, Math.floor(parsedTtl)))
      : 720;
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + ttlHours * 3600;
  const nonce = randomHex(12);
  const body = `${expiresAt}.${nonce}`;
  const sig = await hmacSignHex(secret, body);
  const token = `${body}.${sig}`;
  const maxAge = ttlHours * 3600;
  const secureFlag = isHttps ? "; Secure" : "";
  const cookie = `${COOKIE_NAME}=${token}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Strict${secureFlag}`;
  return { cookie, expiresAt };
}

export function clearSessionCookie(isHttps: boolean): string {
  const secureFlag = isHttps ? "; Secure" : "";
  return `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict${secureFlag}`;
}

export async function isAdminAuthenticated(req: Request, env: Env): Promise<boolean> {
  const secret = getSigningSecret(env, isLocalRequest(req));
  if (!secret) return false;

  const cookieHdr = req.headers.get("Cookie") || "";
  const prefix = `${COOKIE_NAME}=`;
  const candidates = cookieHdr
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(prefix))
    .slice(0, 16);
  if (candidates.length === 0) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  // Check every matching cookie so a sibling subdomain's bogus qp_session cookie cannot shadow the valid one
  for (const match of candidates) {
    const raw = match.slice(prefix.length).trim();
    const parts = raw.split(".");
    if (parts.length !== 3) continue;

    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= nowSec || !nonce || !sig) {
      continue;
    }

    const expected = await hmacSignHex(secret, `${expStr}.${nonce}`);
    if (timingSafeEqualStr(expected, sig)) {
      return true;
    }
  }
  return false;
}

export function extractBearerToken(req: Request): string {
  const auth = req.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return (req.headers.get("X-QP-Token") || "").trim();
}

// ---------------- AES-256-GCM Secret Vault (Panel Credentials) ----------------

const VAULT_PREFIX = "v1:";

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function getVaultKeyMaterial(env: Env, allowDevFallback = false): string | null {
  const sessionSecret = (env.SESSION_SECRET || "").trim();
  if (sessionSecret.length > 0) {
    return `qp-vault-aes256gcm-v1:session:${sessionSecret}`;
  }
  const adminPassword = (env.ADMIN_PASSWORD || "").trim();
  if (adminPassword.length > 0) {
    return `qp-vault-aes256gcm-v1:admin:${adminPassword}`;
  }
  if (allowDevFallback) {
    return `qp-vault-aes256gcm-v1:dev:${DEV_FALLBACK_PASSWORD}`;
  }
  return null;
}

export function hasVaultMasterKey(env: Env, allowDevFallback = false): boolean {
  return getVaultKeyMaterial(env, allowDevFallback) !== null;
}

async function importVaultAesKey(
  env: Env,
  usage: "encrypt" | "decrypt",
  allowDevFallback = false
): Promise<CryptoKey | null> {
  const material = getVaultKeyMaterial(env, allowDevFallback);
  if (!material) return null;
  const keyBytes = await crypto.subtle.digest("SHA-256", encoder.encode(material));
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [usage]);
}

export async function encryptVaultSecret(
  env: Env,
  plaintext: string,
  allowDevFallback = false
): Promise<string> {
  const key = await importVaultAesKey(env, "encrypt", allowDevFallback);
  if (!key) {
    throw new Error("未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证");
  }
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext)
  );
  return `${VAULT_PREFIX}${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipherBuf))}`;
}

export async function decryptVaultSecret(
  env: Env,
  encoded: string,
  allowDevFallback = false
): Promise<{ ok: true; value: string } | { ok: false; reason: "missing_key" | "corrupt_or_key_changed" }> {
  if (!encoded || !encoded.startsWith(VAULT_PREFIX)) {
    return { ok: false, reason: "corrupt_or_key_changed" };
  }
  const parts = encoded.slice(VAULT_PREFIX.length).split(".");
  if (parts.length !== 2) {
    return { ok: false, reason: "corrupt_or_key_changed" };
  }
  const iv = fromBase64Url(parts[0]);
  const cipher = fromBase64Url(parts[1]);
  if (!iv || iv.length !== 12 || !cipher || cipher.length < 16) {
    return { ok: false, reason: "corrupt_or_key_changed" };
  }
  const key = await importVaultAesKey(env, "decrypt", allowDevFallback);
  if (!key) {
    return { ok: false, reason: "missing_key" };
  }
  try {
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipher as BufferSource
    );
    return { ok: true, value: decoder.decode(plainBuf) };
  } catch {
    return { ok: false, reason: "corrupt_or_key_changed" };
  }
}
