import { bytesPerTrafficGB, fmtGB, fmtRate, fmtTimeCN, trafficUnitLabel } from "./format";
import { tr } from "./i18n";
import type { HistoryPoint, SparkPoint } from "./types";

export function buildRadialGaugeSvg(pctVal: number, strokeVar: string): string {
  const clamped = Math.max(0, Math.min(100, pctVal || 0));
  const r = 16;
  const circ = 2 * Math.PI * r;
  const dash = (clamped / 100) * circ;
  return `
    <svg viewBox="0 0 42 42" class="qp-ring-svg" aria-hidden="true">
      <circle cx="21" cy="21" r="${r}" fill="none" stroke="var(--border-strong)" stroke-width="4" opacity="0.45"/>
      <circle cx="21" cy="21" r="${r}" fill="none" stroke="${strokeVar}" stroke-width="4"
        stroke-linecap="round"
        stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}"
        transform="rotate(-90 21 21)"/>
    </svg>
  `;
}

export function buildCardSparklineSvg(serverId: string, pts: SparkPoint[], isOffline: boolean): string {
  const w = 300;
  const h = 30;
  if (!pts || pts.length < 2) {
    return `
      <svg viewBox="0 0 ${w} ${h}" class="qp-spark-svg" aria-hidden="true">
        <line x1="0" y1="${h - 4}" x2="${w}" y2="${h - 4}" stroke="var(--border-strong)" stroke-dasharray="3 3"/>
      </svg>
    `;
  }

  const vals = pts.map((p) => Math.max(1, Math.min(100, p.c)));
  const maxV = Math.max(25, ...vals);
  const coords = vals.map((v, i) => {
    const x = (i / (vals.length - 1)) * w;
    const y = h - 3 - (v / maxV) * (h - 7);
    return [x, y] as const;
  });

  const linePts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const areaPts = `0,${h} ${linePts} ${w},${h}`;
  const strokeColor = isOffline ? "var(--c-rose)" : "var(--c-cyan)";
  const gradId = `spg-${serverId.replace(/[^a-z0-9_-]/gi, "").replace(/-/g, "_")}`;

  return `
    <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="qp-spark-svg" aria-hidden="true">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.0"/>
        </linearGradient>
      </defs>
      <polygon points="${areaPts}" fill="url(#${gradId})"/>
      <polyline points="${linePts}" fill="none" stroke="${strokeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
}

export function renderInteractiveCpuChart(
  box: HTMLElement,
  readout: HTMLElement,
  pts: HistoryPoint[],
  includeDate: boolean
): void {
  if (!pts || pts.length === 0) {
    box.innerHTML = `<div class="qp-muted-xs">${tr("当前时间跨度暂无历史采样点", "No historical samples in this time window")}</div>`;
    const emptyMsg = tr("暂无数据", "No data");
    readout.textContent = emptyMsg;
    readout.title = emptyMsg;
    return;
  }

  const w = 520;
  const h = 195;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const xAt = (i: number) =>
    pts.length === 1 ? padL + pw / 2 : padL + (i / (pts.length - 1)) * pw;
  const yAt = (pct: number) => padT + ph - (Math.max(0, Math.min(100, pct)) / 100) * ph;

  const cpuPoly = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.cpu_avg).toFixed(1)}`).join(" ");
  const memPoly = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.mem_avg).toFixed(1)}`).join(" ");
  const cpuArea = `${xAt(0).toFixed(1)},${padT + ph} ${cpuPoly} ${xAt(pts.length - 1).toFixed(1)},${padT + ph}`;

  const tStart = fmtTimeCN(pts[0].bucket_ts, includeDate);
  const tMid = fmtTimeCN(pts[Math.floor(pts.length / 2)].bucket_ts, includeDate);
  const tEnd = fmtTimeCN(pts[pts.length - 1].bucket_ts, includeDate);

  const peakCpu = Math.max(...pts.map((p) => p.cpu_max || p.cpu_avg)).toFixed(1);
  const latestPt = pts[pts.length - 1];
  const defaultCpuSummary = tr(
    `当前 CPU ${latestPt.cpu_avg}% (区间峰值 ${peakCpu}%) · 内存 ${latestPt.mem_avg}%`,
    `Latest CPU ${latestPt.cpu_avg}% (Peak ${peakCpu}%) · RAM ${latestPt.mem_avg}%`
  );
  readout.textContent = defaultCpuSummary;
  readout.title = defaultCpuSummary;

  box.innerHTML = `
    <svg id="svg-cpu-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${tr("CPU 与内存历史占用率面积图", "CPU and memory usage history area chart")}">
      <defs>
        <linearGradient id="modal-cpu-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--c-cyan)" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="var(--c-cyan)" stop-opacity="0.0"/>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph / 2}" x2="${w - padR}" y2="${padT + ph / 2}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph}" x2="${w - padR}" y2="${padT + ph}" stroke="var(--border-strong)"/>
      <text x="${padL - 6}" y="${padT + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">100%</text>
      <text x="${padL - 6}" y="${padT + ph / 2 + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">50%</text>
      <text x="${padL - 6}" y="${padT + ph + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">0%</text>

      <polygon points="${cpuArea}" fill="url(#modal-cpu-grad)"/>
      <polyline points="${memPoly}" fill="none" stroke="var(--c-violet)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <polyline points="${cpuPoly}" fill="none" stroke="var(--c-cyan)" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>

      <line id="cpu-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + ph}" stroke="var(--fg-muted)" stroke-dasharray="2 2" visibility="hidden"/>
      <circle id="cpu-dot" cx="0" cy="0" r="4" fill="var(--c-cyan)" visibility="hidden"/>
      <circle id="mem-dot" cx="0" cy="0" r="4" fill="var(--c-violet)" visibility="hidden"/>

      <text x="${padL}" y="${h - 6}" font-size="12" text-anchor="start" fill="var(--fg-muted)">${tStart}</text>
      <text x="${padL + pw / 2}" y="${h - 6}" font-size="12" text-anchor="middle" fill="var(--fg-muted)">${tMid}</text>
      <text x="${w - padR}" y="${h - 6}" font-size="12" text-anchor="end" fill="var(--fg-muted)">${tEnd}</text>
    </svg>
  `;

  const svg = document.getElementById("svg-cpu-chart") as SVGSVGElement | null;
  const hair = document.getElementById("cpu-crosshair");
  const cDot = document.getElementById("cpu-dot");
  const mDot = document.getElementById("mem-dot");
  if (!svg || !hair || !cDot || !mDot) return;

  svg.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * w;
    const ratio = Math.max(0, Math.min(1, (relX - padL) / pw));
    const idx = Math.round(ratio * (pts.length - 1));
    const p = pts[idx];
    if (!p) return;

    const cx = xAt(idx).toFixed(1);
    hair.setAttribute("x1", cx);
    hair.setAttribute("x2", cx);
    hair.setAttribute("visibility", "visible");

    cDot.setAttribute("cx", cx);
    cDot.setAttribute("cy", yAt(p.cpu_avg).toFixed(1));
    cDot.setAttribute("visibility", "visible");

    mDot.setAttribute("cx", cx);
    mDot.setAttribute("cy", yAt(p.mem_avg).toFixed(1));
    mDot.setAttribute("visibility", "visible");

    const txt = tr(
      `[${fmtTimeCN(p.bucket_ts, true)}] CPU均值 ${p.cpu_avg}% (峰 ${p.cpu_max}%) · 内存 ${p.mem_avg}% · 磁盘 ${p.disk_pct}%`,
      `[${fmtTimeCN(p.bucket_ts, true)}] CPU ${p.cpu_avg}% (Peak ${p.cpu_max}%) · RAM ${p.mem_avg}% · Disk ${p.disk_pct}%`
    );
    readout.textContent = txt;
    readout.title = txt;
  });

  svg.addEventListener("pointerleave", () => {
    hair.setAttribute("visibility", "hidden");
    cDot.setAttribute("visibility", "hidden");
    mDot.setAttribute("visibility", "hidden");
    readout.textContent = defaultCpuSummary;
    readout.title = defaultCpuSummary;
  });
}

export function renderInteractiveTrafficChart(
  box: HTMLElement,
  readout: HTMLElement,
  pts: HistoryPoint[],
  includeDate: boolean,
  unitBase: 1000 | 1024 = 1024
): void {
  if (!pts || pts.length === 0) {
    box.innerHTML = `<div class="qp-muted-xs">${tr("当前时间跨度暂无流量分桶数据", "No traffic bucket data in this time window")}</div>`;
    const emptyMsg = tr("暂无数据", "No data");
    readout.textContent = emptyMsg;
    readout.title = emptyMsg;
    return;
  }

  const w = 520;
  const h = 195;
  const padL = 58;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const gbUnit = bytesPerTrafficGB(unitBase);
  const mbUnit = unitBase === 1000 ? 1_000_000 : 1024 ** 2;
  const gbLabel = trafficUnitLabel(unitBase);
  const mbLabel = unitBase === 1000 ? "MB" : "MiB";

  const totals = pts.map((p) => (p.rx_bytes || 0) + (p.tx_bytes || 0));
  const maxBytes = Math.max(mbUnit * 10, ...totals);
  const useGB = maxBytes >= gbUnit;
  const unitDiv = useGB ? gbUnit : mbUnit;
  const unitName = useGB ? gbLabel : mbLabel;

  const sumRx = pts.reduce((a, p) => a + (p.rx_bytes || 0), 0);
  const sumTx = pts.reduce((a, p) => a + (p.tx_bytes || 0), 0);
  const defaultSummary = tr(
    `区间累计 ↓${fmtGB(sumRx, unitBase)} ${gbLabel} · ↑${fmtGB(sumTx, unitBase)} ${gbLabel} (合计 ${fmtGB(sumRx + sumTx, unitBase)} ${gbLabel})`,
    `Window Sum ↓${fmtGB(sumRx, unitBase)} ${gbLabel} · ↑${fmtGB(sumTx, unitBase)} ${gbLabel} (Total ${fmtGB(sumRx + sumTx, unitBase)} ${gbLabel})`
  );
  readout.textContent = defaultSummary;
  readout.title = defaultSummary;

  const step = pw / pts.length;
  const barW = Math.max(2.5, Math.min(18, step * 0.68));

  const barsSvg = pts
    .map((p, i) => {
      const rxH = ((p.rx_bytes || 0) / maxBytes) * ph;
      const txH = ((p.tx_bytes || 0) / maxBytes) * ph;
      const x = padL + i * step + (step - barW) / 2;
      const yRx = padT + ph - rxH;
      const yTx = yRx - txH;
      return `
        <g data-bar-idx="${i}">
          <rect x="${x.toFixed(1)}" y="${yRx.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, rxH).toFixed(1)}" rx="1.5" fill="var(--c-emerald)"/>
          <rect x="${x.toFixed(1)}" y="${yTx.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, txH).toFixed(1)}" rx="1.5" fill="var(--c-indigo)"/>
        </g>
      `;
    })
    .join("");

  const tStart = fmtTimeCN(pts[0].bucket_ts, includeDate);
  const tMid = fmtTimeCN(pts[Math.floor(pts.length / 2)].bucket_ts, includeDate);
  const tEnd = fmtTimeCN(pts[pts.length - 1].bucket_ts, includeDate);

  box.innerHTML = `
    <svg id="svg-net-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${tr("分时段上下行流量堆叠柱状图", "Inbound and outbound traffic stacked bar chart")}">
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph / 2}" x2="${w - padR}" y2="${padT + ph / 2}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph}" x2="${w - padR}" y2="${padT + ph}" stroke="var(--border-strong)"/>
      <rect id="net-hover-band" x="0" y="${padT}" width="${step.toFixed(1)}" height="${ph}" rx="3" fill="var(--c-cyan)" fill-opacity="0.12" visibility="hidden"/>
      <text x="${padL - 6}" y="${padT + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">${(maxBytes / unitDiv).toFixed(1)}${unitName}</text>
      <text x="${padL - 6}" y="${padT + ph / 2 + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">${(maxBytes / unitDiv / 2).toFixed(1)}${unitName}</text>
      <text x="${padL - 6}" y="${padT + ph + 4}" font-size="12" text-anchor="end" fill="var(--fg-muted)">0</text>
      ${barsSvg}
      <text x="${padL}" y="${h - 6}" font-size="12" text-anchor="start" fill="var(--fg-muted)">${tStart}</text>
      <text x="${padL + pw / 2}" y="${h - 6}" font-size="12" text-anchor="middle" fill="var(--fg-muted)">${tMid}</text>
      <text x="${w - padR}" y="${h - 6}" font-size="12" text-anchor="end" fill="var(--fg-muted)">${tEnd}</text>
    </svg>
  `;

  const svg = document.getElementById("svg-net-chart") as SVGSVGElement | null;
  const hoverBand = document.getElementById("net-hover-band");
  if (!svg) return;

  svg.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * w;
    const idx = Math.max(0, Math.min(pts.length - 1, Math.floor(((relX - padL) / pw) * pts.length)));
    const p = pts[idx];
    if (!p) return;
    if (hoverBand) {
      hoverBand.setAttribute("x", (padL + idx * step).toFixed(1));
      hoverBand.setAttribute("visibility", "visible");
    }
    const rxStr = ((p.rx_bytes || 0) / unitDiv).toFixed(2);
    const txStr = ((p.tx_bytes || 0) / unitDiv).toFixed(2);
    const txt = tr(
      `[${fmtTimeCN(p.bucket_ts, true)}] ↓${rxStr} ${unitName} · ↑${txStr} ${unitName} · 峰值速率 ${fmtRate((p.rx_rate_bps || 0) + (p.tx_rate_bps || 0))}`,
      `[${fmtTimeCN(p.bucket_ts, true)}] ↓${rxStr} ${unitName} · ↑${txStr} ${unitName} · Peak ${fmtRate((p.rx_rate_bps || 0) + (p.tx_rate_bps || 0))}`
    );
    readout.textContent = txt;
    readout.title = txt;
  });

  svg.addEventListener("pointerleave", () => {
    if (hoverBand) hoverBand.setAttribute("visibility", "hidden");
    readout.textContent = defaultSummary;
    readout.title = defaultSummary;
  });
}
