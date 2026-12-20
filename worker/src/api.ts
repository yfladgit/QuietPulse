import {
  checkLoginRateLimit,
  clearLoginFailures,
  clearSessionCookie,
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
  sha256Hex,
  verifyAdminPassword,
} from "./auth";
import {
  WORKER_VERSION,
  bytesPerTrafficGB,
  computeBillableBytes,
  computeBillingCycleKey,
  daysUntilExpiry,
  daysUntilNextReset,
  normalizeTrafficUnitBase,
  normalizeTzOffsetMin,
} from "./billing";
import {
  OFFICIAL_TELEGRAM_API_BASE,
  dispatchAlert,
  evaluateNotifyConfigStatus,
  isValidNotifyProvider,
  loadResolvedNotifyState,
  resolveNotifyStateFromRaw,
  sanitizeEmailHeader,
  validateCustomReportOrigin,
  validateTelegramApiBase,
  validateTelegramBotToken,
  validateTelegramChatId,
  validateWeComWebhookUrl,
  type StoredNotifySettings,
} from "./notify";
import type { BillingMode, Env, ServerRow, SparkPoint } from "./types";

const VALID_BILLING_MODES = new Set<BillingMode>(["bidirectional", "tx_only", "max_dir"]);

async function readJsonObject(
  req: Request,
  maxBytes = 64 * 1024
): Promise<Record<string, unknown> | null> {
  const res = await readBoundedJson(req, maxBytes);
  if (!res.ok) return null;
  if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
    return null;
  }
  return res.data as Record<string, unknown>;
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
  const cycleKey = computeBillingCycleKey(nowSec, s.billing_reset_day, tzOffsetMin);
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
    monthly_quota_gb: s.monthly_quota_gb,
    traffic_unit_base: unitBase,
    billing_tz_offset_min: tzOffsetMin,
    exclude_from_total: Boolean(s.exclude_from_total),
    cycle_key: cycleKey,
    cycle_rx_bytes: rxBytes,
    cycle_tx_bytes: txBytes,
    cycle_billable_bytes: billableBytes,
    traffic_pct: trafficPct,
    days_until_reset: daysUntilNextReset(nowSec, s.billing_reset_day, tzOffsetMin),
    expiry_date: s.expiry_date,
    days_until_expiry: daysUntilExpiry(s.expiry_date, nowSec, tzOffsetMin),
    price_label: s.price_label,
    offline_threshold_sec: s.offline_threshold_sec,
    report_interval_sec: s.report_interval_sec,
    notes: s.notes,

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
    resource_alert_mask: Number(s.resource_alert_mask || 0),
    load_1: s.load_1,
    load_5: s.load_5,
    load_15: s.load_15 || 0,
    mem_used_bytes: s.mem_used_bytes,
    mem_total_bytes: s.mem_total_bytes,
    swap_used_bytes: s.swap_used_bytes,
    swap_total_bytes: s.swap_total_bytes,
    disk_used_bytes: s.disk_used_bytes,
    disk_total_bytes: s.disk_total_bytes,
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

  const body = (await readJsonObject(req)) as { password?: unknown } | null;
  if (!body) {
    return Response.json({ ok: false, error: "请求格式错误" }, { status: 400 });
  }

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

export async function handleOverview(env: Env, req?: Request): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const allowDevKey = req ? isLocalRequest(req) : true;
  // Read ONLY `servers` + `kv_meta(notify_settings)` — avoids scanning `events` on every 30s dashboard poll
  const [srvRes, notifyState] = await Promise.all([
    env.DB.prepare("SELECT * FROM servers ORDER BY sort_order ASC, created_at ASC").all<ServerRow>(),
    loadResolvedNotifyState(env, allowDevKey),
  ]);

  const servers = srvRes.results.map((s) => serializeServerForClient(s, nowSec));
  const notifySettings = notifyState.publicSettings;
  const notifyStatus = evaluateNotifyConfigStatus(notifySettings, env, notifyState.credentials);

  // Estimate steady-state daily D1 Free-tier consumption (post-0004 PK-only time-series tables):
  // - Writes: per report (1 metrics_raw + 1 servers) + daily raw purge (1) + hourly 4h-window rollup & hourly purge (120/node) + meta (25)
  // - Reads: 1m cron (servers + 2 meta) + heartbeat token lookup (1) + 4h-window hourly rollup (4) + daily purge (1)
  const activeCount = Math.max(1, servers.length);
  const avgInterval =
    servers.length > 0
      ? servers.reduce((acc, s) => acc + Math.max(30, s.report_interval_sec || 60), 0) /
        servers.length
      : 60;
  const estDailyReports = Math.round((86400 / avgInterval) * activeCount);
  const estDailyWrites = estDailyReports * 3 + 120 * activeCount + 25;
  const estDailyReads = 1440 * (activeCount + 2) + estDailyReports * 6;

  return Response.json({
    ok: true,
    worker_version: WORKER_VERSION,
    custom_report_origin: notifySettings.customReportOrigin || "",
    server_time: nowSec,
    default_dev_password: isUsingDefaultDevPassword(env, req),
    servers,
    recent_events: [],
    notify_summary: {
      provider: notifySettings.provider,
      enabled: notifySettings.enabled,
      email_to: notifySettings.emailTo,
      wecom_enabled: notifySettings.wecomEnabled,
      telegram_enabled: notifySettings.telegramEnabled,
      config_ready: notifyStatus.ready,
      config_issue: notifyStatus.issue,
      wecom_reserved: notifyState.bindings.has_wecom,
      telegram_reserved: notifyState.bindings.has_telegram,
    },
    d1_budget_estimate: {
      daily_writes: estDailyWrites,
      daily_writes_limit: 100000,
      writes_pct: Math.round((estDailyWrites / 100000) * 1000) / 10,
      daily_reads: estDailyReads,
      daily_reads_limit: 5000000,
      reads_pct: Math.round((estDailyReads / 5000000) * 1000) / 10,
    },
  });
}

export async function handleServerHistory(
  serverId: string,
  url: URL,
  env: Env
): Promise<Response> {
  const range = url.searchParams.get("range") || "24h";
  const nowSec = Math.floor(Date.now() / 1000);

  if (range === "24h" || range === "7d") {
    const windowSec = range === "24h" ? 24 * 3600 : 7 * 86400;
    const since = nowSec - windowSec;

    if (range === "24h") {
      // 1-minute raw detail (~1440 points max; downsample to 5-min buckets if dense for smooth SVG)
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

      return Response.json({
        ok: true,
        source: "metrics_raw",
        granularity: "5m (自 1m 原始表实时聚合)",
        range,
        points: results,
      });
    }

    // 7d: group 1m raw points into 30-minute buckets (~336 points)
    const { results } = await env.DB.prepare(
      `SELECT
         (ts / 1800) * 1800 AS bucket_ts,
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
       GROUP BY (ts / 1800) * 1800
       ORDER BY bucket_ts ASC`
    )
      .bind(serverId, since)
      .all();

    return Response.json({
      ok: true,
      source: "metrics_raw",
      granularity: "30m (自 7 天 1m 明细聚合)",
      range,
      points: results,
    });
  }

  // 30d or 90d -> query `metrics_hourly` (only ~720 or ~2160 rows scanned!)
  const days = range === "90d" ? 90 : 30;
  const since = nowSec - days * 86400;
  const bucketSec = days === 90 ? 6 * 3600 : 3600;

  const { results } = await env.DB.prepare(
    `SELECT
       CAST(hour_ts / ? AS INTEGER) * ? AS bucket_ts,
       ROUND(AVG(cpu_avg), 1) AS cpu_avg,
       ROUND(MAX(cpu_max), 1) AS cpu_max,
       ROUND(AVG(mem_avg), 1) AS mem_avg,
       ROUND(MAX(disk_max), 1) AS disk_pct,
       MAX(rx_rate_max) AS rx_rate_bps,
       MAX(tx_rate_max) AS tx_rate_bps,
       SUM(rx_bytes) AS rx_bytes,
       SUM(tx_bytes) AS tx_bytes
     FROM metrics_hourly
     WHERE server_id = ? AND hour_ts >= ?
     GROUP BY CAST(hour_ts / ? AS INTEGER) * ?
     ORDER BY bucket_ts ASC`
  )
    .bind(bucketSec, bucketSec, serverId, since, bucketSec, bucketSec)
    .all();

  return Response.json({
    ok: true,
    source: "metrics_hourly",
    granularity: days === 90 ? "6h (自 90 天小时归档表)" : "1h (自小时归档表)",
    range,
    points: results,
  });
}

export async function handleEventsList(url: URL, env: Env): Promise<Response> {
  const category = (url.searchParams.get("category") || "all").trim();
  const rawLimit = Number(url.searchParams.get("limit") || "100");
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(10, Math.floor(rawLimit))) : 100;

  if (category === "offline") {
    // 4-way indexed top-N UNION ALL keeps rows scanned bounded at <= 4 * limit instead of full category history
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

  if (category !== "all") {
    const { results } = await env.DB.prepare(
      `SELECT * FROM events WHERE category = ? ORDER BY ts DESC LIMIT ?`
    )
      .bind(category, limit)
      .all();
    return Response.json({ ok: true, events: results });
  }

  const { results } = await env.DB.prepare(
    `SELECT * FROM events ORDER BY ts DESC LIMIT ?`
  )
    .bind(limit)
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
  monthly_quota_gb?: number;
  traffic_unit_base?: number;
  billing_tz_offset_min?: number;
  exclude_from_total?: boolean;
  expiry_date?: string;
  price_label?: string;
  offline_threshold_sec?: number;
  report_interval_sec?: number;
  notes?: string;
  manual_used_gb?: number;
}

export async function handleCreateServer(req: Request, env: Env): Promise<Response> {
  const rawBody = await readJsonObject(req);
  if (!rawBody) {
    return Response.json({ ok: false, error: "请求体不是合法的 JSON 对象" }, { status: 400 });
  }
  const body = rawBody as UpsertServerBody;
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

  const quotaRes = parseValidatedNumber(
    body.monthly_quota_gb,
    1000,
    1,
    1_000_000,
    "月流量配额上限",
    false
  );
  if (!quotaRes.ok) return Response.json({ ok: false, error: quotaRes.error }, { status: 400 });

  const thresholdRes = parseValidatedNumber(
    body.offline_threshold_sec,
    defaultThreshold,
    60,
    7200,
    "离线告警阈值",
    true
  );
  if (!thresholdRes.ok) return Response.json({ ok: false, error: thresholdRes.error }, { status: 400 });

  const intervalRes = parseValidatedNumber(
    body.report_interval_sec,
    60,
    30,
    600,
    "上报间隔",
    true
  );
  if (!intervalRes.ok) return Response.json({ ok: false, error: intervalRes.error }, { status: 400 });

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
  const excludeFromTotal = body.exclude_from_total ? 1 : 0;

  const nowSec = Math.floor(Date.now() / 1000);
  const resetDay = resetDayRes.value;
  const cycleKey = computeBillingCycleKey(nowSec, resetDay, tzRes.value);

  if (sortOrder === null) {
    const maxRow = await env.DB.prepare("SELECT MAX(sort_order) AS m FROM servers").first<{ m: number | null }>();
    sortOrder = maxRow && maxRow.m !== null ? maxRow.m + 10 : 0;
  }

  await env.DB.prepare(
    `INSERT INTO servers (
      id, name, region_code, region_label, is_domestic, token_hash, token_hint,
      sort_order, primary_nic, billing_mode, billing_reset_day, monthly_quota_gb,
      traffic_unit_base, billing_tz_offset_min, exclude_from_total,
      current_cycle_key, expiry_date, price_label, offline_threshold_sec,
      report_interval_sec, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      quotaRes.value,
      trafficUnitBase,
      tzRes.value,
      excludeFromTotal,
      cycleKey,
      expiryDate,
      (typeof body.price_label === "string" ? body.price_label : "").trim().slice(0, 48),
      thresholdRes.value,
      intervalRes.value,
      (typeof body.notes === "string" ? body.notes : "").trim().slice(0, 200),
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
  const rawBody = await readJsonObject(req);
  if (!rawBody) {
    return Response.json({ ok: false, error: "请求体不是合法的 JSON 对象" }, { status: 400 });
  }
  const body = rawBody as UpsertServerBody;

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

  let manualUsedGb: number | null = null;
  if (
    body.manual_used_gb !== undefined &&
    body.manual_used_gb !== null &&
    (body.manual_used_gb as unknown) !== ""
  ) {
    const manualRes = parseValidatedNumber(
      body.manual_used_gb,
      0,
      0,
      1_000_000,
      "校准已用流量",
      false
    );
    if (!manualRes.ok) return Response.json({ ok: false, error: manualRes.error }, { status: 400 });
    manualUsedGb = manualRes.value;
  }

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

  const expectedCycleKey = computeBillingCycleKey(nowSec, resetDay, nextTzOffset);
  const resetDayChanged = resetDay !== existing.billing_reset_day || nextTzOffset !== existingTzOffset;
  const manualCalibrated = manualUsedGb !== null;

  // Sync current_cycle_key whenever reset day / timezone changes or traffic is manually calibrated
  // so the next minute's Cron/Ingest won't mistake the new cycle key for a cycle rollover and wipe traffic to 0.
  const currentCycleKey =
    resetDayChanged || manualCalibrated || !existing.current_cycle_key
      ? expectedCycleKey
      : existing.current_cycle_key;

  let cycleRx = existing.cycle_rx_bytes;
  let cycleTx = existing.cycle_tx_bytes;
  let trafficAlertLevel = existing.traffic_alert_level;
  const unitGbBytes = bytesPerTrafficGB(nextUnitBase);

  if (manualCalibrated && manualUsedGb !== null) {
    const targetBytes = Math.max(0, Math.floor(manualUsedGb * unitGbBytes));
    if (nextBillingMode === "bidirectional") {
      cycleRx = Math.floor(targetBytes / 2);
      cycleTx = targetBytes - cycleRx;
    } else {
      // For both tx_only and max_dir, zero cycleRx so downward calibration and detail readouts stay accurate
      cycleRx = 0;
      cycleTx = targetBytes;
    }
  }

  // Keep traffic alert threshold aligned with the updated quota / unit base / billing mode / calibrated traffic
  const updatedBillable = computeBillableBytes(cycleRx, cycleTx, nextBillingMode);
  const updatedPct = (updatedBillable / Math.max(1, nextQuotaGb * unitGbBytes)) * 100;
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

  await env.DB.prepare(
    `UPDATE servers SET
      name = ?,
      region_code = ?,
      region_label = ?,
      is_domestic = ?,
      sort_order = ?,
      primary_nic = ?,
      billing_mode = ?,
      billing_reset_day = ?,
      monthly_quota_gb = ?,
      traffic_unit_base = ?,
      billing_tz_offset_min = ?,
      exclude_from_total = ?,
      current_cycle_key = ?,
      cycle_rx_bytes = ?,
      cycle_tx_bytes = ?,
      traffic_alert_level = ?,
      expiry_date = ?,
      expiry_alert_level = CASE WHEN ? = 1 THEN 0 ELSE expiry_alert_level END,
      price_label = ?,
      offline_threshold_sec = ?,
      report_interval_sec = ?,
      notes = ?,
      updated_at = ?
     WHERE id = ?`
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
      nextQuotaGb,
      nextUnitBase,
      nextTzOffset,
      nextExcludeFromTotal,
      currentCycleKey,
      cycleRx,
      cycleTx,
      trafficAlertLevel,
      expiryDate,
      expiryChanged ? 1 : 0,
      (typeof body.price_label === "string" ? body.price_label : existing.price_label)
        .trim()
        .slice(0, 48),
      thresholdRes.value,
      intervalRes.value,
      (typeof body.notes === "string" ? body.notes : existing.notes).trim().slice(0, 200),
      nowSec,
      serverId
    )
    .run();

  return Response.json({ ok: true, id: serverId });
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
  let body: { ids?: unknown };
  try {
    body = (await req.json()) as { ids?: unknown };
  } catch {
    return Response.json({ ok: false, error: "请求格式错误" }, { status: 400 });
  }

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

export async function handleDeleteServer(serverId: string, env: Env): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM servers WHERE id = ?").bind(serverId),
    env.DB.prepare("DELETE FROM metrics_raw WHERE server_id = ?").bind(serverId),
    env.DB.prepare("DELETE FROM metrics_hourly WHERE server_id = ?").bind(serverId),
  ]);
  return Response.json({ ok: true });
}

export async function handleGetSettings(env: Env, req?: Request): Promise<Response> {
  const allowDevKey = req ? isLocalRequest(req) : true;
  // Single kv_meta roundtrip for both notify settings and Cron health cursors
  const metaRows = await env.DB.prepare(
    "SELECT key, value, updated_at FROM kv_meta WHERE key IN ('notify_settings', 'last_hourly_rollup', 'last_daily_maint')"
  ).all<{ key: string; value: string; updated_at: number }>();

  const metaMap = new Map(metaRows.results.map((r) => [r.key, r]));
  const state = await resolveNotifyStateFromRaw(
    env,
    metaMap.get("notify_settings")?.value,
    allowDevKey
  );

  const hourlyRow = metaMap.get("last_hourly_rollup");
  const dailyRow = metaMap.get("last_daily_maint");
  const notifyStatus = evaluateNotifyConfigStatus(state.publicSettings, env, state.credentials);

  return Response.json({
    ok: true,
    worker_version: WORKER_VERSION,
    notify: state.publicSettings,
    notify_status: notifyStatus,
    bindings: state.bindings,
    cron_health: {
      last_hourly_rollup: Number(hourlyRow?.value || "0") || 0,
      last_hourly_updated_at: Number(hourlyRow?.updated_at || "0") || 0,
      last_daily_maint: dailyRow?.value || "",
      last_daily_updated_at: Number(dailyRow?.updated_at || "0") || 0,
    },
  });
}

export async function handlePutSettings(req: Request, env: Env): Promise<Response> {
  const rawBody = await readJsonObject(req);
  if (!rawBody) {
    return Response.json({ ok: false, error: "请求体不是合法的 JSON 对象" }, { status: 400 });
  }
  const body = rawBody as {
    provider?: unknown;
    emailFrom?: unknown;
    emailTo?: unknown;
    enabled?: unknown;
    wecomEnabled?: unknown;
    telegramEnabled?: unknown;
    wecomWebhookUrl?: unknown;
    clearWecomWebhook?: unknown;
    tgBotToken?: unknown;
    clearTgBotToken?: unknown;
    tgChatId?: unknown;
    clearTgChatId?: unknown;
    tgApiBase?: unknown;
    resourceAlertsEnabled?: unknown;
    cpuAlertPct?: unknown;
    cpuAlertMinutes?: unknown;
    diskAlertPct?: unknown;
    swapAlertPct?: unknown;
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
      { ok: false, error: "不支持的邮件驱动，仅允许 cf_email / resend / brevo / console / none" },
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

  const nextStored: StoredNotifySettings = {
    provider: nextProvider,
    emailFrom: nextEmailFrom,
    emailTo: nextEmailTo,
    enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
    wecomEnabled: typeof body.wecomEnabled === "boolean" ? body.wecomEnabled : cur.wecomEnabled,
    telegramEnabled:
      typeof body.telegramEnabled === "boolean" ? body.telegramEnabled : cur.telegramEnabled,
    tgChatId: nextTgChatId,
    tgApiBase: nextTgApiBase,
    resourceAlertsEnabled:
      typeof body.resourceAlertsEnabled === "boolean"
        ? body.resourceAlertsEnabled
        : Boolean(cur.resourceAlertsEnabled),
    cpuAlertPct: cpuAlertRes.value,
    cpuAlertMinutes: cpuMinRes.value,
    diskAlertPct: diskAlertRes.value,
    swapAlertPct: swapAlertRes.value,
    customReportOrigin: nextCustomReportOrigin,
    ...(nextWecomEnc ? { wecomWebhookEnc: nextWecomEnc, wecomWebhookHint: nextWecomHint || "" } : {}),
    ...(nextTgTokenEnc ? { tgBotTokenEnc: nextTgTokenEnc, tgBotTokenHint: nextTgTokenHint || "" } : {}),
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
  const res = await dispatchAlert(
    env,
    {
      serverId: "test-probe",
      serverName: "QuietPulse 自检探针",
      severity: "info",
      subject: "[测试通知] QuietPulse 告警通道连通性正常",
      summary: "这是一条由你在监控面板手动触发的测试通知。",
      details: [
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
    monthly_quota_gb: s.monthly_quota_gb,
    traffic_unit_base: normalizeTrafficUnitBase(s.traffic_unit_base),
    billing_tz_offset_min: normalizeTzOffsetMin(s.billing_tz_offset_min),
    exclude_from_total: Boolean(s.exclude_from_total),
    expiry_date: s.expiry_date,
    price_label: s.price_label,
    offline_threshold_sec: s.offline_threshold_sec,
    report_interval_sec: s.report_interval_sec,
    notes: s.notes,
  }));

  const pub = notifyState.publicSettings;
  // Never export panel custom tgApiBase (bound to write-only panel token) or any secret ciphertexts
  const safeNotify = {
    enabled: pub.enabled,
    provider: pub.provider,
    emailFrom: pub.emailFrom,
    emailTo: pub.emailTo,
    wecomEnabled: pub.wecomEnabled,
    telegramEnabled: pub.telegramEnabled,
    tgChatId: pub.tgChatId,
    resourceAlertsEnabled: pub.resourceAlertsEnabled,
    cpuAlertPct: pub.cpuAlertPct,
    cpuAlertMinutes: pub.cpuAlertMinutes,
    diskAlertPct: pub.diskAlertPct,
    swapAlertPct: pub.swapAlertPct,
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
  const incomingServers = Array.isArray(payload.servers) ? payload.servers.slice(0, 200) : [];

  const existingRes = await env.DB.prepare("SELECT id, current_cycle_key FROM servers").all<{
    id: string;
    current_cycle_key: string;
  }>();
  const existingIds = new Set(existingRes.results.map((r) => r.id));

  const nowSec = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  let updated = 0;
  let created = 0;

  for (let i = 0; i < incomingServers.length; i++) {
    const raw = incomingServers[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as UpsertServerBody;
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 64) : "";
    if (!name) continue;

    const id = slugifyId((typeof item.id === "string" ? item.id : "") || name);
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
      continue;
    }
    const expiryDate =
      typeof item.expiry_date === "string" && isValidExpiryDate(item.expiry_date.trim())
        ? item.expiry_date.trim()
        : "";
    const unitBase = normalizeTrafficUnitBase(item.traffic_unit_base);
    const excludeTotal = item.exclude_from_total ? 1 : 0;
    const regionCode =
      (typeof item.region_code === "string" ? item.region_code : "JP").trim().toUpperCase().slice(0, 8) || "JP";
    const regionLabel = (typeof item.region_label === "string" ? item.region_label : "").trim().slice(0, 48);
    const primaryNic = sanitizeNicList(typeof item.primary_nic === "string" ? item.primary_nic : "");
    const priceLabel = (typeof item.price_label === "string" ? item.price_label : "").trim().slice(0, 48);
    const notes = (typeof item.notes === "string" ? item.notes : "").trim().slice(0, 200);
    const cycleKey = computeBillingCycleKey(nowSec, resetRes.value, tzRes.value);

    if (existingIds.has(id)) {
      stmts.push(
        env.DB.prepare(
          `UPDATE servers SET
            name = ?, region_code = ?, region_label = ?, is_domestic = ?, sort_order = ?,
            primary_nic = ?, billing_mode = ?, billing_reset_day = ?, monthly_quota_gb = ?,
            traffic_unit_base = ?, billing_tz_offset_min = ?, exclude_from_total = ?,
            expiry_date = ?, price_label = ?, offline_threshold_sec = ?, report_interval_sec = ?,
            notes = ?, updated_at = ?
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
          quotaRes.value,
          unitBase,
          tzRes.value,
          excludeTotal,
          expiryDate,
          priceLabel,
          thRes.value,
          intRes.value,
          notes,
          nowSec,
          id
        )
      );
      updated += 1;
    } else {
      const rawToken = `qp_${id.replace(/-/g, "_")}_${randomHex(16)}`;
      const tokenHash = await sha256Hex(rawToken);
      const tokenHint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;
      existingIds.add(id);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO servers (
            id, name, region_code, region_label, is_domestic, token_hash, token_hint,
            sort_order, primary_nic, billing_mode, billing_reset_day, monthly_quota_gb,
            traffic_unit_base, billing_tz_offset_min, exclude_from_total,
            current_cycle_key, expiry_date, price_label, offline_threshold_sec,
            report_interval_sec, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          quotaRes.value,
          unitBase,
          tzRes.value,
          excludeTotal,
          cycleKey,
          expiryDate,
          priceLabel,
          thRes.value,
          intRes.value,
          notes,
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

    const merged: StoredNotifySettings = {
      ...cur,
      provider: nextProvider,
      emailFrom: nextFrom,
      emailTo: nextTo,
      enabled: typeof n.enabled === "boolean" ? n.enabled : cur.enabled,
      wecomEnabled: typeof n.wecomEnabled === "boolean" ? n.wecomEnabled : cur.wecomEnabled,
      telegramEnabled:
        typeof n.telegramEnabled === "boolean" ? n.telegramEnabled : cur.telegramEnabled,
      tgChatId: chatRes?.ok ? chatRes.value : cur.tgChatId,
      resourceAlertsEnabled:
        typeof n.resourceAlertsEnabled === "boolean"
          ? n.resourceAlertsEnabled
          : cur.resourceAlertsEnabled,
      cpuAlertPct: cpuP.ok ? cpuP.value : cur.cpuAlertPct,
      cpuAlertMinutes: cpuM.ok ? cpuM.value : cur.cpuAlertMinutes,
      diskAlertPct: diskP.ok ? diskP.value : cur.diskAlertPct,
      swapAlertPct: swapP.ok ? swapP.value : cur.swapAlertPct,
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
    await env.DB.batch(stmts);
  }

  return Response.json({ ok: true, updated, created, notify_restored: notifyRestored });
}
