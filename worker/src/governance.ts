import type { ServerAlertOverrides } from "./types";

export const MAX_SERVER_TAGS = 8;
export const MAX_SERVER_TAG_LEN = 20;
export const MAX_ALERT_OVERRIDES_BYTES = 1024;

/**
 * Sanitizes node grouping tags:
 * - Accepts string[] or comma/Chinese-comma separated string.
 * - Strips ASCII control characters, collapses whitespace, clamps each tag to 1..20 chars.
 * - Deduplicates case-insensitively while preserving first-seen casing, max 8 tags.
 */
export function sanitizeServerTags(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    items = raw.split(/[,，\n;；]+/);
  } else {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const clean = item
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_SERVER_TAG_LEN);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_SERVER_TAGS) break;
  }
  return out;
}

export function parseStoredTags(jsonRaw?: string | null): string[] {
  if (!jsonRaw) return [];
  try {
    return sanitizeServerTags(JSON.parse(jsonRaw));
  } catch {
    return [];
  }
}

function parseOptionalBoundedInt(
  raw: unknown,
  minPositive: number,
  maxPositive: number,
  label: string
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return { ok: false, error: `${label}必须是有效数字` };
  }
  const rounded = Math.round(n);
  if (rounded === 0) {
    return { ok: true, value: 0 };
  }
  if (rounded < minPositive || rounded > maxPositive) {
    return {
      ok: false,
      error: `${label}需为 0（禁用）或 ${minPositive} ~ ${maxPositive} 之间的整数`,
    };
  }
  return { ok: true, value: rounded };
}

function parseOptionalBool(
  raw: unknown,
  label: string
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  if (typeof raw === "boolean") {
    return { ok: true, value: raw };
  }
  return { ok: false, error: `${label}必须是布尔值` };
}

/**
 * Validates and normalizes per-node alert threshold overrides against a strict key whitelist.
 * - `0` explicitly disables that alert rule for this node.
 * - `null`/`undefined`/omitted inherits the global setting from `notify_settings`.
 * - Serialized size is strictly bounded to <= 1024 bytes.
 */
export function sanitizeAlertOverrides(
  raw: unknown
): { ok: true; value: ServerAlertOverrides } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "单节点告警阈值覆写必须是 JSON 对象" };
  }
  const obj = raw as Record<string, unknown>;
  const out: ServerAlertOverrides = {};

  const cpuRes = parseOptionalBoundedInt(obj.cpu_pct, 1, 100, "单节点 CPU 阈值");
  if (!cpuRes.ok) return cpuRes;
  if (cpuRes.value !== undefined) out.cpu_pct = cpuRes.value;

  const diskRes = parseOptionalBoundedInt(obj.disk_pct, 1, 100, "单节点磁盘阈值");
  if (!diskRes.ok) return diskRes;
  if (diskRes.value !== undefined) out.disk_pct = diskRes.value;

  const swapRes = parseOptionalBoundedInt(obj.swap_pct, 1, 100, "单节点 Swap 阈值");
  if (!swapRes.ok) return swapRes;
  if (swapRes.value !== undefined) out.swap_pct = swapRes.value;

  const inodeRes = parseOptionalBoundedInt(obj.inode_pct, 1, 100, "单节点 Inode 阈值");
  if (!inodeRes.ok) return inodeRes;
  if (inodeRes.value !== undefined) out.inode_pct = inodeRes.value;

  const tcpInuseRes = parseOptionalBoundedInt(obj.tcp_inuse, 100, 500_000, "单节点 TCP 活跃连接阈值");
  if (!tcpInuseRes.ok) return tcpInuseRes;
  if (tcpInuseRes.value !== undefined) out.tcp_inuse = tcpInuseRes.value;

  const tcpTwRes = parseOptionalBoundedInt(obj.tcp_tw, 100, 500_000, "单节点 TCP TIME_WAIT 阈值");
  if (!tcpTwRes.ok) return tcpTwRes;
  if (tcpTwRes.value !== undefined) out.tcp_tw = tcpTwRes.value;

  const rofsRes = parseOptionalBool(obj.rofs_enabled, "单节点只读文件系统告警开关");
  if (!rofsRes.ok) return rofsRes;
  if (rofsRes.value !== undefined) out.rofs_enabled = rofsRes.value;

  const oomRes = parseOptionalBool(obj.oom_enabled, "单节点 OOM 告警开关");
  if (!oomRes.ok) return oomRes;
  if (oomRes.value !== undefined) out.oom_enabled = oomRes.value;

  const byteLen = new TextEncoder().encode(JSON.stringify(out)).byteLength;
  if (byteLen > MAX_ALERT_OVERRIDES_BYTES) {
    return { ok: false, error: "单节点告警阈值覆写配置超出大小上限" };
  }
  return { ok: true, value: out };
}

export function parseStoredAlertOverrides(jsonRaw?: string | null): ServerAlertOverrides {
  if (!jsonRaw || jsonRaw === "{}") return {};
  try {
    const res = sanitizeAlertOverrides(JSON.parse(jsonRaw));
    return res.ok ? res.value : {};
  } catch {
    return {};
  }
}

export function resolveEffectiveThreshold(
  overrideVal: number | null | undefined,
  globalVal: number
): number {
  if (overrideVal === 0) return 0;
  if (typeof overrideVal === "number" && Number.isFinite(overrideVal) && overrideVal > 0) {
    return overrideVal;
  }
  return globalVal;
}

export function parseClockHHMM(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function normalizeClockHHMM(raw: unknown, fallback: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (parseClockHHMM(trimmed) !== null) return trimmed;
  }
  return fallback;
}
