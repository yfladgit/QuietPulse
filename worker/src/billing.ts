import type { BillingMode } from "./types";

const SHANGHAI_OFFSET_SEC = 8 * 3600;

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
  const d = new Date((epochSec + SHANGHAI_OFFSET_SEC) * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

export function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Computes the active billing cycle start date key ("YYYY-MM-DD" in Asia/Shanghai)
 * for a server whose monthly quota resets on `resetDay` (1..31).
 */
export function computeBillingCycleKey(epochSec: number, resetDay: number): string {
  const clampedReset = Math.max(1, Math.min(31, Math.floor(resetDay || 1)));
  const { year, month, day } = toShanghaiParts(epochSec);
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
 * Computes days remaining until next billing reset day in Asia/Shanghai.
 */
export function daysUntilNextReset(epochSec: number, resetDay: number): number {
  const clampedReset = Math.max(1, Math.min(31, Math.floor(resetDay || 1)));
  const { year, month, day } = toShanghaiParts(epochSec);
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
 * Computes days remaining until `expiryDate` ("YYYY-MM-DD" in Asia/Shanghai).
 * Returns null if no expiry date is configured (e.g. permanent free server).
 */
export function daysUntilExpiry(expiryDate: string, epochSec: number): number | null {
  const trimmed = (expiryDate || "").trim();
  if (!trimmed) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const expUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const { year, month, day } = toShanghaiParts(epochSec);
  const todayUtc = Date.UTC(year, month - 1, day);
  return Math.round((expUtc - todayUtc) / 86400000);
}
