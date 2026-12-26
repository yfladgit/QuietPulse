import type { BillingCycleType, BillingMode, Env, ServerRow } from "./types";

const DEFAULT_TZ_OFFSET_MIN = 480; // Asia/Shanghai (UTC+8)
export const WORKER_VERSION = "1.5.4";
export const HOURLY_RETENTION_SEC = 180 * 86400;
export const BILLING_ARCHIVE_RETENTION_SEC = 730 * 86400; // 24 months of archived billing cycles

export interface BillingCycleOptions {
  cycleType?: BillingCycleType | string | null;
  cycleDays?: number | null;
  anchorDate?: string | null;
  fallbackCreatedAtSec?: number | null;
}

export function normalizeBillingCycleType(raw?: unknown): BillingCycleType {
  return raw === "rolling_days" ? "rolling_days" : "monthly";
}

export function normalizeBillingCycleDays(raw?: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 30;
  return Math.max(1, Math.min(366, n));
}

export function serverBillingCycleOpts(
  s: Pick<ServerRow, "billing_cycle_type" | "billing_cycle_days" | "billing_anchor_date" | "created_at">
): BillingCycleOptions {
  return {
    cycleType: s.billing_cycle_type,
    cycleDays: s.billing_cycle_days,
    anchorDate: s.billing_anchor_date,
    fallbackCreatedAtSec: s.created_at,
  };
}

export function normalizeTrafficUnitBase(raw?: number | null): 1000 | 1024 {
  return Number(raw) === 1000 ? 1000 : 1024;
}

export function bytesPerTrafficGB(unitBase?: number | null): number {
  return normalizeTrafficUnitBase(unitBase) === 1000 ? 1_000_000_000 : 1024 ** 3;
}

export function normalizeTzOffsetMin(raw?: number | null): number {
  if (raw === undefined || raw === null) return DEFAULT_TZ_OFFSET_MIN;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_TZ_OFFSET_MIN;
  return Math.max(-720, Math.min(840, Math.round(n)));
}

/**
 * Converts a Unix timestamp (seconds) into calendar components at the given UTC offset (minutes).
 * Defaults to Asia/Shanghai (UTC+8, +480 min).
 */
export function toOffsetParts(
  epochSec: number,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const offsetSec = normalizeTzOffsetMin(tzOffsetMin) * 60;
  const d = new Date((epochSec + offsetSec) * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

/**
 * Converts a Unix timestamp (seconds) into Asia/Shanghai (UTC+8) calendar components.
 */
export function toShanghaiParts(epochSec: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  return toOffsetParts(epochSec, DEFAULT_TZ_OFFSET_MIN);
}

export function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function parseCalendarDateUtcMs(dateStr?: string | null): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateStr || "").trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utcMs = Date.UTC(y, mo - 1, d);
  const dt = new Date(utcMs);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return utcMs;
}

function formatUtcDateYMD(utcMs: number): string {
  const d = new Date(utcMs);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function resolveRollingAnchorUtcMs(
  opts: BillingCycleOptions | undefined,
  tzOffsetMin: number,
  epochSec: number
): number {
  const parsed = parseCalendarDateUtcMs(opts?.anchorDate);
  if (parsed !== null) return parsed;
  const refSec =
    opts?.fallbackCreatedAtSec && Number.isFinite(opts.fallbackCreatedAtSec) && opts.fallbackCreatedAtSec > 0
      ? opts.fallbackCreatedAtSec
      : epochSec;
  const p = toOffsetParts(refSec, tzOffsetMin);
  return Date.UTC(p.year, p.month - 1, p.day);
}

/**
 * Computes the active billing cycle start date key ("YYYY-MM-DD" in vendor timezone)
 * for either a calendar-month reset day (`monthly`) or a strict N-day rolling cycle (`rolling_days`).
 */
export function computeBillingCycleKey(
  epochSec: number,
  resetDay: number,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN,
  opts?: BillingCycleOptions
): string {
  if (normalizeBillingCycleType(opts?.cycleType) === "rolling_days") {
    const safeDays = normalizeBillingCycleDays(opts?.cycleDays);
    const { year, month, day } = toOffsetParts(epochSec, tzOffsetMin);
    const todayUtc = Date.UTC(year, month - 1, day);
    const anchorUtc = resolveRollingAnchorUtcMs(opts, tzOffsetMin, epochSec);
    const deltaDays = Math.floor((todayUtc - anchorUtc) / 86400000);
    const periodIdx = Math.floor(deltaDays / safeDays);
    return formatUtcDateYMD(anchorUtc + periodIdx * safeDays * 86400000);
  }

  const clampedReset = Math.max(1, Math.min(31, Math.floor(resetDay || 1)));
  const { year, month, day } = toOffsetParts(epochSec, tzOffsetMin);
  const thisMonthMax = daysInMonth(year, month);
  const effectiveThisMonthReset = Math.min(clampedReset, thisMonthMax);

  if (day >= effectiveThisMonthReset) {
    return `${year}-${pad2(month)}-${pad2(effectiveThisMonthReset)}`;
  }

  // Belongs to previous month's cycle
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevMonthMax = daysInMonth(prevYear, prevMonth);
  const effectivePrevReset = Math.min(clampedReset, prevMonthMax);
  return `${prevYear}-${pad2(prevMonth)}-${pad2(effectivePrevReset)}`;
}

/**
 * Converts a cycle key ("YYYY-MM-DD" at 00:00:00 in vendor timezone) into exact Unix epoch seconds.
 * Enables exact retroactive byte-delta summation from `metrics_hourly` / `metrics_raw` when a user
 * adjusts `billing_reset_day` or `billing_tz_offset_min` mid-cycle.
 */
export function computeCycleStartEpochSec(
  cycleKey: string,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((cycleKey || "").trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utcMidnightMs = Date.UTC(y, mo - 1, d, 0, 0, 0);
  if (!Number.isFinite(utcMidnightMs)) return null;
  const offsetSec = normalizeTzOffsetMin(tzOffsetMin) * 60;
  return Math.floor(utcMidnightMs / 1000) - offsetSec;
}

/**
 * Computes days remaining until next billing reset day in the configured timezone.
 */
export function daysUntilNextReset(
  epochSec: number,
  resetDay: number,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN,
  opts?: BillingCycleOptions
): number {
  if (normalizeBillingCycleType(opts?.cycleType) === "rolling_days") {
    const safeDays = normalizeBillingCycleDays(opts?.cycleDays);
    const { year, month, day } = toOffsetParts(epochSec, tzOffsetMin);
    const todayUtc = Date.UTC(year, month - 1, day);
    const anchorUtc = resolveRollingAnchorUtcMs(opts, tzOffsetMin, epochSec);
    const deltaDays = Math.floor((todayUtc - anchorUtc) / 86400000);
    const rem = ((deltaDays % safeDays) + safeDays) % safeDays;
    return safeDays - rem;
  }

  const clampedReset = Math.max(1, Math.min(31, Math.floor(resetDay || 1)));
  const { year, month, day } = toOffsetParts(epochSec, tzOffsetMin);
  const todayUtc = Date.UTC(year, month - 1, day);

  const thisMonthReset = Math.min(clampedReset, daysInMonth(year, month));
  let nextResetUtc: number;
  if (day < thisMonthReset) {
    nextResetUtc = Date.UTC(year, month - 1, thisMonthReset);
  } else {
    const ny = month === 12 ? year + 1 : year;
    const nm = month === 12 ? 1 : month + 1;
    const nextResetDay = Math.min(clampedReset, daysInMonth(ny, nm));
    nextResetUtc = Date.UTC(ny, nm - 1, nextResetDay);
  }
  return Math.max(0, Math.round((nextResetUtc - todayUtc) / 86400000));
}

/**
 * Computes monotonic network byte deltas across kernel reboots, NIC switches, and counter resets.
 */
export function computeMonotonicDelta(
  prevBootId: string,
  prevRawRx: number,
  prevRawTx: number,
  prevLastSeenAt: number,
  sampleBootId: string,
  sampleRawRx: number,
  sampleRawTx: number,
  prevNic = "",
  sampleNic = "",
  prevUptimeSec = 0,
  sampleUptimeSec = 0
): {
  rxDelta: number;
  txDelta: number;
  rebooted: boolean;
  firstBaseline: boolean;
  nicChanged: boolean;
  outOfOrder: boolean;
} {
  const rxInvalid = !Number.isFinite(sampleRawRx) || sampleRawRx < 0 || sampleRawRx > Number.MAX_SAFE_INTEGER;
  const txInvalid = !Number.isFinite(sampleRawTx) || sampleRawTx < 0 || sampleRawTx > Number.MAX_SAFE_INTEGER;
  if (rxInvalid || txInvalid) {
    // Reject corrupted kernel uint64 wrap/overflow values (> 2^53-1 / ~8 PB) so they never produce TB/PB phantom spikes
    return {
      rxDelta: 0,
      txDelta: 0,
      rebooted: false,
      firstBaseline: false,
      nicChanged: false,
      outOfOrder: true,
    };
  }

  const safeRx = Math.max(0, Math.floor(sampleRawRx || 0));
  const safeTx = Math.max(0, Math.floor(sampleRawTx || 0));

  // First-ever baseline report for a newly registered server:
  // Record current kernel counters without dumping pre-existing uptime traffic into the cycle.
  if (prevLastSeenAt <= 0) {
    return {
      rxDelta: 0,
      txDelta: 0,
      rebooted: false,
      firstBaseline: true,
      nicChanged: false,
      outOfOrder: false,
    };
  }

  // If the monitored NIC set changed (e.g. excluding a Docker/WAF bridge or setting QP_IFACE),
  // re-baseline cleanly instead of misclassifying the drop/jump as a reboot or huge traffic burst.
  const normPrevNic = (prevNic || "").trim();
  const normSampleNic = (sampleNic || "").trim();
  if (normPrevNic && normSampleNic && normPrevNic !== normSampleNic) {
    return {
      rxDelta: 0,
      txDelta: 0,
      rebooted: false,
      firstBaseline: true,
      nicChanged: true,
      outOfOrder: false,
    };
  }

  const normPrevBoot = (prevBootId || "").trim();
  const normSampleBoot = (sampleBootId || "").trim();
  const bootChanged = Boolean(normPrevBoot) && Boolean(normSampleBoot) && normPrevBoot !== normSampleBoot;

  if (bootChanged) {
    return {
      rxDelta: safeRx,
      txDelta: safeTx,
      rebooted: true,
      firstBaseline: false,
      nicChanged: false,
      outOfOrder: false,
    };
  }

  const sameBoot = Boolean(normPrevBoot) && Boolean(normSampleBoot) && normPrevBoot === normSampleBoot;
  const uptimeNonIncreasing =
    sameBoot && prevUptimeSec > 0 && sampleUptimeSec > 0 && sampleUptimeSec <= prevUptimeSec;

  const rxWrapped = safeRx < prevRawRx;
  const txWrapped = safeTx < prevRawTx;
  if (rxWrapped || txWrapped) {
    // Under the exact same boot_id, a sample with non-increasing monotonic uptime_sec is an out-of-order
    // or NTP-skewed older point — never treat it as a counter reset or dump full cumulative bytes!
    if (uptimeNonIncreasing) {
      return {
        rxDelta: 0,
        txDelta: 0,
        rebooted: false,
        firstBaseline: false,
        nicChanged: false,
        outOfOrder: true,
      };
    }
    return {
      rxDelta: rxWrapped ? safeRx : Math.max(0, safeRx - prevRawRx),
      txDelta: txWrapped ? safeTx : Math.max(0, safeTx - prevRawTx),
      rebooted: true,
      firstBaseline: false,
      nicChanged: false,
      outOfOrder: false,
    };
  }

  return {
    rxDelta: Math.max(0, safeRx - prevRawRx),
    txDelta: Math.max(0, safeTx - prevRawTx),
    rebooted: false,
    firstBaseline: false,
    nicChanged: false,
    outOfOrder: false,
  };
}

/**
 * Evaluates billable traffic bytes according to server billing mode.
 */
export function computeBillableBytes(
  rxBytes: number,
  txBytes: number,
  mode: BillingMode
): number {
  const rx = Math.max(0, rxBytes);
  const tx = Math.max(0, txBytes);
  switch (mode) {
    case "tx_only":
      return tx;
    case "max_dir":
      return Math.max(rx, tx);
    case "bidirectional":
    default:
      return rx + tx;
  }
}

/**
 * Computes days remaining until `expiryDate` ("YYYY-MM-DD" in vendor timezone).
 * Returns null if no expiry date is configured (e.g. permanent free server).
 */
export function daysUntilExpiry(
  expiryDate: string,
  epochSec: number,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): number | null {
  const trimmed = (expiryDate || "").trim();
  if (!trimmed) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const expUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const { year, month, day } = toOffsetParts(epochSec, tzOffsetMin);
  const todayUtc = Date.UTC(year, month - 1, day);
  return Math.round((expUtc - todayUtc) / 86400000);
}

/**
 * Safely extends a YYYY-MM-DD expiry date by N calendar months with month-end clamping
 * (e.g. 2026-01-31 + 1 month -> 2026-02-28 instead of overflowing into March).
 */
export function extendExpiryDateMonths(
  currentExpiry: string,
  addMonths: number,
  epochSec = Math.floor(Date.now() / 1000),
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): string {
  const safeMonths = Math.max(1, Math.min(120, Math.floor(addMonths || 1)));
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((currentExpiry || "").trim());
  let y: number;
  let mo: number;
  let d: number;
  if (m) {
    y = Number(m[1]);
    mo = Number(m[2]);
    d = Number(m[3]);
  } else {
    const today = toOffsetParts(epochSec, tzOffsetMin);
    y = today.year;
    mo = today.month;
    d = today.day;
  }
  const zeroBased = (mo - 1) + safeMonths;
  const targetYear = y + Math.floor(zeroBased / 12);
  const targetMonth = (zeroBased % 12) + 1;
  const targetDay = Math.min(d, daysInMonth(targetYear, targetMonth));
  return `${targetYear}-${pad2(targetMonth)}-${pad2(targetDay)}`;
}

/**
 * Safely extends a YYYY-MM-DD expiry date by N exact calendar days (for rolling-day billing plans).
 */
export function extendExpiryDateDays(
  currentExpiry: string,
  addDays: number,
  epochSec = Math.floor(Date.now() / 1000),
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN
): string {
  const safeDays = Math.max(1, Math.min(3650, Math.floor(addDays || 30)));
  let baseUtc = parseCalendarDateUtcMs(currentExpiry);
  if (baseUtc === null) {
    const today = toOffsetParts(epochSec, tzOffsetMin);
    baseUtc = Date.UTC(today.year, today.month - 1, today.day);
  }
  return formatUtcDateYMD(baseUtc + safeDays * 86400000);
}

/**
 * Builds an atomic upsert statement that snapshots the server's closing billing cycle into
 * `billing_cycle_history` directly from the live `servers` row inside the same D1.batch as
 * the rollover UPDATE. Guarded by the exact billing rule predicate so stale snapshots or
 * concurrent rule edits never archive phantom rows, and monotonic `WHERE excluded.billable_bytes
 * >= billing_cycle_history.billable_bytes` prevents a racing rollover from clobbering larger totals.
 */
export function buildArchiveBillingCycleStmt(
  env: Env,
  s: Pick<
    ServerRow,
    | "id"
    | "current_cycle_key"
    | "billing_reset_day"
    | "billing_tz_offset_min"
    | "billing_cycle_type"
    | "billing_cycle_days"
    | "billing_anchor_date"
  >,
  archivedAtSec: number
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO billing_cycle_history
       (server_id, cycle_key, cycle_type, billing_mode, unit_base, quota_gb, rx_bytes, tx_bytes, billable_bytes, price_label, archived_at)
     SELECT
       id,
       current_cycle_key,
       billing_cycle_type,
       billing_mode,
       traffic_unit_base,
       monthly_quota_gb,
       cycle_rx_bytes,
       cycle_tx_bytes,
       CASE billing_mode
         WHEN 'tx_only' THEN cycle_tx_bytes
         WHEN 'max_dir' THEN CASE WHEN cycle_rx_bytes >= cycle_tx_bytes THEN cycle_rx_bytes ELSE cycle_tx_bytes END
         ELSE cycle_rx_bytes + cycle_tx_bytes
       END,
       price_label,
       ?
     FROM servers
     WHERE id = ? AND current_cycle_key = ? AND billing_reset_day = ? AND billing_tz_offset_min = ?
       AND billing_cycle_type = ? AND billing_cycle_days = ? AND billing_anchor_date = ?
     ON CONFLICT(server_id, cycle_key) DO UPDATE SET
       cycle_type = excluded.cycle_type,
       billing_mode = excluded.billing_mode,
       unit_base = excluded.unit_base,
       quota_gb = excluded.quota_gb,
       rx_bytes = excluded.rx_bytes,
       tx_bytes = excluded.tx_bytes,
       billable_bytes = excluded.billable_bytes,
       price_label = excluded.price_label,
       archived_at = excluded.archived_at
     WHERE excluded.billable_bytes >= billing_cycle_history.billable_bytes`
  ).bind(
    archivedAtSec,
    s.id,
    s.current_cycle_key,
    s.billing_reset_day,
    s.billing_tz_offset_min,
    s.billing_cycle_type,
    s.billing_cycle_days,
    s.billing_anchor_date
  );
}
