import { isEn } from "./i18n";
import type { BillingCycleHistoryItem, ClientServer } from "./types";

export const GB = 1024 ** 3;
export const GB_DECIMAL = 1_000_000_000;
export const MB = 1024 ** 2;

export function bytesPerTrafficGB(unitBase?: number): number {
  return unitBase === 1000 ? GB_DECIMAL : GB;
}

export function trafficUnitLabel(unitBase?: number): string {
  return unitBase === 1000 ? "GB" : "GiB";
}

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return "0B";
  if (bytes >= GB * 10) return `${Math.round(bytes / GB)}G`;
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)}G`;
  if (bytes >= MB) return `${Math.round(bytes / MB)}M`;
  return `${Math.round(bytes / 1024)}K`;
}

export function shortOsName(os: string): string {
  return (os || "Linux")
    .replace(/^Debian GNU\/Linux\s+/i, "Debian ")
    .replace(/^Alpine Linux\s+/i, "Alpine ")
    .replace(/\s+LTS$/i, "");
}

export function fmtGB(bytes: number, unitBase = 1024): string {
  const gb = (bytes || 0) / bytesPerTrafficGB(unitBase);
  return gb >= 100 ? gb.toFixed(1) : gb.toFixed(2);
}

export function fmtTzOffset(offsetMin?: number): string {
  const m = typeof offsetMin === "number" && Number.isFinite(offsetMin) ? Math.trunc(offsetMin) : 480;
  const sign = m >= 0 ? "+" : "-";
  const abs = Math.abs(m);
  const h = Math.floor(abs / 60);
  const rem = abs % 60;
  return rem === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(rem).padStart(2, "0")}`;
}

export function extendDateMonths(currentDateStr: string, months: number): string {
  let y: number;
  let m: number;
  let d: number;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((currentDateStr || "").trim());
  if (match) {
    y = Number(match[1]);
    m = Number(match[2]);
    d = Number(match[3]);
  } else {
    const nowCn = new Date(Date.now() + 8 * 3600 * 1000);
    y = nowCn.getUTCFullYear();
    m = nowCn.getUTCMonth() + 1;
    d = nowCn.getUTCDate();
  }
  const totalMonths = y * 12 + (m - 1) + Math.trunc(months);
  const targetY = Math.floor(totalMonths / 12);
  const targetM = (totalMonths % 12) + 1;
  const maxDay = new Date(Date.UTC(targetY, targetM, 0)).getUTCDate();
  const targetD = Math.min(d, maxDay);
  return `${String(targetY).padStart(4, "0")}-${String(targetM).padStart(2, "0")}-${String(targetD).padStart(2, "0")}`;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(".")
      .map((p) => Number.parseInt(p, 10) || 0);
  const pa = parse(a || "0.0.0");
  const pb = parse(b || "0.0.0");
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function describeResourceAlertMask(mask?: number): string[] {
  const m = mask || 0;
  const out: string[] = [];
  const en = isEn();
  if (m & 1) out.push(en ? "High CPU" : "CPU 持续高载");
  if (m & 2) out.push(en ? "Disk Full" : "磁盘空间预警");
  if (m & 4) out.push(en ? "Swap Pressure" : "Swap 内存压力");
  if (m & 8) out.push(en ? "High TCP Active" : "TCP 活跃连接过高");
  if (m & 16) out.push(en ? "High TIME_WAIT" : "TCP TIME_WAIT 堆积");
  if (m & 32) out.push(en ? "Inode Full" : "Inode 耗尽预警");
  if (m & 64) out.push(en ? "Read-Only FS" : "文件系统只读");
  return out;
}

export function fmtRate(bps: number): string {
  if (!bps || bps <= 0) return "0 B/s";
  if (bps >= MB) return `${(bps / MB).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function fmtAgo(tsSec: number, nowSec: number): string {
  const en = isEn();
  if (!tsSec || tsSec <= 0) return en ? "never" : "尚未上报";
  const diff = Math.max(0, nowSec - tsSec);
  if (diff < 60) return en ? `${diff}s ago` : `${diff}s 前`;
  if (diff < 3600) return en ? `${Math.floor(diff / 60)}m ago` : `${Math.floor(diff / 60)}m 前`;
  if (diff < 86400) return en ? `${Math.floor(diff / 3600)}h ago` : `${Math.floor(diff / 3600)}h 前`;
  return en ? `${Math.floor(diff / 86400)}d ago` : `${Math.floor(diff / 86400)}d 前`;
}

export function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return "—";
  const en = isEn();
  const days = Math.floor(sec / 86400);
  if (days >= 1) return en ? `${days}d` : `${days} 天`;
  const hrs = Math.floor(sec / 3600);
  if (hrs >= 1) return en ? `${hrs}h` : `${hrs} 小时`;
  return en ? `${Math.max(1, Math.floor(sec / 60))}m` : `${Math.max(1, Math.floor(sec / 60))} 分钟`;
}

export function fmtTimeCN(tsSec: number, includeDate = true): string {
  const d = new Date((tsSec + 8 * 3600) * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return includeDate ? `${mm}-${dd} ${hh}:${mi}` : `${hh}:${mi}`;
}

export function billingModeLabel(m: string): string {
  const en = isEn();
  if (m === "tx_only") return en ? "TX Only" : "单向出站 TX";
  if (m === "max_dir") return en ? "Max(RX,TX)" : "取大值 max";
  return en ? "RX+TX" : "双向 RX+TX";
}

export function regionEmblemClass(code: string): string {
  const c = (code || "").toUpperCase();
  if (["JP", "CN", "KR", "HK", "US"].includes(c)) return `qp-region-${c}`;
  return "qp-region-DEF";
}

export function gaugeStrokeColor(pct: number): string {
  if (pct >= 90) return "var(--c-rose)";
  if (pct >= 75) return "var(--c-amber)";
  return "var(--c-cyan)";
}

export function needsAttention(s: ClientServer): boolean {
  return (
    s.status === "offline" ||
    s.traffic_pct >= 80 ||
    (s.resource_alert_mask || 0) !== 0 ||
    (s.days_until_expiry !== null && s.days_until_expiry <= 7)
  );
}

export interface TrafficBurnForecast {
  projectedPct: number;
  daysToCap: number | null;
  elapsedSec: number;
  totalCycleSec: number;
  isAtRisk: boolean;
}

/**
 * Pure-frontend billing cycle traffic burn-rate forecast (zero extra D1 reads/writes).
 * Guards against day-1 spikes by requiring elapsed >= 24h OR traffic_pct >= 20%.
 */
export function computeTrafficBurnForecast(
  s: Pick<
    ClientServer,
    | "status"
    | "cycle_key"
    | "billing_tz_offset_min"
    | "billing_cycle_type"
    | "billing_cycle_days"
    | "billing_reset_day"
    | "days_until_reset"
    | "cycle_billable_bytes"
    | "monthly_quota_gb"
    | "traffic_unit_base"
    | "traffic_pct"
  >,
  nowSec: number
): TrafficBurnForecast | null {
  if (s.status === "pending" || !s.monthly_quota_gb || s.monthly_quota_gb <= 0) {
    return null;
  }

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((s.cycle_key || "").trim());
  if (!m) return null;

  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const tzOffsetMin =
    typeof s.billing_tz_offset_min === "number" && Number.isFinite(s.billing_tz_offset_min)
      ? Math.max(-720, Math.min(840, Math.round(s.billing_tz_offset_min)))
      : 480;
  const offsetSec = tzOffsetMin * 60;

  const startUtcMs = Date.UTC(y, mo - 1, d, 0, 0, 0);
  if (!Number.isFinite(startUtcMs)) return null;
  const cycleStartSec = Math.floor(startUtcMs / 1000) - offsetSec;

  let cycleEndSec: number;
  if (s.billing_cycle_type === "rolling_days") {
    const safeDays = Math.max(1, Math.min(366, Math.floor(s.billing_cycle_days || 30)));
    cycleEndSec = cycleStartSec + safeDays * 86400;
  } else {
    const clampedReset = Math.max(1, Math.min(31, Math.floor(s.billing_reset_day || d || 1)));
    const nextY = mo === 12 ? y + 1 : y;
    const nextM = mo === 12 ? 1 : mo + 1;
    const nextMaxDay = new Date(Date.UTC(nextY, nextM, 0)).getUTCDate();
    const nextDay = Math.min(clampedReset, nextMaxDay);
    cycleEndSec = Math.floor(Date.UTC(nextY, nextM - 1, nextDay, 0, 0, 0) / 1000) - offsetSec;
  }

  const totalCycleSec = cycleEndSec - cycleStartSec;
  if (totalCycleSec <= 0) return null;

  const elapsedSec = Math.max(0, Math.min(totalCycleSec, nowSec - cycleStartSec));
  if (elapsedSec <= 0) return null;

  const quotaBytes = s.monthly_quota_gb * bytesPerTrafficGB(s.traffic_unit_base);
  const exactPct =
    quotaBytes > 0 && s.cycle_billable_bytes > 0
      ? (s.cycle_billable_bytes / quotaBytes) * 100
      : Math.max(0, s.traffic_pct || 0);

  // Day-1 anti-glitch guard: require >= 24h elapsed OR >= 20% quota already consumed
  if (elapsedSec < 86400 && exactPct < 20) {
    return null;
  }

  const projectedRaw = exactPct * (totalCycleSec / elapsedSec);
  const projectedPct = Math.min(999, Math.round(projectedRaw * 10) / 10);

  let daysToCap: number | null = null;
  if (exactPct >= 100) {
    daysToCap = 0;
  } else if (exactPct > 0 && projectedPct > 100) {
    const secToCap = ((100 - exactPct) / exactPct) * elapsedSec;
    daysToCap = Math.max(1, Math.ceil(secToCap / 86400));
  }

  return {
    projectedPct,
    daysToCap,
    elapsedSec,
    totalCycleSec,
    isAtRisk: projectedPct > 105,
  };
}

export type OverviewSortKey =
  | "manual"
  | "status"
  | "traffic_pct"
  | "burn_risk"
  | "net_rate"
  | "cpu_pct"
  | "mem_pct"
  | "disk_pct"
  | "expiry";

export const OVERVIEW_SORT_KEYS: ReadonlySet<OverviewSortKey> = new Set<OverviewSortKey>([
  "manual",
  "status",
  "traffic_pct",
  "burn_risk",
  "net_rate",
  "cpu_pct",
  "mem_pct",
  "disk_pct",
  "expiry",
]);

export function defaultSortDirForKey(key: OverviewSortKey): "asc" | "desc" {
  return key === "expiry" || key === "manual" ? "asc" : "desc";
}

export function fullestDiskPct(s: Pick<ClientServer, "disk_used_bytes" | "disk_total_bytes" | "disk_mounts">): number {
  const pct = (u: number, t: number) => (t > 0 ? Math.min(100, (u / t) * 100) : 0);
  let best = pct(s.disk_used_bytes, s.disk_total_bytes);
  for (const m of s.disk_mounts || []) {
    if (m.total_bytes > 0) {
      best = Math.max(best, pct(m.used_bytes, m.total_bytes));
    }
  }
  return best;
}

export function sortServersList(
  servers: ClientServer[],
  sortKey: OverviewSortKey,
  sortDir: "asc" | "desc",
  nowSec: number
): ClientServer[] {
  if (sortKey === "manual") return servers;
  const dir = sortDir === "asc" ? 1 : -1;
  const copy = [...servers];

  const statusRank = (s: ClientServer): number => {
    if (s.status === "offline") return 3;
    if (s.status === "online" && needsAttention(s)) return 2;
    if (s.status === "online") return 1;
    return 0; // pending
  };

  const metricVal = (s: ClientServer): number => {
    const noData = s.status === "offline" || s.status === "pending";
    switch (sortKey) {
      case "status":
        return statusRank(s);
      case "traffic_pct":
        return s.traffic_pct || 0;
      case "burn_risk": {
        const fc = computeTrafficBurnForecast(s, nowSec);
        return fc ? fc.projectedPct : -1;
      }
      case "net_rate":
        return noData ? -1 : (s.rx_rate_bps || 0) + (s.tx_rate_bps || 0);
      case "cpu_pct":
        return noData ? -1 : s.cpu_pct || 0;
      case "mem_pct":
        return noData || !s.mem_total_bytes
          ? -1
          : Math.min(100, (s.mem_used_bytes / s.mem_total_bytes) * 100);
      case "disk_pct":
        return noData ? -1 : fullestDiskPct(s);
      default:
        return 0;
    }
  };

  copy.sort((a, b) => {
    if (sortKey === "expiry") {
      const aNull = a.days_until_expiry === null || a.days_until_expiry === undefined;
      const bNull = b.days_until_expiry === null || b.days_until_expiry === undefined;
      if (aNull && bNull) return a.sort_order - b.sort_order;
      if (aNull) return 1; // No expiry always at the end
      if (bNull) return -1;
      const diff = (a.days_until_expiry! - b.days_until_expiry!) * dir;
      return diff !== 0 ? diff : a.sort_order - b.sort_order;
    }

    const va = metricVal(a);
    const vb = metricVal(b);
    // Keep missing/no-data (-1) at bottom even when ascending on metric columns
    if (va === -1 && vb !== -1) return 1;
    if (vb === -1 && va !== -1) return -1;

    const diff = (va - vb) * dir;
    if (diff !== 0) return diff;
    if (sortKey === "burn_risk" || sortKey === "status") {
      const tDiff = (b.traffic_pct || 0) - (a.traffic_pct || 0);
      if (tDiff !== 0) return tDiff;
    }
    return a.sort_order - b.sort_order;
  });

  return copy;
}

export function fmtVirtLabel(virt?: string): string {
  const v = (virt || "").trim();
  if (!v) return "";
  if (v === "Bare-Metal") return isEn() ? "Bare-Metal" : "物理机";
  return v;
}

export function normalizeNicSet(nicCsv: string): string {
  return (nicCsv || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .sort()
    .join(",");
}

export function hasNicDrift(primaryNic: string, detectedNic: string): boolean {
  const a = normalizeNicSet(primaryNic);
  const b = normalizeNicSet(detectedNic);
  return Boolean(a) && Boolean(b) && a !== b;
}

export function buildUpgradeCommand(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `curl -fsSL ${cleanOrigin}/install-agent.sh | sudo sh -s -- --upgrade-only`;
}

export function parseTagInput(raw: string): string[] {
  const parts = String(raw || "").split(/[,，;；\n]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const cleaned = part.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!cleaned) continue;
    const truncated = cleaned.length > 20 ? cleaned.slice(0, 20).trim() : cleaned;
    if (!truncated) continue;
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(truncated);
    if (out.length >= 8) break;
  }
  return out;
}

function quoteShellToken(raw: string): string {
  const s = raw.replace(/[\r\n\u0000-\u001f\u007f]/g, "").trim();
  if (!s) return "";
  if (/^[A-Za-z0-9._@-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function buildBatchUpgradeCommand(origin: string, hosts?: string[]): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const normalizedHosts = (hosts || [])
    .map(quoteShellToken)
    .filter(Boolean);
  const hostList = normalizedHosts.length > 0 ? normalizedHosts.join(" ") : "host1 host2";
  return `(
  for h in ${hostList}; do
    echo "==> $h"
    ssh "$h" 'script=$(curl -fsSL ${cleanOrigin}/install-agent.sh) && test -n "$script" && printf "%s\\n" "$script" | sudo sh -s -- --upgrade-only' || exit 1
  done
)`;
}

export async function copyTextWithFeedback(btn: HTMLElement, text: string): Promise<boolean> {
  if (!text) return false;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand("copy");
      ta.remove();
    } catch {
      copied = false;
    }
  }

  const prev = btn.dataset.origLabel || btn.textContent || "";
  if (!btn.dataset.origLabel) btn.dataset.origLabel = prev;
  const en = isEn();
  btn.textContent = copied
    ? en
      ? "✓ Copied"
      : "✓ 已复制"
    : en
      ? "⚠ Copy blocked"
      : "⚠ 复制受阻，请手动框选";
  window.setTimeout(() => {
    btn.textContent = btn.dataset.origLabel || prev;
  }, 1800);
  return copied;
}

export function fmtMuteRemaining(mutedUntilSec: number | undefined, nowSec: number): string {
  const end = Number(mutedUntilSec || 0);
  if (!end || end <= nowSec) return "";
  const remSec = end - nowSec;
  const totalMin = Math.max(1, Math.ceil(remSec / 60));
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

// ---------------- Multi-Currency FinOps Cost Parser (Zero External Network Calls) ----------------

export type CurrencyCode = "CNY" | "USD" | "EUR" | "HKD" | "GBP" | "JPY";

export const DEFAULT_FX_RATES_TO_CNY: Record<CurrencyCode, number> = {
  CNY: 1,
  USD: 7.25,
  EUR: 7.85,
  HKD: 0.93,
  GBP: 9.15,
  JPY: 0.048,
};

export interface ParsedServerPrice {
  status: "priced" | "free" | "empty" | "unparsed";
  amount: number;
  currency: CurrencyCode;
  periodMonths: number;
  monthlyInCurrency: number;
}

export function parsePriceLabel(raw: string): ParsedServerPrice {
  const text = (raw || "").trim();
  if (!text) {
    return { status: "empty", amount: 0, currency: "CNY", periodMonths: 1, monthlyInCurrency: 0 };
  }
  const lower = text.toLowerCase();
  if (
    /免费|白嫖|赠机|永久0|free|\b0\s*(?:元|刀|usd|cny|rmb|eur|hkd)\b/i.test(lower) ||
    /^[¥￥$€£]?\s*0(?:\.0+)?(?:\s*\/.*)?$/.test(lower)
  ) {
    return { status: "free", amount: 0, currency: "CNY", periodMonths: 12, monthlyInCurrency: 0 };
  }

  let currency: CurrencyCode = "CNY";
  if (/hk\$|hkd|港币|港元/i.test(text)) {
    currency = "HKD";
  } else if (/jp[¥￥]|jpy|日元|円/i.test(text)) {
    currency = "JPY";
  } else if (/us\$|\$|usd|刀|美金|美元/i.test(text)) {
    currency = "USD";
  } else if (/€|eur|欧元|欧/i.test(text)) {
    currency = "EUR";
  } else if (/£|gbp|英镑|镑/i.test(text)) {
    currency = "GBP";
  } else if (/[¥￥]|cny|rmb|元|块/i.test(text)) {
    currency = "CNY";
  }

  // Extract first positive decimal number (supports comma thousands like 1,299.50)
  const numMatch = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/.exec(text);
  if (!numMatch) {
    return { status: "unparsed", amount: 0, currency, periodMonths: 1, monthlyInCurrency: 0 };
  }
  const rawNum = `${numMatch[1].replace(/,/g, "")}${numMatch[2] ? `.${numMatch[2]}` : ""}`;
  const amount = Number(rawNum);
  if (!Number.isFinite(amount) || amount < 0) {
    return { status: "unparsed", amount: 0, currency, periodMonths: 1, monthlyInCurrency: 0 };
  }
  if (amount === 0) {
    return { status: "free", amount: 0, currency, periodMonths: 12, monthlyInCurrency: 0 };
  }

  // Match cycle after slash or explicit cycle words (check multi-year before single-year!)
  const rest = text.slice(numMatch.index + numMatch[0].length);
  const fullContext = `${text.slice(0, numMatch.index)} ${rest}`.toLowerCase();

  let periodMonths = 1;
  if (/3\s*(?:yr|y|年)|三年|36\s*(?:mo|m|个月)/.test(fullContext)) {
    periodMonths = 36;
  } else if (/2\s*(?:yr|y|年)|两年|二年|24\s*(?:mo|m|个月)/.test(fullContext)) {
    periodMonths = 24;
  } else if (/半年|6\s*(?:mo|m|个月)|semi[-\s]?annual/.test(fullContext)) {
    periodMonths = 6;
  } else if (/季付|每季|\/\s*(?:q|quarter|季)|3\s*(?:mo|m|个月)/.test(fullContext)) {
    periodMonths = 3;
  } else if (/年付|每年|\/\s*(?:yr|year|y|ann|年)|(?:\s|^)(?:yr|year)(?:\s|$)/.test(fullContext)) {
    periodMonths = 12;
  } else if (/月付|每月|\/\s*(?:mo|mon|month|m|月)/.test(fullContext)) {
    periodMonths = 1;
  }

  return {
    status: "priced",
    amount,
    currency,
    periodMonths,
    monthlyInCurrency: amount / periodMonths,
  };
}

export function currencySymbol(code: CurrencyCode): string {
  switch (code) {
    case "USD":
      return "$";
    case "EUR":
      return "€";
    case "HKD":
      return "HK$";
    case "GBP":
      return "£";
    case "JPY":
      return "JP¥";
    case "CNY":
    default:
      return "¥";
  }
}

export interface ServerRemainingValue {
  valueInCurrency: number;
  valueCny: number;
  currency: CurrencyCode;
  daysLeft: number;
}

/**
 * Estimates remaining prepaid asset value for a priced node with an expiry date.
 * - Permanent/free/unpriced nodes return `null`.
 * - Expired priced nodes (`days_until_expiry <= 0`) return `0`.
 * - Active priced nodes use daily amortized cost × min(days_until_expiry, 3650).
 */
export function computeServerRemainingValue(
  s: Pick<ClientServer, "price_label" | "days_until_expiry">,
  fxOverrides?: Partial<Record<CurrencyCode, number>>
): ServerRemainingValue | null {
  const parsed = parsePriceLabel(s.price_label);
  if (parsed.status !== "priced") return null;
  if (s.days_until_expiry === null || s.days_until_expiry === undefined) return null;
  if (s.days_until_expiry <= 0) {
    return {
      valueInCurrency: 0,
      valueCny: 0,
      currency: parsed.currency,
      daysLeft: 0,
    };
  }
  const rates: Record<CurrencyCode, number> = {
    ...DEFAULT_FX_RATES_TO_CNY,
    ...(fxOverrides || {}),
  };
  const fx = rates[parsed.currency] > 0 ? rates[parsed.currency] : 1;
  const dailyCost =
    parsed.periodMonths === 12
      ? parsed.amount / 365
      : parsed.monthlyInCurrency / 30.4375;
  const cappedDays = Math.min(s.days_until_expiry, 3650);
  const valueInCurrency = dailyCost * cappedDays;
  const valueCny = valueInCurrency * fx;
  return {
    valueInCurrency: Math.round(valueInCurrency * 100) / 100,
    valueCny: Math.round(valueCny * 100) / 100,
    currency: parsed.currency,
    daysLeft: s.days_until_expiry,
  };
}

export interface FleetFinOpsSummary {
  monthlyTotalCny: number;
  yearlyTotalCny: number;
  remainingTotalCny: number;
  remainingCount: number;
  pricedCount: number;
  freeCount: number;
  unlabeledCount: number;
  renewals30dCount: number;
  renewals30dAmountCny: number;
  renewals30dNodes: Array<{ name: string; daysLeft: number; priceLabel: string }>;
}

export function computeFleetFinOpsSummary(
  servers: ClientServer[],
  fxOverrides?: Partial<Record<CurrencyCode, number>>
): FleetFinOpsSummary {
  const rates: Record<CurrencyCode, number> = {
    ...DEFAULT_FX_RATES_TO_CNY,
    ...(fxOverrides || {}),
  };

  let monthlyTotalCny = 0;
  let remainingTotalCny = 0;
  let remainingCount = 0;
  let pricedCount = 0;
  let freeCount = 0;
  let unlabeledCount = 0;
  let renewals30dCount = 0;
  let renewals30dAmountCny = 0;
  const renewals30dNodes: Array<{ name: string; daysLeft: number; priceLabel: string }> = [];

  for (const s of servers) {
    const parsed = parsePriceLabel(s.price_label);
    const fx = rates[parsed.currency] > 0 ? rates[parsed.currency] : 1;

    if (parsed.status === "priced") {
      pricedCount += 1;
      monthlyTotalCny += parsed.monthlyInCurrency * fx;
      const rem = computeServerRemainingValue(s, rates);
      if (rem && rem.valueCny > 0) {
        remainingTotalCny += rem.valueCny;
        remainingCount += 1;
      }
    } else if (parsed.status === "free") {
      freeCount += 1;
    } else {
      unlabeledCount += 1;
    }

    if (s.days_until_expiry !== null && s.days_until_expiry <= 30) {
      renewals30dCount += 1;
      if (parsed.status === "priced") {
        renewals30dAmountCny += parsed.amount * fx;
      }
      renewals30dNodes.push({
        name: s.name,
        daysLeft: s.days_until_expiry,
        priceLabel: s.price_label || (isEn() ? "Unpriced" : "未标价"),
      });
    }
  }

  renewals30dNodes.sort((a, b) => a.daysLeft - b.daysLeft);

  return {
    monthlyTotalCny: Math.round(monthlyTotalCny * 100) / 100,
    yearlyTotalCny: Math.round(monthlyTotalCny * 12 * 100) / 100,
    remainingTotalCny: Math.round(remainingTotalCny * 100) / 100,
    remainingCount,
    pricedCount,
    freeCount,
    unlabeledCount,
    renewals30dCount,
    renewals30dAmountCny: Math.round(renewals30dAmountCny * 100) / 100,
    renewals30dNodes,
  };
}

// ---------------- RFC 5545 Renewal Calendar (.ics) & Billing Archive CSV ----------------

function escapeIcsText(raw: string): string {
  return String(raw || "")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  const maxBytes = 75;
  if (encoder.encode(line).length <= maxBytes) return line;
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  let limit = maxBytes;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (curBytes + chBytes > limit && cur.length > 0) {
      chunks.push(cur);
      cur = " " + ch;
      curBytes = 1 + chBytes;
      limit = maxBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks.join("\r\n");
}

function formatIcsUtcStamp(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function nextYmdCompact(ymd: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || "").trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  const next = new Date(dt.getTime() + 86400 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${next.getUTCFullYear()}${pad(next.getUTCMonth() + 1)}${pad(next.getUTCDate())}`;
}

/**
 * Pure-frontend RFC 5545 iCalendar generator for server renewal dates.
 * Includes only safe renewal metadata (name, region, price, expiry, auto-renew);
 * strictly excludes tokens, IP addresses, and private node notes.
 */
export function buildRenewalsIcs(
  servers: Pick<
    ClientServer,
    "id" | "name" | "region_code" | "region_label" | "expiry_date" | "price_label" | "auto_renew"
  >[],
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const dtstamp = formatIcsUtcStamp(nowSec);
  const en = isEn();
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//QuietPulse//Server Renewal Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    foldIcsLine(`X-WR-CALNAME:${escapeIcsText(en ? "QuietPulse Renewals" : "QuietPulse 服务器续费提醒")}`),
  ];

  const dated = servers
    .filter((s) => nextYmdCompact(s.expiry_date) !== null)
    .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date) || a.name.localeCompare(b.name));

  for (const s of dated) {
    const startCompact = s.expiry_date.trim().replace(/-/g, "");
    const endCompact = nextYmdCompact(s.expiry_date)!;
    const safeId = (s.id || "node").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 64);
    const priceSuffix = s.price_label ? ` (${s.price_label.trim()})` : "";
    const summaryRaw = en
      ? `QuietPulse Renewal: ${s.name}${priceSuffix}`
      : `QuietPulse 续费提醒: ${s.name}${priceSuffix}`;
    const region = [s.region_code, s.region_label].filter(Boolean).join(" · ");
    const descParts: string[] = [];
    if (region) descParts.push(`${en ? "Region" : "地区"}: ${region}`);
    if (s.price_label) descParts.push(`${en ? "Price" : "价格"}: ${s.price_label}`);
    descParts.push(
      `${en ? "Auto-renew" : "自动顺延"}: ${s.auto_renew ? (en ? "Yes" : "已开启") : en ? "No" : "未开启"}`
    );

    lines.push(
      "BEGIN:VEVENT",
      foldIcsLine(`UID:quietpulse-renewal-${safeId}-${startCompact}@quietpulse.local`),
      `DTSTAMP:${dtstamp}`,
      `DTSTART;VALUE=DATE:${startCompact}`,
      `DTEND;VALUE=DATE:${endCompact}`,
      foldIcsLine(`SUMMARY:${escapeIcsText(summaryRaw)}`),
      foldIcsLine(`DESCRIPTION:${escapeIcsText(descParts.join("\n"))}`),
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "TRIGGER:-P7D",
      foldIcsLine(`DESCRIPTION:${escapeIcsText(summaryRaw)}`),
      "END:VALARM",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "TRIGGER:-P1D",
      foldIcsLine(`DESCRIPTION:${escapeIcsText(summaryRaw)}`),
      "END:VALARM",
      "END:VEVENT"
    );
  }

  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

function escapeCsvCell(raw: unknown): string {
  let s = String(raw ?? "").replace(/\r\n|\r|\n/g, " ");
  // Neutralize spreadsheet formula injection (=, +, -, @, tab)
  if (/^[=+\-@\t]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildBillingHistoryCsv(
  serverName: string,
  rows: BillingCycleHistoryItem[]
): string {
  const header = [
    "Server",
    "Cycle",
    "RX",
    "TX",
    "Billable",
    "Quota",
    "Usage %",
    "Unit",
    "Billing Mode",
    "Archived At (UTC+8)",
  ];
  const lines = [header.map(escapeCsvCell).join(",")];
  for (const r of rows) {
    const unitBase = r.unit_base === 1000 ? 1000 : 1024;
    const unit = trafficUnitLabel(unitBase);
    const quotaBytes = r.quota_gb * bytesPerTrafficGB(unitBase);
    const pct = quotaBytes > 0 ? ((r.billable_bytes / quotaBytes) * 100).toFixed(1) : "0.0";
    lines.push(
      [
        serverName,
        r.cycle_key,
        fmtGB(r.rx_bytes, unitBase),
        fmtGB(r.tx_bytes, unitBase),
        fmtGB(r.billable_bytes, unitBase),
        r.quota_gb,
        `${pct}%`,
        unit,
        r.billing_mode,
        fmtTimeCN(r.archived_at, true),
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

