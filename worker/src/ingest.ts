import { extractBearerToken, readBoundedJson, sha256Hex } from "./auth";
import { invalidateServerHistoryCache } from "./history-cache";
import {
  bytesPerTrafficGB,
  computeBillableBytes,
  computeBillingCycleKey,
  computeMonotonicDelta,
  daysUntilNextReset,
  normalizeBillingCycleDays,
  normalizeBillingCycleType,
  normalizeTrafficUnitBase,
  normalizeTzOffsetMin,
  serverBillingCycleOpts,
} from "./billing";
import { dispatchAlert, loadRuntimeNotifySettings } from "./notify";
import type {
  AgentReportPayload,
  AgentSamplePoint,
  DiskMountItem,
  Env,
  ServerRow,
  SparkPoint,
} from "./types";

const MAX_BATCH_SAMPLES = 180;
const MAX_REPORT_BODY_BYTES = 256 * 1024;
const SPARKLINE_MAX_POINTS = 28;
const RES_ALERT_CPU_BIT = 1;
const RES_ALERT_DISK_BIT = 2;
const RES_ALERT_SWAP_BIT = 4;
const RES_ALERT_TCP_INUSE_BIT = 8;
const RES_ALERT_TCP_TW_BIT = 16;
const TCP_ALERT_REQUIRED_TICKS = 3;
const MIN_SWAP_BYTES_FOR_ALERT = 128 * 1024 * 1024;
const CLOCK_SKEW_ALIGN_THRESHOLD_SEC = 300; // Only shift timestamps when host clock deviates >5m from UTC

function sanitizeDiskMounts(raw?: DiskMountItem[]): DiskMountItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: DiskMountItem[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const p = typeof item.path === "string" ? item.path.trim().slice(0, 64) : "";
    const total = Math.floor(Number(item.total_bytes) || 0);
    const used = Math.max(0, Math.min(total, Math.floor(Number(item.used_bytes) || 0)));
    if (!p || total <= 0) continue;
    out.push({ path: p, used_bytes: used, total_bytes: total });
  }
  return out;
}

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

function formatBytesGB(bytes: number, unitBase?: number | null): string {
  return (bytes / bytesPerTrafficGB(unitBase)).toFixed(2);
}

function formatDurationSec(sec: number, loc: "zh" | "en" = "zh"): string {
  if (sec < 60) return loc === "en" ? `${sec}s` : `${sec}秒`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return loc === "en" ? `${mins}m` : `${mins}分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (loc === "en") return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return m > 0 ? `${h}小时${m}分钟` : `${h}小时`;
}

function extractAgentVersion(bodyVersion: string | undefined, userAgent: string | null): string {
  const fromBody = (bodyVersion || "").trim().slice(0, 32);
  if (fromBody) return fromBody;
  const ua = (userAgent || "").trim();
  const m = /QuietPulse-Agent\/([0-9a-zA-Z._-]{1,32})/i.exec(ua);
  return m ? m[1] : "";
}

export async function handleAgentReport(req: Request, env: Env): Promise<Response> {
  const token = extractBearerToken(req);
  if (!token || token.length < 12) {
    return Response.json({ ok: false, error: "Missing or invalid Bearer token" }, { status: 401 });
  }

  const parsed = await readBoundedJson(req, MAX_REPORT_BODY_BYTES);
  if (!parsed.ok) {
    return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
  }
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return Response.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
  }
  const body = parsed.data as AgentReportPayload;

  const incoming: AgentSamplePoint[] = [];
  if (Array.isArray(body.samples)) {
    incoming.push(...body.samples);
  } else if (body.sample) {
    incoming.push(body.sample);
  }

  if (incoming.length === 0) {
    return Response.json({ ok: false, error: "No sample points provided" }, { status: 400 });
  }

  const tokenHash = await sha256Hex(token);
  const server = await env.DB.prepare(
    "SELECT * FROM servers WHERE token_hash = ? LIMIT 1"
  )
    .bind(tokenHash)
    .first<ServerRow>();

  if (!server) {
    return Response.json({ ok: false, error: "Unauthorized node token" }, { status: 403 });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const maxAllowedTs = nowSec + 120;

  // Sort chronologically: within the same boot_id prefer monotonic uptime_sec so an NTP wall-clock
  // rollback inside an offline ring buffer never reverses cumulative byte counters.
  const sorted = incoming
    .filter((s) => s && Number.isFinite(s.ts) && s.ts > 0)
    .map((s) => ({ ...s, ts: Math.floor(s.ts) }))
    .sort((a, b) => {
      const aBoot = (a.boot_id || "").trim();
      const bBoot = (b.boot_id || "").trim();
      const aUp = Number.isFinite(a.uptime_sec) ? Math.floor(a.uptime_sec) : 0;
      const bUp = Number.isFinite(b.uptime_sec) ? Math.floor(b.uptime_sec) : 0;
      if (aBoot && aBoot === bBoot && aUp > 0 && bUp > 0 && aUp !== bUp) {
        return aUp - bUp;
      }
      return a.ts - b.ts;
    })
    .slice(-MAX_BATCH_SAMPLES);

  if (sorted.length === 0) {
    return Response.json({ ok: false, error: "No valid sample points provided" }, { status: 400 });
  }

  // Deduplicate already-ingested points using agent clock cursor (falls back to last_seen_at for pre-migration rows)
  const dedupCursor =
    server.last_sample_ts && server.last_sample_ts > 0 ? server.last_sample_ts : server.last_seen_at;
  const latestIncoming = sorted[sorted.length - 1];
  const serverBootId = (server.boot_id || "").trim();
  const incomingBootId = (latestIncoming.boot_id || "").trim();
  const sameBootAsServer = Boolean(serverBootId) && Boolean(incomingBootId) && serverBootId === incomingBootId;
  const bootChangedRollback =
    Boolean(serverBootId) && Boolean(incomingBootId) && incomingBootId !== serverBootId;
  const latestIncomingUptime = Number.isFinite(latestIncoming.uptime_sec)
    ? Math.max(0, Math.floor(latestIncoming.uptime_sec))
    : 0;
  const serverUptime = Math.max(0, Math.floor(server.uptime_sec || 0));
  const monotonicUptimeOk =
    !serverUptime || !latestIncomingUptime || latestIncomingUptime >= serverUptime;
  // Recover when a host previously sent future timestamps (>+120s) and later steps back near real UTC
  const storedFutureCursor =
    dedupCursor > nowSec + 120 &&
    latestIncoming.ts <= nowSec + 120 &&
    Math.abs(nowSec - latestIncoming.ts) <= 300;
  // Allow one-time HTTP Date / NTP calibration step-back for fast-clock hosts on the same boot
  // ONLY when uptime strictly advances, rollback magnitude <= 600s, and new ts is within ±300s of Worker UTC.
  const isCalibrationPoint = (s: AgentSamplePoint): boolean => {
    const sBoot = (s.boot_id || "").trim();
    const sUp = Number.isFinite(s.uptime_sec) ? Math.max(0, Math.floor(s.uptime_sec)) : 0;
    return Boolean(
      serverBootId &&
        sBoot === serverBootId &&
        sUp > serverUptime &&
        dedupCursor - s.ts <= 600 &&
        Math.abs(nowSec - s.ts) <= 300
    );
  };
  const calibratedRollback = isCalibrationPoint(latestIncoming);
  const legacyNtpRollback =
    !sameBootAsServer &&
    latestIncoming.ts < dedupCursor - 90 &&
    monotonicUptimeOk &&
    Math.abs(nowSec - latestIncoming.ts) <= 300;

  // Detect VPS NTP/RTC clock rollback, HTTP Date calibration, or reboot-induced clock jump without accepting huge bogus backdates
  const isClockRollback =
    dedupCursor > 0 &&
    latestIncoming.ts <= dedupCursor &&
    (bootChangedRollback || storedFutureCursor || calibratedRollback || legacyNtpRollback);

  const fresh = isClockRollback
    ? sorted.filter((s) => {
        const sBoot = (s.boot_id || "").trim();
        const sUp = Number.isFinite(s.uptime_sec) ? Math.max(0, Math.floor(s.uptime_sec)) : 0;
        if (serverBootId && sBoot === serverBootId && sUp > 0) {
          if (storedFutureCursor) {
            return sUp > serverUptime;
          }
          return isCalibrationPoint(s);
        }
        return true;
      })
    : sorted.filter((s) => {
        if (s.ts > dedupCursor) return true;
        return isCalibrationPoint(s);
      });
  if (fresh.length === 0) {
    // Authentic duplicate retransmission still proves agent liveness; keep last_seen_at fresh
    if (server.status === "offline") {
      const offlineDurationSec =
        server.offline_since > 0
          ? Math.max(0, nowSec - server.offline_since)
          : server.last_seen_at > 0
            ? Math.max(0, nowSec - server.last_seen_at)
            : 0;
      const durText = formatDurationSec(offlineDurationSec);
      const isMuted = Number(server.muted_until || 0) > nowSec;
      const shouldNotifyRecovery = Number(server.offline_notified || 0) === 1 && !isMuted;

      await env.DB.prepare(
        `UPDATE servers
         SET status = 'online', last_seen_at = ?, offline_since = 0, offline_notified = 0, updated_at = ?
         WHERE id = ?`
      )
        .bind(nowSec, nowSec, server.id)
        .run();

      let notifiedFlag = 0;
      let notifyChannel = "";
      let detailMsg = "收到有效重复心跳，状态跃迁 offline → online（节点已恢复可达）。";
      if (shouldNotifyRecovery) {
        const cfgLoc = (await loadRuntimeNotifySettings(env)).alertLocale === "en" ? "en" : "zh";
        const locDur = formatDurationSec(offlineDurationSec, cfgLoc);
        const alertRes = await dispatchAlert(env, {
          serverId: server.id,
          serverName: server.name,
          severity: "ok",
          subject:
            cfgLoc === "en"
              ? `[Recovered] ${server.name} is back online (after ${locDur})`
              : `[恢复] ${server.name} 已恢复在线 (历时 ${durText})`,
          summary:
            cfgLoc === "en"
              ? "Heartbeat reporting has recovered to normal"
              : "节点已恢复正常心跳通信",
          details: [
            cfgLoc === "en" ? `Offline duration: ${locDur}` : `离线持续时长: ${durText}`,
          ],
          occurredAtSec: nowSec,
        });
        notifyChannel = alertRes.channel;
        if (alertRes.sent) {
          notifiedFlag = 1;
          if (alertRes.error) {
            detailMsg += `（${alertRes.error}）`;
          }
        } else if (alertRes.channel === "disabled") {
          notifiedFlag = 0;
          detailMsg += "（全局告警推送已关闭，恢复事件静默归档）";
        } else {
          notifiedFlag = -1;
          console.error(`[QuietPulse Alert Error][recovery][${server.id}]`, alertRes.error);
          detailMsg += `（投递失败原因: ${alertRes.error || "未知错误"}）`;
        }
      } else if (isMuted) {
        detailMsg += "（处于节点维护静音期，恢复事件静默归档）";
      } else {
        detailMsg += "（离线告警未发出或处于冷却期，恢复事件静默归档）";
      }

      await env.DB.prepare(
        `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
         VALUES (?, ?, ?, 'recovery', 'ok', ?, ?, ?, ?)`
      )
        .bind(
          nowSec,
          server.id,
          server.name,
          `节点恢复在线 (历时 ${durText})`,
          detailMsg,
          notifiedFlag,
          notifyChannel
        )
        .run();
    } else if (server.status === "online" && nowSec - server.last_seen_at >= 5) {
      await env.DB.prepare(
        "UPDATE servers SET last_seen_at = ?, updated_at = ? WHERE id = ? AND status = 'online'"
      )
        .bind(nowSec, nowSec, server.id)
        .run();
    }

    return Response.json({
      ok: true,
      accepted: 0,
      deduped: sorted.length,
      server_id: server.id,
    });
  }

  // Normalize skewed VPS clocks (>5m off UTC) onto Worker UTC for charts/billing while keeping raw `last_sample_ts` for dedup
  const latestRawTs = fresh[fresh.length - 1].ts;
  const clockShiftSec =
    Math.abs(nowSec - latestRawTs) > CLOCK_SKEW_ALIGN_THRESHOLD_SEC ? nowSec - latestRawTs : 0;

  let curBootId = server.boot_id;
  let curRawRx = server.last_raw_rx_bytes;
  let curRawTx = server.last_raw_tx_bytes;
  let curLastSampleTs = dedupCursor;
  let curUptimeSec = serverUptime;
  let curDetectedNic = (server.detected_nic || "").trim();
  let curOomKills =
    typeof server.oom_kills === "number" && Number.isFinite(server.oom_kills)
      ? Math.floor(server.oom_kills)
      : -1;
  let oomDeltaCount = 0;

  let cycleKey = server.current_cycle_key;
  let cycleRx = server.cycle_rx_bytes;
  let cycleTx = server.cycle_tx_bytes;
  let trafficAlertLevel = server.traffic_alert_level;

  let sparkline: SparkPoint[] = [];
  try {
    const parsed = JSON.parse(server.sparkline_json || "[]");
    if (Array.isArray(parsed)) sparkline = parsed;
  } catch {
    sparkline = [];
  }

  interface RawRowValues {
    ts: number;
    cpuPct: number;
    load1: number;
    memPct: number;
    swapPct: number;
    diskPct: number;
    rxRate: number;
    txRate: number;
    rxDelta: number;
    txDelta: number;
  }

  const rawRows: RawRowValues[] = [];
  const rawRowByTs = new Map<number, RawRowValues>();
  let rebootDetected = false;
  let newBootIdForLog = "";
  let nicChangeLog: { from: string; to: string } | null = null;

  const tzOffsetMin = normalizeTzOffsetMin(server.billing_tz_offset_min);
  const cycleOpts = serverBillingCycleOpts(server);
  const unitBase = normalizeTrafficUnitBase(server.traffic_unit_base);
  const unitGbBytes = bytesPerTrafficGB(unitBase);
  const unitGbLabel = unitBase === 1000 ? "GB" : "GiB";

  for (const pt of fresh) {
    const sampleRawTs = pt.ts;
    const sampleUptimeSec = Number.isFinite(pt.uptime_sec)
      ? Math.max(0, Math.floor(pt.uptime_sec))
      : 0;
    const alignedTs = Math.min(maxAllowedTs, Math.max(1, sampleRawTs + clockShiftSec));

    // Check billing cycle rollover at aligned timestamp in vendor timezone
    const expectedCycle = computeBillingCycleKey(
      alignedTs,
      server.billing_reset_day,
      tzOffsetMin,
      cycleOpts
    );
    if (cycleKey !== expectedCycle) {
      cycleKey = expectedCycle;
      cycleRx = 0;
      cycleTx = 0;
      trafficAlertLevel = 0;
    }

    const sampleNic = (pt.nic || "").trim();
    const delta = computeMonotonicDelta(
      curBootId,
      curRawRx,
      curRawTx,
      curLastSampleTs,
      (pt.boot_id || "").trim(),
      pt.rx_total_bytes,
      pt.tx_total_bytes,
      curDetectedNic,
      sampleNic,
      curUptimeSec,
      sampleUptimeSec
    );

    if (delta.nicChanged) {
      nicChangeLog = { from: curDetectedNic, to: sampleNic };
    }
    if (delta.rebooted) {
      rebootDetected = true;
      newBootIdForLog = (pt.boot_id || "").trim();
    }

    const rawDt = curLastSampleTs > 0 ? sampleRawTs - curLastSampleTs : 0;
    const dt = rawDt > 0 ? rawDt : Math.max(1, server.report_interval_sec);
    const rxRate =
      pt.rx_rate_bps !== undefined && Number.isFinite(pt.rx_rate_bps)
        ? Math.max(0, Math.floor(pt.rx_rate_bps))
        : delta.firstBaseline || delta.outOfOrder
          ? 0
          : Math.floor(delta.rxDelta / dt);
    const txRate =
      pt.tx_rate_bps !== undefined && Number.isFinite(pt.tx_rate_bps)
        ? Math.max(0, Math.floor(pt.tx_rate_bps))
        : delta.firstBaseline || delta.outOfOrder
          ? 0
          : Math.floor(delta.txDelta / dt);

    cycleRx += delta.rxDelta;
    cycleTx += delta.txDelta;

    if (!delta.outOfOrder) {
      if (pt.boot_id) curBootId = pt.boot_id.trim();
      if (sampleNic) curDetectedNic = sampleNic;
      curRawRx = Math.max(0, Math.floor(pt.rx_total_bytes || 0));
      curRawTx = Math.max(0, Math.floor(pt.tx_total_bytes || 0));
      curLastSampleTs = sampleRawTs;
      if (sampleUptimeSec > 0) curUptimeSec = sampleUptimeSec;

      if (pt.oom_kills !== undefined && Number.isFinite(pt.oom_kills) && pt.oom_kills >= 0) {
        const sampleOom = Math.floor(pt.oom_kills);
        if (delta.rebooted || delta.firstBaseline || curOomKills < 0 || sampleOom < curOomKills) {
          curOomKills = sampleOom;
        } else if (sampleOom > curOomKills) {
          oomDeltaCount += sampleOom - curOomKills;
          curOomKills = sampleOom;
        }
      }
    }

    const cpuPct = clampPct(pt.cpu_pct);
    const memTotal = Math.max(1, Math.floor(pt.mem_total_bytes || 1));
    const memUsed = Math.max(0, Math.min(memTotal, Math.floor(pt.mem_used_bytes || 0)));
    const memPct = clampPct((memUsed / memTotal) * 100);

    const swapTotal = Math.max(0, Math.floor(pt.swap_total_bytes || 0));
    const swapUsed = Math.max(0, Math.min(swapTotal, Math.floor(pt.swap_used_bytes || 0)));
    const swapPct = swapTotal > 0 ? clampPct((swapUsed / swapTotal) * 100) : 0;

    const diskTotal = Math.max(1, Math.floor(pt.disk_total_bytes || 1));
    const diskUsed = Math.max(0, Math.min(diskTotal, Math.floor(pt.disk_used_bytes || 0)));
    let diskPct = clampPct((diskUsed / diskTotal) * 100);
    const ptMounts = sanitizeDiskMounts(pt.disk_mounts);
    for (const m of ptMounts) {
      const mPct = clampPct((m.used_bytes / m.total_bytes) * 100);
      if (mPct > diskPct) diskPct = mPct;
    }

    const load1Val = Math.max(0, Math.round((pt.load_1 || 0) * 100) / 100);
    const existingRaw = rawRowByTs.get(alignedTs);
    if (existingRaw) {
      // Merge colliding aligned timestamps (adjacent or non-adjacent after NTP rollback) so byte deltas are never overwritten
      existingRaw.cpuPct = cpuPct;
      existingRaw.load1 = load1Val;
      existingRaw.memPct = memPct;
      existingRaw.swapPct = swapPct;
      existingRaw.diskPct = diskPct;
      existingRaw.rxRate = Math.max(existingRaw.rxRate, rxRate);
      existingRaw.txRate = Math.max(existingRaw.txRate, txRate);
      existingRaw.rxDelta += delta.rxDelta;
      existingRaw.txDelta += delta.txDelta;
    } else {
      const row: RawRowValues = {
        ts: alignedTs,
        cpuPct,
        load1: load1Val,
        memPct,
        swapPct,
        diskPct,
        rxRate,
        txRate,
        rxDelta: delta.rxDelta,
        txDelta: delta.txDelta,
      };
      rawRows.push(row);
      rawRowByTs.set(alignedTs, row);
    }

    sparkline.push({
      t: alignedTs,
      c: cpuPct,
      m: memPct,
      n: Math.round((rxRate + txRate) / 1024),
    });
  }

  if (sparkline.length > SPARKLINE_MAX_POINTS) {
    sparkline = sparkline.slice(-SPARKLINE_MAX_POINTS);
  }

  const latest = fresh[fresh.length - 1];
  const latestRaw = rawRows[rawRows.length - 1];
  const wasOffline = server.status === "offline";
  const offlineDurationSec =
    wasOffline && server.offline_since > 0
      ? Math.max(0, nowSec - server.offline_since)
      : server.last_seen_at > 0
        ? Math.max(0, nowSec - server.last_seen_at)
        : 0;

  const statements: D1PreparedStatement[] = [];

  // Multi-row INSERT OR REPLACE INTO metrics_raw (8 rows * 11 params = 88 <= D1 100 bind param limit)
  const CHUNK_SIZE = 8;
  for (let i = 0; i < rawRows.length; i += CHUNK_SIZE) {
    const chunk = rawRows.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
    const binds: unknown[] = [];
    for (const r of chunk) {
      binds.push(
        server.id,
        r.ts,
        r.cpuPct,
        r.load1,
        r.memPct,
        r.swapPct,
        r.diskPct,
        r.rxRate,
        r.txRate,
        r.rxDelta,
        r.txDelta
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO metrics_raw
         (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES ${placeholders}`
      ).bind(...binds)
    );
  }

  // If this report backfills samples into completed past hours (e.g. domestic outage recovery or
  // multi-hour buffered replay), immediately refresh those completed hourly buckets in the SAME
  // transaction so 7d/30d/90d charts reflect backfilled data with zero 59-minute lag (0 cost on normal heartbeats).
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  let minRawTs = Infinity;
  for (const r of rawRows) {
    if (r.ts < minRawTs) minRawTs = r.ts;
  }
  const hasCompletedHourBackfill = minRawTs < currentHourFloor;
  if (hasCompletedHourBackfill) {
    const minHourFloor = Math.max(
      currentHourFloor - 8 * 86400,
      Math.floor(minRawTs / 3600) * 3600
    );
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO metrics_hourly
         (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
         SELECT
           server_id,
           (ts / 3600) * 3600 AS hour_ts,
           COUNT(*) AS samples,
           ROUND(AVG(cpu_pct), 1) AS cpu_avg,
           ROUND(MAX(cpu_pct), 1) AS cpu_max,
           ROUND(AVG(mem_pct), 1) AS mem_avg,
           ROUND(MAX(mem_pct), 1) AS mem_max,
           ROUND(MAX(disk_pct), 1) AS disk_max,
           MAX(rx_rate_bps) AS rx_rate_max,
           MAX(tx_rate_bps) AS tx_rate_max,
           SUM(rx_delta_bytes) AS rx_bytes,
           SUM(tx_delta_bytes) AS tx_bytes
         FROM metrics_raw
         WHERE server_id = ? AND ts >= ? AND ts < ?
         GROUP BY server_id, (ts / 3600) * 3600`
      ).bind(server.id, minHourFloor, currentHourFloor)
    );
  }

  // Evaluate monthly traffic quota thresholds (80% and 95%)
  // Defer advancing `traffic_alert_level` until dispatchAlert confirms delivery (or disabled),
  // preventing transient provider errors from permanently silencing alerts for the entire cycle.
  const quotaBytes = Math.max(1, server.monthly_quota_gb * unitGbBytes);
  const billableBytes = computeBillableBytes(cycleRx, cycleTx, server.billing_mode);
  const quotaPct = (billableBytes / quotaBytes) * 100;
  const parsedCooldownMin = Number((env.ALERT_COOLDOWN_MINUTES || "").trim() || "30");
  const cooldownSec = Math.max(
    60,
    (Number.isFinite(parsedCooldownMin) && parsedCooldownMin > 0 ? parsedCooldownMin : 30) * 60
  );
  const isMuted = Number(server.muted_until || 0) > nowSec;
  // Decoupled channel failure retry backoff (`notify_retry_at`): offline flapping (`last_alert_at`) never blinds Traffic/Resource alerts
  const inRetryCooldown = Number(server.notify_retry_at || 0) > nowSec;
  let triggeredTrafficThreshold: 80 | 95 | null = null;

  if (!isMuted && !inRetryCooldown) {
    if (quotaPct >= 95 && trafficAlertLevel < 95) {
      triggeredTrafficThreshold = 95;
    } else if (quotaPct >= 80 && trafficAlertLevel < 80) {
      triggeredTrafficThreshold = 80;
    }
  }

  // Evaluate sustained resource anomaly candidates (zero extra D1 reads on healthy heartbeats!)
  const latestSwapTotal = Math.max(0, Math.floor(latest.swap_total_bytes || 0));
  const latestCpuStealPct = clampPct(latest.cpu_steal_pct ?? 0);
  const latestMounts = sanitizeDiskMounts(latest.disk_mounts);
  let hottestMount: { path: string; pct: number; used: number; total: number } | null = null;
  for (const m of latestMounts) {
    const mPct = clampPct((m.used_bytes / m.total_bytes) * 100);
    if (!hottestMount || mPct > hottestMount.pct) {
      hottestMount = { path: m.path, pct: mPct, used: m.used_bytes, total: m.total_bytes };
    }
  }
  const latestTcpInuse =
    latest.tcp_inuse !== undefined && Number.isFinite(latest.tcp_inuse) && latest.tcp_inuse >= 0
      ? Math.floor(latest.tcp_inuse)
      : Math.max(0, Math.floor(server.tcp_inuse || 0));
  const latestTcpTw =
    latest.tcp_tw !== undefined && Number.isFinite(latest.tcp_tw) && latest.tcp_tw >= 0
      ? Math.floor(latest.tcp_tw)
      : Math.max(0, Math.floor(server.tcp_tw || 0));
  const latestTcpOrphan =
    latest.tcp_orphan !== undefined && Number.isFinite(latest.tcp_orphan) && latest.tcp_orphan >= 0
      ? Math.floor(latest.tcp_orphan)
      : Math.max(0, Math.floor(server.tcp_orphan || 0));

  let nextCpuHighStreak = Math.max(0, Math.floor(server.cpu_high_streak || 0));
  let nextTcpHighStreak = Math.max(0, Math.floor(server.tcp_high_streak || 0));
  const curResourceMask = Math.max(0, Math.floor(server.resource_alert_mask || 0));

  interface PendingResourceAlert {
    bit: number; // 0 for stateless edge events like OOM kill
    isRecovery: boolean;
    severity: "warn" | "critical" | "ok";
    subject: string;
    summary: string;
    title: string;
    detail: string;
    details: string[];
  }
  const pendingResourceAlerts: PendingResourceAlert[] = [];

  const needsResourceCheck =
    oomDeltaCount > 0 ||
    latestRaw.cpuPct >= 50 ||
    latestRaw.diskPct >= 60 ||
    (latestSwapTotal >= MIN_SWAP_BYTES_FOR_ALERT && latestRaw.swapPct >= 50) ||
    latestTcpInuse >= 200 ||
    latestTcpTw >= 200 ||
    curResourceMask !== 0 ||
    nextCpuHighStreak > 0 ||
    nextTcpHighStreak > 0;

  if (needsResourceCheck) {
    const notifyCfg = await loadRuntimeNotifySettings(env);
    const isEn = notifyCfg.alertLocale === "en";
    // Always record kernel/cgroup OOM kill events; external push honors resourceAlertsEnabled & maintenance mute
    if (oomDeltaCount > 0) {
      pendingResourceAlerts.push({
        bit: 0,
        isRecovery: false,
        severity: "critical",
        subject: isEn
          ? `[OOM Kill] ${server.name} recorded ${oomDeltaCount} kernel OOM kill(s)`
          : `[OOM 杀进程告警] ${server.name} 发生 ${oomDeltaCount} 次内核 OOM Kill`,
        summary: isEn
          ? `Host or container kernel OOM Killer terminated process(es) (+${oomDeltaCount} new, ${curOomKills} total)`
          : `宿主机或容器内核 OOM Killer 刚刚强制终止了进程（新增 ${oomDeltaCount} 次，累计 ${curOomKills} 次）`,
        title: `检测到内核 OOM Kill (+${oomDeltaCount} 次)`,
        detail: `同一次启动周期内 oom_kill 计数器新增 ${oomDeltaCount} 次（当前累计 ${curOomKills} 次，上报时内存 ${latestRaw.memPct}% / Swap ${latestRaw.swapPct}%）。`,
        details: isEn
          ? [
              `New OOM kills: +${oomDeltaCount} (${curOomKills} total this boot)`,
              `Current RAM / Swap: ${latestRaw.memPct}% / ${latestRaw.swapPct}%`,
              `Inspect command: dmesg -T | grep -i -E 'killed process|out of memory'`,
            ]
          : [
              `本次新增 OOM Kill: ${oomDeltaCount} 次 (累计 ${curOomKills} 次)`,
              `当前内存 / Swap: ${latestRaw.memPct}% / ${latestRaw.swapPct}%`,
              `排查命令: dmesg -T | grep -i -E 'killed process|out of memory'`,
            ],
      });
    }

    if (notifyCfg.resourceAlertsEnabled) {
      const cpuThresh = notifyCfg.cpuAlertPct;
      const diskThresh = notifyCfg.diskAlertPct;
      const swapThresh = notifyCfg.swapAlertPct;
      const reqCpuTicks = Math.max(
        2,
        Math.ceil((notifyCfg.cpuAlertMinutes * 60) / Math.max(30, server.report_interval_sec || 60))
      );

      for (const pt of fresh) {
        const c = clampPct(pt.cpu_pct);
        if (c >= cpuThresh) {
          nextCpuHighStreak = Math.min(1000, nextCpuHighStreak + 1);
        } else if (c < Math.max(0, cpuThresh - 10)) {
          nextCpuHighStreak = 0;
        }
      }

      // 1. Sustained high CPU (anti-cryptominer / runaway process)
      const cpuActive = (curResourceMask & RES_ALERT_CPU_BIT) !== 0;
      if (!cpuActive && nextCpuHighStreak >= reqCpuTicks && !isMuted && !inRetryCooldown) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_CPU_BIT,
          isRecovery: false,
          severity: "critical",
          subject: isEn
            ? `[High CPU] ${server.name} sustained CPU >= ${cpuThresh}% (${latestRaw.cpuPct}%)`
            : `[高负载预警] ${server.name} CPU 持续 ≥ ${cpuThresh}% (${latestRaw.cpuPct}%)`,
          summary: isEn
            ? `CPU exceeded ${cpuThresh}% for ${nextCpuHighStreak} consecutive samples (${notifyCfg.cpuAlertMinutes}m threshold)`
            : `CPU 已连续 ${nextCpuHighStreak} 次采样处于高负载状态（阈值 ${cpuThresh}% / ${notifyCfg.cpuAlertMinutes} 分钟），请排查异常进程或挖矿风险`,
          title: `CPU 持续高负载预警 (${latestRaw.cpuPct}%)`,
          detail: `CPU 连续 ${nextCpuHighStreak} 次采样 ≥ ${cpuThresh}%（当前 ${latestRaw.cpuPct}%，Load1 ${latestRaw.load1}${latestCpuStealPct > 0 ? `，Steal ${latestCpuStealPct}%` : ""}）。`,
          details: isEn
            ? [
                `Current CPU: ${latestRaw.cpuPct}%${latestCpuStealPct > 0 ? ` (Steal ${latestCpuStealPct}%)` : ""}`,
                `Load Avg: Load1 ${latestRaw.load1} / Load5 ${Math.round((latest.load_5 || 0) * 100) / 100}`,
                `Sustained samples: ${nextCpuHighStreak} consecutive reports >= ${cpuThresh}%`,
              ]
            : [
                `当前 CPU: ${latestRaw.cpuPct}%${latestCpuStealPct > 0 ? ` (Steal ${latestCpuStealPct}%)` : ""}`,
                `平均负载: Load1 ${latestRaw.load1} / Load5 ${Math.round((latest.load_5 || 0) * 100) / 100}`,
                `持续次数: 连续 ${nextCpuHighStreak} 次上报超过 ${cpuThresh}% 阈值`,
              ],
        });
      } else if (cpuActive && latestRaw.cpuPct <= Math.max(0, cpuThresh - 15)) {
        nextCpuHighStreak = 0;
        pendingResourceAlerts.push({
          bit: RES_ALERT_CPU_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? `[CPU Recovered] ${server.name} CPU dropped back to ${latestRaw.cpuPct}%`
            : `[负载恢复] ${server.name} CPU 占用已回落至 ${latestRaw.cpuPct}%`,
          summary: isEn
            ? `CPU returned below safe threshold (current ${latestRaw.cpuPct}%)`
            : `CPU 已回落至安全水位以下（当前 ${latestRaw.cpuPct}%）`,
          title: `CPU 负载恢复正常 (${latestRaw.cpuPct}%)`,
          detail: `CPU 占用率已回落至 ${latestRaw.cpuPct}%（Load1 ${latestRaw.load1}），高负载状态解除。`,
          details: isEn
            ? [`Current CPU: ${latestRaw.cpuPct}%`, `Load1: ${latestRaw.load1}`]
            : [`当前 CPU: ${latestRaw.cpuPct}%`, `平均负载: Load1 ${latestRaw.load1}`],
        });
      }

      // 2. Disk near-full warning (tracks tightest mount when multi-mount QP_DISK_PATH is configured)
      const diskActive = (curResourceMask & RES_ALERT_DISK_BIT) !== 0;
      const mountLabel = hottestMount ? `挂载点 ${hottestMount.path} ` : "文件系统";
      const mountLabelEn = hottestMount ? `Mount ${hottestMount.path}` : "Filesystem";
      const mountUsedBytes = hottestMount ? hottestMount.used : latest.disk_used_bytes || 0;
      const mountTotalBytes = hottestMount ? hottestMount.total : latest.disk_total_bytes || 0;
      if (!diskActive && latestRaw.diskPct >= diskThresh && !isMuted && !inRetryCooldown) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_DISK_BIT,
          isRecovery: false,
          severity: latestRaw.diskPct >= 95 ? "critical" : "warn",
          subject: isEn
            ? `[Disk Alert] ${server.name} ${mountLabelEn} usage reached ${latestRaw.diskPct}%`
            : `[磁盘预警] ${server.name} ${mountLabel}使用率已达 ${latestRaw.diskPct}%`,
          summary: isEn
            ? `${mountLabelEn} crossed ${diskThresh}% warning threshold`
            : `${mountLabel}占用跨过 ${diskThresh}% 预警线（防日志写满致服务异常）`,
          title: `磁盘空间预警 (${hottestMount ? `${hottestMount.path} ` : ""}${latestRaw.diskPct}%)`,
          detail: `${mountLabel}使用率达到 ${latestRaw.diskPct}%（阈值 ${diskThresh}%），建议及时清理日志或无用镜像。`,
          details: isEn
            ? [
                `${mountLabelEn} usage: ${latestRaw.diskPct}% (threshold ${diskThresh}%)`,
                `Used / Usable pool: ${formatBytesGB(mountUsedBytes, 1024)} / ${formatBytesGB(mountTotalBytes, 1024)} GiB`,
              ]
            : [
                `${mountLabel}使用率: ${latestRaw.diskPct}% (阈值 ${diskThresh}%)`,
                `已用/可用池: ${formatBytesGB(mountUsedBytes, 1024)} / ${formatBytesGB(mountTotalBytes, 1024)} GiB`,
              ],
        });
      } else if (diskActive && latestRaw.diskPct <= Math.max(0, diskThresh - 8)) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_DISK_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? `[Disk Recovered] ${server.name} disk usage dropped to ${latestRaw.diskPct}%`
            : `[磁盘恢复] ${server.name} 磁盘使用率已回落至 ${latestRaw.diskPct}%`,
          summary: isEn
            ? `Disk space recovered below safe threshold (${latestRaw.diskPct}%)`
            : `磁盘空间已释放回安全水位（当前 ${latestRaw.diskPct}%）`,
          title: `磁盘空间恢复正常 (${latestRaw.diskPct}%)`,
          detail: `磁盘最高使用率已降至 ${latestRaw.diskPct}%，磁盘预警状态解除。`,
          details: isEn
            ? [`Current disk usage: ${latestRaw.diskPct}%`]
            : [`当前磁盘使用率: ${latestRaw.diskPct}%`],
        });
      }

      // 3. Memory + Swap pressure warning (requires RAM >= 80% AND Swap >= threshold to avoid idle-swap noise)
      const swapActive = (curResourceMask & RES_ALERT_SWAP_BIT) !== 0;
      if (
        !swapActive &&
        latestSwapTotal >= MIN_SWAP_BYTES_FOR_ALERT &&
        latestRaw.memPct >= 80 &&
        latestRaw.swapPct >= swapThresh &&
        !isMuted &&
        !inRetryCooldown
      ) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_SWAP_BIT,
          isRecovery: false,
          severity: "warn",
          subject: isEn
            ? `[RAM/Swap Pressure] ${server.name} RAM ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`
            : `[内存/Swap 预警] ${server.name} 内存 ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`,
          summary: isEn
            ? `Both physical RAM and Swap are under heavy pressure (OOM risk)`
            : `物理内存与 Swap 同时处于高占用状态（OOM 风险）`,
          title: `内存与 Swap 高压预警 (Swap ${latestRaw.swapPct}%)`,
          detail: `物理内存已用 ${latestRaw.memPct}% 且 Swap 已用 ${latestRaw.swapPct}%（阈值 ${swapThresh}%），存在 OOM Killer 杀进程风险。`,
          details: isEn
            ? [
                `Physical RAM: ${latestRaw.memPct}%`,
                `Swap usage: ${latestRaw.swapPct}% (threshold ${swapThresh}%)`,
                `Load1: ${latestRaw.load1}`,
              ]
            : [
                `物理内存: ${latestRaw.memPct}%`,
                `Swap 占用: ${latestRaw.swapPct}% (阈值 ${swapThresh}%)`,
                `平均负载: Load1 ${latestRaw.load1}`,
              ],
        });
      } else if (
        swapActive &&
        (latestRaw.memPct < 70 || latestRaw.swapPct <= Math.max(0, swapThresh - 15))
      ) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_SWAP_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? `[RAM/Swap Recovered] ${server.name} memory pressure relieved`
            : `[内存/Swap 恢复] ${server.name} 内存与 Swap 压力已缓解`,
          summary: isEn
            ? `RAM ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`
            : `内存 ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`,
          title: `内存与 Swap 压力缓解`,
          detail: `当前物理内存 ${latestRaw.memPct}%、Swap ${latestRaw.swapPct}%，高压预警解除。`,
          details: isEn
            ? [`Physical RAM: ${latestRaw.memPct}%`, `Swap usage: ${latestRaw.swapPct}%`]
            : [`物理内存: ${latestRaw.memPct}%`, `Swap 占用: ${latestRaw.swapPct}%`],
        });
      }

      // 4. Sustained TCP connection storm / TIME_WAIT exhaustion alerts (bits 8 & 16)
      const tcpInuseThresh = Math.max(0, Math.floor(notifyCfg.tcpInuseAlertThreshold || 0));
      const tcpTwThresh = Math.max(0, Math.floor(notifyCfg.tcpTwAlertThreshold || 0));
      const tcpInuseActive = (curResourceMask & RES_ALERT_TCP_INUSE_BIT) !== 0;
      const tcpTwActive = (curResourceMask & RES_ALERT_TCP_TW_BIT) !== 0;

      if (tcpInuseThresh > 0 || tcpTwThresh > 0) {
        for (const pt of fresh) {
          const ptInuse =
            pt.tcp_inuse !== undefined && Number.isFinite(pt.tcp_inuse) && pt.tcp_inuse >= 0
              ? Math.floor(pt.tcp_inuse)
              : latestTcpInuse;
          const ptTw =
            pt.tcp_tw !== undefined && Number.isFinite(pt.tcp_tw) && pt.tcp_tw >= 0
              ? Math.floor(pt.tcp_tw)
              : latestTcpTw;
          const hitInuse = tcpInuseThresh > 0 && ptInuse >= tcpInuseThresh;
          const hitTw = tcpTwThresh > 0 && ptTw >= tcpTwThresh;
          if (hitInuse || hitTw) {
            nextTcpHighStreak = Math.min(1000, nextTcpHighStreak + 1);
          } else {
            const belowInuse = tcpInuseThresh === 0 || ptInuse <= Math.floor(tcpInuseThresh * 0.85);
            const belowTw = tcpTwThresh === 0 || ptTw <= Math.floor(tcpTwThresh * 0.85);
            if (belowInuse && belowTw) {
              nextTcpHighStreak = 0;
            }
          }
        }
      } else {
        nextTcpHighStreak = 0;
      }

      if (
        tcpInuseThresh > 0 &&
        !tcpInuseActive &&
        latestTcpInuse >= tcpInuseThresh &&
        nextTcpHighStreak >= TCP_ALERT_REQUIRED_TICKS &&
        !isMuted &&
        !inRetryCooldown
      ) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_INUSE_BIT,
          isRecovery: false,
          severity: "warn",
          subject: isEn
            ? `[High TCP Active] ${server.name} active connections reached ${latestTcpInuse}`
            : `[TCP 活跃连接过高] ${server.name} 活跃连接达 ${latestTcpInuse}`,
          summary: isEn
            ? `Active TCP connections exceeded ${tcpInuseThresh} for ${nextTcpHighStreak} consecutive samples`
            : `活跃 TCP 连接数已连续 ${nextTcpHighStreak} 次采样超过阈值 ${tcpInuseThresh}（当前 ${latestTcpInuse}），请排查 CC 攻击或连接泄漏`,
          title: `TCP 活跃连接数预警 (${latestTcpInuse})`,
          detail: `活跃 TCP 连接持续达到 ${latestTcpInuse}（阈值 ${tcpInuseThresh}，TIME_WAIT ${latestTcpTw}，Orphan ${latestTcpOrphan}）。`,
          details: isEn
            ? [
                `Active TCP (inuse): ${latestTcpInuse} (threshold ${tcpInuseThresh})`,
                `TIME_WAIT / Orphan: ${latestTcpTw} / ${latestTcpOrphan}`,
                `Sustained samples: ${nextTcpHighStreak} consecutive reports`,
              ]
            : [
                `当前活跃 TCP 连接: ${latestTcpInuse} (阈值 ${tcpInuseThresh})`,
                `TIME_WAIT / Orphan: ${latestTcpTw} / ${latestTcpOrphan}`,
                `持续次数: 连续 ${nextTcpHighStreak} 次采样超阈值`,
              ],
        });
      } else if (
        tcpInuseActive &&
        (tcpInuseThresh === 0 || latestTcpInuse <= Math.floor(tcpInuseThresh * 0.8))
      ) {
        if (!tcpTwActive) nextTcpHighStreak = 0;
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_INUSE_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? `[TCP Active Recovered] ${server.name} dropped to ${latestTcpInuse}`
            : `[TCP 活跃连接恢复] ${server.name} 活跃连接已回落至 ${latestTcpInuse}`,
          summary: isEn
            ? `Active TCP connections returned below safe threshold (${latestTcpInuse})`
            : `活跃 TCP 连接已回落至安全水位（当前 ${latestTcpInuse}）`,
          title: `TCP 活跃连接恢复正常 (${latestTcpInuse})`,
          detail: `当前活跃 TCP 连接 ${latestTcpInuse}（TIME_WAIT ${latestTcpTw}），高连接预警解除。`,
          details: isEn
            ? [`Active TCP: ${latestTcpInuse}`, `TIME_WAIT: ${latestTcpTw}`]
            : [`当前活跃 TCP: ${latestTcpInuse}`, `TIME_WAIT: ${latestTcpTw}`],
        });
      }

      if (
        tcpTwThresh > 0 &&
        !tcpTwActive &&
        latestTcpTw >= tcpTwThresh &&
        nextTcpHighStreak >= TCP_ALERT_REQUIRED_TICKS &&
        !isMuted &&
        !inRetryCooldown
      ) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_TW_BIT,
          isRecovery: false,
          severity: "warn",
          subject: isEn
            ? `[High TCP TIME_WAIT] ${server.name} TIME_WAIT reached ${latestTcpTw}`
            : `[TCP TIME_WAIT 堆积] ${server.name} TIME_WAIT 达 ${latestTcpTw}`,
          summary: isEn
            ? `TCP TIME_WAIT sockets exceeded ${tcpTwThresh} for ${nextTcpHighStreak} consecutive samples`
            : `TCP TIME_WAIT 连接数连续 ${nextTcpHighStreak} 次采样超过阈值 ${tcpTwThresh}（当前 ${latestTcpTw}），请排查短连接风暴或端口耗尽风险`,
          title: `TCP TIME_WAIT 堆积预警 (${latestTcpTw})`,
          detail: `TIME_WAIT 持续达到 ${latestTcpTw}（阈值 ${tcpTwThresh}，活跃连接 ${latestTcpInuse}，Orphan ${latestTcpOrphan}）。`,
          details: isEn
            ? [
                `Current TIME_WAIT: ${latestTcpTw} (threshold ${tcpTwThresh})`,
                `Active TCP / Orphan: ${latestTcpInuse} / ${latestTcpOrphan}`,
                `Sustained samples: ${nextTcpHighStreak} consecutive reports`,
              ]
            : [
                `当前 TIME_WAIT: ${latestTcpTw} (阈值 ${tcpTwThresh})`,
                `活跃连接 / Orphan: ${latestTcpInuse} / ${latestTcpOrphan}`,
                `持续次数: 连续 ${nextTcpHighStreak} 次采样超阈值`,
              ],
        });
      } else if (
        tcpTwActive &&
        (tcpTwThresh === 0 || latestTcpTw <= Math.floor(tcpTwThresh * 0.8))
      ) {
        if (!tcpInuseActive) nextTcpHighStreak = 0;
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_TW_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? `[TCP TIME_WAIT Recovered] ${server.name} dropped to ${latestTcpTw}`
            : `[TCP TIME_WAIT 恢复] ${server.name} TIME_WAIT 已回落至 ${latestTcpTw}`,
          summary: isEn
            ? `TCP TIME_WAIT sockets returned below safe threshold (${latestTcpTw})`
            : `TCP TIME_WAIT 连接已回落至安全水位（当前 ${latestTcpTw}）`,
          title: `TCP TIME_WAIT 恢复正常 (${latestTcpTw})`,
          detail: `当前 TIME_WAIT ${latestTcpTw}（活跃连接 ${latestTcpInuse}），堆积预警解除。`,
          details: isEn
            ? [`TIME_WAIT: ${latestTcpTw}`, `Active TCP: ${latestTcpInuse}`]
            : [`当前 TIME_WAIT: ${latestTcpTw}`, `活跃连接: ${latestTcpInuse}`],
        });
      }
    } else {
      nextCpuHighStreak = 0;
      nextTcpHighStreak = 0;
    }
  }

  const reportedCpuModel = (body.cpu_model || "").trim().slice(0, 120);
  const reportedVirtType = (body.virt_type || "").trim().slice(0, 32);
  const reportedAgentVersion = extractAgentVersion(body.agent_version, req.headers.get("User-Agent"));

  // Update hot snapshot row in `servers`
  statements.push(
    env.DB.prepare(
      `UPDATE servers SET
        status = 'online',
        os_info = CASE WHEN ? != '' THEN ? ELSE os_info END,
        kernel_info = CASE WHEN ? != '' THEN ? ELSE kernel_info END,
        arch = CASE WHEN ? != '' THEN ? ELSE arch END,
        cpu_cores = CASE WHEN ? > 0 THEN ? ELSE cpu_cores END,
        cpu_model = CASE WHEN ? != '' THEN ? ELSE cpu_model END,
        virt_type = CASE WHEN ? != '' THEN ? ELSE virt_type END,
        agent_version = CASE WHEN ? != '' THEN ? ELSE agent_version END,
        boot_id = ?,
        uptime_sec = ?,
        cpu_pct = ?,
        cpu_steal_pct = ?,
        cpu_high_streak = ?,
        tcp_high_streak = ?,
        load_1 = ?,
        load_5 = ?,
        load_15 = ?,
        mem_used_bytes = ?,
        mem_total_bytes = ?,
        swap_used_bytes = ?,
        swap_total_bytes = ?,
        disk_used_bytes = ?,
        disk_total_bytes = ?,
        disk_mounts_json = ?,
        oom_kills = ?,
        tcp_inuse = ?,
        tcp_tw = ?,
        tcp_orphan = ?,
        rx_rate_bps = ?,
        tx_rate_bps = ?,
        last_raw_rx_bytes = ?,
        last_raw_tx_bytes = ?,
        detected_nic = CASE WHEN ? != '' THEN ? ELSE detected_nic END,
        sparkline_json = ?,
        current_cycle_key = ?,
        cycle_rx_bytes = ?,
        cycle_tx_bytes = ?,
        traffic_alert_level = ?,
        last_seen_at = ?,
        last_sample_ts = ?,
        offline_since = 0,
        offline_notified = 0,
        updated_at = ?
      WHERE id = ?`
    ).bind(
      (body.os_info || "").trim(),
      (body.os_info || "").trim(),
      (body.kernel_info || "").trim(),
      (body.kernel_info || "").trim(),
      (body.arch || "").trim(),
      (body.arch || "").trim(),
      Math.floor(body.cpu_cores || 0),
      Math.floor(body.cpu_cores || 0),
      reportedCpuModel,
      reportedCpuModel,
      reportedVirtType,
      reportedVirtType,
      reportedAgentVersion,
      reportedAgentVersion,
      curBootId,
      curUptimeSec,
      latestRaw.cpuPct,
      latestCpuStealPct,
      nextCpuHighStreak,
      nextTcpHighStreak,
      latestRaw.load1,
      Math.max(0, Math.round((latest.load_5 || 0) * 100) / 100),
      Math.max(0, Math.round((latest.load_15 || 0) * 100) / 100),
      Math.max(0, Math.floor(latest.mem_used_bytes || 0)),
      Math.max(0, Math.floor(latest.mem_total_bytes || 0)),
      Math.max(0, Math.floor(latest.swap_used_bytes || 0)),
      Math.max(0, Math.floor(latest.swap_total_bytes || 0)),
      Math.max(0, Math.floor(latest.disk_used_bytes || 0)),
      Math.max(0, Math.floor(latest.disk_total_bytes || 0)),
      JSON.stringify(latestMounts),
      curOomKills,
      latestTcpInuse,
      latestTcpTw,
      latestTcpOrphan,
      latestRaw.rxRate,
      latestRaw.txRate,
      curRawRx,
      curRawTx,
      curDetectedNic,
      curDetectedNic,
      JSON.stringify(sparkline),
      cycleKey,
      cycleRx,
      cycleTx,
      trafficAlertLevel,
      nowSec,
      curLastSampleTs,
      nowSec,
      server.id
    )
  );

  // Silent NIC switch re-baseline event
  if (nicChangeLog) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
         VALUES (?, ?, ?, 'system', 'info', ?, ?, 0, '')`
      ).bind(
        nowSec,
        server.id,
        server.name,
        "采集网卡变更已重设基线",
        `检测到采集网卡由 [${nicChangeLog.from}] 变更为 [${nicChangeLog.to}]，已自动重设流量计数基线，避免历史累计字节误算入当月。`
      )
    );
  }

  // Silent reboot log event
  if (rebootDetected) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
         VALUES (?, ?, ?, 'reboot', 'info', ?, ?, 0, '')`
      ).bind(
        nowSec,
        server.id,
        server.name,
        "系统重启流量自动续算",
        `检测到内核 boot_id 变更 (${newBootIdForLog.slice(0, 12) || "计数器归零"})，已从新零点无损续算当月流量。`
      )
    );
  }

  // Silent domestic jitter backfill log (when server stayed online under threshold, but buffered >= 3 samples)
  if (!wasOffline && fresh.length >= 3) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
         VALUES (?, ?, ?, 'jitter_healed', 'info', ?, ?, 0, '')`
      ).bind(
        nowSec,
        server.id,
        server.name,
        "网络抖动缓存补传自愈",
        `链路恢复后一次性补传 ${fresh.length} 条内存缓存采样（未超过 ${Math.round(server.offline_threshold_sec / 60)} 分钟离线告警阈值），历史曲线与月流量零丢失。`
      )
    );
  }

  await env.DB.batch(statements);
  if (hasCompletedHourBackfill || server.last_seen_at === 0 || wasOffline) {
    invalidateServerHistoryCache(server.id);
  }

  // Edge-triggered external notifications (Recovery & Monthly Quota Thresholds)
  if (wasOffline) {
    const durText = formatDurationSec(offlineDurationSec);
    // Only dispatch recovery alert if an offline alert was actually delivered AND node is not muted
    const shouldNotifyRecovery = Number(server.offline_notified || 0) === 1 && !isMuted;
    let notifiedFlag = 0;
    let notifyChannel = "";
    let detailMsg = `状态跃迁 offline → online，批量补传缓存采样 ${fresh.length} 条，流量已连续累加。`;

    if (shouldNotifyRecovery) {
      const cfgLoc = (await loadRuntimeNotifySettings(env)).alertLocale === "en" ? "en" : "zh";
      const locDur = formatDurationSec(offlineDurationSec, cfgLoc);
      const alertRes = await dispatchAlert(env, {
        serverId: server.id,
        serverName: server.name,
        severity: "ok",
        subject:
          cfgLoc === "en"
            ? `[Recovered] ${server.name} is back online (after ${locDur})`
            : `[恢复] ${server.name} 已恢复在线 (历时 ${durText})`,
        summary:
          cfgLoc === "en"
            ? `Heartbeat recovered; backfilled ${fresh.length} buffered sample(s)`
            : `节点已恢复正常心跳，期间缓存补传 ${fresh.length} 条采样`,
        details:
          cfgLoc === "en"
            ? [
                `Offline duration: ${locDur}`,
                `Backfilled samples: ${fresh.length}`,
                `Current load: CPU ${latestRaw.cpuPct}% / RAM ${latestRaw.memPct}%`,
              ]
            : [
                `离线持续时长: ${durText}`,
                `本次补传采样: ${fresh.length} 条`,
                `当前负载: CPU ${latestRaw.cpuPct}% / 内存 ${latestRaw.memPct}%`,
              ],
        occurredAtSec: nowSec,
      });
      notifyChannel = alertRes.channel;
      if (alertRes.sent) {
        notifiedFlag = 1;
        if (alertRes.error) {
          detailMsg += `（${alertRes.error}）`;
        }
      } else if (alertRes.channel === "disabled") {
        notifiedFlag = 0;
        detailMsg += "（全局告警推送已关闭，恢复事件静默归档）";
      } else {
        notifiedFlag = -1;
        console.error(`[QuietPulse Alert Error][recovery][${server.id}]`, alertRes.error);
        detailMsg += `（投递失败原因: ${alertRes.error || "未知错误"}）`;
      }
    } else if (isMuted) {
      detailMsg += "（处于节点维护静音期，恢复事件静默归档）";
    } else {
      detailMsg += "（离线告警未发出或处于冷却期，恢复事件静默归档）";
    }

    await env.DB.prepare(
      `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
       VALUES (?, ?, ?, 'recovery', 'ok', ?, ?, ?, ?)`
    )
      .bind(
        nowSec,
        server.id,
        server.name,
        `节点恢复在线 (历时 ${durText})`,
        detailMsg,
        notifiedFlag,
        notifyChannel
      )
      .run();
  }

  if (triggeredTrafficThreshold !== null) {
    const usedGB = formatBytesGB(billableBytes, unitBase);
    const pctStr = quotaPct.toFixed(1);
    const leftDays = daysUntilNextReset(nowSec, server.billing_reset_day, tzOffsetMin, cycleOpts);
    const isRolling = normalizeBillingCycleType(server.billing_cycle_type) === "rolling_days";
    const rollingDays = normalizeBillingCycleDays(server.billing_cycle_days);
    const resetDescEn = isRolling
      ? `rolling ${rollingDays}d`
      : `day ${server.billing_reset_day}`;
    const resetDescZh = isRolling
      ? `每 ${rollingDays} 天滚动`
      : `${server.billing_reset_day}日`;
    const sev = triggeredTrafficThreshold >= 95 ? "critical" : "warn";
    const cfgLoc = (await loadRuntimeNotifySettings(env)).alertLocale === "en" ? "en" : "zh";

    const alertRes = await dispatchAlert(env, {
      serverId: server.id,
      serverName: server.name,
      severity: sev,
      subject:
        cfgLoc === "en"
          ? `[Traffic ${triggeredTrafficThreshold}%] ${server.name} used ${usedGB}/${server.monthly_quota_gb} ${unitGbLabel}`
          : `[流量预警 ${triggeredTrafficThreshold}%] ${server.name} 本月已用 ${usedGB}/${server.monthly_quota_gb} ${unitGbLabel}`,
      summary:
        cfgLoc === "en"
          ? `Monthly billable traffic reached ${pctStr}% (crossed ${triggeredTrafficThreshold}% threshold)`
          : `当月计费流量已达 ${pctStr}%（跨过 ${triggeredTrafficThreshold}% 预警线）`,
      details:
        cfgLoc === "en"
          ? [
              `Billable used: ${usedGB} ${unitGbLabel} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)`,
              `Inbound RX: ${formatBytesGB(cycleRx, unitBase)} ${unitGbLabel} | Outbound TX: ${formatBytesGB(cycleTx, unitBase)} ${unitGbLabel}`,
              `Billing mode: ${server.billing_mode} | Next reset (${resetDescEn}): in ${leftDays}d`,
            ]
          : [
              `已用计费流量: ${usedGB} ${unitGbLabel} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)`,
              `下行 RX: ${formatBytesGB(cycleRx, unitBase)} ${unitGbLabel} | 上行 TX: ${formatBytesGB(cycleTx, unitBase)} ${unitGbLabel}`,
              `计费口径: ${server.billing_mode} | 距离下次重置 (${resetDescZh}): ${leftDays} 天`,
            ],
      occurredAtSec: nowSec,
    });

    const isDisabled = alertRes.channel === "disabled";
    const notifiedFlag = alertRes.sent ? 1 : isDisabled ? 0 : -1;
    let detailMsg = isRolling
      ? `本账单周期已消耗 ${usedGB} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)，按每 ${rollingDays} 天滚动重置还有 ${leftDays} 天。`
      : `本账单周期已消耗 ${usedGB} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)，距每月 ${server.billing_reset_day} 日重置还有 ${leftDays} 天。`;
    if (isDisabled) {
      detailMsg += "（全局告警推送已关闭，静默归档）";
    } else if (alertRes.sent) {
      if (alertRes.error) {
        detailMsg += `（${alertRes.error}）`;
      }
    } else {
      console.error(`[QuietPulse Alert Error][traffic][${server.id}]`, alertRes.error);
      detailMsg += `（投递失败原因: ${alertRes.error || "未知错误"}；将在冷却后自动重试）`;
    }

    const postTrafficStmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
         VALUES (?, ?, ?, 'traffic', ?, ?, ?, ?, ?)`
      ).bind(
        nowSec,
        server.id,
        server.name,
        sev,
        `月流量跨过 ${triggeredTrafficThreshold}% 预警线`,
        detailMsg,
        notifiedFlag,
        alertRes.channel
      ),
    ];

    if (alertRes.sent || isDisabled) {
      postTrafficStmts.push(
        env.DB.prepare(
          `UPDATE servers SET traffic_alert_level = ?, notify_retry_at = 0, updated_at = ? WHERE id = ? AND current_cycle_key = ?`
        ).bind(triggeredTrafficThreshold, nowSec, server.id, cycleKey)
      );
    } else {
      // Hold off channel retry via `notify_retry_at` without touching `last_alert_at` (offline flapping cooldown)
      postTrafficStmts.push(
        env.DB.prepare(
          `UPDATE servers SET notify_retry_at = ?, updated_at = ? WHERE id = ?`
        ).bind(nowSec + cooldownSec, nowSec, server.id)
      );
    }

    await env.DB.batch(postTrafficStmts);
  }

  // Dispatch edge-triggered sustained resource anomaly & OOM alerts / recoveries
  if (pendingResourceAlerts.length > 0) {
    const resStmts: D1PreparedStatement[] = [];
    let updatedMask = curResourceMask;
    let anyDeliveryFailed = false;
    const notifyCfgForOom = await loadRuntimeNotifySettings(env);

    for (const item of pendingResourceAlerts) {
      const shouldPush = !isMuted && (item.bit !== 0 || notifyCfgForOom.resourceAlertsEnabled);
      let notifiedFlag = 0;
      let notifyChannel = "";
      let detailMsg = item.detail;

      if (!shouldPush) {
        if (isMuted) {
          detailMsg += "（处于节点维护静音期，事件已静默归档）";
          if (item.isRecovery && item.bit !== 0) {
            updatedMask = updatedMask & ~item.bit;
          }
        } else {
          detailMsg += "（资源异常推送未启用，事件已静默记录）";
        }
      } else {
        const alertRes = await dispatchAlert(env, {
          serverId: server.id,
          serverName: server.name,
          severity: item.severity,
          subject: item.subject,
          summary: item.summary,
          details: item.details,
          occurredAtSec: nowSec,
        });

        notifyChannel = alertRes.channel;
        const isDisabled = alertRes.channel === "disabled";
        notifiedFlag = alertRes.sent ? 1 : isDisabled ? 0 : -1;
        if (isDisabled) {
          detailMsg += "（全局告警推送已关闭，静默归档）";
        } else if (alertRes.sent) {
          if (alertRes.error) {
            detailMsg += `（${alertRes.error}）`;
          }
        } else {
          if (item.bit !== 0) {
            anyDeliveryFailed = true;
          }
          console.error(`[QuietPulse Alert Error][resource][${server.id}]`, alertRes.error);
          detailMsg += `（投递失败原因: ${alertRes.error || "未知错误"}${item.bit !== 0 ? "；将在冷却后自动重试" : ""}）`;
        }

        if (item.bit !== 0 && (alertRes.sent || isDisabled)) {
          updatedMask = item.isRecovery ? updatedMask & ~item.bit : updatedMask | item.bit;
        }
      }

      resStmts.push(
        env.DB.prepare(
          `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
           VALUES (?, ?, ?, 'resource', ?, ?, ?, ?, ?)`
        ).bind(
          nowSec,
          server.id,
          server.name,
          item.severity,
          item.title,
          detailMsg,
          notifiedFlag,
          notifyChannel
        )
      );
    }

    if (updatedMask !== curResourceMask) {
      resStmts.push(
        env.DB.prepare(
          `UPDATE servers SET resource_alert_mask = ?, updated_at = ? WHERE id = ?`
        ).bind(updatedMask, nowSec, server.id)
      );
    }
    if (anyDeliveryFailed) {
      resStmts.push(
        env.DB.prepare(
          `UPDATE servers SET notify_retry_at = ?, updated_at = ? WHERE id = ?`
        ).bind(nowSec + cooldownSec, nowSec, server.id)
      );
    } else if (!isMuted && Number(server.notify_retry_at || 0) > 0) {
      resStmts.push(
        env.DB.prepare(
          `UPDATE servers SET notify_retry_at = 0, updated_at = ? WHERE id = ?`
        ).bind(nowSec, server.id)
      );
    }
    await env.DB.batch(resStmts);
  }

  return Response.json({
    ok: true,
    accepted: fresh.length,
    server_id: server.id,
    cycle_key: cycleKey,
  });
}
