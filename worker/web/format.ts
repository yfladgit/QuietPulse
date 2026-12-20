import type { ClientServer } from "./types";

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
  if (m & 1) out.push("CPU 持续高载");
  if (m & 2) out.push("磁盘空间预警");
  if (m & 4) out.push("Swap 内存压力");
  return out;
}

export function fmtRate(bps: number): string {
  if (!bps || bps <= 0) return "0 B/s";
  if (bps >= MB) return `${(bps / MB).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function fmtAgo(tsSec: number, nowSec: number): string {
  if (!tsSec || tsSec <= 0) return "尚未上报";
  const diff = Math.max(0, nowSec - tsSec);
  if (diff < 60) return `${diff}s 前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m 前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h 前`;
  return `${Math.floor(diff / 86400)}d 前`;
}

export function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return "—";
  const days = Math.floor(sec / 86400);
  if (days >= 1) return `${days} 天`;
  const hrs = Math.floor(sec / 3600);
  if (hrs >= 1) return `${hrs} 小时`;
  return `${Math.max(1, Math.floor(sec / 60))} 分钟`;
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
  if (m === "tx_only") return "单向出站 TX";
  if (m === "max_dir") return "取大值 max";
  return "双向 RX+TX";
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

export function fmtVirtLabel(virt?: string): string {
  const v = (virt || "").trim();
  if (!v) return "";
  if (v === "Bare-Metal") return "物理机";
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
  return `curl -fsSL ${cleanOrigin}/install-agent.sh | sudo bash -s -- --upgrade-only`;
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
  btn.textContent = copied ? "✓ 已复制" : "⚠ 复制受阻，请手动框选";
  window.setTimeout(() => {
    btn.textContent = btn.dataset.origLabel || prev;
  }, 1800);
  return copied;
}
