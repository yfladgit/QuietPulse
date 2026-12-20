import {
  computeBillingCycleKey,
  daysUntilExpiry,
  normalizeTzOffsetMin,
  toShanghaiParts,
} from "./billing";
import { dispatchAlert, loadRuntimeNotifySettings, type RuntimeNotifySettings } from "./notify";
import type { Env, ServerRow } from "./types";

const RAW_RETENTION_SEC = 8 * 86400; // 8 days of 1m raw samples (covers full 7d chart)
const HOURLY_RETENTION_SEC = 180 * 86400; // 180 days of 1h aggregates (exceeds 1-3 month requirement)
const EVENTS_RETENTION_SEC = 365 * 86400; // 1 year of event logs
const ROLLUP_SERVER_CHUNK_SIZE = 50; // Keeps IN (...) + 2 time bounds safely under D1 100 bind param limit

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

  const recRes = await dispatchAlert(env, {
    serverId: s.id,
    serverName: s.name,
    severity: "ok",
    subject: `[恢复] ${s.name} 已恢复在线 (瞬时抖动约 ${offlineMins} 分钟)`,
    summary: "离线告警发出瞬间节点已恢复心跳并重新在线（并发窗口自动补发恢复通知）",
    details: [
      `地区标签: ${s.region_code} · ${s.region_label}`,
      `恢复说明: 节点心跳在离线告警投递期间抵达，已自动闭合告警/恢复通知对`,
    ],
    occurredAtSec: nowSec,
  });

  const isDisabled = recRes.channel === "disabled";
  const notifiedVal = recRes.sent ? 1 : isDisabled ? 0 : -1;
  let detailMsg = "离线告警发出期间节点已抢先恢复在线，Cron 自动补发成对恢复通知以闭合告警闭环。";
  if (isDisabled) {
    detailMsg += "（全局告警推送已关闭，恢复事件静默归档）";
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
    // Optimistic lock `AND current_cycle_key = ?` prevents wiping new-cycle traffic already written at reset midnight
    const tzOffsetMin = normalizeTzOffsetMin(s.billing_tz_offset_min);
    const expectedCycle = computeBillingCycleKey(nowSec, s.billing_reset_day, tzOffsetMin);
    if (s.current_cycle_key && s.current_cycle_key !== expectedCycle) {
      await env.DB.prepare(
        `UPDATE servers
         SET current_cycle_key = ?, cycle_rx_bytes = 0, cycle_tx_bytes = 0, traffic_alert_level = 0, updated_at = ?
         WHERE id = ? AND current_cycle_key = ?`
      )
        .bind(expectedCycle, nowSec, s.id, s.current_cycle_key)
        .run();
    }

    // Offline edge transition: online -> offline (optimistic lock prevents racing with incoming heartbeat)
    if (s.status === "online" && s.last_seen_at > 0) {
      const elapsed = nowSec - s.last_seen_at;
      const threshold = Math.max(60, s.offline_threshold_sec || 180);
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
        const shouldNotify = nowSec - (s.last_alert_at || 0) >= cooldownSec;

        let sent = 0;
        let channel = "";
        let eventDetail = `连续 ${mins} 分钟无上报，状态跃迁 online → offline。`;
        if (shouldNotify) {
          const res = await dispatchAlert(env, {
            serverId: s.id,
            serverName: s.name,
            severity: "critical",
            subject: `[离线告警] ${s.name} 已失联 ${mins} 分钟`,
            summary: `连续 ${mins} 分钟未收到心跳上报（判定阈值 ${Math.round(threshold / 60)} 分钟）`,
            details: [
              `地区标签: ${s.region_code} · ${s.region_label}`,
              `最后心跳时间: ${new Date((s.last_seen_at + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)} (UTC+8)`,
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
          // If a delayed heartbeat restored the node to 'online' during the external email I/O window,
          // ingest.ts saw offline_notified=0 and skipped recovery email -> close the loop right here!
          if ((mark.meta?.changes ?? 0) === 0) {
            await dispatchPairedRecoveryAfterRace(env, s, nowSec, mins);
          }
        } else if (sent === -1 || channel === "disabled") {
          // Record attempt timestamp so failed/disabled delivery backs off for `cooldownSec` before retrying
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
      s.last_seen_at > 0 &&
      nowSec - (s.last_alert_at || 0) >= cooldownSec
    ) {
      // Transient failure / post-cooldown retry: if the node is STILL offline and never got an alert delivered,
      // retry once per cooldown window (only when notifications are enabled).
      const cfg = await getNotifyCfg();
      if (cfg.enabled) {
        const elapsed = Math.max(0, nowSec - s.last_seen_at);
        const mins = Math.round(elapsed / 60);
        const threshold = Math.max(60, s.offline_threshold_sec || 180);
        const res = await dispatchAlert(env, {
          serverId: s.id,
          serverName: s.name,
          severity: "critical",
          subject: `[离线告警] ${s.name} 持续失联 ${mins} 分钟`,
          summary: `节点仍处于离线状态（已连续 ${mins} 分钟无心跳，判定阈值 ${Math.round(threshold / 60)} 分钟）`,
          details: [
            `地区标签: ${s.region_code} · ${s.region_label}`,
            `最后心跳时间: ${new Date((s.last_seen_at + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)} (UTC+8)`,
            `说明: 上次告警因冷却或通道瞬时故障未送达，本次自动补发`,
          ],
          occurredAtSec: nowSec,
        });

        const isDisabled = res.channel === "disabled";
        const sent = res.sent ? 1 : isDisabled ? 0 : -1;
        let detailMsg = `节点持续失联 ${mins} 分钟，自动补发离线告警。`;
        if (res.sent) {
          if (res.error) {
            detailMsg += `（${res.error}）`;
          }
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
    "SELECT key, value FROM kv_meta WHERE key IN ('last_hourly_rollup', 'last_daily_maint')"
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
    hourlyRolledUp = true;
  }

  // 3. Daily maintenance (expiry reminders + retention cleanup, once per Asia/Shanghai calendar day after 09:00)
  const sh = toShanghaiParts(nowSec);
  const todayKey = `${sh.year}-${String(sh.month).padStart(2, "0")}-${String(sh.day).padStart(2, "0")}`;
  const lastDailyKey = metaMap.get("last_daily_maint") || "";
  let dailyMaintained = false;

  if (lastDailyKey !== todayKey && sh.hour >= 9) {
    // Expiry reminders (7 days and 1 day, evaluated in vendor timezone)
    for (const s of servers) {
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
        const overdueDays = Math.abs(daysLeft);
        const expirySubject =
          daysLeft > 0
            ? `[续费提醒] ${s.name} 将于 ${daysLeft} 天后到期 (${s.expiry_date})`
            : daysLeft === 0
              ? `[续费提醒] ${s.name} 将于今日到期 (${s.expiry_date})`
              : `[续费提醒] ${s.name} 已逾期 ${overdueDays} 天 (${s.expiry_date})`;
        const expirySummary =
          daysLeft > 0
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
          details: [
            `到期日期: ${s.expiry_date}`,
            `价格备注: ${s.price_label || "未填写"}`,
            `地区标签: ${s.region_code} · ${s.region_label}`,
          ],
          occurredAtSec: nowSec,
        });

        const isDisabled = res.channel === "disabled";
        const notifiedVal = res.sent ? 1 : isDisabled ? 0 : -1;
        let detailMsg = `到期日 ${s.expiry_date}${s.price_label ? `，续费参考 ${s.price_label}` : ""}。`;
        if (isDisabled) {
          detailMsg += "（全局告警推送已关闭，静默归档）";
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

        // Only advance expiry_alert_level if delivery succeeded or notifications are disabled
        if (res.sent || isDisabled) {
          expiryStmts.push(
            env.DB.prepare(
              "UPDATE servers SET expiry_alert_level = ?, updated_at = ? WHERE id = ?"
            ).bind(targetLevel, nowSec, s.id)
          );
        }

        await env.DB.batch(expiryStmts);
      }
    }

    // Prune expired single-use enrollment tokens left in kv_meta
    const enrollRows = await env.DB.prepare(
      "SELECT key, value FROM kv_meta WHERE key LIKE 'enroll:%'"
    ).all<{ key: string; value: string }>();
    const expiredEnrollStmts: D1PreparedStatement[] = [];
    for (const row of enrollRows.results) {
      try {
        const rec = JSON.parse(row.value) as { expires_at?: number };
        if (!rec.expires_at || rec.expires_at <= nowSec) {
          expiredEnrollStmts.push(env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(row.key));
        }
      } catch {
        expiredEnrollStmts.push(env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(row.key));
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
      env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(nowSec - EVENTS_RETENTION_SEC),
      ...expiredEnrollStmts,
      env.DB.prepare(
        "INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('last_daily_maint', ?, ?)"
      ).bind(todayKey, nowSec),
    ]);
    dailyMaintained = true;
  }

  return { offlineTriggered, hourlyRolledUp, dailyMaintained };
}
