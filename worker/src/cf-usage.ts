import {
  decryptVaultSecret,
  encryptVaultSecret,
  hasVaultMasterKey,
  readBoundedPrefixText,
} from "./auth";
import { redactSecrets } from "./notify";
import type { Env } from "./types";

const KV_CF_USAGE_KEY = "cf_usage_config";
const CF_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const CF_USAGE_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute Isolate cache
const CF_USAGE_TIMEOUT_MS = 8000;

export const CF_FREE_D1_READS_LIMIT = 5_000_000;
export const CF_FREE_D1_WRITES_LIMIT = 100_000;
export const CF_FREE_WORKER_REQUESTS_LIMIT = 100_000;

export interface StoredCfUsageConfig {
  enabled: boolean;
  accountId: string;
  databaseId: string;
  scriptName: string;
  tokenEnc?: string;
  tokenHint?: string;
}

export interface PublicCfUsageConfig {
  enabled: boolean;
  accountId: string;
  databaseId: string;
  scriptName: string;
  has_token: boolean;
  token_hint: string;
  token_decrypt_error: boolean;
}

export interface CfUsageMetrics {
  date_utc: string;
  fetched_at: number;
  cached: boolean;
  d1_rows_read: number;
  d1_rows_read_limit: number;
  d1_reads_pct: number;
  d1_rows_written: number;
  d1_rows_written_limit: number;
  d1_writes_pct: number;
  d1_read_queries: number;
  d1_write_queries: number;
  worker_requests: number;
  worker_requests_limit: number;
  worker_requests_pct: number;
  worker_errors: number;
}

export interface CfUsageResponsePayload {
  ok: true;
  enabled: boolean;
  configured: boolean;
  config: PublicCfUsageConfig;
  usage: CfUsageMetrics | null;
  error?: string;
}

interface CfUsageCacheEntry {
  signature: string;
  expiresAtMs: number;
  usage: CfUsageMetrics;
}

let cfUsageCache: CfUsageCacheEntry | null = null;
let testFetchOverride: typeof fetch | null = null;

export function setCfUsageFetchForTest(fn: typeof fetch | null): void {
  testFetchOverride = fn;
}

export function resetCfUsageCacheForTest(): void {
  cfUsageCache = null;
}

export function validateCfAccountId(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed) return { ok: true, value: "" };
  if (!/^[a-f0-9]{32}$/.test(trimmed)) {
    return { ok: false, error: "Cloudflare Account ID 格式无效（需为 32 位十六进制字符串）" };
  }
  return { ok: true, value: trimmed };
}

export function validateCfDatabaseId(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed) return { ok: true, value: "" };
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(trimmed)) {
    return { ok: false, error: "D1 Database ID 格式无效（留空汇总全账号，或填写标准 UUID）" };
  }
  return { ok: true, value: trimmed };
}

export function validateCfScriptName(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, value: "" };
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(trimmed)) {
    return { ok: false, error: "Worker 脚本名称格式无效（仅支持字母、数字、连字符与下划线）" };
  }
  return { ok: true, value: trimmed };
}

export function validateCfApiToken(
  raw: string
): { ok: true; value: string; hint: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Cloudflare API Token 不能为空" };
  }
  if (trimmed.length < 20 || trimmed.length > 256 || /[\r\n\s]/.test(trimmed)) {
    return { ok: false, error: "Cloudflare API Token 格式无效（长度需 20 ~ 256 字符且不含空白）" };
  }
  return { ok: true, value: trimmed, hint: `...${trimmed.slice(-4)}` };
}

function defaultStoredConfig(): StoredCfUsageConfig {
  return {
    enabled: false,
    accountId: "",
    databaseId: "",
    scriptName: "",
  };
}

export async function loadStoredCfUsageConfig(env: Env): Promise<StoredCfUsageConfig> {
  try {
    const row = await env.DB.prepare("SELECT value FROM kv_meta WHERE key = ?")
      .bind(KV_CF_USAGE_KEY)
      .first<{ value: string }>();
    if (!row?.value) return defaultStoredConfig();
    const parsed = JSON.parse(row.value) as Partial<StoredCfUsageConfig>;
    const out: StoredCfUsageConfig = {
      enabled: Boolean(parsed.enabled),
      accountId: typeof parsed.accountId === "string" ? parsed.accountId.trim().toLowerCase() : "",
      databaseId: typeof parsed.databaseId === "string" ? parsed.databaseId.trim().toLowerCase() : "",
      scriptName: typeof parsed.scriptName === "string" ? parsed.scriptName.trim() : "",
    };
    if (typeof parsed.tokenEnc === "string" && parsed.tokenEnc.trim()) {
      out.tokenEnc = parsed.tokenEnc.trim();
      out.tokenHint = typeof parsed.tokenHint === "string" ? parsed.tokenHint.trim() : "";
    }
    return out;
  } catch {
    return defaultStoredConfig();
  }
}

async function resolveCfUsageState(
  env: Env,
  allowDevFallback: boolean
): Promise<{
  stored: StoredCfUsageConfig;
  publicConfig: PublicCfUsageConfig;
  apiToken: string;
}> {
  const stored = await loadStoredCfUsageConfig(env);
  let apiToken = "";
  let tokenDecryptError = false;
  if (stored.tokenEnc) {
    const dec = await decryptVaultSecret(env, stored.tokenEnc, allowDevFallback);
    if (dec.ok && dec.value.trim()) {
      apiToken = dec.value.trim();
    } else {
      tokenDecryptError = true;
    }
  }
  return {
    stored,
    apiToken,
    publicConfig: {
      enabled: stored.enabled,
      accountId: stored.accountId,
      databaseId: stored.databaseId,
      scriptName: stored.scriptName,
      has_token: Boolean(apiToken),
      token_hint: apiToken ? stored.tokenHint || "" : "",
      token_decrypt_error: tokenDecryptError,
    },
  };
}

export async function updateCfUsageConfig(
  env: Env,
  body: {
    enabled?: unknown;
    accountId?: unknown;
    databaseId?: unknown;
    scriptName?: unknown;
    apiToken?: unknown;
    clearToken?: unknown;
  },
  allowDevFallback: boolean
): Promise<
  | { ok: true; config: PublicCfUsageConfig }
  | { ok: false; status: number; error: string }
> {
  const cur = await loadStoredCfUsageConfig(env);

  let nextAccountId = cur.accountId;
  if (body.accountId !== undefined) {
    if (typeof body.accountId !== "string") {
      return { ok: false, status: 400, error: "Account ID 必须是字符串" };
    }
    const r = validateCfAccountId(body.accountId);
    if (!r.ok) return { ok: false, status: 400, error: r.error };
    nextAccountId = r.value;
  }

  let nextDatabaseId = cur.databaseId;
  if (body.databaseId !== undefined) {
    if (typeof body.databaseId !== "string") {
      return { ok: false, status: 400, error: "D1 Database ID 必须是字符串" };
    }
    const r = validateCfDatabaseId(body.databaseId);
    if (!r.ok) return { ok: false, status: 400, error: r.error };
    nextDatabaseId = r.value;
  }

  let nextScriptName = cur.scriptName;
  if (body.scriptName !== undefined) {
    if (typeof body.scriptName !== "string") {
      return { ok: false, status: 400, error: "Worker 脚本名必须是字符串" };
    }
    const r = validateCfScriptName(body.scriptName);
    if (!r.ok) return { ok: false, status: 400, error: r.error };
    nextScriptName = r.value;
  }

  let nextTokenEnc = cur.tokenEnc;
  let nextTokenHint = cur.tokenHint;
  if (body.clearToken === true) {
    nextTokenEnc = undefined;
    nextTokenHint = undefined;
  } else if (body.apiToken !== undefined) {
    if (typeof body.apiToken !== "string") {
      return { ok: false, status: 400, error: "Cloudflare API Token 必须是字符串" };
    }
    if (body.apiToken.trim() !== "") {
      const tr = validateCfApiToken(body.apiToken);
      if (!tr.ok) return { ok: false, status: 400, error: tr.error };
      if (!hasVaultMasterKey(env, allowDevFallback)) {
        return {
          ok: false,
          status: 503,
          error: "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存 API Token",
        };
      }
      nextTokenEnc = await encryptVaultSecret(env, tr.value, allowDevFallback);
      nextTokenHint = tr.hint;
    }
  }

  const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : cur.enabled;
  const nextStored: StoredCfUsageConfig = {
    enabled: nextEnabled,
    accountId: nextAccountId,
    databaseId: nextDatabaseId,
    scriptName: nextScriptName,
    ...(nextTokenEnc ? { tokenEnc: nextTokenEnc, tokenHint: nextTokenHint || "" } : {}),
  };

  const nowSec = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)"
  )
    .bind(KV_CF_USAGE_KEY, JSON.stringify(nextStored), nowSec)
    .run();

  // Invalidate Isolate cache immediately after any config mutation
  cfUsageCache = null;

  const resolved = await resolveCfUsageState(env, allowDevFallback);
  return { ok: true, config: resolved.publicConfig };
}

function buildGraphqlQuery(hasDatabaseId: boolean, hasScriptName: boolean): string {
  const varDecls = [
    "$accountTag: string!",
    "$date: Date!",
    "$startIso: Time!",
    "$endIso: Time!",
  ];
  if (hasDatabaseId) varDecls.push("$databaseId: string!");
  if (hasScriptName) varDecls.push("$scriptName: string!");

  const d1Filter = hasDatabaseId
    ? "{ date_geq: $date, date_leq: $date, databaseId: $databaseId }"
    : "{ date_geq: $date, date_leq: $date }";
  const workerFilter = hasScriptName
    ? "{ datetime_geq: $startIso, datetime_leq: $endIso, scriptName: $scriptName }"
    : "{ datetime_geq: $startIso, datetime_leq: $endIso }";

  return `query QuietPulseDailyUsage(${varDecls.join(", ")}) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        d1AnalyticsAdaptiveGroups(limit: 100, filter: ${d1Filter}) {
          sum {
            readQueries
            writeQueries
            rowsRead
            rowsWritten
          }
        }
        workersInvocationsAdaptive(limit: 100, filter: ${workerFilter}) {
          sum {
            requests
            errors
          }
        }
      }
    }
  }`;
}

export async function queryCloudflareRealUsage(
  env: Env,
  opts: { force?: boolean; allowDevFallback?: boolean; nowMs?: number } = {}
): Promise<CfUsageResponsePayload> {
  const allowDev = opts.allowDevFallback ?? true;
  const nowMs = opts.nowMs ?? Date.now();
  const resolved = await resolveCfUsageState(env, allowDev);
  const cfg = resolved.publicConfig;
  const configured = Boolean(cfg.accountId && resolved.apiToken);

  if (!cfg.enabled) {
    return { ok: true, enabled: false, configured, config: cfg, usage: null };
  }
  if (!configured) {
    return {
      ok: true,
      enabled: true,
      configured: false,
      config: cfg,
      usage: null,
      error: cfg.token_decrypt_error
        ? "Cloudflare API Token 面板密文已失效，请重新保存"
        : "请先补齐 Cloudflare Account ID 与只读 Analytics API Token",
    };
  }

  const dateUtc = new Date(nowMs).toISOString().slice(0, 10);
  const signature = `${cfg.accountId}|${cfg.databaseId}|${cfg.scriptName}|${cfg.token_hint}|${dateUtc}`;

  if (!opts.force && cfUsageCache && cfUsageCache.signature === signature && cfUsageCache.expiresAtMs > nowMs) {
    return {
      ok: true,
      enabled: true,
      configured: true,
      config: cfg,
      usage: { ...cfUsageCache.usage, cached: true },
    };
  }

  const query = buildGraphqlQuery(Boolean(cfg.databaseId), Boolean(cfg.scriptName));
  const variables: Record<string, string> = {
    accountTag: cfg.accountId,
    date: dateUtc,
    startIso: `${dateUtc}T00:00:00Z`,
    endIso: `${dateUtc}T23:59:59Z`,
  };
  if (cfg.databaseId) variables.databaseId = cfg.databaseId;
  if (cfg.scriptName) variables.scriptName = cfg.scriptName;

  const fetchFn = testFetchOverride || fetch;
  try {
    const resp = await fetchFn(CF_GRAPHQL_ENDPOINT, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(CF_USAGE_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${resolved.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });

    const raw = await readBoundedPrefixText(resp, 64 * 1024);
    if (!resp.ok) {
      const safeMsg = redactSecrets(raw, [resolved.apiToken]).slice(0, 160);
      return {
        ok: true,
        enabled: true,
        configured: true,
        config: cfg,
        usage: null,
        error: `Cloudflare GraphQL 返回 HTTP ${resp.status}${safeMsg ? `: ${safeMsg}` : ""}`,
      };
    }

    const parsed = JSON.parse(raw) as {
      errors?: Array<{ message?: string }>;
      data?: {
        viewer?: {
          accounts?: Array<{
            d1AnalyticsAdaptiveGroups?: Array<{
              sum?: {
                readQueries?: number;
                writeQueries?: number;
                rowsRead?: number;
                rowsWritten?: number;
              };
            }>;
            workersInvocationsAdaptive?: Array<{
              sum?: {
                requests?: number;
                errors?: number;
              };
            }>;
          }>;
        };
      };
    };

    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const msg = redactSecrets(parsed.errors[0]?.message || "GraphQL 权限或查询错误", [
        resolved.apiToken,
      ]).slice(0, 180);
      return {
        ok: true,
        enabled: true,
        configured: true,
        config: cfg,
        usage: null,
        error: `Cloudflare GraphQL 错误（请确认 Token 已授予 Account Analytics: Read 权限）: ${msg}`,
      };
    }

    const account = parsed.data?.viewer?.accounts?.[0];
    let d1RowsRead = 0;
    let d1RowsWritten = 0;
    let d1ReadQueries = 0;
    let d1WriteQueries = 0;
    for (const g of account?.d1AnalyticsAdaptiveGroups || []) {
      d1RowsRead += Math.max(0, Number(g.sum?.rowsRead || 0));
      d1RowsWritten += Math.max(0, Number(g.sum?.rowsWritten || 0));
      d1ReadQueries += Math.max(0, Number(g.sum?.readQueries || 0));
      d1WriteQueries += Math.max(0, Number(g.sum?.writeQueries || 0));
    }

    let workerRequests = 0;
    let workerErrors = 0;
    for (const g of account?.workersInvocationsAdaptive || []) {
      workerRequests += Math.max(0, Number(g.sum?.requests || 0));
      workerErrors += Math.max(0, Number(g.sum?.errors || 0));
    }

    const usage: CfUsageMetrics = {
      date_utc: dateUtc,
      fetched_at: Math.floor(nowMs / 1000),
      cached: false,
      d1_rows_read: d1RowsRead,
      d1_rows_read_limit: CF_FREE_D1_READS_LIMIT,
      d1_reads_pct: Math.round((d1RowsRead / CF_FREE_D1_READS_LIMIT) * 10000) / 100,
      d1_rows_written: d1RowsWritten,
      d1_rows_written_limit: CF_FREE_D1_WRITES_LIMIT,
      d1_writes_pct: Math.round((d1RowsWritten / CF_FREE_D1_WRITES_LIMIT) * 10000) / 100,
      d1_read_queries: d1ReadQueries,
      d1_write_queries: d1WriteQueries,
      worker_requests: workerRequests,
      worker_requests_limit: CF_FREE_WORKER_REQUESTS_LIMIT,
      worker_requests_pct:
        Math.round((workerRequests / CF_FREE_WORKER_REQUESTS_LIMIT) * 10000) / 100,
      worker_errors: workerErrors,
    };

    cfUsageCache = {
      signature,
      expiresAtMs: nowMs + CF_USAGE_CACHE_TTL_MS,
      usage,
    };

    return {
      ok: true,
      enabled: true,
      configured: true,
      config: cfg,
      usage,
    };
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), [
      resolved.apiToken,
    ]).slice(0, 160);
    return {
      ok: true,
      enabled: true,
      configured: true,
      config: cfg,
      usage: null,
      error: `查询 Cloudflare Analytics 失败: ${safeErr}`,
    };
  }
}
