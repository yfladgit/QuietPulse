import { esc, fmtTimeCN } from "./format";
import { tr } from "./i18n";
import { $, appState, shellHooks } from "./state";
import type { EventRecord } from "./types";

export function syncEventNodeFilterOptions(): void {
  const sel = document.getElementById("ev-node-filter") as HTMLSelectElement | null;
  if (!sel) return;
  const prev = appState.activeEventNode;
  const opts = [
    `<option value="all">${tr("全部节点", "All nodes")}</option>`,
    ...appState.serversCache.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`),
  ];
  sel.innerHTML = opts.join("");
  if (prev !== "all" && appState.serversCache.some((s) => s.id === prev)) {
    sel.value = prev;
  } else {
    appState.activeEventNode = "all";
    sel.value = "all";
  }
}

export function eventDayBucket(tsSec: number, nowSec: number): "today" | "yesterday" | "earlier" {
  const dayOf = (s: number) => Math.floor((s + 8 * 3600) / 86400);
  const diff = dayOf(nowSec) - dayOf(tsSec);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return "earlier";
}

export async function loadAndRenderEvents(): Promise<void> {
  syncEventNodeFilterOptions();
  const tbody = $("events-tbody");
  const reqId = ++appState.eventsRequestSeq;
  if (!tbody.children.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--fg-muted);">${tr("加载中…", "Loading…")}</td></tr>`;
  }
  try {
    const resp = await fetch(
      `/api/v1/events?category=${encodeURIComponent(appState.activeEventCat)}&limit=120`
    );
    if (reqId !== appState.eventsRequestSeq) return;
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
      return;
    }
    if (!resp.ok) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--warn-fg);">${tr(`加载失败 (HTTP ${resp.status})`, `Failed to load (HTTP ${resp.status})`)}</td></tr>`;
      return;
    }
    const data = (await resp.json()) as { ok: boolean; events: EventRecord[] };
    if (reqId !== appState.eventsRequestSeq) return;

    const list = (data.events || []).filter(
      (e) => appState.activeEventNode === "all" || e.server_id === appState.activeEventNode
    );

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2.5rem; color: var(--fg-muted);">${tr("暂无匹配记录", "No matching events")}</td></tr>`;
      return;
    }

    const catLabel: Record<string, [string, string]> = {
      offline: ["离线", "Offline"],
      recovery: ["恢复", "Recovered"],
      jitter_healed: ["抖动", "Jitter"],
      traffic: ["流量", "Traffic"],
      resource: ["资源", "Resource"],
      expiry: ["续费", "Renewal"],
      reboot: ["重启", "Reboot"],
      system: ["系统", "System"],
    };
    const bucketLabel: Record<"today" | "yesterday" | "earlier", [string, string]> = {
      today: ["今天", "Today"],
      yesterday: ["昨天", "Yesterday"],
      earlier: ["更早", "Earlier"],
    };

    let lastBucket = "";
    const rows: string[] = [];
    for (const e of list) {
      const bucket = eventDayBucket(e.ts, appState.serverTimeSec);
      if (bucket !== lastBucket) {
        lastBucket = bucket;
        const [zhB, enB] = bucketLabel[bucket];
        rows.push(`<tr class="qp-ev-group-row"><td colspan="5">${tr(zhB, enB)}</td></tr>`);
      }

      const mailText =
        e.notified === 1
          ? `<span class="qp-txt-ok" title="${esc(e.notify_channel)}">${tr("已推送", "Sent")}</span> <span class="qp-muted-xs">${esc(e.notify_channel.split(/[,\s]+/).filter(Boolean).join(" · "))}</span>`
          : e.notified === -1
            ? `<span class="qp-txt-bad" title="${esc(e.notify_channel)}">${tr("失败", "Failed")}</span>`
            : e.notify_channel === "quiet_hours"
              ? `<span class="qp-muted-xs" title="${tr("免打扰时段内仅记日志不外发", "Suppressed by Quiet Hours (logged only)")}">${tr("免打扰", "Quiet")}</span>`
              : `<span class="qp-muted-xs">${tr("仅记录", "Logged")}</span>`;

      const pair = catLabel[e.category] || [e.category, e.category];
      const sevClass =
        e.severity === "critical"
          ? "crit"
          : e.severity === "warn"
            ? "warn"
            : e.severity === "ok"
              ? "ok"
              : "info";

      rows.push(`
        <tr>
          <td data-label="${tr("时间", "Time")}" class="qp-mono qp-muted-cell" style="white-space: nowrap;">${fmtTimeCN(e.ts, bucket === "earlier")}</td>
          <td data-label="${tr("节点", "Node")}" style="font-weight: 600; white-space: nowrap;">${esc(e.server_name)}</td>
          <td data-label="${tr("类型", "Type")}" style="white-space: nowrap;">
            <span class="qp-ev-tag ${sevClass}">${tr(pair[0], pair[1])}</span>
          </td>
          <td data-label="${tr("详情", "Details")}" class="qp-event-detail-cell"><strong class="qp-ev-title">${esc(e.title)}</strong><span class="qp-ev-detail">${esc(e.detail)}</span></td>
          <td data-label="${tr("推送", "Delivery")}" class="num" style="white-space: nowrap;">${mailText}</td>
        </tr>
      `);
    }
    tbody.innerHTML = rows.join("");
  } catch {
    if (reqId !== appState.eventsRequestSeq) return;
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 2rem; color: var(--warn-fg);">${tr("网络异常，加载失败", "Network error")}</td></tr>`;
  }
}

export function wireEventsPanel(): void {
  // Event category pills, node filter & manual cron trigger
  document.querySelectorAll<HTMLButtonElement>(".ev-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.activeEventCat = btn.dataset.evcat || "all";
      document.querySelectorAll(".ev-pill").forEach((b) => b.classList.toggle("active", b === btn));
      void loadAndRenderEvents();
    });
  });

  document.getElementById("ev-node-filter")?.addEventListener("change", (ev) => {
    appState.activeEventNode = (ev.target as HTMLSelectElement).value || "all";
    void loadAndRenderEvents();
  });

  $("btn-run-cron").addEventListener("click", async () => {
    const btn = $("btn-run-cron") as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = tr("巡检中…", "Running…");
    try {
      await fetch("/api/v1/cron/run", { method: "POST" });
      await shellHooks.refreshOverview();
      await loadAndRenderEvents();
      btn.textContent = tr("✓ 已完成", "✓ Done");
    } catch {
      btn.textContent = tr("⚠ 执行失败", "⚠ Failed");
    } finally {
      btn.disabled = false;
      setTimeout(() => (btn.textContent = tr("立即巡检", "Run Check")), 1800);
    }
  });
}
