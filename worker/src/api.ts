import {
  checkLoginRateLimit,
  checkSensitiveActionRateLimit,
  clearLoginFailures,
  clearSensitiveActionFailures,
  clearSessionCookie,
  consumePasskeyChallengeQuota,
  createSessionCookie,
  encryptVaultSecret,
  getClientIp,
  hasVaultMasterKey,
  isAdminPasswordConfigured,
  isLocalRequest,
  isUsingDefaultDevPassword,
  randomHex,
  readBoundedJson,
  recordLoginFailure,
  recordSensitiveActionFailure,
  sha256Hex,
  verifyAdminPassword,
} from "./auth";
import {
  HOURLY_RETENTION_SEC,
  WORKER_VERSION,
  bytesPerTrafficGB,
  computeBillableBytes,
  computeBillingCycleKey,
  computeCycleStartEpochSec,
  daysUntilExpiry,
  daysUntilNextReset,
  normalizeBillingCycleDays,
  normalizeBillingCycleType,
  normalizeTrafficUnitBase,
  normalizeTzOffsetMin,
  serverBillingCycleOpts,
} from "./billing";
import { dispatchWeeklyHealthDigest } from "./cron";
import { checkUpstreamRelease, getProjectMeta } from "./updates";
import {
  OFFICIAL_TELEGRAM_API_BASE,
  dispatchAlert,
  evaluateNotifyConfigStatus,
  isValidNotifyProvider,
  loadResolvedNotifyState,
  loadRuntimeNotifySettings,
  normalizeAlertLocale,
  normalizeCustomWebhookContentType,
  normalizeEmailTemplate,
  resolveNotifyStateFromRaw,
  sanitizeEmailHeader,
  validateBarkWebhookUrl,
  validateCustomReportOrigin,
  validateCustomWebhookHeaderName,
  validateCustomWebhookHeaderValue,
  validateCustomWebhookTemplate,
  validateCustomWebhookUrl,
  validateDingTalkWebhookUrl,
  validateDiscordWebhookUrl,
  validateFeishuWebhookUrl,
  validateNtfyAccessToken,
  validateNtfyTopicUrl,
  validateSigningSecret,
  validateTelegramApiBase,
  validateTelegramBotToken,
  validateTelegramChatId,
  validateWeComWebhookUrl,
  type ExtraVaultChannelKey,
  type StoredNotifySettings,
  type StoredVaultItem,
} from "./notify";
import {
  normalizeSmtpSecurity,
  validateSmtpHost,
  validateSmtpPassword,
  validateSmtpPort,
  validateSmtpSecurityForPort,
  validateSmtpUser,
} from "./smtp";
import {
  createLoginAssertionOptions,
  createRegistrationOptions,
  deleteStoredPasskey,
  derivePasskeyUserId,
  loadStoredPasskeys,
  resolveRpIdAndOrigin,
  toPublicPasskeyList,
  verifyAndStoreRegistration,
  verifyLoginAssertion,
} from "./passkey";
import {
  createReadOnlyToken,
  deleteReadOnlyToken,
  loadStoredReadOnlyTokens,
  toPublicReadOnlyTokens,
} from "./ro-tokens";
import {
  normalizeClockHHMM,
  parseClockHHMM,
  parseStoredAlertOverrides,
  parseStoredTags,
  sanitizeAlertOverrides,
  sanitizeServerTags,
} from "./governance";
import { queryCloudflareRealUsage, updateCfUsageConfig } from "./cf-usage";
import {
  HISTORY_CACHE_EMPTY_TTL_MS,
  HISTORY_CACHE_TTL_MS,
  getCachedHistoryPayload,
  invalidateServerHistoryCache,
  resetHistoryCacheForTest,
  setCachedHistoryPayload,
  type HistoryRange,
} from "./history-cache";
import type {
  BillingCycleHistoryRow,
  BillingCycleType,
  BillingMode,
  DiskMountItem,
  Env,
  ServerRow,
  SparkPoint,
} from "./types";

export { invalidateServerHistoryCache, resetHistoryCacheForTest };

const VALID_BILLING_MODES = new Set<BillingMode>(["bidirectional", "tx_only", "max_dir"]);
const VALID_BILLING_CYCLE_TYPES = new Set<BillingCycleType>(["monthly", "rolling_days"]);
const VALID_AUTO_RENEW_MONTHS = new Set<number>([0, 1, 2, 3, 6, 12, 24, 36]);

async function readJsonObject(
  req: Request,
  maxBytes = 64 * 1024,
  opts?: { allowEmpty?: boolean }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string }
> {
  const res = await readBoundedJson(req, maxBytes, opts);
  if (!res.ok) return res;
  if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
    return { ok: false, status: 400, error: "请求体不是合法的 JSON 对象" };
  }
  return { ok: true, data: res.data as Record<string, unknown> };
}

async function verifySensitiveActionPassword(
  req: Request,
  env: Env,
  rawPassword: unknown
): Promise<Response | null> {
  const clientIp = getClientIp(req);
  const limitCheck = checkSensitiveActionRateLimit(clientIp);
  if (!limitCheck.allowed) {
    const waitMin = Math.max(1, Math.ceil(limitCheck.retryAfterSec / 60));
    return Response.json(
      { ok: false, code: "RATE_LIMITED", error: `验证失败次数过多，请 ${waitMin} 分钟后再试` },
      { status: 429, headers: { "Retry-After": String(limitCheck.retryAfterSec) } }
    );
  }
  const isLocal = isLocalRequest(req);
  if (!isLocal && !isAdminPasswordConfigured(env)) {
    return Response.json(
      { ok: false, error: "生产环境尚未配置 ADMIN_PASSWORD" },
      { status: 503 }
    );
  }
  const candidate = typeof rawPassword === "string" ? rawPassword : "";
  if (!candidate) {
    return Response.json(
      { ok: false, code: "INVALID_PASSWORD", error: "请输入当前管理员口令以确认该敏感操作" },
      { status: 401 }
    );
  }
  const valid = await verifyAdminPassword(env, candidate, isLocal);
  if (!valid) {
    const failState = recordSensitiveActionFailure(clientIp);
    if (failState.locked) {
      const waitMin = Math.max(1, Math.ceil(failState.retryAfterSec / 60));
      return Response.json(
        {
          ok: false,
          code: "RATE_LIMITED",
          error: `口令连续错误过多，敏感操作已临时锁定 ${waitMin} 分钟`,
        },
        { status: 429, headers: { "Retry-After": String(failState.retryAfterSec) } }
      );
    }
    return Response.json(
      {
        ok: false,
        code: "INVALID_PASSWORD",
        error: `当前管理员口令不正确（还可尝试 ${failState.remainingAttempts} 次）`,
      },
      { status: 401 }
    );
  }
  clearSensitiveActionFailures(clientIp);
  return null;
}

function parseValidatedNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldLabel: string,
  integer = false
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: fallback };
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `${fieldLabel}必须是有效数字` };
  }
  const normalized = integer ? Math.floor(num) : num;
  return { ok: true, value: Math.max(min, Math.min(max, normalized)) };
}

function isValidExpiryDate(val: string): boolean {
  if (!val) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidEmailFormat(val: string): boolean {
  if (!val) return true;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(val);
}

function sanitizeNicList(input: string): string {
  return (input || "")
    .trim()
    .replace(/[^a-zA-Z0-9._,:-]+/g, "")
    .slice(0, 64);
}

function slugifyId(input: string): string {
  const clean = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || `node-${randomHex(3)}`;
}

function serializeServerForClient(s: ServerRow, nowSec: number) {
  const unitBase = normalizeTrafficUnitBase(s.traffic_unit_base);
  const tzOffsetMin = normalizeTzOffsetMin(s.billing_tz_offset_min);
  const cycleType = normalizeBillingCycleType(s.billing_cycle_type);
  const cycleDays = normalizeBillingCycleDays(s.billing_cycle_days);
  const anchorDate = (s.billing_anchor_date || "").trim();
  const cycleOpts = serverBillingCycleOpts(s);
  const cycleKey = computeBillingCycleKey(nowSec, s.billing_reset_day, tzOffsetMin, cycleOpts);
  const sameCycle = !s.current_cycle_key || s.current_cycle_key === cycleKey;
  const rxBytes = sameCycle ? s.cycle_rx_bytes : 0;
  const txBytes = sameCycle ? s.cycle_tx_bytes : 0;
  const billableBytes = computeBillableBytes(rxBytes, txBytes, s.billing_mode);
  const quotaBytes = Math.max(1, s.monthly_quota_gb * bytesPerTrafficGB(unitBase));
  const trafficPct = Math.min(100, Math.round((billableBytes / quotaBytes) * 1000) / 10);

  let sparkline: SparkPoint[] = [];
  try {
    const parsed = JSON.parse(s.sparkline_json || "[]");
    if (Array.isArray(parsed)) sparkline = parsed;
  } catch {
    sparkline = [];
  }

  let diskMounts: DiskMountItem[] = [];
  try {
    const parsedMounts = JSON.parse(s.disk_mounts_json || "[]");
    if (Array.isArray(parsedMounts)) diskMounts = parsedMounts;
  } catch {
    diskMounts = [];
  }

  let diskRoMounts: string[] = [];
  try {
    const parsedRo = JSON.parse(s.disk_ro_mounts_json || "[]");
    if (Array.isArray(parsedRo)) {
      diskRoMounts = parsedRo.filter((x): x is string => typeof x === "string" && x.length > 0);
    }
  } catch {
    diskRoMounts = [];
  }

  const rawMutedUntil = Number(s.muted_until || 0);
  const activeMutedUntil = rawMutedUntil > nowSec ? rawMutedUntil : 0;
  const rawOomKills = typeof s.oom_kills === "number" ? Math.floor(s.oom_kills) : -1;

  return {
    id: s.id,
    name: s.name,
    region_code: s.region_code,
    region_label: s.region_label,
    is_domestic: Boolean(s.is_domestic),
    token_hint: s.token_hint,
    sort_order: s.sort_order,
    primary_nic: s.primary_nic,
    billing_mode: s.billing_mode,
    billing_reset_day: s.billing_reset_day,
    billing_cycle_type: cycleType,
    billing_cycle_days: cycleDays,
    billing_anchor_date: anchorDate,
    monthly_quota_gb: s.monthly_quota_gb,
    traffic_unit_base: unitBase,
    billing_tz_offset_min: tzOffsetMin,
    exclude_from_total: Boolean(s.exclude_from_total),
    cycle_key: cycleKey,
    cycle_rx_bytes: rxBytes,
    cycle_tx_bytes: txBytes,
    cycle_billable_bytes: billableBytes,
    traffic_pct: trafficPct,
    days_until_reset: daysUntilNextReset(nowSec, s.billing_reset_day, tzOffsetMin, cycleOpts),
    expiry_date: s.expiry_date,
    days_until_expiry: daysUntilExpiry(s.expiry_date, nowSec, tzOffsetMin),
    price_label: s.price_label,
    auto_renew: Boolean(s.auto_renew),
    auto_renew_months: VALID_AUTO_RENEW_MONTHS.has(Number(s.auto_renew_months ?? 1))
      ? Number(s.auto_renew_months ?? 1)
      : 1,
    offline_threshold_sec: s.offline_threshold_sec,
    report_interval_sec: s.report_interval_sec,
    notes: s.notes,
    tags: parseStoredTags(s.tags_json),
    alert_overrides: parseStoredAlertOverrides(s.alert_overrides_json),
    muted_until: activeMutedUntil,

    status: s.status,
    os_info: s.os_info,
    kernel_info: s.kernel_info,
    arch: s.arch,
    cpu_cores: s.cpu_cores,
    cpu_model: s.cpu_model || "",
    virt_type: s.virt_type || "",
    agent_version: s.agent_version || "",
    boot_id: s.boot_id,
    uptime_sec: s.uptime_sec,
    cpu_pct: s.cpu_pct,
    cpu_steal_pct: Number(s.cpu_steal_pct || 0),
    cpu_iowait_pct: Number(s.cpu_iowait_pct || 0),
    resource_alert_mask: Number(s.resource_alert_mask || 0),
    oom_kills: rawOomKills >= 0 ? rawOomKills : 0,
    tcp_inuse: Math.max(0, Number(s.tcp_inuse || 0)),
    tcp_tw: Math.max(0, Number(s.tcp_tw || 0)),
    tcp_orphan: Math.max(0, Number(s.tcp_orphan || 0)),
    load_1: s.load_1,
    load_5: s.load_5,
    load_15: s.load_15 || 0,
    mem_used_bytes: s.mem_used_bytes,
    mem_total_bytes: s.mem_total_bytes,
    swap_used_bytes: s.swap_used_bytes,
    swap_total_bytes: s.swap_total_bytes,
    disk_used_bytes: s.disk_used_bytes,
    disk_total_bytes: s.disk_total_bytes,
    disk_inode_pct: Number(s.disk_inode_pct || 0),
    disk_ro_mounts: diskRoMounts,
    temp_c: typeof s.temp_c === "number" && Number.isFinite(s.temp_c) ? s.temp_c : null,
    disk_mounts: diskMounts,
    rx_rate_bps: s.rx_rate_bps,
    tx_rate_bps: s.tx_rate_bps,
    detected_nic: s.detected_nic,
    sparkline,
    last_seen_at: s.last_seen_at,
    offline_since: s.offline_since,
  };
}

export async function handleAuthLogin(req: Request, env: Env): Promise<Response> {
  const clientIp = getClientIp(req);
  const limitCheck = checkLoginRateLimit(clientIp);
  if (!limitCheck.allowed) {
    const waitMin = Math.max(1, Math.ceil(limitCheck.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `登录失败次数过多，请 ${waitMin} 分钟后再试` },
      {
        status: 429,
        headers: { "Retry-After": String(limitCheck.retryAfterSec) },
      }
    );
  }

  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data as { password?: unknown };

  const isLocal = isLocalRequest(req);
  if (!isLocal && !isAdminPasswordConfigured(env)) {
    return Response.json(
      {
        ok: false,
        error: "生产环境尚未设置 ADMIN_PASSWORD，请先在本机终端执行 npx wrangler secret put ADMIN_PASSWORD 设置管理员强口令。",
      },
      { status: 503 }
    );
  }

  const candidate = typeof body.password === "string" ? body.password : "";
  const valid = await verifyAdminPassword(env, candidate, isLocal);
  if (!valid) {
    const failState = recordLoginFailure(clientIp);
    if (failState.locked) {
      const waitMin = Math.max(1, Math.ceil(failState.retryAfterSec / 60));
      return Response.json(
        { ok: false, error: `口令连续错误过多，当前 IP 已临时锁定 ${waitMin} 分钟` },
        {
          status: 429,
          headers: { "Retry-After": String(failState.retryAfterSec) },
        }
      );
    }
    return Response.json(
      { ok: false, error: `管理员访问口令不正确（还可尝试 ${failState.remainingAttempts} 次）` },
      { status: 401 }
    );
  }

  clearLoginFailures(clientIp);
  const isHttps = new URL(req.url).protocol === "https:";
  const { cookie, expiresAt } = await createSessionCookie(env, isHttps, isLocal);
  return Response.json(
    {
      ok: true,
      expires_at: expiresAt,
      default_dev_password: isUsingDefaultDevPassword(env, req),
    },
    { headers: { "Set-Cookie": cookie } }
  );
}

export function handleAuthLogout(req: Request): Response {
  const isHttps = new URL(req.url).protocol === "https:";
  return Response.json(
    { ok: true },
    { headers: { "Set-Cookie": clearSessionCookie(isHttps) } }
  );
}

export async function handlePasskeyLoginOptions(req: Request, env: Env): Promise<Response> {
  const clientIp = getClientIp(req);
  const limitCheck = checkLoginRateLimit(clientIp);
  if (!limitCheck.allowed) {
    const waitMin = Math.max(1, Math.ceil(limitCheck.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `登录失败次数过多，请 ${waitMin} 分钟后再试` },
      { status: 429, headers: { "Retry-After": String(limitCheck.retryAfterSec) } }
    );
  }
  const quota = consumePasskeyChallengeQuota(clientIp);
  if (!quota.allowed) {
    const waitMin = Math.max(1, Math.ceil(quota.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `Passkey 请求过于频繁，请 ${waitMin} 分钟后再试` },
      { status: 429, headers: { "Retry-After": String(quota.retryAfterSec) } }
    );
  }
  const isLocal = isLocalRequest(req);
  if (!isLocal && !isAdminPasswordConfigured(env)) {
    return Response.json(
      { ok: false, error: "生产环境尚未配置 ADMIN_PASSWORD" },
      { status: 503 }
    );
  }
  const res = await createLoginAssertionOptions(req, env);
  if (!res.ok) {
    return Response.json(
      { ok: false, error: res.error },
      {
        status: res.status,
        ...(res.status === 429 ? { headers: { "Retry-After": "60" } } : {}),
      }
    );
  }
  return Response.json({ ok: true, challenge_id: res.challenge_id, options: res.options });
}

export async function handlePasskeyLoginVerify(req: Request, env: Env): Promise<Response> {
  const clientIp = getClientIp(req);
  const limitCheck = checkLoginRateLimit(clientIp);
  if (!limitCheck.allowed) {
    const waitMin = Math.max(1, Math.ceil(limitCheck.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `登录失败次数过多，请 ${waitMin} 分钟后再试` },
      { status: 429, headers: { "Retry-After": String(limitCheck.retryAfterSec) } }
    );
  }
  const isLocal = isLocalRequest(req);
  if (!isLocal && !isAdminPasswordConfigured(env)) {
    return Response.json(
      { ok: false, error: "生产环境尚未配置 ADMIN_PASSWORD" },
      { status: 503 }
    );
  }
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const verified = await verifyLoginAssertion(req, env, bodyRes.data);
  if (!verified.ok) {
    const failState = recordLoginFailure(clientIp);
    if (failState.locked) {
      const waitMin = Math.max(1, Math.ceil(failState.retryAfterSec / 60));
      return Response.json(
        { ok: false, error: `连续验证失败过多，当前 IP 已临时锁定 ${waitMin} 分钟` },
        { status: 429, headers: { "Retry-After": String(failState.retryAfterSec) } }
      );
    }
    return Response.json({ ok: false, error: verified.error }, { status: verified.status });
  }

  clearLoginFailures(clientIp);
  const isHttps = new URL(req.url).protocol === "https:";
  const { cookie, expiresAt } = await createSessionCookie(env, isHttps, isLocal);
  return Response.json(
    {
      ok: true,
      expires_at: expiresAt,
      credential_label: verified.credentialLabel,
      default_dev_password: isUsingDefaultDevPassword(env, req),
    },
    { headers: { "Set-Cookie": cookie } }
  );
}

async function buildPasskeyRpMeta(req?: Request): Promise<{ rp_id: string; user_id: string }> {
  if (!req) return { rp_id: "", user_id: "" };
  const rp = resolveRpIdAndOrigin(req);
  if (!rp.ok) return { rp_id: "", user_id: "" };
  return { rp_id: rp.rpId, user_id: await derivePasskeyUserId(rp.rpId) };
}

export async function handlePasskeysList(req: Request, env: Env): Promise<Response> {
  const [list, rpMeta] = await Promise.all([loadStoredPasskeys(env), buildPasskeyRpMeta(req)]);
  return Response.json({
    ok: true,
    rp_id: rpMeta.rp_id,
    user_id: rpMeta.user_id,
    passkeys: toPublicPasskeyList(list),
  });
}

export async function handlePasskeyRegisterOptions(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req, 16 * 1024, { allowEmpty: true });
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data;
  const pwdErr = await verifySensitiveActionPassword(
    req,
    env,
    body.current_password ?? body.password
  );
  if (pwdErr) return pwdErr;

  const label = typeof body.label === "string" ? body.label.trim() : "";
  const res = await createRegistrationOptions(req, env, label);
  if (!res.ok) {
    return Response.json(
      { ok: false, error: res.error },
      {
        status: res.status,
        ...(res.status === 429 ? { headers: { "Retry-After": "60" } } : {}),
      }
    );
  }
  return Response.json({ ok: true, challenge_id: res.challenge_id, options: res.options });
}

export async function handlePasskeyRegisterVerify(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const res = await verifyAndStoreRegistration(req, env, bodyRes.data);
  if (!res.ok) {
    return Response.json({ ok: false, error: res.error }, { status: res.status });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const newest = res.passkeys[res.passkeys.length - 1];
  await env.DB.prepare(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
     VALUES (?, 'system', 'QuietPulse 安全', 'system', 'info', '已绑定 WebAuthn Passkey 免密密钥', ?, 0, '')`
  )
    .bind(
      nowSec,
      `已新增硬件通行密钥「${newest?.label || "Passkey"}」(${newest?.hint || ""})，支持指纹 / Face ID / Windows Hello 免口令解锁面板。`
    )
    .run();
  const rpMeta = await buildPasskeyRpMeta(req);
  return Response.json({
    ok: true,
    rp_id: rpMeta.rp_id,
    user_id: rpMeta.user_id,
    passkeys: res.passkeys,
  });
}

export async function handlePasskeyDelete(
  credentialId: string,
  req: Request,
  env: Env
): Promise<Response> {
  const bodyRes = await readJsonObject(req, 16 * 1024, { allowEmpty: true });
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const pwdErr = await verifySensitiveActionPassword(
    req,
    env,
    bodyRes.data.current_password ?? bodyRes.data.password
  );
  if (pwdErr) return pwdErr;

  const [res, rpMeta] = await Promise.all([
    deleteStoredPasskey(env, credentialId),
    buildPasskeyRpMeta(req),
  ]);
  if (res.ok) {
    const nowSec = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, 'system', 'QuietPulse 安全', 'system', 'info', '已移除 WebAuthn Passkey 免密密钥', ?, 0, '')`
    )
      .bind(
        nowSec,
        `已通过管理员口令确认并移除硬件通行密钥「${res.removed?.label || "Passkey"}」(${res.removed?.hint || credentialId.slice(0, 10)})。`
      )
      .run();
  }
  return Response.json({
    ok: true,
    deleted: res.ok,
    rp_id: rpMeta.rp_id,
    user_id: rpMeta.user_id,
    passkeys: res.passkeys,
  });
}

export type OverviewAuthScope =
  | { role: "admin" }
  | { role: "readonly"; includeNotes: boolean; allowedServerIds?: string[] };

export async function handleOverview(
  env: Env,
  req?: Request,
  scope: OverviewAuthScope = { role: "admin" }
): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const allowDevKey = req ? isLocalRequest(req) : true;
  const isReadOnly = scope.role === "readonly";
  const allowedSet =
    scope.role === "readonly" && scope.allowedServerIds && scope.allowedServerIds.length > 0
      ? new Set(scope.allowedServerIds)
      : null;
  // Read ONLY `servers` + `kv_meta(notify_settings)` — avoids scanning `events` on every 30s dashboard poll
  const [srvRes, notifyState] = await Promise.all([
    env.DB.prepare("SELECT * FROM servers ORDER BY sort_order ASC, created_at ASC").all<ServerRow>(),
    loadResolvedNotifyState(env, allowDevKey),
  ]);

  const filteredRows = allowedSet
    ? srvRes.results.filter((s) => allowedSet.has(s.id))
    : srvRes.results;

  const servers = filteredRows.map((s) => {
    const serialized = serializeServerForClient(s, nowSec);
    if (!isReadOnly) return serialized;
    return {
      ...serialized,
      token_hint: "",
      notes: scope.includeNotes ? serialized.notes : "",
    };
  });
  const notifySettings = notifyState.publicSettings;
  const notifyStatus = evaluateNotifyConfigStatus(notifySettings, env, notifyState.credentials);

  // Estimate steady-state daily D1 Free-tier consumption (post-0004 PK-only time-series tables):
  // Exact per-node summation Σ(86400 / interval_i) avoids arithmetic-mean bias on mixed-interval fleets.
  const activeCount = servers.length;
  const estDailyReports = Math.round(
    servers.reduce((acc, s) => acc + 86400 / Math.max(30, s.report_interval_sec || 60), 0)
  );
  const estDailyWrites = estDailyReports * 3 + 120 * activeCount + 25;
  const estDailyReads = 1440 * (activeCount + 3) + estDailyReports * 6;
  const writesPct = Math.round((estDailyWrites / 100000) * 1000) / 10;
  const readsPct = Math.round((estDailyReads / 5000000) * 1000) / 10;
  const warningLevel: "ok" | "warn" | "critical" =
    writesPct >= 90 ? "critical" : writesPct >= 75 ? "warn" : "ok";
  let recommendedIntervalSec: number | null = null;
  if (warningLevel !== "ok" && activeCount > 0) {
    const candidates = [90, 120, 150, 180, 240, 300, 600];
    recommendedIntervalSec = 600;
    for (const cand of candidates) {
      const candWrites = Math.round((86400 / cand) * activeCount) * 3 + 120 * activeCount + 25;
      if (candWrites < 75000) {
        recommendedIntervalSec = cand;
        break;
      }
    }
  }

  return Response.json({
    ok: true,
    worker_version: WORKER_VERSION,
    custom_report_origin: isReadOnly ? "" : notifySettings.customReportOrigin || "",
    server_time: nowSec,
    default_dev_password: isReadOnly ? false : isUsingDefaultDevPassword(env, req),
    servers,
    recent_events: [],
    notify_summary: {
      provider: notifySettings.provider,
      enabled: notifySettings.enabled,
      email_to: isReadOnly ? "" : notifySettings.emailTo,
      wecom_enabled: notifySettings.wecomEnabled,
      telegram_enabled: notifySettings.telegramEnabled,
      bark_enabled: notifySettings.barkEnabled,
      feishu_enabled: notifySettings.feishuEnabled,
      dingtalk_enabled: notifySettings.dingtalkEnabled,
      discord_enabled: notifySettings.discordEnabled,
      ntfy_enabled: notifySettings.ntfyEnabled,
      custom_webhook_enabled: notifySettings.customWebhookEnabled,
      weekly_digest_enabled: notifySettings.weeklyDigestEnabled,
      quiet_hours_enabled: notifySettings.quietHoursEnabled,
      config_ready: notifyStatus.ready,
      config_issue: notifyStatus.issue,
      wecom_reserved: notifyState.bindings.has_wecom,
      telegram_reserved: notifyState.bindings.has_telegram,
    },
    d1_budget_estimate: {
      daily_writes: estDailyWrites,
      daily_writes_limit: 100000,
      writes_pct: writesPct,
      daily_reads: estDailyReads,
      daily_reads_limit: 5000000,
      reads_pct: readsPct,
      warning_level: warningLevel,
      recommended_interval_sec: recommendedIntervalSec,
    },
  });
}

export async function handleServerHistory(
  serverId: string,
  url: URL,
  env: Env
): Promise<Response> {
  const rawRange = (url.searchParams.get("range") || "24h").trim();
  const range: HistoryRange =
    rawRange === "24h" || rawRange === "7d" || rawRange === "30d" || rawRange === "90d"
      ? rawRange
      : "30d";
  const skipCache =
    url.searchParams.get("nocache") === "1" || url.searchParams.get("nocache") === "true";
  const nowMs = Date.now();
  const cacheKey = `${serverId}:${range}`;

  if (!skipCache) {
    const cached = getCachedHistoryPayload(cacheKey, nowMs);
    if (cached) {
      return Response.json(cached, { headers: { "X-History-Cache": "HIT" } });
    }
  }

  const nowSec = Math.floor(nowMs / 1000);
  let payload: Record<string, unknown>;

  if (range === "24h") {
    const since = nowSec - 24 * 3600;
    // 1-minute raw detail (~1440 points max; downsample to 5-min buckets for smooth SVG)
    const { results } = await env.DB.prepare(
      `SELECT
         (ts / 300) * 300 AS bucket_ts,
         ROUND(AVG(cpu_pct), 1) AS cpu_avg,
         ROUND(MAX(cpu_pct), 1) AS cpu_max,
         ROUND(AVG(mem_pct), 1) AS mem_avg,
         ROUND(MAX(disk_pct), 1) AS disk_pct,
         CAST(AVG(rx_rate_bps) AS INTEGER) AS rx_rate_bps,
         CAST(AVG(tx_rate_bps) AS INTEGER) AS tx_rate_bps,
         SUM(rx_delta_bytes) AS rx_bytes,
         SUM(tx_delta_bytes) AS tx_bytes
       FROM metrics_raw
       WHERE server_id = ? AND ts >= ?
       GROUP BY (ts / 300) * 300
       ORDER BY bucket_ts ASC`
    )
      .bind(serverId, since)
      .all();

    payload = {
      ok: true,
      source: "metrics_raw",
      granularity: "5m (自 1m 原始表实时聚合)",
      range,
      points: results,
    };
  } else {
    // 7d / 30d / 90d -> query `metrics_hourly` PLUS live un-rolled-up tail from `metrics_raw`.
    // Uses a 1-row PK seek watermark (`MAX(hour_ts) + 3600`) so:
    //  - Normal steady state reads ~168 hourly rows + <=60 live rows (45x-60x fewer D1 reads vs raw 7d)
    //  - Fresh deploys / local dev before first hourly rollup & top-of-hour Cron windows fall back seamlessly
    //    to `metrics_raw` with zero gap and zero timestamp overlap.
    const days = range === "7d" ? 7 : range === "90d" ? 90 : 30;
    const since = Math.floor((nowSec - days * 86400) / 3600) * 3600;
    const bucketSec = days === 90 ? 6 * 3600 : 3600;
    const currentHourFloor = Math.floor(nowSec / 3600) * 3600;

    const { results } = await env.DB.prepare(
      `WITH wm AS (
         SELECT COALESCE(
           MIN(?, (SELECT MAX(hour_ts) + 3600 FROM metrics_hourly WHERE server_id = ? AND hour_ts >= ? AND hour_ts < ?)),
           ?
         ) AS split_ts
       )
       SELECT
         CAST(hour_ts / ? AS INTEGER) * ? AS bucket_ts,
         ROUND(SUM(cpu_avg * samples) / MAX(1, SUM(samples)), 1) AS cpu_avg,
         ROUND(MAX(cpu_max), 1) AS cpu_max,
         ROUND(SUM(mem_avg * samples) / MAX(1, SUM(samples)), 1) AS mem_avg,
         ROUND(MAX(disk_max), 1) AS disk_pct,
         MAX(rx_rate_max) AS rx_rate_bps,
         MAX(tx_rate_max) AS tx_rate_bps,
         SUM(rx_bytes) AS rx_bytes,
         SUM(tx_bytes) AS tx_bytes
       FROM (
         SELECT hour_ts, samples, cpu_avg, cpu_max, mem_avg, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes
         FROM metrics_hourly
         WHERE server_id = ? AND hour_ts >= ? AND hour_ts < (SELECT split_ts FROM wm)
         UNION ALL
         SELECT
           (ts / 3600) * 3600 AS hour_ts,
           COUNT(*) AS samples,
           AVG(cpu_pct) AS cpu_avg,
           MAX(cpu_pct) AS cpu_max,
           AVG(mem_pct) AS mem_avg,
           MAX(disk_pct) AS disk_max,
           MAX(rx_rate_bps) AS rx_rate_max,
           MAX(tx_rate_bps) AS tx_rate_max,
           SUM(rx_delta_bytes) AS rx_bytes,
           SUM(tx_delta_bytes) AS tx_bytes
         FROM metrics_raw
         WHERE server_id = ? AND ts >= (SELECT split_ts FROM wm)
         GROUP BY (ts / 3600) * 3600
       )
       GROUP BY CAST(hour_ts / ? AS INTEGER) * ?
       ORDER BY bucket_ts ASC`
    )
      .bind(
        currentHourFloor,
        serverId,
        since,
        currentHourFloor,
        since,
        bucketSec,
        bucketSec,
        serverId,
        since,
        serverId,
        bucketSec,
        bucketSec
      )
      .all();

    payload = {
      ok: true,
      source: "metrics_hourly+live",
      granularity: days === 90 ? "6h (小时归档 + 实时分钟尾段加权)" : "1h (小时归档 + 实时分钟尾段)",
      range,
      points: results,
    };
  }

  const pts = Array.isArray(payload.points) ? payload.points : [];
  const ttlMs = pts.length === 0 ? HISTORY_CACHE_EMPTY_TTL_MS : HISTORY_CACHE_TTL_MS[range];
  setCachedHistoryPayload(cacheKey, payload, ttlMs, nowMs);
  return Response.json(payload, { headers: { "X-History-Cache": "MISS" } });
}

const VALID_EVENT_DAYS = new Set<number>([1, 7, 30, 90, 365]);

export async function handleEventsList(
  url: URL,
  env: Env,
  allowedServerIds?: string[]
): Promise<Response> {
  const category = (url.searchParams.get("category") || "all").trim();
  const serverIdParam = (url.searchParams.get("server_id") || "all").trim();
  const severity = (url.searchParams.get("severity") || "all").trim();
  const rawDays = (url.searchParams.get("days") || "").trim();
  const parsedDays = rawDays ? Math.floor(Number(rawDays)) : 0;
  const days = VALID_EVENT_DAYS.has(parsedDays) ? parsedDays : 0;
  const rawLimit = Number(url.searchParams.get("limit") || "150");
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(10, Math.floor(rawLimit))) : 150;

  const isScopedRo = Boolean(allowedServerIds && allowedServerIds.length > 0);
  const whereClauses: string[] = [];
  const binds: unknown[] = [];

  if (isScopedRo) {
    // Defense-in-depth: scoped qpro_ tokens strictly read events belonging to whitelisted server IDs
    // and never leak unauthorized server IDs or global 'system' / 'weekly-digest' audit events.
    if (serverIdParam && serverIdParam !== "all") {
      if (!allowedServerIds!.includes(serverIdParam)) {
        return Response.json({ ok: true, events: [] });
      }
      whereClauses.push("server_id = ?");
      binds.push(serverIdParam);
    } else {
      const placeholders = allowedServerIds!.map(() => "?").join(", ");
      whereClauses.push(`server_id IN (${placeholders})`);
      binds.push(...allowedServerIds!);
    }
    whereClauses.push("server_id != 'system' AND server_id != 'weekly-digest'");
  } else if (serverIdParam && serverIdParam !== "all") {
    whereClauses.push("server_id = ?");
    binds.push(serverIdParam);
  }

  if (category === "offline") {
    whereClauses.push("category IN ('offline', 'recovery', 'jitter_healed', 'reboot')");
  } else if (category !== "all") {
    whereClauses.push("category = ?");
    binds.push(category);
  }

  if (severity === "alerts") {
    whereClauses.push("severity IN ('critical', 'warn')");
  } else if (severity === "critical") {
    whereClauses.push("severity = 'critical'");
  } else if (severity === "delivery_failed") {
    whereClauses.push("notified = -1");
  }

  if (days > 0) {
    const cutoffSec = Math.floor(Date.now() / 1000) - days * 86400;
    whereClauses.push("ts >= ?");
    binds.push(cutoffSec);
  }

  // Fast indexed 4-way UNION ALL path only for unfiltered global offline queries;
  // all filtered queries scan existing idx_events_ts (ts DESC) without adding any secondary index.
  if (
    !isScopedRo &&
    category === "offline" &&
    (!serverIdParam || serverIdParam === "all") &&
    severity === "all" &&
    days === 0
  ) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM (
         SELECT * FROM (SELECT * FROM events WHERE category = 'offline' ORDER BY ts DESC LIMIT ?)
         UNION ALL
         SELECT * FROM (SELECT * FROM events WHERE category = 'recovery' ORDER BY ts DESC LIMIT ?)
         UNION ALL
         SELECT * FROM (SELECT * FROM events WHERE category = 'jitter_healed' ORDER BY ts DESC LIMIT ?)
         UNION ALL
         SELECT * FROM (SELECT * FROM events WHERE category = 'reboot' ORDER BY ts DESC LIMIT ?)
       ) ORDER BY ts DESC LIMIT ?`
    )
      .bind(limit, limit, limit, limit, limit)
      .all();
    return Response.json({ ok: true, events: results });
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const { results } = await env.DB.prepare(
    `SELECT * FROM events ${whereSql} ORDER BY ts DESC LIMIT ?`
  )
    .bind(...binds, limit)
    .all();
  return Response.json({ ok: true, events: results });
}

interface UpsertServerBody {
  id?: string;
  name?: string;
  region_code?: string;
  region_label?: string;
  is_domestic?: boolean;
  sort_order?: number;
  primary_nic?: string;
  billing_mode?: BillingMode;
  billing_reset_day?: number;
  billing_cycle_type?: BillingCycleType;
  billing_cycle_days?: number;
  billing_anchor_date?: string;
  monthly_quota_gb?: number;
  traffic_unit_base?: number;
  billing_tz_offset_min?: number;
  exclude_from_total?: boolean;
  expiry_date?: string;
  price_label?: string;
  auto_renew?: boolean;
  auto_renew_months?: number;
  offline_threshold_sec?: number;
  report_interval_sec?: number;
  notes?: string;
  tags?: unknown;
  alert_overrides?: unknown;
  manual_used_gb?: number;
}

function parseManualTraffic(raw: unknown) {
  return parseValidatedNumber(raw, -1, 0, 1_000_000, "校准已用流量");
}

function calibratedTraffic(usedGb: number, unitBase: number, mode: BillingMode) {
  const bytes = Math.floor(usedGb * bytesPerTrafficGB(unitBase));
  const rx = mode === "bidirectional" ? Math.floor(bytes / 2) : 0;
  return { rx, tx: bytes - rx };
}

export async function handleCreateServer(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data as UpsertServerBody;
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 64) : "";
  if (!name) {
    return Response.json({ ok: false, error: "节点名称不能为空" }, { status: 400 });
  }

  const billingMode = (
    typeof body.billing_mode === "string" && body.billing_mode.trim()
      ? body.billing_mode.trim()
      : "bidirectional"
  ) as BillingMode;
  if (!VALID_BILLING_MODES.has(billingMode)) {
    return Response.json(
      { ok: false, error: "计费口径无效，仅支持 bidirectional / tx_only / max_dir" },
      { status: 400 }
    );
  }

  const isDomestic = body.is_domestic ? 1 : 0;
  const defaultThreshold = isDomestic ? 720 : 180;

  const resetDayRes = parseValidatedNumber(body.billing_reset_day, 1, 1, 31, "账单重置日", true);
  if (!resetDayRes.ok) return Response.json({ ok: false, error: resetDayRes.error }, { status: 400 });

  const cycleTypeRaw =
    typeof body.billing_cycle_type === "string" && body.billing_cycle_type.trim()
      ? body.billing_cycle_type.trim()
      : "monthly";
  if (!VALID_BILLING_CYCLE_TYPES.has(cycleTypeRaw as BillingCycleType)) {
    return Response.json(
      { ok: false, error: "计费周期类型无效，仅支持 monthly / rolling_days" },
      { status: 400 }
    );
  }
  const cycleType = cycleTypeRaw as BillingCycleType;

  const cycleDaysRes = parseValidatedNumber(body.billing_cycle_days, 30, 1, 366, "滚动周期天数", true);
  if (!cycleDaysRes.ok) return Response.json({ ok: false, error: cycleDaysRes.error }, { status: 400 });

  const anchorDate = typeof body.billing_anchor_date === "string" ? body.billing_anchor_date.trim() : "";
  if (!isValidExpiryDate(anchorDate)) {
    return Response.json({ ok: false, error: "滚动周期锚点日期格式无效，应为 YYYY-MM-DD" }, { status: 400 });
  }

  const autoRenew = body.auto_renew ? 1 : 0;
  let autoRenewMonths = 1;
  if (body.auto_renew_months !== undefined && body.auto_renew_months !== null && (body.auto_renew_months as unknown) !== "") {
    const mVal = Math.floor(Number(body.auto_renew_months));
    if (!Number.isFinite(mVal) || !VALID_AUTO_RENEW_MONTHS.has(mVal)) {
      return Response.json(
        { ok: false, error: "自动续费步长无效，仅支持 0（按滚动天数）或 1/2/3/6/12/24/36 月" },
        { status: 400 }
      );
    }
    autoRenewMonths = mVal;
  }

  const quotaRes = parseValidatedNumber(
    body.monthly_quota_gb,
    1000,
    1,
    1_000_000,
    "月流量配额上限",
    false
  );
  if (!quotaRes.ok) return Response.json({ ok: false, error: quotaRes.error }, { status: 400 });

  const intervalRes = parseValidatedNumber(
    body.report_interval_sec,
    60,
    30,
    600,
    "上报间隔",
    true
  );
  if (!intervalRes.ok) return Response.json({ ok: false, error: intervalRes.error }, { status: 400 });

  const minDefaultThreshold = Math.min(7200, Math.max(defaultThreshold, intervalRes.value * 3));
  const thresholdRes = parseValidatedNumber(
    body.offline_threshold_sec,
    minDefaultThreshold,
    60,
    7200,
    "离线告警阈值",
    true
  );
  if (!thresholdRes.ok) return Response.json({ ok: false, error: thresholdRes.error }, { status: 400 });
  const effectiveThresholdSec = Math.min(7200, Math.max(thresholdRes.value, intervalRes.value * 3));

  const expiryDate = typeof body.expiry_date === "string" ? body.expiry_date.trim() : "";
  if (!isValidExpiryDate(expiryDate)) {
    return Response.json({ ok: false, error: "到期日格式无效，应为 YYYY-MM-DD" }, { status: 400 });
  }

  let sortOrder: number | null = null;
  if (body.sort_order !== undefined && body.sort_order !== null && (body.sort_order as unknown) !== "") {
    const sortRes = parseValidatedNumber(body.sort_order, 0, -100000, 100000, "排序权重", true);
    if (!sortRes.ok) return Response.json({ ok: false, error: sortRes.error }, { status: 400 });
    sortOrder = sortRes.value;
  }

  const id = slugifyId((typeof body.id === "string" ? body.id : "") || name);
  const existing = await env.DB.prepare("SELECT id FROM servers WHERE id = ?")
    .bind(id)
    .first();
  const finalId = existing ? `${id}-${randomHex(2)}` : id;

  const rawToken = `qp_${finalId.replace(/-/g, "_")}_${randomHex(16)}`;
  const tokenHash = await sha256Hex(rawToken);
  const tokenHint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;

  const tzRes = parseValidatedNumber(
    body.billing_tz_offset_min,
    480,
    -720,
    840,
    "账单时区偏移",
    true
  );
  if (!tzRes.ok) return Response.json({ ok: false, error: tzRes.error }, { status: 400 });
  const trafficUnitBase = normalizeTrafficUnitBase(body.traffic_unit_base);
  const manual = parseManualTraffic(body.manual_used_gb);
  if (!manual.ok) return Response.json({ ok: false, error: manual.error }, { status: 400 });
  const { rx, tx } = calibratedTraffic(Math.max(0, manual.value), trafficUnitBase, billingMode);
  const quotaPct = manual.value / quotaRes.value * 100;
  const alertLevel = quotaPct >= 95 ? 95 : quotaPct >= 80 ? 80 : 0;
  const excludeFromTotal = body.exclude_from_total ? 1 : 0;

  const nowSec = Math.floor(Date.now() / 1000);
  const resetDay = resetDayRes.value;
  const cycleKey = computeBillingCycleKey(nowSec, resetDay, tzRes.value, {
    cycleType,
    cycleDays: cycleDaysRes.value,
    anchorDate,
    fallbackCreatedAtSec: nowSec,
  });

  const tags = sanitizeServerTags(body.tags);
  const overridesRes = sanitizeAlertOverrides(body.alert_overrides);
  if (!overridesRes.ok) {
    return Response.json({ ok: false, error: overridesRes.error }, { status: 400 });
  }

  if (sortOrder === null) {
    const maxRow = await env.DB.prepare("SELECT MAX(sort_order) AS m FROM servers").first<{ m: number | null }>();
    sortOrder = maxRow && maxRow.m !== null ? maxRow.m + 10 : 0;
  }

  await env.DB.prepare(
    `INSERT INTO servers (
      id, name, region_code, region_label, is_domestic, token_hash, token_hint,
      sort_order, primary_nic, billing_mode, billing_reset_day,
      billing_cycle_type, billing_cycle_days, billing_anchor_date,
      monthly_quota_gb, traffic_unit_base, billing_tz_offset_min, exclude_from_total,
      current_cycle_key, cycle_rx_bytes, cycle_tx_bytes, traffic_alert_level,
      expiry_date, price_label, auto_renew, auto_renew_months,
      offline_threshold_sec, report_interval_sec, notes, tags_json, alert_overrides_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      finalId,
      name,
      (typeof body.region_code === "string" ? body.region_code : "JP").trim().toUpperCase().slice(0, 8) || "JP",
      (typeof body.region_label === "string" ? body.region_label : "").trim().slice(0, 48),
      isDomestic,
      tokenHash,
      tokenHint,
      sortOrder,
      sanitizeNicList(typeof body.primary_nic === "string" ? body.primary_nic : ""),
      billingMode,
      resetDay,
      cycleType,
      cycleDaysRes.value,
      anchorDate,
      quotaRes.value,
      trafficUnitBase,
      tzRes.value,
      excludeFromTotal,
      cycleKey,
      rx,
      tx,
      alertLevel,
      expiryDate,
      (typeof body.price_label === "string" ? body.price_label : "").trim().slice(0, 48),
      autoRenew,
      autoRenewMonths,
      effectiveThresholdSec,
      intervalRes.value,
      (typeof body.notes === "string" ? body.notes : "").trim().slice(0, 200),
      JSON.stringify(tags),
      JSON.stringify(overridesRes.value),
      nowSec,
      nowSec
    )
    .run();

  return Response.json({
    ok: true,
    id: finalId,
    token: rawToken, // Displayed ONCE on creation!
    token_hint: tokenHint,
  });
}

export async function handleUpdateServer(
  serverId: string,
  req: Request,
  env: Env
): Promise<Response> {
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data as UpsertServerBody;

  const existing = await env.DB.prepare("SELECT * FROM servers WHERE id = ?")
    .bind(serverId)
    .first<ServerRow>();
  if (!existing) {
    return Response.json({ ok: false, error: "节点不存在" }, { status: 404 });
  }

  const nextName =
    body.name !== undefined
      ? typeof body.name === "string"
        ? body.name.trim().slice(0, 64)
        : ""
      : existing.name;
  if (!nextName) {
    return Response.json({ ok: false, error: "节点名称不能为空" }, { status: 400 });
  }

  const nextBillingMode = (
    body.billing_mode !== undefined
      ? typeof body.billing_mode === "string"
        ? body.billing_mode.trim()
        : ""
      : existing.billing_mode
  ) as BillingMode;
  if (!VALID_BILLING_MODES.has(nextBillingMode)) {
    return Response.json(
      { ok: false, error: "计费口径无效，仅支持 bidirectional / tx_only / max_dir" },
      { status: 400 }
    );
  }

  const resetDayRes = parseValidatedNumber(
    body.billing_reset_day,
    existing.billing_reset_day,
    1,
    31,
    "账单重置日",
    true
  );
  if (!resetDayRes.ok) return Response.json({ ok: false, error: resetDayRes.error }, { status: 400 });

  const existingCycleType = normalizeBillingCycleType(existing.billing_cycle_type);
  const nextCycleTypeRaw =
    body.billing_cycle_type !== undefined
      ? typeof body.billing_cycle_type === "string"
        ? body.billing_cycle_type.trim()
        : ""
      : existingCycleType;
  if (!VALID_BILLING_CYCLE_TYPES.has(nextCycleTypeRaw as BillingCycleType)) {
    return Response.json(
      { ok: false, error: "计费周期类型无效，仅支持 monthly / rolling_days" },
      { status: 400 }
    );
  }
  const nextCycleType = nextCycleTypeRaw as BillingCycleType;

  const existingCycleDays = normalizeBillingCycleDays(existing.billing_cycle_days);
  const cycleDaysRes = parseValidatedNumber(
    body.billing_cycle_days,
    existingCycleDays,
    1,
    366,
    "滚动周期天数",
    true
  );
  if (!cycleDaysRes.ok) return Response.json({ ok: false, error: cycleDaysRes.error }, { status: 400 });
  const nextCycleDays = cycleDaysRes.value;

  const existingAnchorDate = (existing.billing_anchor_date || "").trim();
  const nextAnchorDate =
    body.billing_anchor_date !== undefined
      ? typeof body.billing_anchor_date === "string"
        ? body.billing_anchor_date.trim()
        : ""
      : existingAnchorDate;
  if (!isValidExpiryDate(nextAnchorDate)) {
    return Response.json({ ok: false, error: "滚动周期锚点日期格式无效，应为 YYYY-MM-DD" }, { status: 400 });
  }

  const nextAutoRenew =
    body.auto_renew !== undefined
      ? body.auto_renew
        ? 1
        : 0
      : Number(existing.auto_renew || 0);
  let nextAutoRenewMonths = VALID_AUTO_RENEW_MONTHS.has(Number(existing.auto_renew_months ?? 1))
    ? Number(existing.auto_renew_months ?? 1)
    : 1;
  if (body.auto_renew_months !== undefined && body.auto_renew_months !== null && (body.auto_renew_months as unknown) !== "") {
    const mVal = Math.floor(Number(body.auto_renew_months));
    if (!Number.isFinite(mVal) || !VALID_AUTO_RENEW_MONTHS.has(mVal)) {
      return Response.json(
        { ok: false, error: "自动续费步长无效，仅支持 0（按滚动天数）或 1/2/3/6/12/24/36 月" },
        { status: 400 }
      );
    }
    nextAutoRenewMonths = mVal;
  }

  const quotaRes = parseValidatedNumber(
    body.monthly_quota_gb,
    existing.monthly_quota_gb,
    1,
    1_000_000,
    "月流量配额上限",
    false
  );
  if (!quotaRes.ok) return Response.json({ ok: false, error: quotaRes.error }, { status: 400 });

  const sortRes = parseValidatedNumber(
    body.sort_order,
    existing.sort_order,
    -100000,
    100000,
    "排序权重",
    true
  );
  if (!sortRes.ok) return Response.json({ ok: false, error: sortRes.error }, { status: 400 });

  const thresholdRes = parseValidatedNumber(
    body.offline_threshold_sec,
    existing.offline_threshold_sec,
    60,
    7200,
    "离线告警阈值",
    true
  );
  if (!thresholdRes.ok) return Response.json({ ok: false, error: thresholdRes.error }, { status: 400 });

  const intervalRes = parseValidatedNumber(
    body.report_interval_sec,
    existing.report_interval_sec,
    30,
    600,
    "上报间隔",
    true
  );
  if (!intervalRes.ok) return Response.json({ ok: false, error: intervalRes.error }, { status: 400 });

  const expiryDate =
    body.expiry_date !== undefined
      ? typeof body.expiry_date === "string"
        ? body.expiry_date.trim()
        : ""
      : existing.expiry_date;
  if (!isValidExpiryDate(expiryDate)) {
    return Response.json({ ok: false, error: "到期日格式无效，应为 YYYY-MM-DD" }, { status: 400 });
  }

  const manual = parseManualTraffic(body.manual_used_gb);
  if (!manual.ok) return Response.json({ ok: false, error: manual.error }, { status: 400 });

  const existingTzOffset = normalizeTzOffsetMin(existing.billing_tz_offset_min);
  const tzRes = parseValidatedNumber(
    body.billing_tz_offset_min,
    existingTzOffset,
    -720,
    840,
    "账单时区偏移",
    true
  );
  if (!tzRes.ok) return Response.json({ ok: false, error: tzRes.error }, { status: 400 });
  const nextTzOffset = tzRes.value;
  const nextUnitBase =
    body.traffic_unit_base !== undefined
      ? normalizeTrafficUnitBase(body.traffic_unit_base)
      : normalizeTrafficUnitBase(existing.traffic_unit_base);
  const nextExcludeFromTotal =
    body.exclude_from_total !== undefined
      ? body.exclude_from_total
        ? 1
        : 0
      : Number(existing.exclude_from_total || 0);

  const nowSec = Math.floor(Date.now() / 1000);
  const resetDay = resetDayRes.value;
  const nextQuotaGb = quotaRes.value;
  const expiryChanged = expiryDate !== existing.expiry_date;

  const expectedCycleKey = computeBillingCycleKey(nowSec, resetDay, nextTzOffset, {
    cycleType: nextCycleType,
    cycleDays: nextCycleDays,
    anchorDate: nextAnchorDate,
    fallbackCreatedAtSec: existing.created_at,
  });
  const resetDayChanged =
    resetDay !== existing.billing_reset_day ||
    nextTzOffset !== existingTzOffset ||
    nextCycleType !== existingCycleType ||
    nextCycleDays !== existingCycleDays ||
    nextAnchorDate !== existingAnchorDate;
  const manualCalibrated = manual.value >= 0;

  // Sync current_cycle_key whenever reset day / timezone changes or traffic is manually calibrated
  // so the next minute's Cron/Ingest won't mistake the new cycle key for a cycle rollover and wipe traffic to 0.
  const currentCycleKey =
    resetDayChanged || manualCalibrated ? expectedCycleKey : null;

  let cycleRx = existing.cycle_rx_bytes;
  let cycleTx = existing.cycle_tx_bytes;
  let trafficAlertLevel = existing.traffic_alert_level;
  const unitGbBytes = bytesPerTrafficGB(nextUnitBase);
  let replaceTotals = manualCalibrated;
  let recalibrationRequired = false;

  if (manualCalibrated) {
    ({ rx: cycleRx, tx: cycleTx } = calibratedTraffic(manual.value, nextUnitBase, nextBillingMode));
  } else if (resetDayChanged && (existing.last_seen_at > 0 || cycleRx > 0 || cycleTx > 0)) {
    const cycleStartSec = computeCycleStartEpochSec(expectedCycleKey, nextTzOffset);
    const firstRetainedHour = Math.ceil((nowSec - HOURLY_RETENTION_SEC) / 3600) * 3600;
    const previousStartSec = computeCycleStartEpochSec(existing.current_cycle_key, existingTzOffset);
    // History contains measured deltas only, never the user's initial calibration.
    // If the effective start didn't move, the live totals are already correct.
    if (cycleStartSec === null || cycleStartSec < firstRetainedHour) {
      recalibrationRequired = true;
    } else if (cycleStartSec !== previousStartSec) {
      const recon = await reconstructCycleBytesFromHistory(env, serverId, cycleStartSec, nowSec);
      if (recon.canReconstruct) {
        cycleRx = recon.rxBytes;
        cycleTx = recon.txBytes;
        replaceTotals = true;
      } else {
        recalibrationRequired = true;
      }
    }
  }

  // Keep traffic alert threshold aligned with the updated quota / unit base / billing mode / calibrated traffic
  const updatedBillable = computeBillableBytes(cycleRx, cycleTx, nextBillingMode);
  const updatedPct = (updatedBillable / Math.max(1, nextQuotaGb * unitGbBytes)) * 100;
  const updateAlert = replaceTotals || nextQuotaGb !== existing.monthly_quota_gb ||
    nextBillingMode !== existing.billing_mode || nextUnitBase !== normalizeTrafficUnitBase(existing.traffic_unit_base);
  if (manualCalibrated) {
    trafficAlertLevel = updatedPct >= 95 ? 95 : updatedPct >= 80 ? 80 : 0;
  } else if (updatedPct < 80) {
    trafficAlertLevel = 0;
  } else if (updatedPct < 95) {
    trafficAlertLevel = Math.min(trafficAlertLevel, 80);
  }

  const nextRegionCode =
    body.region_code !== undefined
      ? (typeof body.region_code === "string" ? body.region_code : existing.region_code)
          .trim()
          .toUpperCase()
          .slice(0, 8) || existing.region_code
      : existing.region_code;

  const nextTagsJson =
    body.tags !== undefined
      ? JSON.stringify(sanitizeServerTags(body.tags))
      : JSON.stringify(parseStoredTags(existing.tags_json));
  let nextOverridesJson = JSON.stringify(parseStoredAlertOverrides(existing.alert_overrides_json));
  if (body.alert_overrides !== undefined) {
    const ovRes = sanitizeAlertOverrides(body.alert_overrides);
    if (!ovRes.ok) {
      return Response.json({ ok: false, error: ovRes.error }, { status: 400 });
    }
    nextOverridesJson = JSON.stringify(ovRes.value);
  }

  // Every save writes billing settings. A concurrent rule change invalidates
  // that snapshot, while a heartbeat conflicts only with billing edits.
  const saved = await env.DB.prepare(
    `UPDATE servers SET
      name = ?,
      region_code = ?,
      region_label = ?,
      is_domestic = ?,
      sort_order = ?,
      primary_nic = ?,
      billing_mode = ?,
      billing_reset_day = ?,
      billing_cycle_type = ?,
      billing_cycle_days = ?,
      billing_anchor_date = ?,
      monthly_quota_gb = ?,
      traffic_unit_base = ?,
      billing_tz_offset_min = ?,
      exclude_from_total = ?,
      current_cycle_key = COALESCE(?, NULLIF(current_cycle_key, ''), ?),
      cycle_rx_bytes = COALESCE(?, cycle_rx_bytes),
      cycle_tx_bytes = COALESCE(?, cycle_tx_bytes),
      traffic_alert_level = COALESCE(?, traffic_alert_level),
      expiry_date = ?,
      expiry_alert_level = CASE WHEN ? = 1 THEN 0 ELSE expiry_alert_level END,
      price_label = ?,
      auto_renew = ?,
      auto_renew_months = ?,
      offline_threshold_sec = ?,
      report_interval_sec = ?,
      notes = ?,
      tags_json = ?,
      alert_overrides_json = ?,
      updated_at = ?
     WHERE id = ? AND billing_reset_day = ? AND billing_tz_offset_min = ?
       AND billing_cycle_type = ? AND billing_cycle_days = ? AND billing_anchor_date = ?
       AND billing_mode = ? AND monthly_quota_gb = ? AND traffic_unit_base = ?
       AND (? = 0 OR (
         report_revision = ? AND current_cycle_key = ? AND cycle_rx_bytes = ? AND cycle_tx_bytes = ?
         AND traffic_alert_level = ?
       ))`
  )
    .bind(
      nextName,
      nextRegionCode,
      (typeof body.region_label === "string" ? body.region_label : existing.region_label)
        .trim()
        .slice(0, 48),
      body.is_domestic !== undefined ? (body.is_domestic ? 1 : 0) : existing.is_domestic,
      sortRes.value,
      sanitizeNicList(typeof body.primary_nic === "string" ? body.primary_nic : existing.primary_nic),
      nextBillingMode,
      resetDay,
      nextCycleType,
      nextCycleDays,
      nextAnchorDate,
      nextQuotaGb,
      nextUnitBase,
      nextTzOffset,
      nextExcludeFromTotal,
      currentCycleKey,
      expectedCycleKey,
      replaceTotals ? cycleRx : null,
      replaceTotals ? cycleTx : null,
      updateAlert ? trafficAlertLevel : null,
      expiryDate,
      expiryChanged ? 1 : 0,
      (typeof body.price_label === "string" ? body.price_label : existing.price_label)
        .trim()
        .slice(0, 48),
      nextAutoRenew,
      nextAutoRenewMonths,
      thresholdRes.value,
      intervalRes.value,
      (typeof body.notes === "string" ? body.notes : existing.notes).trim().slice(0, 200),
      nextTagsJson,
      nextOverridesJson,
      nowSec,
      serverId,
      existing.billing_reset_day,
      existing.billing_tz_offset_min,
      existing.billing_cycle_type,
      existing.billing_cycle_days,
      existing.billing_anchor_date,
      existing.billing_mode,
      existing.monthly_quota_gb,
      existing.traffic_unit_base,
      resetDayChanged || updateAlert ? 1 : 0,
      existing.report_revision,
      existing.current_cycle_key,
      existing.cycle_rx_bytes,
      existing.cycle_tx_bytes,
      existing.traffic_alert_level
    )
    .run();

  if (!saved.meta.changes) {
    return Response.json({ ok: false, error: "节点或流量数据已变更，请刷新后重试" }, { status: 409 });
  }
  return Response.json({ ok: true, id: serverId, ...(recalibrationRequired && { recalibration_required: true }) });
}

export async function handleRotateToken(serverId: string, env: Env): Promise<Response> {
  const existing = await env.DB.prepare("SELECT id FROM servers WHERE id = ?")
    .bind(serverId)
    .first();
  if (!existing) {
    return Response.json({ ok: false, error: "节点不存在" }, { status: 404 });
  }

  const rawToken = `qp_${serverId.replace(/-/g, "_")}_${randomHex(16)}`;
  const tokenHash = await sha256Hex(rawToken);
  const tokenHint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;
  const nowSec = Math.floor(Date.now() / 1000);

  await env.DB.prepare(
    "UPDATE servers SET token_hash = ?, token_hint = ?, updated_at = ? WHERE id = ?"
  )
    .bind(tokenHash, tokenHint, nowSec, serverId)
    .run();

  return Response.json({ ok: true, id: serverId, token: rawToken, token_hint: tokenHint });
}

export async function handleReorderServers(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req, 64 * 1024);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data as { ids?: unknown };

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return Response.json({ ok: false, error: "排序列表不能为空" }, { status: 400 });
  }

  const seen = new Set<string>();
  const cleanIds: string[] = [];
  for (const item of body.ids) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        cleanIds.push(id);
      }
    }
  }

  if (cleanIds.length === 0) {
    return Response.json({ ok: false, error: "无有效的节点 ID" }, { status: 400 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const stmts = cleanIds.map((id, idx) =>
    env.DB.prepare("UPDATE servers SET sort_order = ?, updated_at = ? WHERE id = ?").bind(
      idx * 10,
      nowSec,
      id
    )
  );
  await env.DB.batch(stmts);
  return Response.json({ ok: true, count: cleanIds.length });
}

type BatchServerAction = "mute" | "add_tags" | "remove_tags" | "update_timing";

const VALID_BATCH_ACTIONS = new Set<BatchServerAction>([
  "mute",
  "add_tags",
  "remove_tags",
  "update_timing",
]);

export async function handleBatchServers(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req, 64 * 1024);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data;
  const actionRaw = typeof body.action === "string" ? body.action.trim() : "";
  if (!VALID_BATCH_ACTIONS.has(actionRaw as BatchServerAction)) {
    return Response.json(
      { ok: false, error: "不支持的批量操作类型（仅支持 mute / add_tags / remove_tags / update_timing）" },
      { status: 400 }
    );
  }
  const action = actionRaw as BatchServerAction;

  if (!Array.isArray(body.server_ids)) {
    return Response.json({ ok: false, error: "请选择至少 1 台节点" }, { status: 400 });
  }
  const seen = new Set<string>();
  const serverIds: string[] = [];
  for (const rawId of body.server_ids) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    serverIds.push(id);
  }
  if (serverIds.length < 1 || serverIds.length > 64) {
    return Response.json(
      { ok: false, error: "单次批量操作仅支持 1 ~ 64 台节点" },
      { status: 400 }
    );
  }

  const placeholders = serverIds.map(() => "?").join(", ");
  const existingRes = await env.DB.prepare(
    `SELECT id, name, tags_json, report_interval_sec, offline_threshold_sec
     FROM servers
     WHERE id IN (${placeholders})`
  )
    .bind(...serverIds)
    .all<{
      id: string;
      name: string;
      tags_json: string | null;
      report_interval_sec: number;
      offline_threshold_sec: number;
    }>();

  const rows = existingRes.results || [];
  if (rows.length === 0) {
    return Response.json({ ok: false, error: "未找到任何匹配的目标节点" }, { status: 404 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  let auditTitle = "";
  let auditDetail = "";
  const targetNames = rows
    .slice(0, 5)
    .map((r) => r.name)
    .join("、");
  const targetSummary =
    rows.length > 5 ? `${targetNames} 等 ${rows.length} 台节点` : `${targetNames} (${rows.length} 台)`;

  if (action === "mute") {
    const rawMin = body.minutes;
    if (rawMin === undefined || rawMin === null || rawMin === "") {
      return Response.json({ ok: false, error: "请提供静音分钟数（0 表示解除静音）" }, { status: 400 });
    }
    const minNum = Number(rawMin);
    if (!Number.isFinite(minNum) || minNum < 0 || minNum > 10080) {
      return Response.json({ ok: false, error: "静音分钟数需在 0 ~ 10080 之间" }, { status: 400 });
    }
    const minutes = Math.floor(minNum);
    const mutedUntil = minutes > 0 ? nowSec + minutes * 60 : 0;
    for (const r of rows) {
      stmts.push(
        env.DB.prepare("UPDATE servers SET muted_until = ?, updated_at = ? WHERE id = ?").bind(
          mutedUntil,
          nowSec,
          r.id
        )
      );
    }
    const durLabel =
      minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
    auditTitle =
      minutes > 0 ? `批量开启维护静音 (${durLabel})` : "批量解除节点维护静音";
    auditDetail =
      minutes > 0
        ? `已对 ${targetSummary} 开启维护静音 ${durLabel}。`
        : `已对 ${targetSummary} 解除维护静音并恢复告警推送。`;
  } else if (action === "add_tags" || action === "remove_tags") {
    const deltaTags = sanitizeServerTags(body.tags);
    if (deltaTags.length === 0) {
      return Response.json({ ok: false, error: "请提供至少 1 个有效标签" }, { status: 400 });
    }
    const removeKeySet = new Set(deltaTags.map((t) => t.toLowerCase()));
    for (const r of rows) {
      const curTags = parseStoredTags(r.tags_json);
      const nextTags =
        action === "add_tags"
          ? sanitizeServerTags([...curTags, ...deltaTags])
          : curTags.filter((t) => !removeKeySet.has(t.toLowerCase()));
      stmts.push(
        env.DB.prepare("UPDATE servers SET tags_json = ?, updated_at = ? WHERE id = ?").bind(
          JSON.stringify(nextTags),
          nowSec,
          r.id
        )
      );
    }
    const tagListText = deltaTags.map((t) => `#${t}`).join(" ");
    auditTitle = action === "add_tags" ? "批量追加节点标签" : "批量移除节点标签";
    auditDetail =
      action === "add_tags"
        ? `已为 ${targetSummary} 追加标签 ${tagListText}（单节点上限 8 个）。`
        : `已从 ${targetSummary} 移除标签 ${tagListText}。`;
  } else {
    const hasInterval =
      body.report_interval_sec !== undefined &&
      body.report_interval_sec !== null &&
      body.report_interval_sec !== "";
    const hasThreshold =
      body.offline_threshold_sec !== undefined &&
      body.offline_threshold_sec !== null &&
      body.offline_threshold_sec !== "";
    if (!hasInterval && !hasThreshold) {
      return Response.json(
        { ok: false, error: "请至少填写上报间隔或离线告警阈值中的一项" },
        { status: 400 }
      );
    }
    let nextIntervalVal: number | null = null;
    if (hasInterval) {
      const n = Number(body.report_interval_sec);
      if (!Number.isFinite(n) || Math.floor(n) < 30 || Math.floor(n) > 600) {
        return Response.json({ ok: false, error: "上报间隔需为 30 ~ 600 秒之间的整数" }, { status: 400 });
      }
      nextIntervalVal = Math.floor(n);
    }
    let nextThresholdVal: number | null = null;
    if (hasThreshold) {
      const n = Number(body.offline_threshold_sec);
      if (!Number.isFinite(n) || Math.floor(n) < 60 || Math.floor(n) > 7200) {
        return Response.json({ ok: false, error: "离线告警阈值需为 60 ~ 7200 秒之间的整数" }, { status: 400 });
      }
      nextThresholdVal = Math.floor(n);
    }

    for (const r of rows) {
      const effInterval = nextIntervalVal ?? Math.max(30, r.report_interval_sec || 60);
      const minRequiredThreshold = effInterval * 3;
      let effThreshold: number;
      if (nextThresholdVal !== null) {
        if (nextThresholdVal < minRequiredThreshold) {
          return Response.json(
            {
              ok: false,
              error: `离线告警阈值必须 >= 上报间隔的 3 倍（节点「${r.name}」当前/目标间隔为 ${effInterval}s，阈值至少需 ${minRequiredThreshold}s）`,
            },
            { status: 400 }
          );
        }
        effThreshold = nextThresholdVal;
      } else {
        effThreshold = Math.min(7200, Math.max(r.offline_threshold_sec || 180, minRequiredThreshold));
      }
      stmts.push(
        env.DB.prepare(
          "UPDATE servers SET report_interval_sec = ?, offline_threshold_sec = ?, updated_at = ? WHERE id = ?"
        ).bind(effInterval, effThreshold, nowSec, r.id)
      );
    }

    const parts: string[] = [];
    if (nextIntervalVal !== null) parts.push(`上报间隔 ${nextIntervalVal}s`);
    if (nextThresholdVal !== null) parts.push(`离线阈值 ${nextThresholdVal}s`);
    auditTitle = "批量更新节点上报与离线阈值";
    auditDetail = `已为 ${targetSummary} 更新 ${parts.join("、")}（已强制满足离线阈值 ≥ 3 × 上报间隔）。`;
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, 'system', 'QuietPulse 批量治理', 'system', 'info', ?, ?, 0, '')`
    ).bind(nowSec, auditTitle, auditDetail)
  );

  await env.DB.batch(stmts);
  return Response.json({
    ok: true,
    action,
    updated: rows.length,
    server_ids: rows.map((r) => r.id),
  });
}

export async function handleDeleteServer(serverId: string, env: Env): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM servers WHERE id = ?").bind(serverId),
    env.DB.prepare("DELETE FROM metrics_raw WHERE server_id = ?").bind(serverId),
    env.DB.prepare("DELETE FROM metrics_hourly WHERE server_id = ?").bind(serverId),
    env.DB.prepare("DELETE FROM billing_cycle_history WHERE server_id = ?").bind(serverId),
  ]);
  invalidateServerHistoryCache(serverId);
  return Response.json({ ok: true });
}

export async function handleServerBillingHistory(
  serverId: string,
  url: URL,
  env: Env
): Promise<Response> {
  const limitRaw = Number(url.searchParams.get("limit") || "12");
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(24, Math.floor(limitRaw))) : 12;

  const exists = await env.DB.prepare("SELECT id FROM servers WHERE id = ?")
    .bind(serverId)
    .first<{ id: string }>();
  if (!exists) {
    return Response.json({ ok: false, error: "节点不存在" }, { status: 404 });
  }

  const res = await env.DB.prepare(
    `SELECT cycle_key, cycle_type, billing_mode, unit_base, quota_gb, rx_bytes, tx_bytes, billable_bytes, price_label, archived_at
     FROM billing_cycle_history
     WHERE server_id = ?
     ORDER BY cycle_key DESC
     LIMIT ?`
  )
    .bind(serverId, limit)
    .all<Omit<BillingCycleHistoryRow, "server_id">>();

  return Response.json({
    ok: true,
    server_id: serverId,
    cycles: res.results,
  });
}

async function reconstructCycleBytesFromHistory(
  env: Env,
  serverId: string,
  cycleStartSec: number,
  nowSec: number
): Promise<{ canReconstruct: boolean; rxBytes: number; txBytes: number }> {
  const rawWindowCutoff = nowSec - 7 * 86400;
  if (cycleStartSec >= rawWindowCutoff) {
    const row = await env.DB.prepare(
      `SELECT
         COUNT(*) AS cnt,
         COALESCE(SUM(rx_delta_bytes), 0) AS rx,
         COALESCE(SUM(tx_delta_bytes), 0) AS tx
       FROM metrics_raw
       WHERE server_id = ? AND ts >= ?`
    )
      .bind(serverId, cycleStartSec)
      .first<{ cnt: number; rx: number; tx: number }>();
    const cnt = Number(row?.cnt || 0);
    return {
      canReconstruct: cnt > 0,
      rxBytes: Math.max(0, Math.floor(Number(row?.rx || 0))),
      txBytes: Math.max(0, Math.floor(Number(row?.tx || 0))),
    };
  }

  const splitHour = Math.ceil(rawWindowCutoff / 3600) * 3600;
  const startHourFloor = Math.floor(cycleStartSec / 3600) * 3600;
  const [hRow, rRow] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COUNT(*) AS cnt,
         MAX(hour_ts < ? AND (rx_bytes > 0 OR tx_bytes > 0)) AS partial_hour,
         COALESCE(SUM(rx_bytes), 0) AS rx,
         COALESCE(SUM(tx_bytes), 0) AS tx
       FROM metrics_hourly
       WHERE server_id = ? AND hour_ts >= ? AND hour_ts < ?`
    )
      .bind(cycleStartSec, serverId, startHourFloor, splitHour)
      .first<{ cnt: number; partial_hour: number | null; rx: number; tx: number }>(),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS cnt,
         COALESCE(SUM(rx_delta_bytes), 0) AS rx,
         COALESCE(SUM(tx_delta_bytes), 0) AS tx
       FROM metrics_raw
       WHERE server_id = ? AND ts >= ?`
    )
      .bind(serverId, splitHour)
      .first<{ cnt: number; rx: number; tx: number }>(),
  ]);

  const totalCnt = Number(hRow?.cnt || 0) + Number(rRow?.cnt || 0);
  return {
    // An archived UTC hour can straddle midnight in the billing timezone.
    canReconstruct: totalCnt > 0 && !hRow?.partial_hour,
    rxBytes: Math.max(0, Math.floor(Number(hRow?.rx || 0) + Number(rRow?.rx || 0))),
    txBytes: Math.max(0, Math.floor(Number(hRow?.tx || 0) + Number(rRow?.tx || 0))),
  };
}

export async function handleMuteServer(
  serverId: string,
  req: Request,
  env: Env
): Promise<Response> {
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const rawBody = bodyRes.data;
  const minRes = parseValidatedNumber(rawBody.minutes, 0, 0, 10080, "静音分钟数", true);
  if (!minRes.ok) {
    return Response.json({ ok: false, error: minRes.error }, { status: 400 });
  }

  const existing = await env.DB.prepare("SELECT id, name FROM servers WHERE id = ?")
    .bind(serverId)
    .first<{ id: string; name: string }>();
  if (!existing) {
    return Response.json({ ok: false, error: "节点不存在" }, { status: 404 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const minutes = minRes.value;
  const mutedUntil = minutes > 0 ? nowSec + minutes * 60 : 0;

  const humanDur =
    minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
  const title = minutes > 0 ? `开启节点维护静音 (${humanDur})` : "已解除节点维护静音";
  const detail =
    minutes > 0
      ? `已手动开启 ${humanDur} 维护静音窗口，期间心跳指标与月流量照常精准入库，外部告警推送暂时静默（到期若仍异常将自动恢复推送）。`
      : "已手动解除维护静音窗口，实时异常与离线推送恢复正常。";

  await env.DB.batch([
    env.DB.prepare("UPDATE servers SET muted_until = ?, updated_at = ? WHERE id = ?").bind(
      mutedUntil,
      nowSec,
      serverId
    ),
    env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, ?, ?, 'system', 'info', ?, ?, 0, '')`
    ).bind(nowSec, serverId, existing.name, title, detail),
  ]);

  return Response.json({
    ok: true,
    id: serverId,
    muted_until: mutedUntil,
  });
}

export async function handleGetSettings(env: Env, req?: Request): Promise<Response> {
  const allowDevKey = req ? isLocalRequest(req) : true;
  // Single kv_meta roundtrip for both notify settings and Cron health cursors
  const metaRows = await env.DB.prepare(
    "SELECT key, value, updated_at FROM kv_meta WHERE key IN ('notify_settings', 'last_hourly_rollup', 'last_daily_maint', 'last_weekly_digest')"
  ).all<{ key: string; value: string; updated_at: number }>();

  const metaMap = new Map(metaRows.results.map((r) => [r.key, r]));
  const state = await resolveNotifyStateFromRaw(
    env,
    metaMap.get("notify_settings")?.value,
    allowDevKey
  );

  const hourlyRow = metaMap.get("last_hourly_rollup");
  const dailyRow = metaMap.get("last_daily_maint");
  const weeklyRow = metaMap.get("last_weekly_digest");
  const notifyStatus = evaluateNotifyConfigStatus(state.publicSettings, env, state.credentials);

  return Response.json({
    ok: true,
    worker_version: WORKER_VERSION,
    project: getProjectMeta(env),
    notify: state.publicSettings,
    notify_status: notifyStatus,
    bindings: state.bindings,
    cron_health: {
      last_hourly_rollup: Number(hourlyRow?.value || "0") || 0,
      last_hourly_updated_at: Number(hourlyRow?.updated_at || "0") || 0,
      last_daily_maint: dailyRow?.value || "",
      last_daily_updated_at: Number(dailyRow?.updated_at || "0") || 0,
      last_weekly_digest: weeklyRow?.value || "",
      last_weekly_updated_at: Number(weeklyRow?.updated_at || "0") || 0,
    },
  });
}

export async function handlePutSettings(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const rawBody = bodyRes.data;
  const body = rawBody as {
    provider?: unknown;
    emailFrom?: unknown;
    emailTo?: unknown;
    emailTemplate?: unknown;
    smtpHost?: unknown;
    smtpPort?: unknown;
    smtpSecurity?: unknown;
    smtpUser?: unknown;
    smtpPass?: unknown;
    clearSmtpPass?: unknown;
    enabled?: unknown;
    alertLocale?: unknown;
    wecomEnabled?: unknown;
    telegramEnabled?: unknown;
    wecomWebhookUrl?: unknown;
    clearWecomWebhook?: unknown;
    tgBotToken?: unknown;
    clearTgBotToken?: unknown;
    tgChatId?: unknown;
    clearTgChatId?: unknown;
    tgApiBase?: unknown;
    barkEnabled?: unknown;
    barkWebhookUrl?: unknown;
    clearBarkWebhook?: unknown;
    feishuEnabled?: unknown;
    feishuWebhookUrl?: unknown;
    clearFeishuWebhook?: unknown;
    feishuSignSecret?: unknown;
    clearFeishuSignSecret?: unknown;
    dingtalkEnabled?: unknown;
    dingtalkWebhookUrl?: unknown;
    clearDingtalkWebhook?: unknown;
    dingtalkSignSecret?: unknown;
    clearDingtalkSignSecret?: unknown;
    discordEnabled?: unknown;
    discordWebhookUrl?: unknown;
    clearDiscordWebhook?: unknown;
    ntfyEnabled?: unknown;
    ntfyTopicUrl?: unknown;
    clearNtfyTopic?: unknown;
    ntfyToken?: unknown;
    clearNtfyToken?: unknown;
    customWebhookEnabled?: unknown;
    customWebhookUrl?: unknown;
    clearCustomWebhookUrl?: unknown;
    customWebhookContentType?: unknown;
    customWebhookBodyTemplate?: unknown;
    customWebhookHeaderName?: unknown;
    customWebhookHeaderValue?: unknown;
    clearCustomWebhookHeaderValue?: unknown;
    weeklyDigestEnabled?: unknown;
    weeklyDigestCheckUpdates?: unknown;
    resourceAlertsEnabled?: unknown;
    cpuAlertPct?: unknown;
    cpuAlertMinutes?: unknown;
    diskAlertPct?: unknown;
    swapAlertPct?: unknown;
    inodeAlertPct?: unknown;
    tcpInuseAlertThreshold?: unknown;
    tcpTwAlertThreshold?: unknown;
    quietHoursEnabled?: unknown;
    quietHoursStart?: unknown;
    quietHoursEnd?: unknown;
    quietHoursTzOffsetMin?: unknown;
    quietHoursAllowCritical?: unknown;
    customReportOrigin?: unknown;
  };
  const allowDevKey = isLocalRequest(req);
  const curState = await loadResolvedNotifyState(env, allowDevKey);
  const cur = curState.stored;

  const nextProvider = (
    body.provider !== undefined
      ? typeof body.provider === "string"
        ? body.provider.trim()
        : ""
      : cur.provider
  ).trim();
  if (!isValidNotifyProvider(nextProvider)) {
    return Response.json(
      { ok: false, error: "不支持的邮件驱动，仅允许 cf_email / smtp / resend / brevo / console / none" },
      { status: 400 }
    );
  }

  const nextEmailTemplate =
    body.emailTemplate !== undefined
      ? normalizeEmailTemplate(body.emailTemplate)
      : normalizeEmailTemplate(cur.emailTemplate);

  // Direct SMTP configuration & write-only encrypted password
  const prevSmtpHost = (cur.smtpHost || "").trim().toLowerCase();
  let nextSmtpHost = prevSmtpHost;
  if (body.smtpHost !== undefined) {
    if (typeof body.smtpHost !== "string") {
      return Response.json({ ok: false, error: "SMTP 服务器地址必须是字符串" }, { status: 400 });
    }
    const hostRes = validateSmtpHost(body.smtpHost);
    if (!hostRes.ok) {
      return Response.json({ ok: false, error: hostRes.error }, { status: 400 });
    }
    nextSmtpHost = hostRes.value;
  }

  const prevSmtpPort = cur.smtpPort || 465;
  const smtpPortRes = validateSmtpPort(body.smtpPort, prevSmtpPort);
  if (!smtpPortRes.ok) {
    return Response.json({ ok: false, error: smtpPortRes.error }, { status: 400 });
  }
  const nextSmtpPort = smtpPortRes.value;

  const nextSmtpSecurity =
    body.smtpSecurity !== undefined
      ? normalizeSmtpSecurity(body.smtpSecurity, nextSmtpPort)
      : body.smtpPort !== undefined
        ? normalizeSmtpSecurity(undefined, nextSmtpPort)
        : normalizeSmtpSecurity(cur.smtpSecurity, nextSmtpPort);
  const secPortCheck = validateSmtpSecurityForPort(nextSmtpPort, nextSmtpSecurity);
  if (!secPortCheck.ok) {
    return Response.json({ ok: false, error: secPortCheck.error }, { status: 400 });
  }

  let nextSmtpUser = (cur.smtpUser || "").trim();
  if (body.smtpUser !== undefined) {
    if (typeof body.smtpUser !== "string") {
      return Response.json({ ok: false, error: "SMTP 用户名必须是字符串" }, { status: 400 });
    }
    const userRes = validateSmtpUser(body.smtpUser);
    if (!userRes.ok) {
      return Response.json({ ok: false, error: userRes.error }, { status: 400 });
    }
    nextSmtpUser = userRes.value;
  }

  let nextSmtpPassEnc = cur.smtpPassEnc;
  let nextSmtpPassHint = cur.smtpPassHint;
  let providedNewSmtpPass = false;
  if (body.clearSmtpPass === true) {
    nextSmtpPassEnc = undefined;
    nextSmtpPassHint = undefined;
  } else if (body.smtpPass !== undefined) {
    if (typeof body.smtpPass !== "string") {
      return Response.json({ ok: false, error: "SMTP 密码/授权码必须是字符串" }, { status: 400 });
    }
    if (body.smtpPass !== "") {
      const passRes = validateSmtpPassword(body.smtpPass);
      if (!passRes.ok) {
        return Response.json({ ok: false, error: passRes.error }, { status: 400 });
      }
      if (!hasVaultMasterKey(env, allowDevKey)) {
        return Response.json(
          { ok: false, error: "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证" },
          { status: 503 }
        );
      }
      nextSmtpPassEnc = await encryptVaultSecret(env, passRes.value, allowDevKey);
      nextSmtpPassHint = passRes.hint;
      providedNewSmtpPass = true;
    }
  }

  // Prevent credential exfiltration via SMTP host/port redirection of a write-only saved password
  const smtpEndpointChanged = nextSmtpHost !== prevSmtpHost || nextSmtpPort !== prevSmtpPort;
  if (
    smtpEndpointChanged &&
    nextSmtpHost !== "" &&
    Boolean(cur.smtpPassEnc) &&
    !providedNewSmtpPass &&
    body.clearSmtpPass !== true
  ) {
    return Response.json(
      {
        ok: false,
        error: "变更 SMTP 服务器或端口时，为防止已有密码/授权码被重定向外带，请同次重新填写密码或先清除已存凭证",
      },
      { status: 400 }
    );
  }

  let nextEmailFrom = cur.emailFrom;
  let nextEmailTo = cur.emailTo;
  if (nextProvider !== "none") {
    nextEmailFrom = sanitizeEmailHeader(
      typeof body.emailFrom === "string" ? body.emailFrom : cur.emailFrom
    );
    nextEmailTo = sanitizeEmailHeader(
      typeof body.emailTo === "string" ? body.emailTo : cur.emailTo
    );
    if (!isValidEmailFormat(nextEmailFrom)) {
      return Response.json({ ok: false, error: "发件人邮箱格式不正确" }, { status: 400 });
    }
    if (!isValidEmailFormat(nextEmailTo)) {
      return Response.json({ ok: false, error: "接收告警邮箱格式不正确" }, { status: 400 });
    }
  } else {
    if (typeof body.emailFrom === "string") {
      const candidateFrom = sanitizeEmailHeader(body.emailFrom);
      if (isValidEmailFormat(candidateFrom)) nextEmailFrom = candidateFrom;
    }
    if (typeof body.emailTo === "string") {
      const candidateTo = sanitizeEmailHeader(body.emailTo);
      if (isValidEmailFormat(candidateTo)) nextEmailTo = candidateTo;
    }
  }

  // Telegram Chat ID (optional panel override; clearable to fall back to Worker Secret)
  let nextTgChatId = cur.tgChatId || "";
  if (body.clearTgChatId === true) {
    nextTgChatId = "";
  } else if (body.tgChatId !== undefined) {
    if (typeof body.tgChatId !== "string") {
      return Response.json({ ok: false, error: "Telegram Chat ID 必须是字符串" }, { status: 400 });
    }
    const chatRes = validateTelegramChatId(body.tgChatId);
    if (!chatRes.ok) {
      return Response.json({ ok: false, error: chatRes.error }, { status: 400 });
    }
    nextTgChatId = chatRes.value;
  }

  // Optional custom Telegram API proxy base URL
  const prevTgApiBase = (cur.tgApiBase || "").trim().replace(/\/+$/, "");
  let nextTgApiBase = prevTgApiBase;
  if (body.tgApiBase !== undefined) {
    if (typeof body.tgApiBase !== "string") {
      return Response.json({ ok: false, error: "Telegram API 基址必须是字符串" }, { status: 400 });
    }
    const baseRes = validateTelegramApiBase(body.tgApiBase);
    if (!baseRes.ok) {
      return Response.json({ ok: false, error: baseRes.error }, { status: 400 });
    }
    nextTgApiBase = baseRes.value === OFFICIAL_TELEGRAM_API_BASE ? "" : baseRes.value;
  }

  // Write-only encrypted WeCom Webhook URL
  let nextWecomEnc = cur.wecomWebhookEnc;
  let nextWecomHint = cur.wecomWebhookHint;
  if (body.clearWecomWebhook === true) {
    nextWecomEnc = undefined;
    nextWecomHint = undefined;
  } else if (body.wecomWebhookUrl !== undefined) {
    if (typeof body.wecomWebhookUrl !== "string") {
      return Response.json({ ok: false, error: "企业微信 Webhook URL 必须是字符串" }, { status: 400 });
    }
    if (body.wecomWebhookUrl.trim() !== "") {
      const wecomRes = validateWeComWebhookUrl(body.wecomWebhookUrl);
      if (!wecomRes.ok) {
        return Response.json({ ok: false, error: wecomRes.error }, { status: 400 });
      }
      if (!hasVaultMasterKey(env, allowDevKey)) {
        return Response.json(
          { ok: false, error: "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证" },
          { status: 503 }
        );
      }
      nextWecomEnc = await encryptVaultSecret(env, wecomRes.value, allowDevKey);
      nextWecomHint = wecomRes.hint;
    }
  }

  // Write-only encrypted Telegram Bot Token
  let nextTgTokenEnc = cur.tgBotTokenEnc;
  let nextTgTokenHint = cur.tgBotTokenHint;
  let providedNewTgToken = false;
  if (body.clearTgBotToken === true) {
    nextTgTokenEnc = undefined;
    nextTgTokenHint = undefined;
    // Also clear stale panel custom proxy when clearing panel token unless explicitly reset
    if (body.tgApiBase === undefined) {
      nextTgApiBase = "";
    }
  } else if (body.tgBotToken !== undefined) {
    if (typeof body.tgBotToken !== "string") {
      return Response.json({ ok: false, error: "Telegram Bot Token 必须是字符串" }, { status: 400 });
    }
    if (body.tgBotToken.trim() !== "") {
      const tokenRes = validateTelegramBotToken(body.tgBotToken);
      if (!tokenRes.ok) {
        return Response.json({ ok: false, error: tokenRes.error }, { status: 400 });
      }
      if (!hasVaultMasterKey(env, allowDevKey)) {
        return Response.json(
          { ok: false, error: "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证" },
          { status: 503 }
        );
      }
      nextTgTokenEnc = await encryptVaultSecret(env, tokenRes.value, allowDevKey);
      nextTgTokenHint = tokenRes.hint;
      providedNewTgToken = true;
    }
  }

  // Prevent credential exfiltration via custom Telegram proxy redirection:
  // 1. Changing or setting a custom `tgApiBase` requires supplying `tgBotToken` in the same request
  //    so an existing write-only token can never be silently redirected to an arbitrary proxy.
  // 2. A panel custom `tgApiBase` cannot be paired with a Worker Secret `TG_BOT_TOKEN` (no panel token).
  const isCustomTgBase = Boolean(nextTgApiBase && nextTgApiBase !== OFFICIAL_TELEGRAM_API_BASE);
  if (isCustomTgBase && nextTgApiBase !== prevTgApiBase && !providedNewTgToken) {
    return Response.json(
      {
        ok: false,
        error:
          "设置或变更自定义 Telegram API 反代基址时，为防止已有 Bot Token 被重定向外带，请同次重新填写 Bot Token",
      },
      { status: 400 }
    );
  }
  if (isCustomTgBase && !nextTgTokenEnc) {
    return Response.json(
      {
        ok: false,
        error:
          "自定义 Telegram API 反代基址仅可与面板保存的 Bot Token 搭配使用（环境变量 TG_BOT_TOKEN 仅允许配合环境变量 TG_API_BASE）",
      },
      { status: 400 }
    );
  }

  // Sustained resource anomaly thresholds & optional custom Agent report origin
  const cpuAlertRes = parseValidatedNumber(body.cpuAlertPct, cur.cpuAlertPct, 50, 100, "CPU 告警阈值", true);
  if (!cpuAlertRes.ok) return Response.json({ ok: false, error: cpuAlertRes.error }, { status: 400 });
  const cpuMinRes = parseValidatedNumber(body.cpuAlertMinutes, cur.cpuAlertMinutes, 2, 30, "CPU 持续分钟数", true);
  if (!cpuMinRes.ok) return Response.json({ ok: false, error: cpuMinRes.error }, { status: 400 });
  const diskAlertRes = parseValidatedNumber(body.diskAlertPct, cur.diskAlertPct, 60, 99, "磁盘告警阈值", true);
  if (!diskAlertRes.ok) return Response.json({ ok: false, error: diskAlertRes.error }, { status: 400 });
  const swapAlertRes = parseValidatedNumber(body.swapAlertPct, cur.swapAlertPct, 50, 99, "Swap 告警阈值", true);
  if (!swapAlertRes.ok) return Response.json({ ok: false, error: swapAlertRes.error }, { status: 400 });
  const inodeAlertRes = parseValidatedNumber(
    body.inodeAlertPct,
    cur.inodeAlertPct ?? 90,
    50,
    99,
    "Inode 告警阈值",
    true
  );
  if (!inodeAlertRes.ok) return Response.json({ ok: false, error: inodeAlertRes.error }, { status: 400 });

  let nextQuietStart = normalizeClockHHMM(cur.quietHoursStart, "01:00");
  if (body.quietHoursStart !== undefined) {
    if (typeof body.quietHoursStart !== "string" || parseClockHHMM(body.quietHoursStart) === null) {
      return Response.json({ ok: false, error: "静默开始时间格式无效，应为 HH:MM（如 01:00）" }, { status: 400 });
    }
    nextQuietStart = body.quietHoursStart.trim();
  }
  let nextQuietEnd = normalizeClockHHMM(cur.quietHoursEnd, "07:00");
  if (body.quietHoursEnd !== undefined) {
    if (typeof body.quietHoursEnd !== "string" || parseClockHHMM(body.quietHoursEnd) === null) {
      return Response.json({ ok: false, error: "静默结束时间格式无效，应为 HH:MM（如 07:00）" }, { status: 400 });
    }
    nextQuietEnd = body.quietHoursEnd.trim();
  }
  const quietTzRes = parseValidatedNumber(
    body.quietHoursTzOffsetMin,
    normalizeTzOffsetMin(cur.quietHoursTzOffsetMin),
    -720,
    840,
    "静默时段时区偏移",
    true
  );
  if (!quietTzRes.ok) return Response.json({ ok: false, error: quietTzRes.error }, { status: 400 });

  const parseOptionalTcpThresh = (
    raw: unknown,
    fallback: number,
    label: string
  ): { ok: true; value: number } | { ok: false; error: string } => {
    if (raw === undefined || raw === null || raw === "") return { ok: true, value: fallback };
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, error: `${label}必须是有效数字` };
    const r = Math.round(n);
    if (r <= 0) return { ok: true, value: 0 };
    if (r < 200 || r > 500_000) {
      return { ok: false, error: `${label}需为 0（关闭）或 200 ~ 500000 之间的整数` };
    }
    return { ok: true, value: r };
  };
  const tcpInuseRes = parseOptionalTcpThresh(
    body.tcpInuseAlertThreshold,
    cur.tcpInuseAlertThreshold || 0,
    "TCP 活跃连接阈值"
  );
  if (!tcpInuseRes.ok) return Response.json({ ok: false, error: tcpInuseRes.error }, { status: 400 });
  const tcpTwRes = parseOptionalTcpThresh(
    body.tcpTwAlertThreshold,
    cur.tcpTwAlertThreshold || 0,
    "TCP TIME_WAIT 阈值"
  );
  if (!tcpTwRes.ok) return Response.json({ ok: false, error: tcpTwRes.error }, { status: 400 });

  // Custom Template Webhook public settings (Content-Type, body template, optional header name)
  const nextCustomWebhookContentType =
    body.customWebhookContentType !== undefined
      ? normalizeCustomWebhookContentType(body.customWebhookContentType)
      : normalizeCustomWebhookContentType(cur.customWebhookContentType);
  let nextCustomWebhookTemplate = cur.customWebhookBodyTemplate;
  if (body.customWebhookBodyTemplate !== undefined || body.customWebhookContentType !== undefined) {
    const rawTpl =
      body.customWebhookBodyTemplate !== undefined
        ? typeof body.customWebhookBodyTemplate === "string"
          ? body.customWebhookBodyTemplate
          : ""
        : cur.customWebhookBodyTemplate;
    if (body.customWebhookBodyTemplate !== undefined && typeof body.customWebhookBodyTemplate !== "string") {
      return Response.json({ ok: false, error: "自定义 Webhook 正文模板必须是字符串" }, { status: 400 });
    }
    const tplRes = validateCustomWebhookTemplate(rawTpl, nextCustomWebhookContentType);
    if (!tplRes.ok) {
      return Response.json({ ok: false, error: tplRes.error }, { status: 400 });
    }
    nextCustomWebhookTemplate = tplRes.value;
  }

  let nextCustomWebhookHeaderName = (cur.customWebhookHeaderName || "").trim();
  if (body.customWebhookHeaderName !== undefined) {
    if (typeof body.customWebhookHeaderName !== "string") {
      return Response.json({ ok: false, error: "自定义 Webhook 请求头名称必须是字符串" }, { status: 400 });
    }
    const hnRes = validateCustomWebhookHeaderName(body.customWebhookHeaderName);
    if (!hnRes.ok) {
      return Response.json({ ok: false, error: hnRes.error }, { status: 400 });
    }
    nextCustomWebhookHeaderName = hnRes.value;
  }

  // Anti-exfiltration: changing custom Webhook URL while a write-only Header secret is stored requires re-entering or clearing the Header secret
  const hasSavedWebhookHeaderSecret = Boolean(cur.extraVault?.custom_webhook?.secretEnc);
  const changingWebhookUrl =
    typeof body.customWebhookUrl === "string" && body.customWebhookUrl.trim() !== "";
  const providingNewWebhookHeaderSecret =
    typeof body.customWebhookHeaderValue === "string" && body.customWebhookHeaderValue.trim() !== "";
  if (
    hasSavedWebhookHeaderSecret &&
    changingWebhookUrl &&
    !providingNewWebhookHeaderSecret &&
    body.clearCustomWebhookHeaderValue !== true
  ) {
    return Response.json(
      {
        ok: false,
        error: "变更自定义 Webhook URL 时，为防止已有自定义 Header 密钥被重定向外带，请同次重新填写请求头密钥或先清除",
      },
      { status: 400 }
    );
  }

  let nextCustomReportOrigin = cur.customReportOrigin || "";
  if (body.customReportOrigin !== undefined) {
    if (typeof body.customReportOrigin !== "string") {
      return Response.json({ ok: false, error: "自定义 Agent 上报域名必须是字符串" }, { status: 400 });
    }
    const originRes = validateCustomReportOrigin(body.customReportOrigin);
    if (!originRes.ok) {
      return Response.json({ ok: false, error: originRes.error }, { status: 400 });
    }
    nextCustomReportOrigin = originRes.value;
  }

  // Write-only AES-256-GCM Vault updates for Bark / Feishu / DingTalk / Discord / Ntfy
  const nextExtraVault: Partial<Record<ExtraVaultChannelKey, StoredVaultItem>> = {
    ...(cur.extraVault || {}),
  };

  const applyExtraVaultField = async (
    key: ExtraVaultChannelKey,
    urlInput: unknown,
    clearUrl: unknown,
    urlValidator: (raw: string) => { ok: true; value: string; hint: string } | { ok: false; error: string },
    urlLabel: string,
    secretInput?: unknown,
    clearSecret?: unknown,
    secretValidator?: (raw: string) => { ok: true; value: string; hint: string } | { ok: false; error: string },
    secretLabel?: string
  ): Promise<string | null> => {
    const existingItem: StoredVaultItem = { ...(nextExtraVault[key] || {}) };
    if (clearUrl === true) {
      delete existingItem.enc;
      delete existingItem.hint;
    } else if (urlInput !== undefined) {
      if (typeof urlInput !== "string") return `${urlLabel}必须是字符串`;
      if (urlInput.trim() !== "") {
        const v = urlValidator(urlInput);
        if (!v.ok) return v.error;
        if (!hasVaultMasterKey(env, allowDevKey)) {
          return "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证";
        }
        existingItem.enc = await encryptVaultSecret(env, v.value, allowDevKey);
        existingItem.hint = v.hint;
      }
    }

    if (clearSecret === true) {
      delete existingItem.secretEnc;
      delete existingItem.secretHint;
    } else if (secretInput !== undefined && secretValidator) {
      if (typeof secretInput !== "string") return `${secretLabel || "密钥"}必须是字符串`;
      if (secretInput.trim() !== "") {
        const sv = secretValidator(secretInput);
        if (!sv.ok) return sv.error;
        if (!hasVaultMasterKey(env, allowDevKey)) {
          return "服务端未配置 SESSION_SECRET 或 ADMIN_PASSWORD，无法加密保存面板凭证";
        }
        existingItem.secretEnc = await encryptVaultSecret(env, sv.value, allowDevKey);
        existingItem.secretHint = sv.hint;
      }
    }

    if (existingItem.enc || existingItem.secretEnc) {
      nextExtraVault[key] = existingItem;
    } else {
      delete nextExtraVault[key];
    }
    return null;
  };

  const vaultErrors = [
    await applyExtraVaultField(
      "bark",
      body.barkWebhookUrl,
      body.clearBarkWebhook,
      validateBarkWebhookUrl,
      "Bark 推送地址"
    ),
    await applyExtraVaultField(
      "feishu",
      body.feishuWebhookUrl,
      body.clearFeishuWebhook,
      validateFeishuWebhookUrl,
      "飞书 Webhook URL",
      body.feishuSignSecret,
      body.clearFeishuSignSecret,
      (r) => validateSigningSecret(r, "飞书"),
      "飞书加签密钥"
    ),
    await applyExtraVaultField(
      "dingtalk",
      body.dingtalkWebhookUrl,
      body.clearDingtalkWebhook,
      validateDingTalkWebhookUrl,
      "钉钉 Webhook URL",
      body.dingtalkSignSecret,
      body.clearDingtalkSignSecret,
      (r) => validateSigningSecret(r, "钉钉"),
      "钉钉加签密钥"
    ),
    await applyExtraVaultField(
      "discord",
      body.discordWebhookUrl,
      body.clearDiscordWebhook,
      validateDiscordWebhookUrl,
      "Discord Webhook URL"
    ),
    await applyExtraVaultField(
      "ntfy",
      body.ntfyTopicUrl,
      body.clearNtfyTopic,
      validateNtfyTopicUrl,
      "Ntfy 主题地址",
      body.ntfyToken,
      body.clearNtfyToken,
      validateNtfyAccessToken,
      "Ntfy 访问令牌"
    ),
    await applyExtraVaultField(
      "custom_webhook",
      body.customWebhookUrl,
      body.clearCustomWebhookUrl,
      validateCustomWebhookUrl,
      "自定义 Webhook 地址",
      body.customWebhookHeaderValue,
      body.clearCustomWebhookHeaderValue,
      validateCustomWebhookHeaderValue,
      "自定义 Webhook 请求头密钥"
    ),
  ].filter((e): e is string => Boolean(e));

  if (vaultErrors.length > 0) {
    const errMsg = vaultErrors[0];
    const status = errMsg.includes("SESSION_SECRET") ? 503 : 400;
    return Response.json({ ok: false, error: errMsg }, { status });
  }

  const nextStored: StoredNotifySettings = {
    provider: nextProvider,
    emailFrom: nextEmailFrom,
    emailTo: nextEmailTo,
    emailTemplate: nextEmailTemplate,
    smtpHost: nextSmtpHost,
    smtpPort: nextSmtpPort,
    smtpSecurity: nextSmtpSecurity,
    smtpUser: nextSmtpUser,
    enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
    alertLocale:
      body.alertLocale !== undefined
        ? normalizeAlertLocale(body.alertLocale)
        : normalizeAlertLocale(cur.alertLocale),
    wecomEnabled: typeof body.wecomEnabled === "boolean" ? body.wecomEnabled : cur.wecomEnabled,
    telegramEnabled:
      typeof body.telegramEnabled === "boolean" ? body.telegramEnabled : cur.telegramEnabled,
    tgChatId: nextTgChatId,
    tgApiBase: nextTgApiBase,
    barkEnabled: typeof body.barkEnabled === "boolean" ? body.barkEnabled : Boolean(cur.barkEnabled),
    feishuEnabled:
      typeof body.feishuEnabled === "boolean" ? body.feishuEnabled : Boolean(cur.feishuEnabled),
    dingtalkEnabled:
      typeof body.dingtalkEnabled === "boolean"
        ? body.dingtalkEnabled
        : Boolean(cur.dingtalkEnabled),
    discordEnabled:
      typeof body.discordEnabled === "boolean" ? body.discordEnabled : Boolean(cur.discordEnabled),
    ntfyEnabled: typeof body.ntfyEnabled === "boolean" ? body.ntfyEnabled : Boolean(cur.ntfyEnabled),
    customWebhookEnabled:
      typeof body.customWebhookEnabled === "boolean"
        ? body.customWebhookEnabled
        : Boolean(cur.customWebhookEnabled),
    customWebhookContentType: nextCustomWebhookContentType,
    customWebhookBodyTemplate: nextCustomWebhookTemplate,
    customWebhookHeaderName: nextCustomWebhookHeaderName,
    weeklyDigestEnabled:
      typeof body.weeklyDigestEnabled === "boolean"
        ? body.weeklyDigestEnabled
        : Boolean(cur.weeklyDigestEnabled),
    weeklyDigestCheckUpdates:
      typeof body.weeklyDigestCheckUpdates === "boolean"
        ? body.weeklyDigestCheckUpdates
        : Boolean(cur.weeklyDigestCheckUpdates),
    resourceAlertsEnabled:
      typeof body.resourceAlertsEnabled === "boolean"
        ? body.resourceAlertsEnabled
        : Boolean(cur.resourceAlertsEnabled),
    cpuAlertPct: cpuAlertRes.value,
    cpuAlertMinutes: cpuMinRes.value,
    diskAlertPct: diskAlertRes.value,
    swapAlertPct: swapAlertRes.value,
    inodeAlertPct: inodeAlertRes.value,
    tcpInuseAlertThreshold: tcpInuseRes.value,
    tcpTwAlertThreshold: tcpTwRes.value,
    quietHoursEnabled:
      typeof body.quietHoursEnabled === "boolean"
        ? body.quietHoursEnabled
        : Boolean(cur.quietHoursEnabled),
    quietHoursStart: nextQuietStart,
    quietHoursEnd: nextQuietEnd,
    quietHoursTzOffsetMin: quietTzRes.value,
    quietHoursAllowCritical:
      typeof body.quietHoursAllowCritical === "boolean"
        ? body.quietHoursAllowCritical
        : typeof cur.quietHoursAllowCritical === "boolean"
          ? cur.quietHoursAllowCritical
          : true,
    customReportOrigin: nextCustomReportOrigin,
    ...(nextSmtpPassEnc ? { smtpPassEnc: nextSmtpPassEnc, smtpPassHint: nextSmtpPassHint || "" } : {}),
    ...(nextWecomEnc ? { wecomWebhookEnc: nextWecomEnc, wecomWebhookHint: nextWecomHint || "" } : {}),
    ...(nextTgTokenEnc ? { tgBotTokenEnc: nextTgTokenEnc, tgBotTokenHint: nextTgTokenHint || "" } : {}),
    ...(Object.keys(nextExtraVault).length > 0 ? { extraVault: nextExtraVault } : {}),
  };

  const serialized = JSON.stringify(nextStored);
  const nowSec = Math.floor(Date.now() / 1000);

  await env.DB.prepare(
    "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('notify_settings', ?, ?)"
  )
    .bind(serialized, nowSec)
    .run();

  const nextState = await resolveNotifyStateFromRaw(env, serialized, allowDevKey);

  return Response.json({
    ok: true,
    notify: nextState.publicSettings,
    notify_status: evaluateNotifyConfigStatus(nextState.publicSettings, env, nextState.credentials),
    bindings: nextState.bindings,
  });
}

export async function handleTestNotify(env: Env): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const isEn = (await loadRuntimeNotifySettings(env)).alertLocale === "en";
  const res = await dispatchAlert(
    env,
    {
      serverId: "test-probe",
      serverName: isEn ? "QuietPulse Self-Test" : "QuietPulse 自检探针",
      severity: "info",
      subject: isEn
        ? "[Test Alert] QuietPulse notification channel is healthy"
        : "[测试通知] QuietPulse 告警通道连通性正常",
      summary: isEn
        ? "This is a manual test notification triggered from your QuietPulse dashboard."
        : "这是一条由你在监控面板手动触发的测试通知。",
      details: isEn
        ? [
            "Architecture: Cloudflare Workers + D1 + 60s stateless short-conn",
            "Anti-fatigue: Edge-transition alerts + decoupled retry backoff active",
          ]
        : [
            "架构模式: Cloudflare Workers + D1 + 60s 无状态短连接",
            "防骚扰机制: 状态边沿跃迁触发 + 冷却窗口去重已启用",
          ],
      occurredAtSec: nowSec,
    },
    true
  );

  const detailText = res.sent
    ? res.error
      ? `测试通知已通过 [${res.channel}] 发出，但${res.error}。`
      : `测试通知已通过 [${res.channel}] 成功发出。`
    : `测试通知发送失败 (${res.channel}): ${res.error || "未知错误"}`;

  await env.DB.prepare(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
     VALUES (?, 'system', 'QuietPulse 系统', 'system', ?, '手动触发告警通道自检', ?, ?, ?)`
  )
    .bind(nowSec, res.sent && !res.error ? "ok" : "warn", detailText, res.sent ? 1 : -1, res.channel)
    .run();

  return Response.json({ ok: res.sent && !res.error, result: res });
}

export async function handleSendDigestNow(env: Env): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const res = await dispatchWeeklyHealthDigest(env, undefined, nowSec, true);
  if (!res.sent) {
    return Response.json(
      { ok: false, error: res.error || `周报推送未完成 (${res.channel})`, result: res },
      { status: res.channel === "skipped" ? 400 : 200 }
    );
  }
  return Response.json({ ok: true, result: res });
}

/**
 * Exports sanitized node metadata & non-secret notification settings as portable JSON.
 * Intentionally excludes all node token hashes, raw tokens, and AES-GCM vault ciphertexts.
 */
export async function handleBackupExport(env: Env, req?: Request): Promise<Response> {
  const allowDevKey = req ? isLocalRequest(req) : true;
  const [srvRes, notifyState] = await Promise.all([
    env.DB.prepare("SELECT * FROM servers ORDER BY sort_order ASC, created_at ASC").all<ServerRow>(),
    loadResolvedNotifyState(env, allowDevKey),
  ]);

  const nodes = srvRes.results.map((s) => ({
    id: s.id,
    name: s.name,
    region_code: s.region_code,
    region_label: s.region_label,
    is_domestic: Boolean(s.is_domestic),
    sort_order: s.sort_order,
    primary_nic: s.primary_nic,
    billing_mode: s.billing_mode,
    billing_reset_day: s.billing_reset_day,
    billing_cycle_type: normalizeBillingCycleType(s.billing_cycle_type),
    billing_cycle_days: normalizeBillingCycleDays(s.billing_cycle_days),
    billing_anchor_date: (s.billing_anchor_date || "").trim(),
    monthly_quota_gb: s.monthly_quota_gb,
    traffic_unit_base: normalizeTrafficUnitBase(s.traffic_unit_base),
    billing_tz_offset_min: normalizeTzOffsetMin(s.billing_tz_offset_min),
    exclude_from_total: Boolean(s.exclude_from_total),
    expiry_date: s.expiry_date,
    price_label: s.price_label,
    auto_renew: Boolean(s.auto_renew),
    auto_renew_months: VALID_AUTO_RENEW_MONTHS.has(Number(s.auto_renew_months ?? 1))
      ? Number(s.auto_renew_months ?? 1)
      : 1,
    offline_threshold_sec: s.offline_threshold_sec,
    report_interval_sec: s.report_interval_sec,
    notes: s.notes,
    tags: parseStoredTags(s.tags_json),
    alert_overrides: parseStoredAlertOverrides(s.alert_overrides_json),
  }));

  const pub = notifyState.publicSettings;
  // Never export panel custom tgApiBase (bound to write-only panel token) or any secret ciphertexts
  const safeNotify = {
    enabled: pub.enabled,
    alertLocale: pub.alertLocale,
    provider: pub.provider,
    emailFrom: pub.emailFrom,
    emailTo: pub.emailTo,
    emailTemplate: pub.emailTemplate,
    smtpHost: pub.smtpHost,
    smtpPort: pub.smtpPort,
    smtpSecurity: pub.smtpSecurity,
    smtpUser: pub.smtpUser,
    wecomEnabled: pub.wecomEnabled,
    telegramEnabled: pub.telegramEnabled,
    tgChatId: pub.tgChatId,
    barkEnabled: pub.barkEnabled,
    feishuEnabled: pub.feishuEnabled,
    dingtalkEnabled: pub.dingtalkEnabled,
    discordEnabled: pub.discordEnabled,
    ntfyEnabled: pub.ntfyEnabled,
    customWebhookEnabled: pub.customWebhookEnabled,
    customWebhookContentType: pub.customWebhookContentType,
    customWebhookBodyTemplate: pub.customWebhookBodyTemplate,
    customWebhookHeaderName: pub.customWebhookHeaderName,
    weeklyDigestEnabled: pub.weeklyDigestEnabled,
    weeklyDigestCheckUpdates: pub.weeklyDigestCheckUpdates,
    resourceAlertsEnabled: pub.resourceAlertsEnabled,
    cpuAlertPct: pub.cpuAlertPct,
    cpuAlertMinutes: pub.cpuAlertMinutes,
    diskAlertPct: pub.diskAlertPct,
    swapAlertPct: pub.swapAlertPct,
    inodeAlertPct: pub.inodeAlertPct,
    tcpInuseAlertThreshold: pub.tcpInuseAlertThreshold,
    tcpTwAlertThreshold: pub.tcpTwAlertThreshold,
    quietHoursEnabled: pub.quietHoursEnabled,
    quietHoursStart: pub.quietHoursStart,
    quietHoursEnd: pub.quietHoursEnd,
    quietHoursTzOffsetMin: pub.quietHoursTzOffsetMin,
    quietHoursAllowCritical: pub.quietHoursAllowCritical,
    customReportOrigin: pub.customReportOrigin,
  };

  return Response.json({
    ok: true,
    format: "quietpulse-backup-v1",
    worker_version: WORKER_VERSION,
    exported_at: Math.floor(Date.now() / 1000),
    servers: nodes,
    notify: safeNotify,
  });
}

/**
 * Restores sanitized node metadata & non-secret notification settings from a quietpulse-backup-v1 JSON payload.
 * Existing servers are updated in-place (preserving their tokens & live telemetry); new servers receive fresh tokens.
 * Existing panel AES-GCM vault credentials are always preserved untouched.
 */
export async function handleBackupImport(req: Request, env: Env): Promise<Response> {
  const parsed = await readBoundedJson(req, 256 * 1024);
  if (!parsed.ok) {
    return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
  }
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return Response.json({ ok: false, error: "备份文件不是合法的 JSON 对象" }, { status: 400 });
  }
  const payload = parsed.data as {
    format?: unknown;
    servers?: unknown;
    notify?: unknown;
  };
  if (payload.format !== "quietpulse-backup-v1") {
    return Response.json(
      { ok: false, error: "不支持的备份格式（仅支持 quietpulse-backup-v1）" },
      { status: 400 }
    );
  }
  if (payload.servers !== undefined && !Array.isArray(payload.servers)) {
    return Response.json({ ok: false, error: "备份中的 servers 字段必须是数组" }, { status: 400 });
  }
  const incomingServers = Array.isArray(payload.servers) ? payload.servers : [];
  if (incomingServers.length > 200) {
    return Response.json({ ok: false, error: "一次最多导入 200 个节点，请拆分备份后重试" }, { status: 413 });
  }

  const existingRes = await env.DB.prepare(
    `SELECT id, created_at, billing_reset_day, billing_tz_offset_min, billing_cycle_type,
            billing_cycle_days, billing_anchor_date FROM servers`
  ).all<Pick<ServerRow, "id" | "created_at" | "billing_reset_day" | "billing_tz_offset_min" |
    "billing_cycle_type" | "billing_cycle_days" | "billing_anchor_date">>();
  const existingNodes = new Map(existingRes.results.map((r) => [r.id, r]));
  const importedIds = new Set<string>();
  const recalibrationIds: string[] = [];

  const nowSec = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  let updated = 0;
  let created = 0;

  for (let i = 0; i < incomingServers.length; i++) {
    const raw = incomingServers[i];
    const invalidNode = (reason: string) => Response.json(
      { ok: false, error: `备份中第 ${i + 1} 个节点${reason}` }, { status: 400 }
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalidNode("格式无效");
    const item = raw as UpsertServerBody;
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 64) : "";
    if (!name) return invalidNode("缺少名称");

    // Exported IDs may include a collision suffix beyond the 32-character slug.
    const backupId = item.id ?? "";
    if (typeof backupId !== "string" || (backupId && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(backupId))) {
      return invalidNode("的 ID 无效");
    }
    const id = backupId || slugifyId(name);
    if (!backupId && existingNodes.has(id)) return invalidNode("缺少 ID，名称与已有节点冲突");
    if (importedIds.has(id)) {
      return Response.json({ ok: false, error: "备份中存在重复的节点 ID：" + id }, { status: 400 });
    }
    importedIds.add(id);
    const existing = existingNodes.get(id);
    const billingMode = (
      typeof item.billing_mode === "string" && VALID_BILLING_MODES.has(item.billing_mode.trim() as BillingMode)
        ? item.billing_mode.trim()
        : "bidirectional"
    ) as BillingMode;
    const isDom = item.is_domestic ? 1 : 0;
    const resetRes = parseValidatedNumber(item.billing_reset_day, 1, 1, 31, "重置日", true);
    const quotaRes = parseValidatedNumber(item.monthly_quota_gb, 1000, 1, 1_000_000, "配额", false);
    const thRes = parseValidatedNumber(item.offline_threshold_sec, isDom ? 720 : 180, 60, 7200, "阈值", true);
    const intRes = parseValidatedNumber(item.report_interval_sec, 60, 30, 600, "间隔", true);
    const sortRes = parseValidatedNumber(item.sort_order, i * 10, -100000, 100000, "排序", true);
    const tzRes = parseValidatedNumber(item.billing_tz_offset_min, 480, -720, 840, "时区", true);
    if (!resetRes.ok || !quotaRes.ok || !thRes.ok || !intRes.ok || !sortRes.ok || !tzRes.ok) {
      return invalidNode("的数值配置无效");
    }
    const expiryDate =
      typeof item.expiry_date === "string" && isValidExpiryDate(item.expiry_date.trim())
        ? item.expiry_date.trim()
        : "";
    const unitBase = normalizeTrafficUnitBase(item.traffic_unit_base);
    const excludeTotal = item.exclude_from_total ? 1 : 0;
    const cycleType = normalizeBillingCycleType(item.billing_cycle_type);
    const cycleDays = normalizeBillingCycleDays(item.billing_cycle_days);
    const anchorDate =
      typeof item.billing_anchor_date === "string" && isValidExpiryDate(item.billing_anchor_date.trim())
        ? item.billing_anchor_date.trim()
        : "";
    const autoRenew = item.auto_renew ? 1 : 0;
    const rawAutoMonths =
      item.auto_renew_months !== undefined && item.auto_renew_months !== null
        ? Math.floor(Number(item.auto_renew_months))
        : 1;
    const autoRenewMonths = VALID_AUTO_RENEW_MONTHS.has(rawAutoMonths) ? rawAutoMonths : 1;
    const regionCode =
      (typeof item.region_code === "string" ? item.region_code : "JP").trim().toUpperCase().slice(0, 8) || "JP";
    const regionLabel = (typeof item.region_label === "string" ? item.region_label : "").trim().slice(0, 48);
    const primaryNic = sanitizeNicList(typeof item.primary_nic === "string" ? item.primary_nic : "");
    const priceLabel = (typeof item.price_label === "string" ? item.price_label : "").trim().slice(0, 48);
    const notes = (typeof item.notes === "string" ? item.notes : "").trim().slice(0, 200);
    const tagsJson = JSON.stringify(sanitizeServerTags(item.tags));
    const ovRes = sanitizeAlertOverrides(item.alert_overrides);
    if (!ovRes.ok) return invalidNode(`的告警阈值覆写无效：${ovRes.error}`);
    const overridesJson = JSON.stringify(ovRes.value);
    const cycleKey = computeBillingCycleKey(nowSec, resetRes.value, tzRes.value, {
      cycleType,
      cycleDays,
      anchorDate,
      fallbackCreatedAtSec: existing?.created_at ?? nowSec,
    });

    if (existing) {
      // A changed rule invalidates the cycle computed above. The NOT NULL
      // constraint on current_cycle_key then aborts the whole import batch.
      const cycleChanged = existing.billing_reset_day !== resetRes.value ||
        existing.billing_tz_offset_min !== tzRes.value || existing.billing_cycle_type !== cycleType ||
        existing.billing_cycle_days !== cycleDays || existing.billing_anchor_date !== anchorDate;
      if (cycleChanged) recalibrationIds.push(id);
      stmts.push(
        env.DB.prepare(
          `UPDATE servers SET
            name = ?, region_code = ?, region_label = ?, is_domestic = ?, sort_order = ?,
            primary_nic = ?, billing_mode = ?, billing_reset_day = ?,
            billing_cycle_type = ?, billing_cycle_days = ?, billing_anchor_date = ?,
            monthly_quota_gb = ?, traffic_unit_base = ?, billing_tz_offset_min = ?, exclude_from_total = ?,
            current_cycle_key = CASE
              WHEN billing_reset_day = ? AND billing_tz_offset_min = ? AND billing_cycle_type = ?
                AND billing_cycle_days = ? AND billing_anchor_date = ? AND created_at = ?
              THEN COALESCE(?, current_cycle_key) END,
            expiry_date = ?, price_label = ?, auto_renew = ?, auto_renew_months = ?,
            offline_threshold_sec = ?, report_interval_sec = ?,
            notes = ?, tags_json = ?, alert_overrides_json = ?, updated_at = ?
           WHERE id = ?`
        ).bind(
          name,
          regionCode,
          regionLabel,
          isDom,
          sortRes.value,
          primaryNic,
          billingMode,
          resetRes.value,
          cycleType,
          cycleDays,
          anchorDate,
          quotaRes.value,
          unitBase,
          tzRes.value,
          excludeTotal,
          existing.billing_reset_day,
          existing.billing_tz_offset_min,
          existing.billing_cycle_type,
          existing.billing_cycle_days,
          existing.billing_anchor_date,
          existing.created_at,
          cycleChanged ? cycleKey : null,
          expiryDate,
          priceLabel,
          autoRenew,
          autoRenewMonths,
          thRes.value,
          intRes.value,
          notes,
          tagsJson,
          overridesJson,
          nowSec,
          id
        )
      );
      updated += 1;
    } else {
      const rawToken = `qp_${id.replace(/-/g, "_")}_${randomHex(16)}`;
      const tokenHash = await sha256Hex(rawToken);
      const tokenHint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO servers (
            id, name, region_code, region_label, is_domestic, token_hash, token_hint,
            sort_order, primary_nic, billing_mode, billing_reset_day,
            billing_cycle_type, billing_cycle_days, billing_anchor_date,
            monthly_quota_gb, traffic_unit_base, billing_tz_offset_min, exclude_from_total,
            current_cycle_key, expiry_date, price_label, auto_renew, auto_renew_months,
            offline_threshold_sec, report_interval_sec, notes, tags_json, alert_overrides_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          id,
          name,
          regionCode,
          regionLabel,
          isDom,
          tokenHash,
          tokenHint,
          sortRes.value,
          primaryNic,
          billingMode,
          resetRes.value,
          cycleType,
          cycleDays,
          anchorDate,
          quotaRes.value,
          unitBase,
          tzRes.value,
          excludeTotal,
          cycleKey,
          expiryDate,
          priceLabel,
          autoRenew,
          autoRenewMonths,
          thRes.value,
          intRes.value,
          notes,
          tagsJson,
          overridesJson,
          nowSec,
          nowSec
        )
      );
      created += 1;
    }
  }

  let notifyRestored = false;
  if (payload.notify && typeof payload.notify === "object" && !Array.isArray(payload.notify)) {
    const allowDevKey = isLocalRequest(req);
    const curState = await loadResolvedNotifyState(env, allowDevKey);
    const cur = curState.stored;
    const n = payload.notify as Record<string, unknown>;
    const nextProvider =
      typeof n.provider === "string" && isValidNotifyProvider(n.provider.trim())
        ? n.provider.trim()
        : cur.provider;
    const candFrom = typeof n.emailFrom === "string" ? sanitizeEmailHeader(n.emailFrom) : cur.emailFrom;
    const candTo = typeof n.emailTo === "string" ? sanitizeEmailHeader(n.emailTo) : cur.emailTo;
    const nextFrom = isValidEmailFormat(candFrom) ? candFrom : cur.emailFrom;
    const nextTo = isValidEmailFormat(candTo) ? candTo : cur.emailTo;
    const chatRes = typeof n.tgChatId === "string" ? validateTelegramChatId(n.tgChatId) : null;
    const originRes =
      typeof n.customReportOrigin === "string" ? validateCustomReportOrigin(n.customReportOrigin) : null;
    const cpuP = parseValidatedNumber(n.cpuAlertPct, cur.cpuAlertPct, 50, 100, "CPU", true);
    const cpuM = parseValidatedNumber(n.cpuAlertMinutes, cur.cpuAlertMinutes, 2, 30, "CPU分钟", true);
    const diskP = parseValidatedNumber(n.diskAlertPct, cur.diskAlertPct, 60, 99, "磁盘", true);
    const swapP = parseValidatedNumber(n.swapAlertPct, cur.swapAlertPct, 50, 99, "Swap", true);
    const inodeP = parseValidatedNumber(n.inodeAlertPct, cur.inodeAlertPct ?? 90, 50, 99, "Inode", true);
    const quietTzP = parseValidatedNumber(
      n.quietHoursTzOffsetMin,
      normalizeTzOffsetMin(cur.quietHoursTzOffsetMin),
      -720,
      840,
      "静默时区",
      true
    );
    const parseImportTcp = (raw: unknown, fb: number): number => {
      if (raw === undefined || raw === null || raw === "") return fb;
      const num = Math.round(Number(raw));
      if (!Number.isFinite(num)) return fb;
      if (num <= 0) return 0;
      return Math.max(200, Math.min(500_000, num));
    };

    // Never redirect an already-saved panel SMTP password to a different host/port during backup import
    const canRestoreSmtpHost = !cur.smtpPassEnc;
    const impSmtpHost =
      canRestoreSmtpHost && typeof n.smtpHost === "string"
        ? (() => {
            const r = validateSmtpHost(n.smtpHost);
            return r.ok ? r.value : cur.smtpHost;
          })()
        : cur.smtpHost;
    const impSmtpPort =
      canRestoreSmtpHost && n.smtpPort !== undefined
        ? (() => {
            const r = validateSmtpPort(n.smtpPort, cur.smtpPort || 465);
            return r.ok ? r.value : cur.smtpPort || 465;
          })()
        : cur.smtpPort || 465;
    const impSmtpSec = normalizeSmtpSecurity(
      canRestoreSmtpHost && n.smtpSecurity !== undefined ? n.smtpSecurity : cur.smtpSecurity,
      impSmtpPort
    );
    const impSmtpUser =
      typeof n.smtpUser === "string"
        ? (() => {
            const r = validateSmtpUser(n.smtpUser);
            return r.ok ? r.value : cur.smtpUser;
          })()
        : cur.smtpUser;
    const impWhCt =
      n.customWebhookContentType !== undefined
        ? normalizeCustomWebhookContentType(n.customWebhookContentType)
        : normalizeCustomWebhookContentType(cur.customWebhookContentType);
    const impWhTpl =
      typeof n.customWebhookBodyTemplate === "string"
        ? (() => {
            const r = validateCustomWebhookTemplate(n.customWebhookBodyTemplate, impWhCt);
            return r.ok ? r.value : cur.customWebhookBodyTemplate;
          })()
        : cur.customWebhookBodyTemplate;
    const impWhHdr =
      typeof n.customWebhookHeaderName === "string"
        ? (() => {
            const r = validateCustomWebhookHeaderName(n.customWebhookHeaderName);
            return r.ok ? r.value : cur.customWebhookHeaderName;
          })()
        : cur.customWebhookHeaderName;

    const merged: StoredNotifySettings = {
      ...cur,
      provider: nextProvider,
      emailFrom: nextFrom,
      emailTo: nextTo,
      emailTemplate:
        n.emailTemplate !== undefined
          ? normalizeEmailTemplate(n.emailTemplate)
          : normalizeEmailTemplate(cur.emailTemplate),
      smtpHost: impSmtpHost,
      smtpPort: impSmtpPort,
      smtpSecurity: impSmtpSec,
      smtpUser: impSmtpUser,
      enabled: typeof n.enabled === "boolean" ? n.enabled : cur.enabled,
      alertLocale:
        n.alertLocale !== undefined
          ? normalizeAlertLocale(n.alertLocale)
          : normalizeAlertLocale(cur.alertLocale),
      wecomEnabled: typeof n.wecomEnabled === "boolean" ? n.wecomEnabled : cur.wecomEnabled,
      telegramEnabled:
        typeof n.telegramEnabled === "boolean" ? n.telegramEnabled : cur.telegramEnabled,
      tgChatId: chatRes?.ok ? chatRes.value : cur.tgChatId,
      barkEnabled: typeof n.barkEnabled === "boolean" ? n.barkEnabled : Boolean(cur.barkEnabled),
      feishuEnabled:
        typeof n.feishuEnabled === "boolean" ? n.feishuEnabled : Boolean(cur.feishuEnabled),
      dingtalkEnabled:
        typeof n.dingtalkEnabled === "boolean" ? n.dingtalkEnabled : Boolean(cur.dingtalkEnabled),
      discordEnabled:
        typeof n.discordEnabled === "boolean" ? n.discordEnabled : Boolean(cur.discordEnabled),
      ntfyEnabled: typeof n.ntfyEnabled === "boolean" ? n.ntfyEnabled : Boolean(cur.ntfyEnabled),
      customWebhookEnabled:
        typeof n.customWebhookEnabled === "boolean"
          ? n.customWebhookEnabled
          : Boolean(cur.customWebhookEnabled),
      customWebhookContentType: impWhCt,
      customWebhookBodyTemplate: impWhTpl,
      customWebhookHeaderName: impWhHdr,
      weeklyDigestEnabled:
        typeof n.weeklyDigestEnabled === "boolean"
          ? n.weeklyDigestEnabled
          : Boolean(cur.weeklyDigestEnabled),
      weeklyDigestCheckUpdates:
        typeof n.weeklyDigestCheckUpdates === "boolean"
          ? n.weeklyDigestCheckUpdates
          : Boolean(cur.weeklyDigestCheckUpdates),
      resourceAlertsEnabled:
        typeof n.resourceAlertsEnabled === "boolean"
          ? n.resourceAlertsEnabled
          : cur.resourceAlertsEnabled,
      cpuAlertPct: cpuP.ok ? cpuP.value : cur.cpuAlertPct,
      cpuAlertMinutes: cpuM.ok ? cpuM.value : cur.cpuAlertMinutes,
      diskAlertPct: diskP.ok ? diskP.value : cur.diskAlertPct,
      swapAlertPct: swapP.ok ? swapP.value : cur.swapAlertPct,
      inodeAlertPct: inodeP.ok ? inodeP.value : (cur.inodeAlertPct ?? 90),
      tcpInuseAlertThreshold: parseImportTcp(n.tcpInuseAlertThreshold, cur.tcpInuseAlertThreshold || 0),
      tcpTwAlertThreshold: parseImportTcp(n.tcpTwAlertThreshold, cur.tcpTwAlertThreshold || 0),
      quietHoursEnabled:
        typeof n.quietHoursEnabled === "boolean"
          ? n.quietHoursEnabled
          : Boolean(cur.quietHoursEnabled),
      quietHoursStart: normalizeClockHHMM(n.quietHoursStart, cur.quietHoursStart || "01:00"),
      quietHoursEnd: normalizeClockHHMM(n.quietHoursEnd, cur.quietHoursEnd || "07:00"),
      quietHoursTzOffsetMin: quietTzP.ok
        ? quietTzP.value
        : normalizeTzOffsetMin(cur.quietHoursTzOffsetMin),
      quietHoursAllowCritical:
        typeof n.quietHoursAllowCritical === "boolean"
          ? n.quietHoursAllowCritical
          : typeof cur.quietHoursAllowCritical === "boolean"
            ? cur.quietHoursAllowCritical
            : true,
      customReportOrigin: originRes?.ok ? originRes.value : cur.customReportOrigin,
    };
    stmts.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('notify_settings', ?, ?)"
      ).bind(JSON.stringify(merged), nowSec)
    );
    notifyRestored = true;
  }

  if (stmts.length > 0) {
    try {
      await env.DB.batch(stmts);
    } catch (err) {
      if (/NOT NULL constraint failed: servers.current_cycle_key|UNIQUE constraint failed: servers.id/.test(String(err))) {
        return Response.json({ ok: false, error: "节点或计费规则已变更，请刷新后重新导入" }, { status: 409 });
      }
      throw err;
    }
  }

  return Response.json({
    ok: true, updated, created, notify_restored: notifyRestored,
    ...(recalibrationIds.length && { recalibration_required: true, recalibration_ids: recalibrationIds }),
  });
}

export async function handleSystemUpdateCheck(url: URL, env: Env): Promise<Response> {
  const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
  const result = await checkUpstreamRelease(env, { force });
  return Response.json(result, { status: 200 });
}

export async function handleReadOnlyTokensList(env: Env): Promise<Response> {
  const stored = await loadStoredReadOnlyTokens(env);
  return Response.json({ ok: true, tokens: toPublicReadOnlyTokens(stored) });
}

export async function handleCreateReadOnlyToken(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req, 16 * 1024);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const body = bodyRes.data;
  const pwdErr = await verifySensitiveActionPassword(
    req,
    env,
    body.current_password ?? body.password
  );
  if (pwdErr) return pwdErr;

  const label = typeof body.label === "string" ? body.label.trim() : "";
  const includeNotes = Boolean(body.include_notes);
  const res = await createReadOnlyToken(env, {
    label,
    includeNotes,
    allowedServerIds: body.allowed_server_ids,
    ttlDays: body.ttl_days,
  });
  if (!res.ok) {
    return Response.json({ ok: false, error: res.error }, { status: res.status });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const scopeNote =
    res.item.allowed_server_ids.length > 0
      ? `限定 ${res.item.allowed_server_ids.length} 台节点白名单`
      : "全部节点";
  const expiryNote =
    res.item.expires_at !== null
      ? `有效期 ${Math.max(1, Math.round((res.item.expires_at - res.item.created_at) / 86400))} 天`
      : "长期有效";
  await env.DB.prepare(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
     VALUES (?, 'system', 'QuietPulse 安全', 'system', 'info', '已签发只读 API 令牌', ?, 0, '')`
  )
    .bind(
      nowSec,
      `已通过管理员口令确认签发只读令牌「${res.item.label}」(${res.item.hint})，范围：${scopeNote}，${expiryNote}，仅允许只读访问 overview / history / billing-history / events${res.item.include_notes ? "（含节点备注）" : "（已自动脱敏备注与邮箱）"}。`
    )
    .run();

  return Response.json({
    ok: true,
    token: res.token,
    item: res.item,
    tokens: res.tokens,
  });
}

export async function handleDeleteReadOnlyToken(
  tokenId: string,
  req: Request,
  env: Env
): Promise<Response> {
  const bodyRes = await readJsonObject(req, 16 * 1024, { allowEmpty: true });
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const pwdErr = await verifySensitiveActionPassword(
    req,
    env,
    bodyRes.data.current_password ?? bodyRes.data.password
  );
  if (pwdErr) return pwdErr;

  const res = await deleteReadOnlyToken(env, tokenId);
  if (res.ok) {
    const nowSec = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, 'system', 'QuietPulse 安全', 'system', 'info', '已吊销只读 API 令牌', ?, 0, '')`
    )
      .bind(
        nowSec,
        `已通过管理员口令确认吊销只读令牌「${res.removed?.label || "Token"}」(${res.removed?.hint || tokenId.slice(0, 8)})。`
      )
      .run();
  }
  return Response.json({ ok: true, deleted: res.ok, tokens: res.tokens });
}

export async function handleGetCfUsage(url: URL, req: Request, env: Env): Promise<Response> {
  const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
  const payload = await queryCloudflareRealUsage(env, {
    force,
    allowDevFallback: isLocalRequest(req),
  });
  return Response.json(payload, { status: 200 });
}

export async function handlePutCfUsage(req: Request, env: Env): Promise<Response> {
  const bodyRes = await readJsonObject(req, 16 * 1024);
  if (!bodyRes.ok) {
    return Response.json({ ok: false, error: bodyRes.error }, { status: bodyRes.status });
  }
  const res = await updateCfUsageConfig(env, bodyRes.data, isLocalRequest(req));
  if (!res.ok) {
    return Response.json({ ok: false, error: res.error }, { status: res.status });
  }
  return Response.json({ ok: true, config: res.config });
}
