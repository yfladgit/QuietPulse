import { extractBearerToken, randomHex, readBoundedJson, sha256Hex } from "./auth";
import { computeBillingCycleKey } from "./billing";
import { sanitizeServerTags } from "./governance";
import type { Env } from "./types";

const ENROLL_KEY_PREFIX = "qpe_";
const ENROLL_META_PREFIX = "enroll:";

export interface CfGeoInfo {
  country?: string;
  city?: string;
  region?: string;
  colo?: string;
  asOrganization?: string;
}

export interface EnrollTokenRecord {
  id: string;
  hint: string;
  preset_name: string;
  preset_tags?: string[];
  created_at: number;
  expires_at: number;
}

export interface GeoClassification {
  regionCode: string;
  regionLabel: string;
  isDomestic: boolean;
  offlineThresholdSec: number;
}

const COUNTRY_LABELS: Record<string, string> = {
  CN: "中国大陆",
  HK: "香港",
  MO: "澳门",
  TW: "台湾",
  JP: "日本",
  KR: "韩国",
  SG: "新加坡",
  US: "美国",
  GB: "英国",
  DE: "德国",
  FR: "法国",
  NL: "荷兰",
  CA: "加拿大",
  AU: "澳大利亚",
  RU: "俄罗斯",
  IN: "印度",
  MY: "马来西亚",
  TH: "泰国",
  VN: "越南",
  CH: "瑞士",
  SE: "瑞典",
  FI: "芬兰",
  IT: "意大利",
  ES: "西班牙",
  BR: "巴西",
};

const CITY_LABELS: Record<string, string> = {
  shanghai: "上海",
  beijing: "北京",
  guangzhou: "广州",
  shenzhen: "深圳",
  hangzhou: "杭州",
  chengdu: "成都",
  nanjing: "南京",
  suzhou: "苏州",
  wuhan: "武汉",
  chongqing: "重庆",
  tianjin: "天津",
  xian: "西安",
  "xi'an": "西安",
  qingdao: "青岛",
  ningbo: "宁波",
  xiamen: "厦门",
  fuzhou: "福州",
  changsha: "长沙",
  zhengzhou: "郑州",
  tokyo: "东京",
  osaka: "大阪",
  seoul: "首尔",
  chuncheon: "春川",
  singapore: "新加坡",
  "hong kong": "香港",
  taipei: "台北",
  "los angeles": "洛杉矶",
  "san jose": "圣何塞",
  seattle: "西雅图",
  "new york": "纽约",
  dallas: "达拉斯",
  chicago: "芝加哥",
  miami: "迈阿密",
  ashburn: "阿什本",
  frankfurt: "法兰克福",
  london: "伦敦",
  amsterdam: "阿姆斯特丹",
  paris: "巴黎",
  sydney: "悉尼",
  toronto: "多伦多",
};

function slugifyId(input: string): string {
  const clean = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || `node-${randomHex(3)}`;
}

/**
 * Classifies server geography and recommended anti-jitter offline threshold
 * directly from Cloudflare edge `request.cf` metadata (zero external API lookups).
 */
export function classifyCfLocation(
  cf?: CfGeoInfo,
  override?: {
    regionCode?: string;
    regionLabel?: string;
    isDomestic?: boolean;
  }
): GeoClassification {
  const rawCountry = (override?.regionCode || cf?.country || "").trim().toUpperCase();
  const regionCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : "UN";

  const isDomestic =
    typeof override?.isDomestic === "boolean" ? override.isDomestic : regionCode === "CN";

  let regionLabel = (override?.regionLabel || "").trim();
  if (!regionLabel) {
    const rawCity = (cf?.city || "").trim();
    const mappedCity = rawCity ? CITY_LABELS[rawCity.toLowerCase()] : "";
    const mappedCountry = COUNTRY_LABELS[regionCode] || "";

    if (mappedCity) {
      regionLabel = mappedCity;
    } else if (rawCity && rawCity.length <= 24) {
      regionLabel = rawCity;
    } else if (mappedCountry) {
      regionLabel = mappedCountry;
    } else {
      regionLabel = isDomestic ? "中国大陆" : "海外节点";
    }
  }

  // Recommended thresholds: 12 min (720s) for Mainland China to ride out evening CF jitter;
  // 3 min (180s) for overseas nodes. Always editable later in the dashboard.
  const offlineThresholdSec = isDomestic ? 720 : 180;

  return {
    regionCode,
    regionLabel,
    isDomestic,
    offlineThresholdSec,
  };
}

/**
 * Admin API: Generate a new single-use (burn-after-use) enrollment token.
 */
export async function handleCreateEnrollToken(req: Request, env: Env): Promise<Response> {
  const parsed = await readBoundedJson(req, 16 * 1024, { allowEmpty: true });
  if (!parsed.ok) {
    return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
  }
  const body: { ttl_minutes?: number; preset_name?: string; preset_tags?: unknown } =
    parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
      ? (parsed.data as { ttl_minutes?: number; preset_name?: string; preset_tags?: unknown })
      : {};

  const nowSec = Math.floor(Date.now() / 1000);
  const ttlMinutes = Math.max(5, Math.min(120, Math.floor(Number(body.ttl_minutes) || 30)));
  const presetName = (body.preset_name || "").trim().slice(0, 48);
  const presetTags = sanitizeServerTags(body.preset_tags);

  const rawKey = `${ENROLL_KEY_PREFIX}${randomHex(20)}`;
  const keyHash = await sha256Hex(rawKey);
  const hint = `${rawKey.slice(0, 10)}...${rawKey.slice(-4)}`;
  const id = randomHex(6);
  const expiresAt = nowSec + ttlMinutes * 60;

  const record: EnrollTokenRecord = {
    id,
    hint,
    preset_name: presetName,
    ...(presetTags.length > 0 ? { preset_tags: presetTags } : {}),
    created_at: nowSec,
    expires_at: expiresAt,
  };

  await env.DB.prepare(
    "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)"
  )
    .bind(`${ENROLL_META_PREFIX}${keyHash}`, JSON.stringify(record), nowSec)
    .run();

  return Response.json({
    ok: true,
    id,
    enroll_key: rawKey, // Shown ONCE on creation; burned immediately on first use
    hint,
    preset_name: presetName,
    preset_tags: presetTags,
    ttl_minutes: ttlMinutes,
    created_at: nowSec,
    expires_at: expiresAt,
  });
}

/**
 * Admin API: List currently active unused single-use enrollment tokens (auto-pruning expired ones).
 */
export async function handleListEnrollTokens(env: Env): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM kv_meta WHERE key >= 'enroll:' AND key < 'enroll;' ORDER BY updated_at DESC"
  ).all<{ key: string; value: string }>();

  const active: EnrollTokenRecord[] = [];
  const expiredKeys: string[] = [];

  for (const row of results) {
    try {
      const rec = JSON.parse(row.value) as EnrollTokenRecord;
      if (rec.expires_at > nowSec) {
        active.push(rec);
      } else {
        expiredKeys.push(row.key);
      }
    } catch {
      expiredKeys.push(row.key);
    }
  }

  if (expiredKeys.length > 0) {
    await env.DB.batch(
      expiredKeys.map((k) => env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(k))
    );
  }

  return Response.json({ ok: true, server_time: nowSec, tokens: active });
}

/**
 * Admin API: Immediately revoke an unused single-use enrollment token.
 */
export async function handleRevokeEnrollToken(tokenId: string, env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM kv_meta WHERE key >= 'enroll:' AND key < 'enroll;'"
  ).all<{ key: string; value: string }>();

  for (const row of results) {
    try {
      const rec = JSON.parse(row.value) as EnrollTokenRecord;
      if (rec.id === tokenId) {
        await env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(row.key).run();
        return Response.json({ ok: true, revoked: true });
      }
    } catch {
      // ignore malformed entry
    }
  }

  return Response.json({ ok: true, revoked: false });
}

interface EnrollRequestBody {
  enroll_key?: string;
  hostname?: string;
  name?: string;
  os_info?: string;
  kernel_info?: string;
  arch?: string;
  cpu_cores?: number;
  primary_nic?: string;
  report_interval_sec?: number;
  region_code?: string;
  region_label?: string;
  is_domestic?: boolean;
}

/**
 * Public Single-Use Auto-Enrollment Endpoint (POST /api/v1/enroll).
 * - Atomically burns the single-use enroll key via `DELETE ... RETURNING` (用过即作废).
 * - Auto-detects domestic vs overseas & region from Cloudflare `request.cf` (zero external probes).
 * - Issues a fresh isolated per-node Bearer token stored only as SHA-256 hash.
 */
export async function handleAgentEnroll(req: Request, env: Env): Promise<Response> {
  const parsed = await readBoundedJson(req, 32 * 1024);
  if (!parsed.ok) {
    return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
  }
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return Response.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
  }
  const body = parsed.data as EnrollRequestBody;

  const enrollKey = (extractBearerToken(req) || body.enroll_key || "").trim();
  // Reject malformed keys BEFORE touching D1 to protect free read quota
  if (!enrollKey.startsWith(ENROLL_KEY_PREFIX) || enrollKey.length < 24) {
    return Response.json({ ok: false, error: "缺少或无效的单次接入码" }, { status: 401 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const keyHash = await sha256Hex(enrollKey);
  const metaKey = `${ENROLL_META_PREFIX}${keyHash}`;

  // Atomic burn-on-read: only ONE request can ever consume this single-use key
  const consumed = await env.DB.prepare(
    "DELETE FROM kv_meta WHERE key = ? RETURNING value"
  )
    .bind(metaKey)
    .first<{ value: string }>();

  if (!consumed?.value) {
    return Response.json(
      { ok: false, error: "单次接入码无效、已使用（用过即作废）或已被撤销" },
      { status: 403 }
    );
  }

  let tokenRec: EnrollTokenRecord;
  try {
    tokenRec = JSON.parse(consumed.value) as EnrollTokenRecord;
  } catch {
    return Response.json({ ok: false, error: "接入码记录损坏，请重新生成" }, { status: 400 });
  }

  if (!tokenRec.expires_at || nowSec > tokenRec.expires_at) {
    return Response.json(
      { ok: false, error: "单次接入码已过期，请在面板重新生成" },
      { status: 410 }
    );
  }

  const cf = (req as Request & { cf?: CfGeoInfo }).cf;
  const geo = classifyCfLocation(cf, {
    regionCode: body.region_code,
    regionLabel: body.region_label,
    isDomestic: typeof body.is_domestic === "boolean" ? body.is_domestic : undefined,
  });

  const cleanHost = (body.hostname || "").trim().slice(0, 48);
  const displayName =
    (body.name || "").trim().slice(0, 48) ||
    (tokenRec.preset_name || "").trim().slice(0, 48) ||
    cleanHost ||
    `${geo.regionCode}-${randomHex(2)}`;

  const baseId = slugifyId(displayName);
  const existing = await env.DB.prepare("SELECT id FROM servers WHERE id = ?")
    .bind(baseId)
    .first();
  const finalId = existing ? `${baseId}-${randomHex(2)}` : baseId;

  const rawToken = `qp_${finalId.replace(/-/g, "_")}_${randomHex(16)}`;
  const tokenHash = await sha256Hex(rawToken);
  const tokenHint = `${rawToken.slice(0, 10)}...${rawToken.slice(-4)}`;

  const rawInterval = Number(body.report_interval_sec);
  const reportIntervalSec = Number.isFinite(rawInterval)
    ? Math.max(30, Math.min(600, Math.floor(rawInterval)))
    : 60;
  const effectiveOfflineThresholdSec = Math.min(
    7200,
    Math.max(geo.offlineThresholdSec, reportIntervalSec * 3)
  );
  const rawCpuCores = Number(body.cpu_cores);
  const safeCpuCores = Number.isFinite(rawCpuCores)
    ? Math.max(1, Math.min(256, Math.floor(rawCpuCores)))
    : 1;
  const resetDay = 1;
  const cycleKey = computeBillingCycleKey(nowSec, resetDay);
  const groupLabel = geo.isDomestic ? "国内节点" : "海外节点";
  const thresholdMin = Math.round(effectiveOfflineThresholdSec / 60);

  const maxSortRow = await env.DB.prepare("SELECT MAX(sort_order) AS m FROM servers").first<{
    m: number | null;
  }>();
  const nextSortOrder = maxSortRow && maxSortRow.m !== null ? maxSortRow.m + 10 : 0;

  const presetTags = sanitizeServerTags(tokenRec.preset_tags);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO servers (
        id, name, region_code, region_label, is_domestic, token_hash, token_hint,
        sort_order, primary_nic, billing_mode, billing_reset_day, monthly_quota_gb,
        current_cycle_key, expiry_date, price_label, offline_threshold_sec,
        report_interval_sec, notes, tags_json, os_info, kernel_info, arch, cpu_cores,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'bidirectional', ?, 1000, ?, '', '', ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      finalId,
      displayName,
      geo.regionCode,
      geo.regionLabel,
      geo.isDomestic ? 1 : 0,
      tokenHash,
      tokenHint,
      nextSortOrder,
      (body.primary_nic || "").trim().slice(0, 32),
      resetDay,
      cycleKey,
      effectiveOfflineThresholdSec,
      reportIntervalSec,
      JSON.stringify(presetTags),
      (body.os_info || "").trim().slice(0, 80),
      (body.kernel_info || "").trim().slice(0, 64),
      (body.arch || "").trim().slice(0, 16),
      safeCpuCores,
      nowSec,
      nowSec
    ),
    env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, ?, ?, 'system', 'ok', '单次自动注册接入', ?, 0, '')`
    ).bind(
      nowSec,
      finalId,
      displayName,
      `已通过单次接入码 (${tokenRec.hint}) 自动识别并建档：${groupLabel} (${geo.regionCode} · ${geo.regionLabel})，推荐离线阈值已设为 ${thresholdMin} 分钟${presetTags.length > 0 ? `，预设标签：${presetTags.join(", ")}` : ""}；该接入码已立即作废，全部参数均可在面板修改。`
    ),
  ]);

  return Response.json({
    ok: true,
    id: finalId,
    name: displayName,
    token: rawToken,
    token_hint: tokenHint,
    region_code: geo.regionCode,
    region_label: geo.regionLabel,
    is_domestic: geo.isDomestic,
    offline_threshold_sec: effectiveOfflineThresholdSec,
    report_interval_sec: reportIntervalSec,
    tags: presetTags,
  });
}
