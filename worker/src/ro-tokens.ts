import {
  extractBearerToken,
  getClientIp,
  randomHex,
  sha256Hex,
  timingSafeEqualStr,
} from "./auth";
import type { Env } from "./types";

const KV_RO_TOKENS_KEY = "readonly_tokens";
export const MAX_READONLY_TOKENS = 8;

const RO_TOKEN_REGEX = /^qpro_[a-f0-9]{48}$/;
const RO_WINDOW_MS = 10 * 60 * 1000;
const RO_LOCK_MS = 10 * 60 * 1000;
const RO_MAX_FAILURES = 20;
const MAX_TRACKED_RO_IPS = 2048;

interface RoAttemptRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

const roTokenAttempts = new Map<string, RoAttemptRecord>();

export const MAX_SCOPED_SERVER_IDS = 64;
const SERVER_ID_REGEX = /^[a-z0-9-]{1,64}$/;

export function sanitizeAllowedServerIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim().toLowerCase();
    if (!SERVER_ID_REGEX.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_SCOPED_SERVER_IDS) break;
  }
  return out;
}

export interface StoredReadOnlyToken {
  id: string;
  label: string;
  hint: string;
  token_hash: string;
  include_notes: boolean;
  allowed_server_ids?: string[];
  created_at: number;
  expires_at?: number | null;
}

export interface PublicReadOnlyToken {
  id: string;
  label: string;
  hint: string;
  include_notes: boolean;
  allowed_server_ids: string[];
  created_at: number;
  expires_at: number | null;
}

export interface ReadOnlyAuthScope {
  id: string;
  label: string;
  includeNotes: boolean;
  allowedServerIds: string[];
}

export type VerifyReadOnlyResult =
  | { ok: true; scope: ReadOnlyAuthScope }
  | { ok: false; kind: "none" | "invalid" | "expired" }
  | { ok: false; kind: "rate_limited"; retryAfterSec: number };

function pruneRoAttempts(nowMs: number): void {
  if (roTokenAttempts.size < MAX_TRACKED_RO_IPS / 2) return;
  for (const [k, rec] of roTokenAttempts) {
    if (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > RO_WINDOW_MS) {
      roTokenAttempts.delete(k);
    }
  }
  if (roTokenAttempts.size >= MAX_TRACKED_RO_IPS) {
    for (const [k, rec] of roTokenAttempts) {
      if (roTokenAttempts.size < MAX_TRACKED_RO_IPS) break;
      if (rec.lockedUntil <= nowMs) roTokenAttempts.delete(k);
    }
  }
  while (roTokenAttempts.size >= MAX_TRACKED_RO_IPS) {
    const oldest = roTokenAttempts.keys().next().value;
    if (oldest === undefined) break;
    roTokenAttempts.delete(oldest);
  }
}

function checkRoRateLimit(ip: string, nowMs: number): { allowed: boolean; retryAfterSec: number } {
  const rec = roTokenAttempts.get(ip);
  if (!rec) return { allowed: true, retryAfterSec: 0 };
  if (rec.lockedUntil > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - nowMs) / 1000)),
    };
  }
  if (nowMs - rec.windowStart > RO_WINDOW_MS) {
    roTokenAttempts.delete(ip);
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordRoFailure(ip: string, nowMs: number): void {
  pruneRoAttempts(nowMs);
  let rec = roTokenAttempts.get(ip);
  if (!rec || (rec.lockedUntil <= nowMs && nowMs - rec.windowStart > RO_WINDOW_MS)) {
    rec = { failures: 0, windowStart: nowMs, lockedUntil: 0 };
  }
  rec.failures += 1;
  if (rec.failures >= RO_MAX_FAILURES) {
    rec.lockedUntil = nowMs + RO_LOCK_MS;
  }
  roTokenAttempts.set(ip, rec);
}

export function resetRoTokenRateLimiterForTest(): void {
  roTokenAttempts.clear();
}

/**
 * Strictly parses an `Authorization: Bearer qpro_<48 hex>` header.
 * Returns null immediately on any non-matching prefix/format so invalid traffic incurs 0 D1 reads.
 */
export function parseReadOnlyBearer(req: Request): string | null {
  const token = extractBearerToken(req);
  if (!token || !RO_TOKEN_REGEX.test(token)) return null;
  return token;
}

export async function loadStoredReadOnlyTokens(env: Env): Promise<StoredReadOnlyToken[]> {
  try {
    const row = await env.DB.prepare("SELECT value FROM kv_meta WHERE key = ?")
      .bind(KV_RO_TOKENS_KEY)
      .first<{ value: string }>();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: StoredReadOnlyToken[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Partial<StoredReadOnlyToken>;
      if (
        typeof obj.id !== "string" ||
        !obj.id.trim() ||
        typeof obj.token_hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(obj.token_hash)
      ) {
        continue;
      }
      const rawExpires = obj.expires_at;
      const expiresAt =
        typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0
          ? Math.floor(rawExpires)
          : null;
      out.push({
        id: obj.id.trim(),
        label: typeof obj.label === "string" ? obj.label.trim().slice(0, 48) : "Read-Only Token",
        hint: typeof obj.hint === "string" ? obj.hint.trim().slice(0, 24) : "qpro_...",
        token_hash: obj.token_hash,
        include_notes: Boolean(obj.include_notes),
        allowed_server_ids: sanitizeAllowedServerIds(obj.allowed_server_ids),
        created_at: Number(obj.created_at || 0) || 0,
        expires_at: expiresAt,
      });
    }
    return out.slice(0, MAX_READONLY_TOKENS);
  } catch {
    return [];
  }
}

export function toPublicReadOnlyTokens(list: StoredReadOnlyToken[]): PublicReadOnlyToken[] {
  return list.map((t) => ({
    id: t.id,
    label: t.label,
    hint: t.hint,
    include_notes: Boolean(t.include_notes),
    allowed_server_ids: sanitizeAllowedServerIds(t.allowed_server_ids),
    created_at: t.created_at,
    expires_at:
      typeof t.expires_at === "number" && Number.isFinite(t.expires_at) && t.expires_at > 0
        ? Math.floor(t.expires_at)
        : null,
  }));
}

async function saveStoredReadOnlyTokens(
  env: Env,
  list: StoredReadOnlyToken[],
  nowSec: number
): Promise<void> {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)"
  )
    .bind(KV_RO_TOKENS_KEY, JSON.stringify(list), nowSec)
    .run();
}

/**
 * Verifies a `qpro_` read-only bearer token:
 * - Zero D1 reads if header is absent or fails strict `^qpro_[a-f0-9]{48}$` pre-check.
 * - Zero D1 reads when caller IP is rate-limited (20 failures / 10m -> 10m lock).
 * - Zero D1 writes on every request (intentionally omits `last_used_at` to preserve D1 free tier).
 */
export async function verifyReadOnlyToken(
  req: Request,
  env: Env,
  nowMs = Date.now()
): Promise<VerifyReadOnlyResult> {
  const rawToken = parseReadOnlyBearer(req);
  if (!rawToken) {
    return { ok: false, kind: "none" };
  }

  const ip = getClientIp(req);
  const limit = checkRoRateLimit(ip, nowMs);
  if (!limit.allowed) {
    return { ok: false, kind: "rate_limited", retryAfterSec: limit.retryAfterSec };
  }

  const stored = await loadStoredReadOnlyTokens(env);
  if (stored.length === 0) {
    recordRoFailure(ip, nowMs);
    return { ok: false, kind: "invalid" };
  }

  const candHash = await sha256Hex(rawToken);
  let matched: StoredReadOnlyToken | null = null;
  for (const item of stored) {
    if (timingSafeEqualStr(candHash, item.token_hash)) {
      matched = item;
    }
  }

  if (!matched) {
    recordRoFailure(ip, nowMs);
    return { ok: false, kind: "invalid" };
  }

  roTokenAttempts.delete(ip);
  const nowSec = Math.floor(nowMs / 1000);
  if (
    typeof matched.expires_at === "number" &&
    Number.isFinite(matched.expires_at) &&
    matched.expires_at > 0 &&
    matched.expires_at <= nowSec
  ) {
    return { ok: false, kind: "expired" };
  }

  return {
    ok: true,
    scope: {
      id: matched.id,
      label: matched.label,
      includeNotes: Boolean(matched.include_notes),
      allowedServerIds: sanitizeAllowedServerIds(matched.allowed_server_ids),
    },
  };
}

export async function createReadOnlyToken(
  env: Env,
  opts: { label?: string; includeNotes?: boolean; allowedServerIds?: unknown; ttlDays?: unknown }
): Promise<
  | {
      ok: true;
      token: string;
      item: PublicReadOnlyToken;
      tokens: PublicReadOnlyToken[];
    }
  | { ok: false; status: number; error: string }
> {
  const existing = await loadStoredReadOnlyTokens(env);
  if (existing.length >= MAX_READONLY_TOKENS) {
    return {
      ok: false,
      status: 400,
      error: `最多仅支持同时保留 ${MAX_READONLY_TOKENS} 个只读令牌，请先吊销不再使用的令牌`,
    };
  }

  let ttlDays = 0;
  if (opts.ttlDays !== undefined && opts.ttlDays !== null && opts.ttlDays !== "") {
    const parsedTtl = Number(opts.ttlDays);
    if (!Number.isFinite(parsedTtl) || parsedTtl < 0 || parsedTtl > 365 || !Number.isInteger(parsedTtl)) {
      return {
        ok: false,
        status: 400,
        error: "只读令牌有效期需为 0（长期有效）或 1 ~ 365 天之间的整数",
      };
    }
    ttlDays = parsedTtl;
  }

  const cleanLabel = (opts.label || "").trim().slice(0, 40) || "iOS Scriptable";
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = ttlDays > 0 ? nowSec + ttlDays * 86400 : null;
  const id = randomHex(8);
  const rawToken = `qpro_${randomHex(24)}`; // 48 hex chars = 192-bit entropy
  const tokenHash = await sha256Hex(rawToken);
  const hint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;

  const allowedServerIds = sanitizeAllowedServerIds(opts.allowedServerIds);
  const entry: StoredReadOnlyToken = {
    id,
    label: cleanLabel,
    hint,
    token_hash: tokenHash,
    include_notes: Boolean(opts.includeNotes),
    allowed_server_ids: allowedServerIds,
    created_at: nowSec,
    expires_at: expiresAt,
  };
  const nextList = [...existing, entry];
  await saveStoredReadOnlyTokens(env, nextList, nowSec);

  const pubItem: PublicReadOnlyToken = {
    id: entry.id,
    label: entry.label,
    hint: entry.hint,
    include_notes: entry.include_notes,
    allowed_server_ids: allowedServerIds,
    created_at: entry.created_at,
    expires_at: expiresAt,
  };

  return {
    ok: true,
    token: rawToken, // Displayed ONCE on creation!
    item: pubItem,
    tokens: toPublicReadOnlyTokens(nextList),
  };
}

export async function deleteReadOnlyToken(
  env: Env,
  tokenId: string
): Promise<{
  ok: boolean;
  removed?: PublicReadOnlyToken;
  tokens: PublicReadOnlyToken[];
}> {
  const existing = await loadStoredReadOnlyTokens(env);
  const target = existing.find((t) => t.id === tokenId);
  if (!target) {
    return { ok: false, tokens: toPublicReadOnlyTokens(existing) };
  }
  const nextList = existing.filter((t) => t.id !== tokenId);
  const nowSec = Math.floor(Date.now() / 1000);
  await saveStoredReadOnlyTokens(env, nextList, nowSec);
  return {
    ok: true,
    removed: {
      id: target.id,
      label: target.label,
      hint: target.hint,
      include_notes: target.include_notes,
      allowed_server_ids: sanitizeAllowedServerIds(target.allowed_server_ids),
      created_at: target.created_at,
      expires_at:
        typeof target.expires_at === "number" && Number.isFinite(target.expires_at) && target.expires_at > 0
          ? Math.floor(target.expires_at)
          : null,
    },
    tokens: toPublicReadOnlyTokens(nextList),
  };
}
