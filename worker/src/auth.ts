import type { Env } from "./types";

const COOKIE_NAME = "qp_session";
const DEV_FALLBACK_PASSWORD = "quietpulse-dev-admin";

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const MAX_TRACKED_LOGIN_IPS = 2048;

interface LoginAttemptRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

const loginAttempts = new Map<string, LoginAttemptRecord>();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function getClientIp(req: Request): string {
  const cfIp = (req.headers.get("CF-Connecting-IP") || "").trim();
  if (cfIp) return cfIp;
  const xff = (req.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
  if (xff) return xff;
  return "local";
}

function pruneLoginAttempts(nowMs: number): void {
  if (loginAttempts.size < MAX_TRACKED_LOGIN_IPS / 2) return;
  for (const [k, rec] of loginAttempts) {
    if (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > LOGIN_WINDOW_MS) {
      loginAttempts.delete(k);
    }
  }
  while (loginAttempts.size >= MAX_TRACKED_LOGIN_IPS) {
    const oldestKey = loginAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    loginAttempts.delete(oldestKey);
  }
}

export function checkLoginRateLimit(
  ip: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const rec = loginAttempts.get(ip);
  if (!rec) return { allowed: true, retryAfterSec: 0 };
  if (rec.lockedUntil > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - nowMs) / 1000)),
    };
  }
  if (nowMs - rec.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.delete(ip);
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(
  ip: string,
  nowMs = Date.now()
): { locked: boolean; retryAfterSec: number; remainingAttempts: number } {
  pruneLoginAttempts(nowMs);
  let rec = loginAttempts.get(ip);
  if (!rec || (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > LOGIN_WINDOW_MS)) {
    rec = { failures: 0, windowStart: nowMs, lockedUntil: 0 };
  }
  rec.failures += 1;
  if (rec.failures >= LOGIN_MAX_FAILURES) {
    rec.lockedUntil = nowMs + LOGIN_LOCK_MS;
    loginAttempts.set(ip, rec);
    return {
      locked: true,
      retryAfterSec: Math.ceil(LOGIN_LOCK_MS / 1000),
      remainingAttempts: 0,
    };
  }
  loginAttempts.set(ip, rec);
  return {
    locked: false,
    retryAfterSec: 0,
    remainingAttempts: Math.max(0, LOGIN_MAX_FAILURES - rec.failures),
  };
}

export function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip);
}

export function resetLoginRateLimiterForTest(): void {
  loginAttempts.clear();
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
  const ttlHours = Math.max(1, Number(env.SESSION_TTL_HOURS || "720"));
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
  const match = cookieHdr
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE_NAME}=`));
  if (!match) return false;

  const raw = match.slice(COOKIE_NAME.length + 1);
  const parts = raw.split(".");
  if (parts.length !== 3) return false;

  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(exp) || exp <= nowSec || !nonce || !sig) {
    return false;
  }

  const expected = await hmacSignHex(secret, `${expStr}.${nonce}`);
  return timingSafeEqualStr(expected, sig);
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

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): Uint8Array | null {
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
