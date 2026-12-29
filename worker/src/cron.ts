import {
  BILLING_ARCHIVE_RETENTION_SEC,
  HOURLY_RETENTION_SEC,
  buildArchiveBillingCycleStmt,
  bytesPerTrafficGB,
  computeBillableBytes,
  computeBillingCycleKey,
  daysUntilExpiry,
  extendExpiryDateDays,
  extendExpiryDateMonths,
  normalizeBillingCycleDays,
  normalizeTrafficUnitBase,
  normalizeTzOffsetMin,
  serverBillingCycleOpts,
  toShanghaiParts,
} from "./billing";
import { invalidateAllHistoryCache } from "./history-cache";
import { dispatchAlert, loadRuntimeNotifySettings, type NotifyResult, type RuntimeNotifySettings } from "./notify";
import { buildPruneExpiredPasskeyChallengesStmt } from "./passkey";
import type { Env, ServerRow } from "./types";
import { checkUpstreamRelease, isUpdateCheckEnabled } from "./updates";

const RAW_RETENTION_SEC = 8 * 86400; // 8 days of 1m raw samples (covers 24h chart & 7d late-backfill/cycle recompute)
const EVENTS_RETENTION_SEC = 365 * 86400; // 1 year of event logs
const ROLLUP_SERVER_CHUNK_SIZE = 50; // Keeps IN (...) + 2 time bounds safely under D1 100 bind param limit

function formatCnDateTime(epochSec: number): string {
  return new Date((epochSec + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Computes exact 7-day sample availability & fleet summary and dispatches a Weekly Health Digest.
 * Accounts for `s.created_at` so newly enrolled nodes (<7 days old) report accurate 100% availability.
 */
export async function dispatchWeeklyHealthDigest(
  env: Env,
  preloadedServers?: ServerRow[],
  nowSec = Math.floor(Date.now() / 1000),
  forceSend = false
): Promise<{ sent: boolean; channel: string; error?: string; summary: string }> {
  const servers =
    preloadedServers ??
    (
      await env.DB.prepare("SELECT * FROM servers ORDER BY sort_order ASC, created_at ASC").all<ServerRow>()
    ).results;

  if (servers.length === 0) {
    return { sent: false, channel: "skipped", error: "当前尚无已注册节点", summary: "" };
  }

  const notifyCfg = await loadRuntimeNotifySettings(env);
  const isEn = notifyCfg.alertLocale === "en";

  const weekAgoSec = nowSec - 7 * 86400;
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  const hourlySince = Math.floor(weekAgoSec / 3600) * 3600;

  // Aggregate 7-day sample counts from completed hours + current live hour using
  // PRIMARY KEY (server_id, hour_ts/ts) range seeks (avoids full-table SCAN after 0004).
  const sampleCountMap = new Map<string, number>();
  const digestQueries: D1PreparedStatement[] = [];
  for (let i = 0; i < servers.length; i += ROLLUP_SERVER_CHUNK_SIZE) {
    const chunkIds = servers.slice(i, i + ROLLUP_SERVER_CHUNK_SIZE).map((s) => s.id);
    const placeholders = chunkIds.map(() => "?").join(", ");
    digestQueries.push(
      env.DB.prepare(
        `SELECT server_id, SUM(samples) AS cnt
         FROM metrics_hourly
         WHERE server_id IN (${placeholders}) AND hour_ts >= ? AND hour_ts < ?
         GROUP BY server_id`
      ).bind(...chunkIds, hourlySince, currentHourFloor),
      env.DB.prepare(
        `SELECT server_id, COUNT(*) AS cnt
         FROM metrics_raw
         WHERE server_id IN (${placeholders}) AND ts >= ?
         GROUP BY server_id`
      ).bind(...chunkIds, currentHourFloor)
    );
  }

  const digestResults =
    digestQueries.length > 0
      ? await env.DB.batch<{ server_id: string; cnt: number }>(digestQueries)
      : [];
  for (const res of digestResults) {
    for (const r of res.results || []) {
      sampleCountMap.set(r.server_id, (sampleCountMap.get(r.server_id) || 0) + Number(r.cnt || 0));
    }
  }

  let onlineCount = 0;
  let offlineCount = 0;
  let mutedCount = 0;
  let poolUsedGiB = 0;
  let poolQuotaGiB = 0;
  let availabilitySum = 0;
  let availabilityDenominator = 0;
  const upcomingRenewals: string[] = [];
  const attentionItems: string[] = [];

  for (const s of servers) {
    if (s.status === "online") onlineCount += 1;
    else if (s.status === "offline") offlineCount += 1;
    if (Number(s.muted_until || 0) > nowSec) mutedCount += 1;

    const tzMin = normalizeTzOffsetMin(s.billing_tz_offset_min);
    const unitBase = normalizeTrafficUnitBase(s.traffic_unit_base);
    const expectedCycle = computeBillingCycleKey(
      nowSec,
      s.billing_reset_day,
      tzMin,
      serverBillingCycleOpts(s)
    );
    const sameCycle = !s.current_cycle_key || s.current_cycle_key === expectedCycle;
    const rx = sameCycle ? s.cycle_rx_bytes : 0;
    const tx = sameCycle ? s.cycle_tx_bytes : 0;
    const billable = computeBillableBytes(rx, tx, s.billing_mode);
    const quotaBytes = Math.max(1, s.monthly_quota_gb * bytesPerTrafficGB(unitBase));
    const pct = Math.min(100, Math.round((billable / quotaBytes) * 1000) / 10);

    if (!s.exclude_from_total) {
      poolUsedGiB += billable / 1024 ** 3;
      poolQuotaGiB += quotaBytes / 1024 ** 3;
    }

    if (s.last_seen_at > 0) {
      const winStart = Math.max(weekAgoSec, s.created_at || weekAgoSec);
      const spanSec = Math.max(60, nowSec - winStart);
      const intervalSec = Math.max(30, s.report_interval_sec || 60);
      const expectedSamples = Math.max(1, Math.floor(spanSec / intervalSec));
      const actualSamples = Math.min(expectedSamples, sampleCountMap.get(s.id) || 0);
      const availPct = Math.min(100, (actualSamples / expectedSamples) * 100);
      availabilitySum += availPct;
      availabilityDenominator += 1;
    }

    const daysLeft = daysUntilExpiry(s.expiry_date, nowSec, tzMin);
    if (daysLeft !== null && daysLeft <= 30) {
      const tag = isEn
        ? daysLeft < 0
          ? `${Math.abs(daysLeft)}d overdue`
          : daysLeft === 0
            ? "due today"
            : `${daysLeft}d left`
        : daysLeft < 0
          ? `已逾期 ${Math.abs(daysLeft)} 天`
          : daysLeft === 0
            ? "今日到期"
            : `剩 ${daysLeft} 天`;
      upcomingRenewals.push(
        `${s.name} (${s.expiry_date} · ${tag}${s.price_label ? ` · ${s.price_label}` : ""})`
      );
    }

    if (s.status === "offline") {
      attentionItems.push(isEn ? `${s.name}: offline` : `${s.name}: 当前离线`);
    } else if (pct >= 80) {
      attentionItems.push(isEn ? `${s.name}: quota ${pct}%` : `${s.name}: 月流量已用 ${pct}%`);
    }
  }

  const fleetAvailPct =
    availabilityDenominator > 0
      ? (Math.round((availabilitySum / availabilityDenominator) * 10) / 10).toFixed(1)
      : "100.0";
  const poolPct = poolQuotaGiB > 0 ? ((poolUsedGiB / poolQuotaGiB) * 100).toFixed(1) : "0.0";

  const summary = isEn
    ? `Online ${onlineCount}/${servers.length} · 7d heartbeat availability ${fleetAvailPct}% · Pool ${poolUsedGiB.toFixed(1)}/${poolQuotaGiB.toFixed(0)} GiB (${poolPct}%)`
    : `在线 ${onlineCount}/${servers.length} 台 · 近7日心跳过检率 ${fleetAvailPct}% · 总流量池 ${poolUsedGiB.toFixed(1)}/${poolQuotaGiB.toFixed(0)} GiB (${poolPct}%)`;
  const details: string[] = isEn
    ? [
        `Fleet status: ${onlineCount} online / ${offlineCount} offline${mutedCount > 0 ? ` / ${mutedCount} muted` : ""}`,
        `7-day avg sample availability: ${fleetAvailPct}% (alert pipeline verified healthy)`,
        `Primary traffic pool: ${poolUsedGiB.toFixed(2)} GiB / ${poolQuotaGiB.toFixed(0)} GiB (${poolPct}%)`,
      ]
    : [
        `机群状态: 在线 ${onlineCount} 台 / 离线 ${offlineCount} 台${mutedCount > 0 ? ` / 维护静音 ${mutedCount} 台` : ""}`,
        `近7日平均在线采样率: ${fleetAvailPct}%（告警推送链路存活确认正常）`,
        `主流量池消耗: ${poolUsedGiB.toFixed(2)} GiB / ${poolQuotaGiB.toFixed(0)} GiB (${poolPct}%)`,
      ];
  if (upcomingRenewals.length > 0) {
    details.push(
      isEn
        ? `Renewals due <=30d (${upcomingRenewals.length}): ${upcomingRenewals.slice(0, 6).join("; ")}`
        : `30天内待续费 (${upcomingRenewals.length}台): ${upcomingRenewals.slice(0, 6).join("；")}`
    );
  } else {
    details.push(isEn ? "Renewals due <=30d: none" : "30天内待续费: 无近期到期机器");
  }
  if (attentionItems.length > 0) {
    details.push(
      isEn
        ? `Nodes needing attention: ${attentionItems.slice(0, 5).join("; ")}`
        : `需关注节点: ${attentionItems.slice(0, 5).join("；")}`
    );
  }
  if (notifyCfg.weeklyDigestCheckUpdates && isUpdateCheckEnabled(env)) {
    try {
      const upd = await checkUpstreamRelease(env);
      if (upd.ok && upd.update_available) {
        details.push(
          isEn
            ? `Upstream stable update available: v${upd.latest_version} (current v${upd.current_version}) · ${upd.release_url}`
            : `发现上游新稳定版: v${upd.latest_version}（当前 v${upd.current_version}）· ${upd.release_url}`
        );
      }
    } catch {
      // Never allow an upstream GitHub network error to block or fail the weekly health digest
    }
  }

  const res: NotifyResult = await dispatchAlert(
    env,
    {
      serverId: "weekly-digest",
      serverName: isEn ? "QuietPulse Weekly Digest" : "QuietPulse 机群周报",
      severity: offlineCount > 0 ? "warn" : "ok",
      subject: isEn
        ? `[Weekly Health Digest] ${onlineCount}/${servers.length} online · 7d availability ${fleetAvailPct}%`
        : `[每周健康摘要] 在线 ${onlineCount}/${servers.length} 台 · 7日可用率 ${fleetAvailPct}%`,
      summary,
      details,
      occurredAtSec: nowSec,
    },
    forceSend
  );

  const isDisabled = res.channel === "disabled";
  const isQuiet = res.channel === "quiet_hours";
  const notifiedVal = res.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
  await env.DB.prepare(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
     VALUES (?, 'system', 'QuietPulse 周报', 'system', ?, '每周健康与续费摘要周报', ?, ?, ?)`
  )
    .bind(
      nowSec,
      res.sent || isQuiet ? "info" : "warn",
      `${summary}。${res.sent ? `已通过 [${res.channel}] 投递。` : isQuiet ? "处于夜间免打扰时段，静默归档。" : `投递未完成 (${res.error || res.channel})。`}`,
      notifiedVal,
      res.channel
    )
    .run();

  return { sent: res.sent, channel: res.channel, error: res.error, summary };
}

async function dispatchPairedRecoveryAfterRace(
  env: Env,
  s: ServerRow,
  nowSec: number,
  offlineMins: number
): Promise<void> {
  // Keep cooldown active even though node returned online mid-flight
  await env.DB.prepare("UPDATE servers SET last_alert_at = ?, updated_at = ? WHERE id = ?")
    .bind(nowSec, nowSec, s.id)
    .run();

  const cfgLoc = (await loadRuntimeNotifySettings(env)).alertLocale === "en" ? "en" : "zh";
  const recRes = await dispatchAlert(env, {
    serverId: s.id,
    serverName: s.name,
    severity: "ok",
    subject:
      cfgLoc === "en"
        ? `[Recovered] ${s.name} is back online (~${offlineMins}m brief flap)`
        : `[恢复] ${s.name} 已恢复在线 (瞬时抖动约 ${offlineMins} 分钟)`,
    summary:
      cfgLoc === "en"
        ? "Heartbeat arrived during offline alert delivery; paired recovery sent automatically"
        : "离线告警发出瞬间节点已恢复心跳并重新在线（并发窗口自动补发恢复通知）",
    details:
      cfgLoc === "en"
        ? [
            `Region: ${s.region_code} · ${s.region_label}`,
            `Note: Heartbeat arrived concurrently; alert/recovery pair closed cleanly`,
          ]
        : [
            `地区标签: ${s.region_code} · ${s.region_label}`,
            `恢复说明: 节点心跳在离线告警投递期间抵达，已自动闭合告警/恢复通知对`,
          ],
    occurredAtSec: nowSec,
  });

  const isDisabled = recRes.channel === "disabled";
  const isQuiet = recRes.channel === "quiet_hours";
  const notifiedVal = recRes.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
  let detailMsg = "离线告警发出期间节点已抢先恢复在线，Cron 自动补发成对恢复通知以闭合告警闭环。";
  if (isDisabled) {
    detailMsg += "（全局告警推送已关闭，恢复事件静默归档）";
  } else if (isQuiet) {
    detailMsg += "（处于夜间免打扰时段，恢复事件静默归档）";
  } else if (recRes.sent) {
    if (recRes.error) {
      detailMsg += `（${recRes.error}）`;
    }
  } else {
    console.error(`[QuietPulse Alert Error][recovery-race][${s.id}]`, recRes.error);
    detailMsg += `（投递失败原因: ${recRes.error || "未知错误"}）`;
  }

  await env.DB.prepare(
    `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
     VALUES (?, ?, ?, 'recovery', 'ok', ?, ?, ?, ?)`
  )
    .bind(
      nowSec,
      s.id,
      s.name,
      `节点恢复在线 (并发窗口补发)`,
      detailMsg,
      notifiedVal,
      recRes.channel
    )
    .run();
}

/**
 * Single 1-minute Cron Trigger dispatcher:
 * 1. Every minute: scans ONLY `servers` (6 rows!) to detect offline transitions.
 * 2. Once per hour: aggregates completed hours from `metrics_raw` into `metrics_hourly`.
 * 3. Once per day: checks renewal expiry reminders & purges expired historical rows.
 */
export async function runScheduledTasks(env: Env, nowMs = Date.now()): Promise<{
  offlineTriggered: string[];
  hourlyRolledUp: boolean;
  dailyMaintained: boolean;
  weeklyDigestSent?: boolean;
}> {
  const nowSec = Math.floor(nowMs / 1000);
  const offlineTriggered: string[] = [];

  // 1. Read ONLY the small `servers` hot table (6 rows!)
  const { results: servers } = await env.DB.prepare(
    "SELECT * FROM servers ORDER BY sort_order ASC, created_at ASC"
  ).all<ServerRow>();

  const parsedCooldownMin = Number((env.ALERT_COOLDOWN_MINUTES || "").trim() || "30");
  const cooldownSec = Math.max(
    60,
    (Number.isFinite(parsedCooldownMin) && parsedCooldownMin > 0 ? parsedCooldownMin : 30) * 60
  );
  let cachedNotifyCfg: RuntimeNotifySettings | null = null;
  const getNotifyCfg = async () => {
    if (!cachedNotifyCfg) {
      cachedNotifyCfg = await loadRuntimeNotifySettings(env);
    }
    return cachedNotifyCfg;
  };

  for (const s of servers) {
    // Keep cycle key fresh even on quiet/offline nodes when crossing billing reset day (in vendor timezone)
    // A different rule can reuse the old date key. Check the rule as well as
    // the key before clearing totals from the snapshot read above.
    const tzOffsetMin = normalizeTzOffsetMin(s.billing_tz_offset_min);
    const expectedCycle = computeBillingCycleKey(
      nowSec,
      s.billing_reset_day,
      tzOffsetMin,
      serverBillingCycleOpts(s)
    );
    if (s.current_cycle_key && s.current_cycle_key !== expectedCycle) {
      await env.DB.batch([
        buildArchiveBillingCycleStmt(env, s, nowSec),
        env.DB.prepare(
          `UPDATE servers
           SET current_cycle_key = ?, cycle_rx_bytes = 0, cycle_tx_bytes = 0, traffic_alert_level = 0, updated_at = ?
           WHERE id = ? AND current_cycle_key = ? AND billing_reset_day = ? AND billing_tz_offset_min = ?
             AND billing_cycle_type = ? AND billing_cycle_days = ? AND billing_anchor_date = ?`
        ).bind(
          expectedCycle,
          nowSec,
          s.id,
          s.current_cycle_key,
          s.billing_reset_day,
          s.billing_tz_offset_min,
          s.billing_cycle_type,
          s.billing_cycle_days,
          s.billing_anchor_date
        ),
      ]);
    }

    // Offline edge transition: online -> offline (optimistic lock prevents racing with incoming heartbeat)
    if (s.status === "online" && s.last_seen_at > 0) {
      const elapsed = nowSec - s.last_seen_at;
      const threshold = Math.max(60, s.offline_threshold_sec || 180, (s.report_interval_sec || 60) * 3);
      if (elapsed >= threshold) {
        const claim = await env.DB.prepare(
          `UPDATE servers
           SET status = 'offline', offline_since = ?, offline_notified = 0, updated_at = ?
           WHERE id = ? AND status = 'online' AND last_seen_at = ?`
        )
          .bind(s.last_seen_at, nowSec, s.id, s.last_seen_at)
          .run();

        if ((claim.meta?.changes ?? 0) === 0) {
          continue;
        }

        offlineTriggered.push(s.id);
        const mins = Math.round(elapsed / 60);
        const mutedUntil = Number(s.muted_until || 0);
        const isMuted = mutedUntil > nowSec;
        const shouldNotify = !isMuted && nowSec - (s.last_alert_at || 0) >= cooldownSec;

        let sent = 0;
        let channel = "";
        let eventDetail = `连续 ${mins} 分钟无上报，状态跃迁 online → offline。`;
        if (isMuted) {
          eventDetail += `（节点处于维护静音期至 ${formatCnDateTime(mutedUntil)} UTC+8，暂不推送告警；若静音结束仍失联将自动补发）`;
        } else if (shouldNotify) {
          const isEn = (await getNotifyCfg()).alertLocale === "en";
          const res = await dispatchAlert(env, {
            serverId: s.id,
            serverName: s.name,
            severity: "critical",
            subject: isEn
              ? `[Offline] ${s.name} unreachable for ${mins}m`
              : `[离线告警] ${s.name} 已失联 ${mins} 分钟`,
            summary: isEn
              ? `No heartbeat received for ${mins} minutes (threshold ${Math.round(threshold / 60)}m)`
              : `连续 ${mins} 分钟未收到心跳上报（判定阈值 ${Math.round(threshold / 60)} 分钟）`,
            details: isEn
              ? [
                  `Region: ${s.region_code} · ${s.region_label}`,
                  `Last heartbeat: ${formatCnDateTime(s.last_seen_at)} (UTC+8)`,
                  `Last load: CPU ${s.cpu_pct}% / Load ${s.load_1}`,
                ]
              : [
                  `地区标签: ${s.region_code} · ${s.region_label}`,
                  `最后心跳时间: ${formatCnDateTime(s.last_seen_at)} (UTC+8)`,
                  `失联前负载: CPU ${s.cpu_pct}% / Load ${s.load_1}`,
                ],
            occurredAtSec: nowSec,
          });
          channel = res.channel;
          if (res.sent) {
            sent = 1;
            if (res.error) {
              eventDetail += `（${res.error}）`;
            }
          } else if (res.channel === "disabled") {
            sent = 0;
            eventDetail += "（全局告警推送已关闭，静默归档）";
          } else if (res.channel === "quiet_hours") {
            sent = 0;
            eventDetail += "（处于夜间免打扰时段，静默归档）";
          } else {
            sent = -1;
            console.error(`[QuietPulse Alert Error][offline][${s.id}]`, res.error);
            eventDetail += `（投递失败原因: ${res.error || "未知错误"}；将在冷却后自动重试）`;
          }
        } else {
          eventDetail += "（处于告警冷却窗口内，暂不重复推送）";
        }

        await env.DB.prepare(
          `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
           VALUES (?, ?, ?, 'offline', 'critical', ?, ?, ?, ?)`
        )
          .bind(
            nowSec,
            s.id,
            s.name,
            `节点失联告警 (逾 ${Math.round(threshold / 60)} 分钟)`,
            eventDetail,
            sent,
            channel
          )
          .run();

        if (sent === 1) {
          const mark = await env.DB.prepare(
            `UPDATE servers SET offline_notified = 1, last_alert_at = ?, updated_at = ? WHERE id = ? AND status = 'offline'`
          )
            .bind(nowSec, nowSec, s.id)
            .run();
          if ((mark.meta?.changes ?? 0) === 0) {
            await dispatchPairedRecoveryAfterRace(env, s, nowSec, mins);
          }
        } else if (!isMuted && (sent === -1 || channel === "disabled" || channel === "quiet_hours")) {
          // Record attempt timestamp so failed/disabled/quiet delivery backs off for `cooldownSec` before retrying
          await env.DB.prepare(
            `UPDATE servers SET last_alert_at = ?, updated_at = ? WHERE id = ? AND status = 'offline'`
          )
            .bind(nowSec, nowSec, s.id)
            .run();
        }
      }
    } else if (
      s.status === "offline" &&
      Number(s.offline_notified || 0) === 0 &&
      Number(s.muted_until || 0) <= nowSec &&
      s.last_seen_at > 0 &&
      nowSec - (s.last_alert_at || 0) >= cooldownSec
    ) {
      // Transient failure / post-cooldown retry: if the node is STILL offline and never got an alert delivered,
      // retry once per cooldown window (only when notifications are enabled).
      const cfg = await getNotifyCfg();
      if (cfg.enabled) {
        const isEn = cfg.alertLocale === "en";
        const elapsed = Math.max(0, nowSec - s.last_seen_at);
        const mins = Math.round(elapsed / 60);
        const threshold = Math.max(60, s.offline_threshold_sec || 180, (s.report_interval_sec || 60) * 3);
        const res = await dispatchAlert(env, {
          serverId: s.id,
          serverName: s.name,
          severity: "critical",
          subject: isEn
            ? `[Offline] ${s.name} still unreachable (${mins}m)`
            : `[离线告警] ${s.name} 持续失联 ${mins} 分钟`,
          summary: isEn
            ? `Node remains offline (${mins}m without heartbeat, threshold ${Math.round(threshold / 60)}m)`
            : `节点仍处于离线状态（已连续 ${mins} 分钟无心跳，判定阈值 ${Math.round(threshold / 60)} 分钟）`,
          details: isEn
            ? [
                `Region: ${s.region_code} · ${s.region_label}`,
                `Last heartbeat: ${new Date((s.last_seen_at + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)} (UTC+8)`,
                `Note: Retrying previously deferred/muted offline notification`,
              ]
            : [
                `地区标签: ${s.region_code} · ${s.region_label}`,
                `最后心跳时间: ${new Date((s.last_seen_at + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)} (UTC+8)`,
                `说明: 上次告警因冷却或通道瞬时故障未送达，本次自动补发`,
              ],
          occurredAtSec: nowSec,
        });

        const isDisabled = res.channel === "disabled";
        const isQuiet = res.channel === "quiet_hours";
        const sent = res.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
        let detailMsg = `节点持续失联 ${mins} 分钟，自动补发离线告警。`;
        if (res.sent) {
          if (res.error) {
            detailMsg += `（${res.error}）`;
          }
        } else if (isQuiet) {
          detailMsg += "（处于夜间免打扰时段，将在时段结束后自动补发）";
        } else if (!isDisabled) {
          console.error(`[QuietPulse Alert Error][offline-retry][${s.id}]`, res.error);
          detailMsg += `（投递失败原因: ${res.error || "未知错误"}；将在下次冷却后重试）`;
        }

        await env.DB.prepare(
          `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
           VALUES (?, ?, ?, 'offline', 'critical', ?, ?, ?, ?)`
        )
          .bind(
            nowSec,
            s.id,
            s.name,
            `节点失联告警补发 (已失联 ${mins} 分钟)`,
            detailMsg,
            sent,
            res.channel
          )
          .run();

        if (sent === 1) {
          const mark = await env.DB.prepare(
            `UPDATE servers SET offline_notified = 1, last_alert_at = ?, updated_at = ? WHERE id = ? AND status = 'offline'`
          )
            .bind(nowSec, nowSec, s.id)
            .run();
          if ((mark.meta?.changes ?? 0) === 0) {
            await dispatchPairedRecoveryAfterRace(env, s, nowSec, mins);
          }
        } else {
          await env.DB.prepare(
            `UPDATE servers SET last_alert_at = ?, updated_at = ? WHERE id = ? AND status = 'offline'`
          )
            .bind(nowSec, nowSec, s.id)
            .run();
        }
      }
    }
  }

  // 2. Hourly rollup check (cursor-based via kv_meta so jitter never misses an hour)
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  const metaRows = await env.DB.prepare(
    "SELECT key, value FROM kv_meta WHERE key IN ('last_hourly_rollup', 'last_daily_maint', 'last_weekly_digest')"
  ).all<{ key: string; value: string }>();

  const metaMap = new Map(metaRows.results.map((r) => [r.key, r.value]));
  const lastRollupHour = Number(metaMap.get("last_hourly_rollup") || "0");
  let hourlyRolledUp = false;

  if (lastRollupHour < currentHourFloor) {
    // Look back 3 full hours before lastRollupHour so domestic 120-180 point (2-3h) late backfills
    // crossing multiple hour boundaries are always aggregated into metrics_hourly.
    const startTs =
      lastRollupHour > 0
        ? Math.max(currentHourFloor - 24 * 3600, lastRollupHour - 3 * 3600)
        : currentHourFloor - 24 * 3600;

    const rollupStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < servers.length; i += ROLLUP_SERVER_CHUNK_SIZE) {
      const chunkIds = servers.slice(i, i + ROLLUP_SERVER_CHUNK_SIZE).map((s) => s.id);
      const placeholders = chunkIds.map(() => "?").join(", ");
      rollupStmts.push(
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
           WHERE server_id IN (${placeholders}) AND ts >= ? AND ts < ?
           GROUP BY server_id, (ts / 3600) * 3600`
        ).bind(...chunkIds, startTs, currentHourFloor)
      );
    }

    rollupStmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('last_hourly_rollup', ?, ?)`
      ).bind(String(currentHourFloor), nowSec)
    );

    await env.DB.batch(rollupStmts);
    invalidateAllHistoryCache();
    hourlyRolledUp = true;
  }

  // 3. Daily maintenance (expiry reminders + retention cleanup, once per Asia/Shanghai calendar day after 09:00)
  const sh = toShanghaiParts(nowSec);
  const todayKey = `${sh.year}-${String(sh.month).padStart(2, "0")}-${String(sh.day).padStart(2, "0")}`;
  const lastDailyKey = metaMap.get("last_daily_maint") || "";
  const lastWeeklyKey = metaMap.get("last_weekly_digest") || "";
  let dailyMaintained = false;
  let weeklyDigestSent = false;

  if (lastDailyKey !== todayKey && sh.hour >= 9) {
    // Optional automatic expiry extension (runs before expiry reminders so renewed nodes don't trigger overdue alerts)
    for (const s of servers) {
      if (Number(s.auto_renew || 0) !== 1 || !(s.expiry_date || "").trim()) continue;
      const tzMin = normalizeTzOffsetMin(s.billing_tz_offset_min);
      const daysLeft = daysUntilExpiry(s.expiry_date, nowSec, tzMin);
      if (daysLeft === null || daysLeft >= 0) continue;

      const oldExpiry = s.expiry_date;
      const renewMonths = Math.max(0, Math.floor(Number(s.auto_renew_months ?? 1)));
      const rollingDays = normalizeBillingCycleDays(s.billing_cycle_days);
      let nextExpiry = oldExpiry;
      for (let step = 0; step < 12; step++) {
        nextExpiry =
          renewMonths > 0
            ? extendExpiryDateMonths(nextExpiry, renewMonths, nowSec, tzMin)
            : extendExpiryDateDays(nextExpiry, rollingDays, nowSec, tzMin);
        const rem = daysUntilExpiry(nextExpiry, nowSec, tzMin);
        if (rem !== null && rem >= 0) break;
      }
      if (nextExpiry !== oldExpiry) {
        const stepLabel =
          renewMonths > 0
            ? renewMonths === 12
              ? "+1 年"
              : `+${renewMonths} 个月`
            : `+${rollingDays} 天（滚动周期）`;
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE servers SET expiry_date = ?, expiry_alert_level = 0, updated_at = ? WHERE id = ? AND expiry_date = ?"
          ).bind(nextExpiry, nowSec, s.id, oldExpiry),
          env.DB.prepare(
            `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
             VALUES (?, ?, ?, 'expiry', 'info', ?, ?, 0, '')`
          ).bind(
            nowSec,
            s.id,
            s.name,
            `自动顺延到期日 (${oldExpiry} → ${nextExpiry})`,
            `已按配置自动顺延到期日（步长 ${stepLabel}）：${oldExpiry} → ${nextExpiry}，并重置续费提醒状态。`
          ),
        ]);
        s.expiry_date = nextExpiry;
        s.expiry_alert_level = 0;
      }
    }

    // Expiry reminders (7 days and 1 day, evaluated in vendor timezone; deferred while muted)
    for (const s of servers) {
      if (Number(s.muted_until || 0) > nowSec) continue;
      const daysLeft = daysUntilExpiry(
        s.expiry_date,
        nowSec,
        normalizeTzOffsetMin(s.billing_tz_offset_min)
      );
      if (daysLeft === null) continue;

      let targetLevel = 0;
      if (daysLeft <= 1 && daysLeft >= -1 && s.expiry_alert_level !== 1) {
        targetLevel = 1;
      } else if (daysLeft <= 7 && daysLeft > 1 && s.expiry_alert_level === 0) {
        targetLevel = 7;
      }

      if (targetLevel > 0) {
        const isEn = (await getNotifyCfg()).alertLocale === "en";
        const overdueDays = Math.abs(daysLeft);
        const expirySubject = isEn
          ? daysLeft > 0
            ? `[Renewal] ${s.name} expires in ${daysLeft}d (${s.expiry_date})`
            : daysLeft === 0
              ? `[Renewal] ${s.name} expires today (${s.expiry_date})`
              : `[Renewal] ${s.name} is ${overdueDays}d overdue (${s.expiry_date})`
          : daysLeft > 0
            ? `[续费提醒] ${s.name} 将于 ${daysLeft} 天后到期 (${s.expiry_date})`
            : daysLeft === 0
              ? `[续费提醒] ${s.name} 将于今日到期 (${s.expiry_date})`
              : `[续费提醒] ${s.name} 已逾期 ${overdueDays} 天 (${s.expiry_date})`;
        const expirySummary = isEn
          ? daysLeft > 0
            ? `Server expires on ${s.expiry_date} (${daysLeft} day(s) remaining)`
            : daysLeft === 0
              ? `Server expires today (${s.expiry_date}); please renew or decommission`
              : `Server passed expiry date ${s.expiry_date} (${overdueDays} day(s) overdue)`
          : daysLeft > 0
            ? `服务器距离到期日 ${s.expiry_date} 仅剩 ${daysLeft} 天`
            : daysLeft === 0
              ? `服务器到期日为今日 (${s.expiry_date})，请及时续费或确认停机`
              : `服务器已超过到期日 ${s.expiry_date}（逾期 ${overdueDays} 天）`;
        const expiryTitle =
          daysLeft > 0
            ? `续费到期提醒 (剩余 ${daysLeft} 天)`
            : daysLeft === 0
              ? "续费到期提醒 (今日到期)"
              : `续费到期提醒 (已逾期 ${overdueDays} 天)`;

        const res = await dispatchAlert(env, {
          serverId: s.id,
          serverName: s.name,
          severity: targetLevel === 1 ? "critical" : "warn",
          subject: expirySubject,
          summary: expirySummary,
          details: isEn
            ? [
                `Expiry date: ${s.expiry_date}`,
                `Price label: ${s.price_label || "N/A"}`,
                `Region: ${s.region_code} · ${s.region_label}`,
              ]
            : [
                `到期日期: ${s.expiry_date}`,
                `价格备注: ${s.price_label || "未填写"}`,
                `地区标签: ${s.region_code} · ${s.region_label}`,
              ],
          occurredAtSec: nowSec,
        });

        const isDisabled = res.channel === "disabled";
        const isQuiet = res.channel === "quiet_hours";
        const notifiedVal = res.sent ? 1 : isDisabled || isQuiet ? 0 : -1;
        let detailMsg = `到期日 ${s.expiry_date}${s.price_label ? `，续费参考 ${s.price_label}` : ""}。`;
        if (isDisabled) {
          detailMsg += "（全局告警推送已关闭，静默归档）";
        } else if (isQuiet) {
          detailMsg += "（处于夜间免打扰时段，静默归档）";
        } else if (res.sent) {
          if (res.error) {
            detailMsg += `（${res.error}）`;
          }
        } else {
          console.error(`[QuietPulse Alert Error][expiry][${s.id}]`, res.error);
          detailMsg += `（投递失败原因: ${res.error || "未知错误"}；明日巡检将自动重试）`;
        }

        const expiryStmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel)
             VALUES (?, ?, ?, 'expiry', ?, ?, ?, ?, ?)`
          ).bind(
            nowSec,
            s.id,
            s.name,
            targetLevel === 1 ? "critical" : "warn",
            expiryTitle,
            detailMsg,
            notifiedVal,
            res.channel
          ),
        ];

        // Only advance expiry_alert_level if delivery succeeded or notifications are disabled/quiet
        if (res.sent || isDisabled || isQuiet) {
          expiryStmts.push(
            env.DB.prepare(
              "UPDATE servers SET expiry_alert_level = ?, updated_at = ? WHERE id = ?"
            ).bind(targetLevel, nowSec, s.id)
          );
        }

        await env.DB.batch(expiryStmts);
      }
    }

    // Prune expired single-use enrollment tokens & ALL abandoned Passkey challenges in kv_meta
    const enrollRows = await env.DB.prepare(
      "SELECT key, value FROM kv_meta WHERE key >= 'enroll:' AND key < 'enroll;'"
    ).all<{ key: string; value: string }>();
    const expiredMetaStmts: D1PreparedStatement[] = [
      buildPruneExpiredPasskeyChallengesStmt(env, nowSec),
    ];
    for (const row of enrollRows.results) {
      try {
        const rec = JSON.parse(row.value) as { expires_at?: number };
        if (!rec.expires_at || rec.expires_at <= nowSec) {
          expiredMetaStmts.push(env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(row.key));
        }
      } catch {
        expiredMetaStmts.push(env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(row.key));
      }
    }

    // Primary-key range retention purge (zero secondary index write amplification!)
    const rawCutoff = nowSec - RAW_RETENTION_SEC;
    const hourlyCutoff = nowSec - HOURLY_RETENTION_SEC;
    const purgeStmts: D1PreparedStatement[] = [];
    for (const s of servers) {
      purgeStmts.push(
        env.DB.prepare("DELETE FROM metrics_raw WHERE server_id = ? AND ts < ?").bind(
          s.id,
          rawCutoff
        )
      );
      purgeStmts.push(
        env.DB.prepare("DELETE FROM metrics_hourly WHERE server_id = ? AND hour_ts < ?").bind(
          s.id,
          hourlyCutoff
        )
      );
    }

    await env.DB.batch([
      ...purgeStmts,
      env.DB.prepare("DELETE FROM billing_cycle_history WHERE archived_at < ?").bind(
        nowSec - BILLING_ARCHIVE_RETENTION_SEC
      ),
      env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(nowSec - EVENTS_RETENTION_SEC),
      ...expiredMetaStmts,
      env.DB.prepare(
        "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('last_daily_maint', ?, ?)"
      ).bind(todayKey, nowSec),
    ]);
    dailyMaintained = true;

    // Weekly fleet health & renewal digest (fires once per Monday calendar week in Asia/Shanghai when enabled)
    const shDateUtc = new Date(Date.UTC(sh.year, sh.month - 1, sh.day));
    const dayOfWeek = shDateUtc.getUTCDay(); // 0=Sun, 1=Mon
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    const mondayUtc = new Date(shDateUtc.getTime() - daysSinceMonday * 86400000);
    const weekMondayKey = `${mondayUtc.getUTCFullYear()}-${String(mondayUtc.getUTCMonth() + 1).padStart(2, "0")}-${String(mondayUtc.getUTCDate()).padStart(2, "0")}`;

    if (dayOfWeek === 1 && lastWeeklyKey !== weekMondayKey && servers.length > 0) {
      const cfg = await getNotifyCfg();
      if (cfg.enabled && cfg.weeklyDigestEnabled) {
        const digestRes = await dispatchWeeklyHealthDigest(env, servers, nowSec, false);
        if (digestRes.sent) {
          weeklyDigestSent = true;
          await env.DB.prepare(
            "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('last_weekly_digest', ?, ?)"
          )
            .bind(weekMondayKey, nowSec)
            .run();
        }
      }
    }
  }

  return { offlineTriggered, hourlyRolledUp, dailyMaintained, weeklyDigestSent };
}
