import { extractBearerToken, readBoundedJson, sha256Hex } from "./auth";
import { parseStoredAlertOverrides, resolveEffectiveThreshold } from "./governance";
import { invalidateServerHistoryCache } from "./history-cache";
import {
  buildArchiveBillingCycleStmt,
  bytesPerTrafficGB,
  computeBillableBytes,
  computeBillingCycleKey,
  computeCycleStartEpochSec,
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
const RES_ALERT_INODE_BIT = 32;
const RES_ALERT_ROFS_BIT = 64;
const TCP_ALERT_REQUIRED_TICKS = 3;
const MIN_SWAP_BYTES_FOR_ALERT = 128 * 1024 * 1024;
const CLOCK_SKEW_ALIGN_THRESHOLD_SEC = 300; // Only shift timestamps when host clock deviates >5m from UTC
const MAX_RESOURCE_ALERT_STATE_BYTES = 512;
const VALID_RESOURCE_ALERT_BITS = new Set<string>(["1", "2", "4", "8", "16", "32", "64"]);

interface ResourceAlertStateEntry {
  since: number;
  peak: number;
  mount?: string;
}

type ResourceAlertStateMap = Record<string, ResourceAlertStateEntry>;

function parseResourceAlertState(raw?: string | null): ResourceAlertStateMap {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ResourceAlertStateMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!VALID_RESOURCE_ALERT_BITS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) {
        continue;
      }
      const rec = v as Record<string, unknown>;
      const since = Math.floor(Number(rec.since) || 0);
      const peak = Number(rec.peak);
      if (since <= 0 || !Number.isFinite(peak) || peak < 0) continue;
      const entry: ResourceAlertStateEntry = {
        since,
        peak: Math.round(peak * 10) / 10,
      };
      if (typeof rec.mount === "string" && rec.mount.trim()) {
        entry.mount = rec.mount.trim().slice(0, 64);
      }
      out[k] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

function serializeResourceAlertState(state: ResourceAlertStateMap, mask: number): string {
  const pruned: ResourceAlertStateMap = {};
  for (const [k, v] of Object.entries(state)) {
    const bit = Number(k);
    if (!VALID_RESOURCE_ALERT_BITS.has(k) || (mask & bit) === 0) continue;
    pruned[k] = {
      since: Math.floor(v.since),
      peak: Math.round(v.peak * 10) / 10,
      ...(v.mount ? { mount: v.mount.slice(0, 64) } : {}),
    };
  }
  const keys = Object.keys(pruned);
  if (keys.length === 0) return "{}";

  const encoder = new TextEncoder();
  let json = JSON.stringify(pruned);
  if (encoder.encode(json).byteLength <= MAX_RESOURCE_ALERT_STATE_BYTES) return json;

  // Trim mount labels progressively to enforce <= 512 byte bound
  for (const k of keys) {
    if (pruned[k].mount) {
      pruned[k].mount = pruned[k].mount!.slice(0, 24);
    }
  }
  json = JSON.stringify(pruned);
  if (encoder.encode(json).byteLength <= MAX_RESOURCE_ALERT_STATE_BYTES) return json;

  for (const k of keys) {
    delete pruned[k].mount;
  }
  json = JSON.stringify(pruned);
  return encoder.encode(json).byteLength <= MAX_RESOURCE_ALERT_STATE_BYTES ? json : "{}";
}

function sanitizeDiskMounts(raw?: DiskMountItem[]): DiskMountItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: DiskMountItem[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const p = typeof item.path === "string" ? item.path.trim().slice(0, 64) : "";
    const total = Math.floor(Number(item.total_bytes) || 0);
    const used = Math.max(0, Math.min(total, Math.floor(Number(item.used_bytes) || 0)));
    if (!p || total <= 0) continue;
    const entry: DiskMountItem = { path: p, used_bytes: used, total_bytes: total };
    if (typeof item.inode_pct === "number" && Number.isFinite(item.inode_pct) && item.inode_pct > 0) {
      entry.inode_pct = clampPct(item.inode_pct);
    }
    if (item.read_only === true) {
      entry.read_only = true;
    }
    out.push(entry);
  }
  return out;
}

function sanitizeRoMounts(raw?: string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const p = item.replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 64);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 8) break;
  }
  return out;
}

function sanitizeTempC(raw?: number | null): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < -20 || raw > 125) return null;
  return Math.round(raw * 10) / 10;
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

function validAckSample(sample: AgentSamplePoint): boolean {
  if (!sample || !Number.isSafeInteger(sample.ts) || sample.ts <= 0) return false;
  if (typeof sample.boot_id !== "string" || !Number.isSafeInteger(sample.uptime_sec) || sample.uptime_sec < 0) return false;
  if (sample.nic !== undefined && typeof sample.nic !== "string") return false;
  if (sample.nic_counters_valid === false) return true;
  return (sample.nic_counters_valid === undefined || sample.nic_counters_valid === true) &&
    Number.isSafeInteger(sample.rx_total_bytes) && sample.rx_total_bytes >= 0 &&
    Number.isSafeInteger(sample.tx_total_bytes) && sample.tx_total_bytes >= 0;
}

function orderAcknowledgedSamples(samples: AgentSamplePoint[]): AgentSamplePoint[] {
  // A reboot can move the wall clock backwards. Preserve the order of boots,
  // sorting only contiguous runs with a comparable monotonic clock.
  const ordered: AgentSamplePoint[] = [];
  let start = 0;
  while (start < samples.length) {
    const first = samples[start];
    const boot = first.boot_id.trim();
    let end = start + 1;
    if (boot && first.uptime_sec > 0) {
      while (end < samples.length && samples[end].boot_id.trim() === boot && samples[end].uptime_sec > 0) end++;
    }
    ordered.push(...samples.slice(start, end).sort((a, b) => a.uptime_sec - b.uptime_sec));
    start = end;
  }
  return ordered;
}

function sortLegacySamples(incoming: AgentSamplePoint[]): AgentSamplePoint[] {
  // Sort chronologically: within the same boot_id prefer monotonic uptime_sec so an NTP wall-clock
  // rollback inside an offline ring buffer never reverses cumulative byte counters.
  return incoming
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
}

// Legacy batches lack a send time, so retain the clock-calibration window.
// Without a boot/uptime pair only strictly newer seconds can advance billing.
function legacyCandidates(
  sorted: AgentSamplePoint[], dedupCursor: number, serverBootId: string, serverUptime: number, nowSec: number
): AgentSamplePoint[] {
  return sorted.filter((sample) => {
    if (sample.ts > dedupCursor) return true;
    const boot = (sample.boot_id || "").trim();
    if (!boot || !Number.isFinite(sample.uptime_sec) || sample.uptime_sec <= 0) return false;
    if (serverBootId && boot !== serverBootId) return true;
    if (sample.uptime_sec <= serverUptime) return false;
    if (sample.ts === dedupCursor) return true;
    const nearWorkerTime = Math.abs(nowSec - sample.ts) <= CLOCK_SKEW_ALIGN_THRESHOLD_SEC;
    const storedFutureCursor = dedupCursor > nowSec + 120;
    return nearWorkerTime && (storedFutureCursor || dedupCursor - sample.ts <= 600);
  });
}

function readReportCursors(server: ServerRow) {
  const bootCursors = new Map<string, number[]>();
  const fallbackSeconds = new Set<number>();
  try {
    const parsed = JSON.parse(server.report_boot_cursors_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      // Older snapshots used a flat boot -> uptime object. Entries preserve
      // insertion order even for boot IDs made entirely of digits.
      const entries = Array.isArray(parsed.boots) ? parsed.boots : Object.entries(parsed);
      for (const entry of entries) {
        if (!Array.isArray(entry)) continue;
        const [boot, values] = entry;
        if (typeof boot !== "string" || !boot) continue;
        const uptimes = Array.isArray(values) ? values : [values];
        const valid = uptimes.filter((n) => Number.isSafeInteger(n) && n > 0);
        if (valid.length) bootCursors.set(boot, valid);
      }
      if (Array.isArray(parsed.seconds)) {
        for (const ts of parsed.seconds) {
          if (Number.isSafeInteger(ts) && ts > 0) fallbackSeconds.add(ts);
        }
      }
    }
  } catch {
    // The live heartbeat still provides a cursor for upgraded or damaged rows.
  }
  const boot = server.boot_id.trim();
  if (boot && server.uptime_sec > 0 && !bootCursors.has(boot)) {
    bootCursors.set(boot, [server.uptime_sec]);
  }
  return { bootCursors, fallbackSeconds };
}

function serializeReportCursors(bootCursors: Map<string, number[]>, fallbackSeconds: Set<number>): string {
  // Retain a full queue of exact sample IDs, plus the last uptime of each
  // recent closed boot. Never multiply the queue size by the number of boots.
  const boots = [...bootCursors].slice(-MAX_BATCH_SAMPLES);
  let remaining = MAX_BATCH_SAMPLES;
  for (let i = boots.length - 1; i >= 0; i--) {
    const uptimes = boots[i][1];
    boots[i][1] = uptimes.slice(-Math.max(1, remaining));
    remaining -= boots[i][1].length;
  }
  return JSON.stringify({ boots, seconds: [...fallbackSeconds].slice(-MAX_BATCH_SAMPLES) });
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

  const incoming = Array.isArray(body.samples) ? body.samples : body.sample ? [body.sample] : [];
  if (incoming.length === 0) {
    return Response.json({ ok: false, error: "No sample points provided" }, { status: 400 });
  }
  const requestAck = body.request_ack === true;
  const sentAt = body.sent_at ?? 0;
  if (requestAck && incoming.length > MAX_BATCH_SAMPLES) {
    return Response.json({ ok: false, error: "Too many samples in batch" }, { status: 413 });
  }
  if (requestAck && (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !incoming.every(validAckSample))) {
    return Response.json({ ok: false, error: "Invalid acknowledged batch" }, { status: 400 });
  }
  const acknowledgement = requestAck ? { acknowledged: incoming.length } : {};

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

  const sorted = requestAck ? orderAcknowledgedSamples(incoming) : sortLegacySamples(incoming);

  if (sorted.length === 0) {
    return Response.json({ ok: false, error: "No valid sample points provided" }, { status: 400 });
  }

  // Deduplicate already-ingested points using agent clock cursor (falls back to last_seen_at for pre-migration rows)
  const dedupCursor =
    server.last_sample_ts && server.last_sample_ts > 0 ? server.last_sample_ts : server.last_seen_at;
  const serverBootId = server.boot_id.trim();
  const serverUptime = Math.max(0, Math.floor(server.uptime_sec || 0));
  const candidates = requestAck ? sorted : legacyCandidates(sorted, dedupCursor, serverBootId, serverUptime, nowSec);
  const { bootCursors, fallbackSeconds } = readReportCursors(server);
  const fresh: AgentSamplePoint[] = [];
  let activeBoot = serverBootId;
  let newestSecond = dedupCursor;
  for (const sample of candidates) {
    const boot = (sample.boot_id || "").trim();
    const uptime = Math.floor(sample.uptime_sec);
    if (boot && Number.isSafeInteger(uptime) && uptime > 0) {
      const uptimes = bootCursors.get(boot);
      if (uptimes && uptime <= uptimes[uptimes.length - 1]) {
        // The high-water mark alone cannot prove that a gap was delivered.
        if (requestAck && !uptimes.includes(uptime)) {
          return Response.json({ ok: false, error: "Cannot confirm an unknown earlier sample" }, { status: 409 });
        }
        continue;
      }
      if (uptimes && boot !== activeBoot) {
        // A previously closed boot with new counters cannot advance the current baseline.
        if (requestAck) return Response.json({ ok: false, error: "Unknown sample from a closed boot" }, { status: 409 });
        continue;
      }
      if (uptimes) uptimes.push(uptime);
      else bootCursors.set(boot, [uptime]);
      activeBoot = boot;
    } else {
      // Without a boot/uptime pair only a recorded second is a known retry.
      // A single high-water mark can't recognize the start of a lost batch.
      if (fallbackSeconds.delete(sample.ts)) {
        fallbackSeconds.add(sample.ts);
        continue;
      }
      if (sample.ts <= newestSecond) {
        if (requestAck) return Response.json({ ok: false, error: "Cannot confirm a backdated sample without identity" }, { status: 409 });
        continue;
      }
      fallbackSeconds.add(sample.ts);
    }
    newestSecond = Math.max(newestSecond, sample.ts);
    fresh.push(sample);
  }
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
        } else if (alertRes.channel === "quiet_hours") {
          notifiedFlag = 0;
          detailMsg += "（处于夜间免打扰时段，恢复事件静默归档）";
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
      ...acknowledgement,
      server_id: server.id,
    });
  }

  // Normalize skewed VPS clocks (>5m off UTC) onto Worker UTC for charts/billing while keeping raw `last_sample_ts` for dedup
  const latestRawTs = requestAck ? sentAt : fresh[fresh.length - 1].ts;
  const clockShiftSec =
    Math.abs(nowSec - latestRawTs) > CLOCK_SKEW_ALIGN_THRESHOLD_SEC ? nowSec - latestRawTs : 0;

  let curBootId = server.boot_id;
  let curRawRx = server.last_raw_rx_bytes;
  let curRawTx = server.last_raw_tx_bytes;
  let curLastSampleTs = dedupCursor;
  let curUptimeSec = serverUptime;
  let curDetectedNic = (server.detected_nic || "").trim();
  let nicSampleTs = server.nic_sample_ts ?? dedupCursor;
  let nicBootId = server.nic_sample_ts === null ? curBootId : server.nic_boot_id;
  let nicUptime = server.nic_sample_ts === null ? curUptimeSec : server.nic_uptime_sec;
  let curOomKills =
    typeof server.oom_kills === "number" && Number.isFinite(server.oom_kills)
      ? Math.floor(server.oom_kills)
      : -1;
  let oomDeltaCount = 0;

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

  const rawReportedInterval = Number(body.report_interval_sec);
  const reportedIntervalSec =
    Number.isFinite(rawReportedInterval) &&
    Math.floor(rawReportedInterval) >= 30 &&
    Math.floor(rawReportedInterval) <= 600
      ? Math.floor(rawReportedInterval)
      : 0;
  const effectiveReportIntervalSec =
    reportedIntervalSec > 0 ? reportedIntervalSec : Math.max(30, server.report_interval_sec || 60);

  const rawRows: RawRowValues[] = [];
  let rebootDetected = false;
  let newBootIdForLog = "";
  let nicChangeLog: { from: string; to: string } | null = null;

  const tzOffsetMin = normalizeTzOffsetMin(server.billing_tz_offset_min);
  const cycleOpts = serverBillingCycleOpts(server);
  // Only the Worker clock advances the live bill. Historical samples still
  // contribute to charts and advance the NIC baseline across split batches.
  const cycleKey = computeBillingCycleKey(nowSec, server.billing_reset_day, tzOffsetMin, cycleOpts);
  const cycleStart = computeCycleStartEpochSec(cycleKey, tzOffsetMin)!;
  const sameCycle = !server.current_cycle_key || server.current_cycle_key === cycleKey;
  let cycleRx = sameCycle ? server.cycle_rx_bytes : 0;
  let cycleTx = sameCycle ? server.cycle_tx_bytes : 0;
  const trafficAlertLevel = sameCycle ? server.traffic_alert_level : 0;
  const unitBase = normalizeTrafficUnitBase(server.traffic_unit_base);
  const unitGbBytes = bytesPerTrafficGB(unitBase);
  const unitGbLabel = unitBase === 1000 ? "GB" : "GiB";

  for (const pt of fresh) {
    const sampleRawTs = pt.ts;
    const sampleUptimeSec = Number.isFinite(pt.uptime_sec)
      ? Math.max(0, Math.floor(pt.uptime_sec))
      : 0;
    let alignedTs = Math.min(maxAllowedTs, Math.max(1, sampleRawTs + clockShiftSec));
    if (alignedTs > nowSec && computeBillingCycleKey(alignedTs, server.billing_reset_day, tzOffsetMin, cycleOpts) !== cycleKey) {
      alignedTs = nowSec;
    }

    const sampleBoot = (pt.boot_id || "").trim();
    const sampleNic = (pt.nic || "").trim();
    const validNic = pt.nic_counters_valid !== false;
    const delta = validNic ? computeMonotonicDelta(
      nicBootId,
      curRawRx,
      curRawTx,
      nicSampleTs,
      sampleBoot,
      pt.rx_total_bytes,
      pt.tx_total_bytes,
      curDetectedNic,
      sampleNic,
      nicUptime,
      sampleUptimeSec
    ) : { rxDelta: 0, txDelta: 0, firstBaseline: false, outOfOrder: false, rebooted: false, nicChanged: false };

    if (delta.nicChanged) {
      nicChangeLog = { from: curDetectedNic, to: sampleNic };
    }
    if (delta.rebooted) {
      rebootDetected = true;
      newBootIdForLog = sampleBoot;
    }

    const uptimeDt = nicBootId && nicBootId === sampleBoot && nicUptime > 0 ? sampleUptimeSec - nicUptime : 0;
    const rawDt = nicSampleTs > 0 ? sampleRawTs - nicSampleTs : 0;
    const dt = uptimeDt > 0 ? uptimeDt : rawDt > 0 ? rawDt : Math.max(1, effectiveReportIntervalSec);
    const rxRate =
      !validNic ? 0 : pt.rx_rate_bps !== undefined && Number.isFinite(pt.rx_rate_bps)
        ? Math.max(0, Math.floor(pt.rx_rate_bps))
        : delta.firstBaseline || delta.outOfOrder
          ? 0
          : Math.floor(delta.rxDelta / dt);
    const txRate =
      !validNic ? 0 : pt.tx_rate_bps !== undefined && Number.isFinite(pt.tx_rate_bps)
        ? Math.max(0, Math.floor(pt.tx_rate_bps))
        : delta.firstBaseline || delta.outOfOrder
          ? 0
          : Math.floor(delta.txDelta / dt);

    if (alignedTs >= cycleStart) {
      cycleRx += delta.rxDelta;
      cycleTx += delta.txDelta;
    }

    if (validNic && !delta.outOfOrder) {
      if (sampleNic) curDetectedNic = sampleNic;
      curRawRx = Math.max(0, Math.floor(pt.rx_total_bytes || 0));
      curRawTx = Math.max(0, Math.floor(pt.tx_total_bytes || 0));
      nicSampleTs = sampleRawTs;
      if (sampleUptimeSec > 0 || (sampleBoot && sampleBoot !== nicBootId)) nicUptime = sampleUptimeSec;
      if (sampleBoot) nicBootId = sampleBoot;
    }
    if (!delta.outOfOrder) {
      const bootChanged = Boolean(sampleBoot && sampleBoot !== curBootId);
      if (sampleBoot) curBootId = sampleBoot;
      curLastSampleTs = sampleRawTs;
      if (sampleUptimeSec > 0 || bootChanged) curUptimeSec = sampleUptimeSec;

      if (pt.oom_kills !== undefined && Number.isFinite(pt.oom_kills) && pt.oom_kills >= 0) {
        const sampleOom = Math.floor(pt.oom_kills);
        if (bootChanged || delta.rebooted || delta.firstBaseline || curOomKills < 0 || sampleOom < curOomKills) {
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
    // Keep capture order for the live snapshot. The raw UPSERT merges collisions
    // identically within a chunk, across chunks and across requests.
    rawRows.push({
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
    });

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

  // Keep one chart row per second, adding deltas from each newly accepted sample.
  const CHUNK_SIZE = 8;
  for (let i = 0; i < rawRows.length; i += CHUNK_SIZE) {
    const chunk = rawRows.slice(i, i + CHUNK_SIZE);
    // A deleted node would skip the UPDATE trigger entirely. Resolve the first
    // non-null server_id inside the batch so deletion aborts all history writes.
    const placeholders = chunk.map((_, j) => {
      const id = i === 0 && j === 0 ? "(SELECT id FROM servers WHERE id = ?)" : "?";
      return `(${id}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    }).join(", ");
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
        `INSERT INTO metrics_raw
         (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES ${placeholders}
         ON CONFLICT(server_id, ts) DO UPDATE SET
           cpu_pct = excluded.cpu_pct, load_1 = excluded.load_1, mem_pct = excluded.mem_pct,
           swap_pct = excluded.swap_pct, disk_pct = excluded.disk_pct,
           rx_rate_bps = MAX(metrics_raw.rx_rate_bps, excluded.rx_rate_bps),
           tx_rate_bps = MAX(metrics_raw.tx_rate_bps, excluded.tx_rate_bps),
           rx_delta_bytes = metrics_raw.rx_delta_bytes + excluded.rx_delta_bytes,
           tx_delta_bytes = metrics_raw.tx_delta_bytes + excluded.tx_delta_bytes`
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
  const latestCpuIowaitPct = clampPct(latest.cpu_iowait_pct ?? 0);
  const latestMounts = sanitizeDiskMounts(latest.disk_mounts);
  let hottestMount: { path: string; pct: number; used: number; total: number } | null = null;
  let hottestInodeMount: { path: string; pct: number } | null = null;
  const mountRoPaths: string[] = [];
  for (const m of latestMounts) {
    const mPct = clampPct((m.used_bytes / m.total_bytes) * 100);
    if (!hottestMount || mPct > hottestMount.pct) {
      hottestMount = { path: m.path, pct: mPct, used: m.used_bytes, total: m.total_bytes };
    }
    if (typeof m.inode_pct === "number" && (!hottestInodeMount || m.inode_pct > hottestInodeMount.pct)) {
      hottestInodeMount = { path: m.path, pct: m.inode_pct };
    }
    if (m.read_only) {
      mountRoPaths.push(m.path);
    }
  }
  const latestDiskInodePct = Math.max(
    clampPct(latest.disk_inode_pct ?? 0),
    hottestInodeMount?.pct ?? 0
  );
  const latestRoMounts = sanitizeRoMounts(
    Array.isArray(latest.disk_ro_mounts) ? latest.disk_ro_mounts : mountRoPaths
  );
  const latestTempC = sanitizeTempC(latest.temp_c);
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
  // Fast steady-state path: when curResourceMask === 0, avoid parsing JSON unless an alert triggers
  const alertState: ResourceAlertStateMap =
    curResourceMask !== 0 ? parseResourceAlertState(server.resource_alert_state_json) : {};

  // Compute batch-wide peak metrics across all fresh samples (only needed when monitoring or firing alerts)
  const computeBatchPeaks = () => {
    let cpuPeak = latestRaw.cpuPct;
    let diskPeak = latestRaw.diskPct;
    let diskMount = hottestMount?.path || "";
    let swapPeak = latestRaw.swapPct;
    let tcpInusePeak = latestTcpInuse;
    let tcpTwPeak = latestTcpTw;
    let inodePeak = latestDiskInodePct;
    let inodeMount = hottestInodeMount?.path || "";
    let roCountPeak = latestRoMounts.length;
    const roMountSet = new Set<string>(latestRoMounts);

    for (const pt of fresh) {
      cpuPeak = Math.max(cpuPeak, clampPct(pt.cpu_pct));
      const ptRootDisk =
        pt.disk_total_bytes > 0 ? clampPct((pt.disk_used_bytes / pt.disk_total_bytes) * 100) : 0;
      if (ptRootDisk > diskPeak) diskPeak = ptRootDisk;
      const ptMounts = sanitizeDiskMounts(pt.disk_mounts);
      for (const m of ptMounts) {
        const mp = m.total_bytes > 0 ? clampPct((m.used_bytes / m.total_bytes) * 100) : 0;
        if (mp > diskPeak) {
          diskPeak = mp;
          diskMount = m.path;
        }
        if (typeof m.inode_pct === "number" && m.inode_pct > inodePeak) {
          inodePeak = clampPct(m.inode_pct);
          inodeMount = m.path;
        }
        if (m.read_only) roMountSet.add(m.path);
      }
      if (typeof pt.disk_inode_pct === "number" && Number.isFinite(pt.disk_inode_pct)) {
        inodePeak = Math.max(inodePeak, clampPct(pt.disk_inode_pct));
      }
      const ptRo = sanitizeRoMounts(pt.disk_ro_mounts);
      if (ptRo.length > roCountPeak) roCountPeak = ptRo.length;
      for (const r of ptRo) roMountSet.add(r);
      const ptSwapTot = Math.max(0, Math.floor(pt.swap_total_bytes || 0));
      if (ptSwapTot > 0) {
        const ptSwapPct = clampPct(((pt.swap_used_bytes || 0) / ptSwapTot) * 100);
        if (ptSwapPct > swapPeak) swapPeak = ptSwapPct;
      }
      if (pt.tcp_inuse !== undefined && Number.isFinite(pt.tcp_inuse) && pt.tcp_inuse >= 0) {
        tcpInusePeak = Math.max(tcpInusePeak, Math.floor(pt.tcp_inuse));
      }
      if (pt.tcp_tw !== undefined && Number.isFinite(pt.tcp_tw) && pt.tcp_tw >= 0) {
        tcpTwPeak = Math.max(tcpTwPeak, Math.floor(pt.tcp_tw));
      }
    }
    const roListStr = Array.from(roMountSet).slice(0, 4).join(", ").slice(0, 64);
    roCountPeak = Math.max(roCountPeak, roMountSet.size);
    return {
      [RES_ALERT_CPU_BIT]: { peak: cpuPeak },
      [RES_ALERT_DISK_BIT]: { peak: diskPeak, mount: diskMount },
      [RES_ALERT_SWAP_BIT]: { peak: swapPeak },
      [RES_ALERT_TCP_INUSE_BIT]: { peak: tcpInusePeak },
      [RES_ALERT_TCP_TW_BIT]: { peak: tcpTwPeak },
      [RES_ALERT_INODE_BIT]: { peak: inodePeak, mount: inodeMount },
      [RES_ALERT_ROFS_BIT]: { peak: roCountPeak, mount: roListStr },
    } as Record<number, { peak: number; mount?: string }>;
  };

  interface PendingResourceAlert {
    bit: number; // 0 for stateless edge events like OOM kill
    isRecovery: boolean;
    severity: "warn" | "critical" | "ok";
    subject: string;
    summary: string;
    title: string;
    detail: string;
    details: string[];
    peak?: number;
    mount?: string;
  }
  const pendingResourceAlerts: PendingResourceAlert[] = [];
  let batchPeaks: Record<number, { peak: number; mount?: string }> | null = null;
  const getBatchPeaks = () => {
    if (!batchPeaks) batchPeaks = computeBatchPeaks();
    return batchPeaks;
  };
  const nodeOverrides = parseStoredAlertOverrides(server.alert_overrides_json);
  const cpuCheckFloor =
    typeof nodeOverrides.cpu_pct === "number" && nodeOverrides.cpu_pct > 0
      ? Math.min(50, nodeOverrides.cpu_pct)
      : 50;
  const diskCheckFloor =
    typeof nodeOverrides.disk_pct === "number" && nodeOverrides.disk_pct > 0
      ? Math.min(60, nodeOverrides.disk_pct)
      : 60;
  const swapCheckFloor =
    typeof nodeOverrides.swap_pct === "number" && nodeOverrides.swap_pct > 0
      ? Math.min(50, nodeOverrides.swap_pct)
      : 50;
  const tcpInuseFloor =
    typeof nodeOverrides.tcp_inuse === "number" && nodeOverrides.tcp_inuse > 0
      ? Math.min(200, nodeOverrides.tcp_inuse)
      : 200;
  const tcpTwFloor =
    typeof nodeOverrides.tcp_tw === "number" && nodeOverrides.tcp_tw > 0
      ? Math.min(200, nodeOverrides.tcp_tw)
      : 200;
  const inodeCheckFloor =
    typeof nodeOverrides.inode_pct === "number" && nodeOverrides.inode_pct > 0
      ? Math.min(50, nodeOverrides.inode_pct)
      : 50;

  const needsResourceCheck =
    oomDeltaCount > 0 ||
    latestRaw.cpuPct >= cpuCheckFloor ||
    latestRaw.diskPct >= diskCheckFloor ||
    latestDiskInodePct >= inodeCheckFloor ||
    latestRoMounts.length > 0 ||
    (latestSwapTotal >= MIN_SWAP_BYTES_FOR_ALERT && latestRaw.swapPct >= swapCheckFloor) ||
    latestTcpInuse >= tcpInuseFloor ||
    latestTcpTw >= tcpTwFloor ||
    curResourceMask !== 0 ||
    nextCpuHighStreak > 0 ||
    nextTcpHighStreak > 0;

  if (needsResourceCheck) {
    const notifyCfg = await loadRuntimeNotifySettings(env);
    const isEn = notifyCfg.alertLocale === "en";
    // Always record kernel/cgroup OOM kill events; external push honors resourceAlertsEnabled, per-node oom_enabled & maintenance mute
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
      const cpuThresh = resolveEffectiveThreshold(nodeOverrides.cpu_pct, notifyCfg.cpuAlertPct);
      const diskThresh = resolveEffectiveThreshold(nodeOverrides.disk_pct, notifyCfg.diskAlertPct);
      const swapThresh = resolveEffectiveThreshold(nodeOverrides.swap_pct, notifyCfg.swapAlertPct);
      const reqCpuTicks = Math.max(
        2,
        Math.ceil((notifyCfg.cpuAlertMinutes * 60) / Math.max(30, effectiveReportIntervalSec))
      );

      if (cpuThresh > 0) {
        for (const pt of fresh) {
          const c = clampPct(pt.cpu_pct);
          if (c >= cpuThresh) {
            nextCpuHighStreak = Math.min(1000, nextCpuHighStreak + 1);
          } else if (c < Math.max(0, cpuThresh - 10)) {
            nextCpuHighStreak = 0;
          }
        }
      } else {
        nextCpuHighStreak = 0;
      }

      // 1. Sustained high CPU (anti-cryptominer / runaway process)
      const peaks = getBatchPeaks();
      const getRecoveryCtx = (bit: number) => {
        const prev = alertState[String(bit)];
        if (!prev || prev.since <= 0) return null;
        const durSec = Math.max(1, nowSec - prev.since);
        const curBitPeak = peaks[bit]?.peak ?? 0;
        const peak = Math.round(Math.max(prev.peak, curBitPeak) * 10) / 10;
        const mount = prev.mount || peaks[bit]?.mount || "";
        return {
          durSec,
          durZh: formatDurationSec(durSec, "zh"),
          durEn: formatDurationSec(durSec, "en"),
          peak,
          mount,
        };
      };

      const cpuActive = (curResourceMask & RES_ALERT_CPU_BIT) !== 0;
      if (cpuThresh > 0 && !cpuActive && nextCpuHighStreak >= reqCpuTicks && !isMuted && !inRetryCooldown) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_CPU_BIT,
          isRecovery: false,
          severity: "critical",
          peak: peaks[RES_ALERT_CPU_BIT].peak,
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
      } else if (cpuActive && (cpuThresh === 0 || latestRaw.cpuPct <= Math.max(0, cpuThresh - 15))) {
        nextCpuHighStreak = 0;
        const ctx = getRecoveryCtx(RES_ALERT_CPU_BIT);
        pendingResourceAlerts.push({
          bit: RES_ALERT_CPU_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[CPU Recovered] ${server.name} CPU dropped to ${latestRaw.cpuPct}% (lasted ${ctx.durEn} · peak ${ctx.peak}%)`
              : `[CPU Recovered] ${server.name} CPU dropped back to ${latestRaw.cpuPct}%`
            : ctx
              ? `[负载恢复] ${server.name} CPU 已回落至 ${latestRaw.cpuPct}%（历时 ${ctx.durZh} · 峰值 ${ctx.peak}%）`
              : `[负载恢复] ${server.name} CPU 占用已回落至 ${latestRaw.cpuPct}%`,
          summary: isEn
            ? ctx
              ? `CPU returned below safe threshold (current ${latestRaw.cpuPct}%, lasted ${ctx.durEn}, peak ${ctx.peak}%)`
              : `CPU returned below safe threshold (current ${latestRaw.cpuPct}%)`
            : ctx
              ? `CPU 已回落至安全水位以下（当前 ${latestRaw.cpuPct}%，异常历时 ${ctx.durZh}，峰值 ${ctx.peak}%）`
              : `CPU 已回落至安全水位以下（当前 ${latestRaw.cpuPct}%）`,
          title: ctx
            ? `CPU 负载恢复正常 (${latestRaw.cpuPct}% · 历时 ${ctx.durZh} · 峰值 ${ctx.peak}%)`
            : `CPU 负载恢复正常 (${latestRaw.cpuPct}%)`,
          detail: ctx
            ? `CPU 占用率已回落至 ${latestRaw.cpuPct}%（Load1 ${latestRaw.load1}），高负载持续 ${ctx.durZh}，期间峰值 ${ctx.peak}%，告警解除。`
            : `CPU 占用率已回落至 ${latestRaw.cpuPct}%（Load1 ${latestRaw.load1}），高负载状态解除。`,
          details: isEn
            ? [
                `Current CPU: ${latestRaw.cpuPct}%`,
                `Load1: ${latestRaw.load1}`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak CPU: ${ctx.peak}%`] : []),
              ]
            : [
                `当前 CPU: ${latestRaw.cpuPct}%`,
                `平均负载: Load1 ${latestRaw.load1}`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间峰值 CPU: ${ctx.peak}%`] : []),
              ],
        });
      }

      // 2. Disk near-full warning (tracks tightest mount when multi-mount QP_DISK_PATH is configured)
      const diskActive = (curResourceMask & RES_ALERT_DISK_BIT) !== 0;
      const mountLabel = hottestMount ? `挂载点 ${hottestMount.path} ` : "文件系统";
      const mountLabelEn = hottestMount ? `Mount ${hottestMount.path}` : "Filesystem";
      const mountUsedBytes = hottestMount ? hottestMount.used : latest.disk_used_bytes || 0;
      const mountTotalBytes = hottestMount ? hottestMount.total : latest.disk_total_bytes || 0;
      if (diskThresh > 0 && !diskActive && latestRaw.diskPct >= diskThresh && !isMuted && !inRetryCooldown) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_DISK_BIT,
          isRecovery: false,
          severity: latestRaw.diskPct >= 95 ? "critical" : "warn",
          peak: peaks[RES_ALERT_DISK_BIT].peak,
          mount: peaks[RES_ALERT_DISK_BIT].mount,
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
      } else if (diskActive && (diskThresh === 0 || latestRaw.diskPct <= Math.max(0, diskThresh - 8))) {
        const ctx = getRecoveryCtx(RES_ALERT_DISK_BIT);
        const mSuffixZh = ctx?.mount ? ` (${ctx.mount})` : "";
        const mSuffixEn = ctx?.mount ? ` (${ctx.mount})` : "";
        pendingResourceAlerts.push({
          bit: RES_ALERT_DISK_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[Disk Recovered] ${server.name} disk usage dropped to ${latestRaw.diskPct}% (lasted ${ctx.durEn} · peak ${ctx.peak}%)`
              : `[Disk Recovered] ${server.name} disk usage dropped to ${latestRaw.diskPct}%`
            : ctx
              ? `[磁盘恢复] ${server.name} 磁盘使用率已回落至 ${latestRaw.diskPct}%（历时 ${ctx.durZh} · 峰值 ${ctx.peak}%）`
              : `[磁盘恢复] ${server.name} 磁盘使用率已回落至 ${latestRaw.diskPct}%`,
          summary: isEn
            ? ctx
              ? `Disk space recovered below safe threshold (${latestRaw.diskPct}%, lasted ${ctx.durEn}, peak ${ctx.peak}%${mSuffixEn})`
              : `Disk space recovered below safe threshold (${latestRaw.diskPct}%)`
            : ctx
              ? `磁盘空间已释放回安全水位（当前 ${latestRaw.diskPct}%，历时 ${ctx.durZh}，峰值 ${ctx.peak}%${mSuffixZh}）`
              : `磁盘空间已释放回安全水位（当前 ${latestRaw.diskPct}%）`,
          title: ctx
            ? `磁盘空间恢复正常 (${latestRaw.diskPct}% · 历时 ${ctx.durZh} · 峰值 ${ctx.peak}%)`
            : `磁盘空间恢复正常 (${latestRaw.diskPct}%)`,
          detail: ctx
            ? `磁盘最高使用率已降至 ${latestRaw.diskPct}%，异常持续 ${ctx.durZh}，期间峰值 ${ctx.peak}%${mSuffixZh}，磁盘预警状态解除。`
            : `磁盘最高使用率已降至 ${latestRaw.diskPct}%，磁盘预警状态解除。`,
          details: isEn
            ? [
                `Current disk usage: ${latestRaw.diskPct}%`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak disk usage: ${ctx.peak}%${mSuffixEn}`] : []),
              ]
            : [
                `当前磁盘使用率: ${latestRaw.diskPct}%`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间峰值磁盘: ${ctx.peak}%${mSuffixZh}`] : []),
              ],
        });
      }

      // 3. Memory + Swap pressure warning (requires RAM >= 80% AND Swap >= threshold to avoid idle-swap noise)
      const swapActive = (curResourceMask & RES_ALERT_SWAP_BIT) !== 0;
      if (
        swapThresh > 0 &&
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
          peak: peaks[RES_ALERT_SWAP_BIT].peak,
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
        (swapThresh === 0 || latestRaw.memPct < 70 || latestRaw.swapPct <= Math.max(0, swapThresh - 15))
      ) {
        const ctx = getRecoveryCtx(RES_ALERT_SWAP_BIT);
        pendingResourceAlerts.push({
          bit: RES_ALERT_SWAP_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[RAM/Swap Recovered] ${server.name} relieved (lasted ${ctx.durEn} · peak Swap ${ctx.peak}%)`
              : `[RAM/Swap Recovered] ${server.name} memory pressure relieved`
            : ctx
              ? `[内存/Swap 恢复] ${server.name} 压力已缓解（历时 ${ctx.durZh} · Swap 峰值 ${ctx.peak}%）`
              : `[内存/Swap 恢复] ${server.name} 内存与 Swap 压力已缓解`,
          summary: isEn
            ? ctx
              ? `RAM ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}% (lasted ${ctx.durEn}, peak Swap ${ctx.peak}%)`
              : `RAM ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`
            : ctx
              ? `内存 ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%（历时 ${ctx.durZh}，Swap 峰值 ${ctx.peak}%）`
              : `内存 ${latestRaw.memPct}% · Swap ${latestRaw.swapPct}%`,
          title: ctx
            ? `内存与 Swap 压力缓解 (历时 ${ctx.durZh} · 峰值 ${ctx.peak}%)`
            : `内存与 Swap 压力缓解`,
          detail: ctx
            ? `当前物理内存 ${latestRaw.memPct}%、Swap ${latestRaw.swapPct}%，高压持续 ${ctx.durZh}，期间 Swap 峰值 ${ctx.peak}%，预警解除。`
            : `当前物理内存 ${latestRaw.memPct}%、Swap ${latestRaw.swapPct}%，高压预警解除。`,
          details: isEn
            ? [
                `Physical RAM: ${latestRaw.memPct}%`,
                `Swap usage: ${latestRaw.swapPct}%`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak Swap: ${ctx.peak}%`] : []),
              ]
            : [
                `物理内存: ${latestRaw.memPct}%`,
                `Swap 占用: ${latestRaw.swapPct}%`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间 Swap 峰值: ${ctx.peak}%`] : []),
              ],
        });
      }

      // 4. Sustained TCP connection storm / TIME_WAIT exhaustion alerts (bits 8 & 16)
      const tcpInuseThresh = resolveEffectiveThreshold(
        nodeOverrides.tcp_inuse,
        Math.max(0, Math.floor(notifyCfg.tcpInuseAlertThreshold || 0))
      );
      const tcpTwThresh = resolveEffectiveThreshold(
        nodeOverrides.tcp_tw,
        Math.max(0, Math.floor(notifyCfg.tcpTwAlertThreshold || 0))
      );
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
          peak: peaks[RES_ALERT_TCP_INUSE_BIT].peak,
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
        const ctx = getRecoveryCtx(RES_ALERT_TCP_INUSE_BIT);
        const peakInt = ctx ? Math.round(ctx.peak) : 0;
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_INUSE_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[TCP Active Recovered] ${server.name} dropped to ${latestTcpInuse} (lasted ${ctx.durEn} · peak ${peakInt})`
              : `[TCP Active Recovered] ${server.name} dropped to ${latestTcpInuse}`
            : ctx
              ? `[TCP 活跃连接恢复] ${server.name} 已回落至 ${latestTcpInuse}（历时 ${ctx.durZh} · 峰值 ${peakInt}）`
              : `[TCP 活跃连接恢复] ${server.name} 活跃连接已回落至 ${latestTcpInuse}`,
          summary: isEn
            ? ctx
              ? `Active TCP connections returned below safe threshold (${latestTcpInuse}, lasted ${ctx.durEn}, peak ${peakInt})`
              : `Active TCP connections returned below safe threshold (${latestTcpInuse})`
            : ctx
              ? `活跃 TCP 连接已回落至安全水位（当前 ${latestTcpInuse}，历时 ${ctx.durZh}，峰值 ${peakInt}）`
              : `活跃 TCP 连接已回落至安全水位（当前 ${latestTcpInuse}）`,
          title: ctx
            ? `TCP 活跃连接恢复正常 (${latestTcpInuse} · 历时 ${ctx.durZh} · 峰值 ${peakInt})`
            : `TCP 活跃连接恢复正常 (${latestTcpInuse})`,
          detail: ctx
            ? `当前活跃 TCP 连接 ${latestTcpInuse}（TIME_WAIT ${latestTcpTw}），异常持续 ${ctx.durZh}，期间峰值 ${peakInt}，高连接预警解除。`
            : `当前活跃 TCP 连接 ${latestTcpInuse}（TIME_WAIT ${latestTcpTw}），高连接预警解除。`,
          details: isEn
            ? [
                `Active TCP: ${latestTcpInuse}`,
                `TIME_WAIT: ${latestTcpTw}`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak active TCP: ${peakInt}`] : []),
              ]
            : [
                `当前活跃 TCP: ${latestTcpInuse}`,
                `TIME_WAIT: ${latestTcpTw}`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间峰值活跃连接: ${peakInt}`] : []),
              ],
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
          peak: peaks[RES_ALERT_TCP_TW_BIT].peak,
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
        const ctx = getRecoveryCtx(RES_ALERT_TCP_TW_BIT);
        const peakInt = ctx ? Math.round(ctx.peak) : 0;
        pendingResourceAlerts.push({
          bit: RES_ALERT_TCP_TW_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[TCP TIME_WAIT Recovered] ${server.name} dropped to ${latestTcpTw} (lasted ${ctx.durEn} · peak ${peakInt})`
              : `[TCP TIME_WAIT Recovered] ${server.name} dropped to ${latestTcpTw}`
            : ctx
              ? `[TCP TIME_WAIT 恢复] ${server.name} 已回落至 ${latestTcpTw}（历时 ${ctx.durZh} · 峰值 ${peakInt}）`
              : `[TCP TIME_WAIT 恢复] ${server.name} TIME_WAIT 已回落至 ${latestTcpTw}`,
          summary: isEn
            ? ctx
              ? `TCP TIME_WAIT sockets returned below safe threshold (${latestTcpTw}, lasted ${ctx.durEn}, peak ${peakInt})`
              : `TCP TIME_WAIT sockets returned below safe threshold (${latestTcpTw})`
            : ctx
              ? `TCP TIME_WAIT 连接已回落至安全水位（当前 ${latestTcpTw}，历时 ${ctx.durZh}，峰值 ${peakInt}）`
              : `TCP TIME_WAIT 连接已回落至安全水位（当前 ${latestTcpTw}）`,
          title: ctx
            ? `TCP TIME_WAIT 恢复正常 (${latestTcpTw} · 历时 ${ctx.durZh} · 峰值 ${peakInt})`
            : `TCP TIME_WAIT 恢复正常 (${latestTcpTw})`,
          detail: ctx
            ? `当前 TIME_WAIT ${latestTcpTw}（活跃连接 ${latestTcpInuse}），异常持续 ${ctx.durZh}，期间峰值 ${peakInt}，堆积预警解除。`
            : `当前 TIME_WAIT ${latestTcpTw}（活跃连接 ${latestTcpInuse}），堆积预警解除。`,
          details: isEn
            ? [
                `TIME_WAIT: ${latestTcpTw}`,
                `Active TCP: ${latestTcpInuse}`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak TIME_WAIT: ${peakInt}`] : []),
              ]
            : [
                `当前 TIME_WAIT: ${latestTcpTw}`,
                `活跃连接: ${latestTcpInuse}`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间峰值 TIME_WAIT: ${peakInt}`] : []),
              ],
        });
      }

      // 5. Filesystem Inode exhaustion alert (bit 32)
      const inodeThresh = resolveEffectiveThreshold(
        nodeOverrides.inode_pct,
        notifyCfg.inodeAlertPct
      );
      const inodeActive = (curResourceMask & RES_ALERT_INODE_BIT) !== 0;
      const inodeMountZh = hottestInodeMount ? `挂载点 ${hottestInodeMount.path} ` : "文件系统";
      const inodeMountEn = hottestInodeMount ? `Mount ${hottestInodeMount.path}` : "Filesystem";
      if (
        inodeThresh > 0 &&
        !inodeActive &&
        latestDiskInodePct >= inodeThresh &&
        !isMuted &&
        !inRetryCooldown
      ) {
        pendingResourceAlerts.push({
          bit: RES_ALERT_INODE_BIT,
          isRecovery: false,
          severity: latestDiskInodePct >= 95 ? "critical" : "warn",
          peak: peaks[RES_ALERT_INODE_BIT].peak,
          mount: peaks[RES_ALERT_INODE_BIT].mount,
          subject: isEn
            ? `[Inode Alert] ${server.name} ${inodeMountEn} Inode usage reached ${latestDiskInodePct}%`
            : `[Inode 耗尽预警] ${server.name} ${inodeMountZh} Inode 使用率达 ${latestDiskInodePct}%`,
          summary: isEn
            ? `${inodeMountEn} Inode utilization crossed ${inodeThresh}% (small files / cache exhaustion risk)`
            : `${inodeMountZh} Inode 占用跨过 ${inodeThresh}% 预警线（大量小文件可能导致“空间有余但无法写入”）`,
          title: `Inode 耗尽预警 (${hottestInodeMount ? `${hottestInodeMount.path} ` : ""}${latestDiskInodePct}%)`,
          detail: `${inodeMountZh} Inode 使用率达到 ${latestDiskInodePct}%（阈值 ${inodeThresh}%），建议排查临时文件、邮件队列或容器缓存目录。`,
          details: isEn
            ? [
                `${inodeMountEn} Inode usage: ${latestDiskInodePct}% (threshold ${inodeThresh}%)`,
                `Disk space usage: ${latestRaw.diskPct}%`,
                `Inspect command: df -ih`,
              ]
            : [
                `${inodeMountZh} Inode 使用率: ${latestDiskInodePct}% (阈值 ${inodeThresh}%)`,
                `磁盘空间使用率: ${latestRaw.diskPct}%`,
                `排查命令: df -ih`,
              ],
        });
      } else if (
        inodeActive &&
        (inodeThresh === 0 || latestDiskInodePct <= Math.max(0, inodeThresh - 5))
      ) {
        const ctx = getRecoveryCtx(RES_ALERT_INODE_BIT);
        const mSuffix = ctx?.mount ? ` (${ctx.mount})` : "";
        pendingResourceAlerts.push({
          bit: RES_ALERT_INODE_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[Inode Recovered] ${server.name} Inode dropped to ${latestDiskInodePct}% (lasted ${ctx.durEn} · peak ${ctx.peak}%)`
              : `[Inode Recovered] ${server.name} Inode usage dropped to ${latestDiskInodePct}%`
            : ctx
              ? `[Inode 恢复] ${server.name} Inode 使用率已回落至 ${latestDiskInodePct}%（历时 ${ctx.durZh} · 峰值 ${ctx.peak}%）`
              : `[Inode 恢复] ${server.name} Inode 使用率已回落至 ${latestDiskInodePct}%`,
          summary: isEn
            ? ctx
              ? `Filesystem Inode usage returned below safe threshold (${latestDiskInodePct}%, lasted ${ctx.durEn}, peak ${ctx.peak}%${mSuffix})`
              : `Filesystem Inode usage returned below safe threshold (${latestDiskInodePct}%)`
            : ctx
              ? `文件系统 Inode 使用率已回落至安全水位（当前 ${latestDiskInodePct}%，历时 ${ctx.durZh}，峰值 ${ctx.peak}%${mSuffix}）`
              : `文件系统 Inode 使用率已回落至安全水位（当前 ${latestDiskInodePct}%）`,
          title: ctx
            ? `Inode 使用率恢复正常 (${latestDiskInodePct}% · 历时 ${ctx.durZh} · 峰值 ${ctx.peak}%)`
            : `Inode 使用率恢复正常 (${latestDiskInodePct}%)`,
          detail: ctx
            ? `文件系统最高 Inode 使用率已降至 ${latestDiskInodePct}%，异常持续 ${ctx.durZh}，期间峰值 ${ctx.peak}%${mSuffix}，Inode 预警状态解除。`
            : `文件系统最高 Inode 使用率已降至 ${latestDiskInodePct}%，Inode 预警状态解除。`,
          details: isEn
            ? [
                `Current Inode usage: ${latestDiskInodePct}%`,
                ...(ctx ? [`Alert duration: ${ctx.durEn}`, `Peak Inode usage: ${ctx.peak}%${mSuffix}`] : []),
              ]
            : [
                `当前 Inode 使用率: ${latestDiskInodePct}%`,
                ...(ctx ? [`异常持续时长: ${ctx.durZh}`, `期间峰值 Inode: ${ctx.peak}%${mSuffix}`] : []),
              ],
        });
      }

      // 6. Read-only filesystem emergency alert (bit 64, critical — breaks through Quiet Hours)
      const rofsEnabled = nodeOverrides.rofs_enabled !== false;
      const rofsActive = (curResourceMask & RES_ALERT_ROFS_BIT) !== 0;
      if (
        rofsEnabled &&
        !rofsActive &&
        latestRoMounts.length > 0 &&
        !isMuted &&
        !inRetryCooldown
      ) {
        const roList = latestRoMounts.join(", ");
        pendingResourceAlerts.push({
          bit: RES_ALERT_ROFS_BIT,
          isRecovery: false,
          severity: "critical",
          peak: peaks[RES_ALERT_ROFS_BIT].peak,
          mount: peaks[RES_ALERT_ROFS_BIT].mount || roList,
          subject: isEn
            ? `[Read-Only FS] ${server.name} mounted read-only: ${roList}`
            : `[文件系统只读告警] ${server.name} 检测到只读挂载点: ${roList}`,
          summary: isEn
            ? `Filesystem became read-only (${roList}) — possible disk I/O error or filesystem corruption`
            : `监控挂载点处于只读状态 (${roList})，可能由磁盘坏道、云盘掉线或文件系统错误触发内核紧急只读保护`,
          title: `文件系统只读告警 (${roList})`,
          detail: `检测到只读挂载点 [${roList}]，写入操作将失败，请立即检查 dmesg 与磁盘健康状态。`,
          details: isEn
            ? [
                `Read-only mounts: ${roList}`,
                `Inspect command: dmesg -T | grep -i -E 'remount|read-only|I/O error|ext4|xfs'`,
              ]
            : [
                `只读挂载点: ${roList}`,
                `排查命令: dmesg -T | grep -i -E 'remount|read-only|I/O error|ext4|xfs'`,
              ],
        });
      } else if (rofsActive && (!rofsEnabled || latestRoMounts.length === 0)) {
        const ctx = getRecoveryCtx(RES_ALERT_ROFS_BIT);
        const roPeakCnt = ctx ? Math.max(1, Math.round(ctx.peak)) : 0;
        const roMountsDesc = ctx?.mount ? ctx.mount : "";
        pendingResourceAlerts.push({
          bit: RES_ALERT_ROFS_BIT,
          isRecovery: true,
          severity: "ok",
          subject: isEn
            ? ctx
              ? `[Filesystem Writable] ${server.name} read-only cleared (lasted ${ctx.durEn} · peak ${roPeakCnt} mount(s))`
              : `[Filesystem Writable] ${server.name} read-only mount state cleared`
            : ctx
              ? `[文件系统恢复可写] ${server.name} 只读状态已解除（历时 ${ctx.durZh} · 峰值 ${roPeakCnt} 处）`
              : `[文件系统恢复可写] ${server.name} 只读挂载状态已解除`,
          summary: isEn
            ? ctx
              ? `All monitored mount points are writable again (lasted ${ctx.durEn}, peak ${roPeakCnt} RO mount(s)${roMountsDesc ? `: ${roMountsDesc}` : ""})`
              : `All monitored mount points are writable again`
            : ctx
              ? `所有监控挂载点已恢复正常读写状态（历时 ${ctx.durZh}，期间最多 ${roPeakCnt} 处只读${roMountsDesc ? `：${roMountsDesc}` : ""}）`
              : `所有监控挂载点已恢复正常读写状态`,
          title: ctx
            ? `文件系统只读状态已解除 (历时 ${ctx.durZh} · 峰值 ${roPeakCnt} 处)`
            : `文件系统只读状态已解除`,
          detail: ctx
            ? `监控挂载点已恢复可写，只读状态持续 ${ctx.durZh}，期间峰值 ${roPeakCnt} 处只读${roMountsDesc ? ` [${roMountsDesc}]` : ""}，告警解除。`
            : `监控挂载点已恢复可写，文件系统只读告警解除。`,
          details: isEn
            ? [
                `Read-only mounts: none`,
                ...(ctx
                  ? [
                      `Alert duration: ${ctx.durEn}`,
                      `Peak affected mounts: ${roPeakCnt}${roMountsDesc ? ` (${roMountsDesc})` : ""}`,
                    ]
                  : []),
              ]
            : [
                `当前只读挂载点: 无`,
                ...(ctx
                  ? [
                      `异常持续时长: ${ctx.durZh}`,
                      `期间峰值只读挂载: ${roPeakCnt} 处${roMountsDesc ? ` (${roMountsDesc})` : ""}`,
                    ]
                  : []),
              ],
        });
      }
    } else {
      nextCpuHighStreak = 0;
      nextTcpHighStreak = 0;
    }
  }

  // Update in-flight alert peaks inside the existing heartbeat UPDATE servers (0 extra D1 writes!)
  if (curResourceMask !== 0) {
    const peaks = getBatchPeaks();
    for (const bit of [
      RES_ALERT_CPU_BIT,
      RES_ALERT_DISK_BIT,
      RES_ALERT_SWAP_BIT,
      RES_ALERT_TCP_INUSE_BIT,
      RES_ALERT_TCP_TW_BIT,
      RES_ALERT_INODE_BIT,
      RES_ALERT_ROFS_BIT,
    ]) {
      if ((curResourceMask & bit) === 0) continue;
      const key = String(bit);
      const prev = alertState[key];
      const cur = peaks[bit];
      if (prev && cur) {
        if (cur.peak > prev.peak) {
          prev.peak = Math.round(cur.peak * 10) / 10;
          if (cur.mount) prev.mount = cur.mount.slice(0, 64);
        } else if (!prev.mount && cur.mount) {
          prev.mount = cur.mount.slice(0, 64);
        }
      }
    }
  }
  const heartbeatAlertStateJson =
    curResourceMask === 0 ? "{}" : serializeResourceAlertState(alertState, curResourceMask);

  const reportedCpuModel = (body.cpu_model || "").trim().slice(0, 120);
  const reportedVirtType = (body.virt_type || "").trim().slice(0, 32);
  const reportedAgentVersion = extractAgentVersion(body.agent_version, req.headers.get("User-Agent"));

  // Archive closing billing cycle atomically inside the same batch before resetting cycle totals
  if (!sameCycle && server.current_cycle_key) {
    statements.push(buildArchiveBillingCycleStmt(env, server, nowSec));
  }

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
        report_interval_sec = CASE WHEN ? > 0 THEN ? ELSE report_interval_sec END,
        boot_id = ?,
        uptime_sec = ?,
        cpu_pct = ?,
        cpu_steal_pct = ?,
        cpu_iowait_pct = ?,
        cpu_high_streak = ?,
        tcp_high_streak = ?,
        resource_alert_state_json = ?,
        load_1 = ?,
        load_5 = ?,
        load_15 = ?,
        mem_used_bytes = ?,
        mem_total_bytes = ?,
        swap_used_bytes = ?,
        swap_total_bytes = ?,
        disk_used_bytes = ?,
        disk_total_bytes = ?,
        disk_inode_pct = ?,
        disk_ro_mounts_json = ?,
        temp_c = ?,
        disk_mounts_json = ?,
        oom_kills = ?,
        tcp_inuse = ?,
        tcp_tw = ?,
        tcp_orphan = ?,
        rx_rate_bps = ?,
        tx_rate_bps = ?,
        last_raw_rx_bytes = ?,
        last_raw_tx_bytes = ?,
        nic_sample_ts = ?,
        nic_boot_id = ?,
        nic_uptime_sec = ?,
        detected_nic = CASE WHEN ? != '' THEN ? ELSE detected_nic END,
        sparkline_json = ?,
        current_cycle_key = ?,
        cycle_rx_bytes = ?,
        cycle_tx_bytes = ?,
        traffic_alert_level = ?,
        report_boot_cursors_json = ?,
        report_revision = CASE
          WHEN token_hash = ? AND current_cycle_key = ? AND cycle_rx_bytes = ? AND cycle_tx_bytes = ?
            AND billing_reset_day = ? AND billing_tz_offset_min = ? AND billing_cycle_type = ?
            AND billing_cycle_days = ? AND billing_anchor_date = ? AND billing_mode = ?
            AND monthly_quota_gb = ? AND traffic_unit_base = ? AND traffic_alert_level = ? THEN ?
          ELSE -1 END,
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
      reportedIntervalSec,
      reportedIntervalSec,
      curBootId,
      curUptimeSec,
      latestRaw.cpuPct,
      latestCpuStealPct,
      latestCpuIowaitPct,
      nextCpuHighStreak,
      nextTcpHighStreak,
      heartbeatAlertStateJson,
      latestRaw.load1,
      Math.max(0, Math.round((latest.load_5 || 0) * 100) / 100),
      Math.max(0, Math.round((latest.load_15 || 0) * 100) / 100),
      Math.max(0, Math.floor(latest.mem_used_bytes || 0)),
      Math.max(0, Math.floor(latest.mem_total_bytes || 0)),
      Math.max(0, Math.floor(latest.swap_used_bytes || 0)),
      Math.max(0, Math.floor(latest.swap_total_bytes || 0)),
      Math.max(0, Math.floor(latest.disk_used_bytes || 0)),
      Math.max(0, Math.floor(latest.disk_total_bytes || 0)),
      latestDiskInodePct,
      JSON.stringify(latestRoMounts),
      latestTempC,
      JSON.stringify(latestMounts),
      curOomKills,
      latestTcpInuse,
      latestTcpTw,
      latestTcpOrphan,
      latestRaw.rxRate,
      latestRaw.txRate,
      curRawRx,
      curRawTx,
      nicSampleTs,
      nicBootId,
      nicUptime,
      curDetectedNic,
      curDetectedNic,
      JSON.stringify(sparkline),
      cycleKey,
      cycleRx,
      cycleTx,
      trafficAlertLevel,
      serializeReportCursors(bootCursors, fallbackSeconds),
      tokenHash,
      server.current_cycle_key,
      server.cycle_rx_bytes,
      server.cycle_tx_bytes,
      server.billing_reset_day,
      server.billing_tz_offset_min,
      server.billing_cycle_type,
      server.billing_cycle_days,
      server.billing_anchor_date,
      server.billing_mode,
      server.monthly_quota_gb,
      server.traffic_unit_base,
      server.traffic_alert_level,
      server.report_revision + 1,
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
        `链路恢复后，本批已写入 ${fresh.length} 条缓存采样。`
      )
    );
  }

  try {
    await env.DB.batch(statements);
  } catch (err) {
    if (/stale report snapshot|NOT NULL constraint failed: metrics_raw\.server_id/.test(String(err))) {
      return Response.json({ ok: false, error: "Concurrent report or billing update; retry this batch" }, { status: 409 });
    }
    throw err;
  }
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
      } else if (alertRes.channel === "quiet_hours") {
        notifiedFlag = 0;
        detailMsg += "（处于夜间免打扰时段，恢复事件静默归档）";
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
    const isQuiet = alertRes.channel === "quiet_hours";
    const notifiedFlag = alertRes.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
    let detailMsg = isRolling
      ? `本账单周期已消耗 ${usedGB} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)，按每 ${rollingDays} 天滚动重置还有 ${leftDays} 天。`
      : `本账单周期已消耗 ${usedGB} / ${server.monthly_quota_gb} ${unitGbLabel} (${pctStr}%)，距每月 ${server.billing_reset_day} 日重置还有 ${leftDays} 天。`;
    if (isDisabled) {
      detailMsg += "（全局告警推送已关闭，静默归档）";
    } else if (isQuiet) {
      detailMsg += "（处于夜间免打扰时段，静默归档）";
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

    if (alertRes.sent || isDisabled || isQuiet) {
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
    const nextAlertState: ResourceAlertStateMap = { ...alertState };
    let anyDeliveryFailed = false;
    const notifyCfgForOom = await loadRuntimeNotifySettings(env);

    const recordBitTransition = (item: PendingResourceAlert) => {
      if (item.bit === 0) return;
      if (item.isRecovery) {
        updatedMask = updatedMask & ~item.bit;
        delete nextAlertState[String(item.bit)];
      } else {
        updatedMask = updatedMask | item.bit;
        nextAlertState[String(item.bit)] = {
          since: nowSec,
          peak: Math.round((item.peak ?? 0) * 10) / 10,
          ...(item.mount ? { mount: item.mount.slice(0, 64) } : {}),
        };
      }
    };

    for (const item of pendingResourceAlerts) {
      const oomDisabledByNode = item.bit === 0 && nodeOverrides.oom_enabled === false;
      const shouldPush =
        !isMuted &&
        !oomDisabledByNode &&
        (item.bit !== 0 || notifyCfgForOom.resourceAlertsEnabled);
      let notifiedFlag = 0;
      let notifyChannel = "";
      let detailMsg = item.detail;

      if (!shouldPush) {
        if (isMuted) {
          detailMsg += "（处于节点维护静音期，事件已静默归档）";
          if (item.isRecovery && item.bit !== 0) {
            recordBitTransition(item);
          }
        } else if (oomDisabledByNode) {
          detailMsg += "（该节点已关闭 OOM 告警推送，事件已静默记录）";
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
        const isQuiet = alertRes.channel === "quiet_hours";
        notifiedFlag = alertRes.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
        if (isDisabled) {
          detailMsg += "（全局告警推送已关闭，静默归档）";
        } else if (isQuiet) {
          detailMsg += "（处于夜间免打扰时段，静默归档）";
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

        if (item.bit !== 0 && (alertRes.sent || isDisabled || isQuiet)) {
          recordBitTransition(item);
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
      const nextStateJson = serializeResourceAlertState(nextAlertState, updatedMask);
      resStmts.push(
        env.DB.prepare(
          `UPDATE servers SET resource_alert_mask = ?, resource_alert_state_json = ?, updated_at = ? WHERE id = ?`
        ).bind(updatedMask, nextStateJson, nowSec, server.id)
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
    ...acknowledgement,
    server_id: server.id,
    cycle_key: cycleKey,
  });
}
