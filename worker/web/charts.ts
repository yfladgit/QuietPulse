import { bytesPerTrafficGB, fmtGB, fmtRate, fmtTimeCN, trafficUnitLabel } from "./format";
import { tr } from "./i18n";
import type { HistoryPoint, SparkPoint } from "./types";

export function buildRadialGaugeSvg(pctVal: number, strokeVar: string): string {
  const clamped = Math.max(0, Math.min(100, pctVal || 0));
  const r = 16;
  const circ = 2 * Math.PI * r;
  const dash = clamped > 0 ? Math.max((clamped / 100) * circ, 1.5) : 0;
  return `
    <svg viewBox="0 0 42 42" class="qp-ring-svg" aria-hidden="true">
      <circle cx="21" cy="21" r="${r}" fill="none" stroke="var(--ring-track)" stroke-width="3.5"/>
      <circle cx="21" cy="21" r="${r}" fill="none" stroke="${strokeVar}" stroke-width="3.5"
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
          <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.16"/>
          <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.0"/>
        </linearGradient>
      </defs>
      <polygon points="${areaPts}" fill="url(#${gradId})"/>
      <polyline points="${linePts}" fill="none" stroke="${strokeColor}" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
}

function niceCeiling(val: number): number {
  if (!(val > 0) || !Number.isFinite(val)) return 10;
  const exp = Math.floor(Math.log10(val));
  const mag = 10 ** exp;
  const norm = val / mag;
  const mult =
    norm <= 1 ? 1 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 4 ? 4 : norm <= 5 ? 5 : norm <= 8 ? 8 : 10;
  return mult * mag;
}

function fmtAxisNum(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return n >= 10 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, "");
}

export function renderInteractiveCpuChart(
  box: HTMLElement,
  readout: HTMLElement,
  pts: HistoryPoint[],
  includeDate: boolean,
  scale: "fixed" | "auto" = "fixed"
): void {
  if (!pts || pts.length === 0) {
    box.innerHTML = `<div class="qp-muted-xs">${tr("当前时间跨度暂无历史采样点", "No historical samples in this time window")}</div>`;
    const emptyMsg = tr("暂无数据", "No data");
    readout.textContent = emptyMsg;
    readout.title = emptyMsg;
    return;
  }

  const w = Math.max(320, Math.round(box.clientWidth || 460));
  const h = 180;
  const padL = 40;
  const padR = 12;
  const padT = 14;
  const padB = 24;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const peakSeries = Math.max(
    ...pts.map((p) => Math.max(p.cpu_max || p.cpu_avg || 0, p.mem_avg || 0))
  );
  const yMax =
    scale === "auto"
      ? Math.min(100, Math.max(20, Math.ceil((peakSeries * 1.2) / 20) * 20))
      : 100;

  const xAt = (i: number) =>
    pts.length === 1 ? padL + pw / 2 : padL + (i / (pts.length - 1)) * pw;
  const yAt = (pct: number) => padT + ph - (Math.max(0, Math.min(yMax, pct)) / yMax) * ph;

  const cpuPoly = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.cpu_avg).toFixed(1)}`).join(" ");
  const memPoly = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.mem_avg).toFixed(1)}`).join(" ");
  const cpuArea = `${xAt(0).toFixed(1)},${padT + ph} ${cpuPoly} ${xAt(pts.length - 1).toFixed(1)},${padT + ph}`;

  const tStart = fmtTimeCN(pts[0].bucket_ts, includeDate);
  const tMid = fmtTimeCN(pts[Math.floor(pts.length / 2)].bucket_ts, includeDate);
  const tEnd = fmtTimeCN(pts[pts.length - 1].bucket_ts, includeDate);

  const peakCpu = Math.max(...pts.map((p) => p.cpu_max || p.cpu_avg)).toFixed(1);
  const latestPt = pts[pts.length - 1];
  const scaleSuffix =
    scale === "auto" ? tr(` · 纵轴 0–${yMax}%`, ` · Y 0–${yMax}%`) : "";
  const defaultCpuSummary = tr(
    `当前 CPU ${latestPt.cpu_avg}% (区间峰值 ${peakCpu}%) · 内存 ${latestPt.mem_avg}%${scaleSuffix}`,
    `Latest CPU ${latestPt.cpu_avg}% (Peak ${peakCpu}%) · RAM ${latestPt.mem_avg}%${scaleSuffix}`
  );
  readout.textContent = defaultCpuSummary;
  readout.title = defaultCpuSummary;

  box.innerHTML = `
    <svg id="svg-cpu-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${tr("CPU 与内存历史占用率面积图", "CPU and memory usage history area chart")}">
      <defs>
        <linearGradient id="modal-cpu-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--rx)" stop-opacity="0.24"/>
          <stop offset="100%" stop-color="var(--rx)" stop-opacity="0.0"/>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph / 2}" x2="${w - padR}" y2="${padT + ph / 2}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph}" x2="${w - padR}" y2="${padT + ph}" stroke="var(--border-strong)"/>
      <text x="${padL - 6}" y="${padT + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${yMax}%</text>
      <text x="${padL - 6}" y="${padT + ph / 2 + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${Math.round(yMax / 2)}%</text>
      <text x="${padL - 6}" y="${padT + ph + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">0%</text>

      <polygon points="${cpuArea}" fill="url(#modal-cpu-grad)"/>
      <polyline points="${memPoly}" fill="none" stroke="var(--tx)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
      <polyline points="${cpuPoly}" fill="none" stroke="var(--rx)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>

      <line id="cpu-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + ph}" stroke="var(--fg-muted)" stroke-dasharray="2 2" visibility="hidden"/>
      <circle id="cpu-dot" cx="0" cy="0" r="3.5" fill="var(--rx)" visibility="hidden"/>
      <circle id="mem-dot" cx="0" cy="0" r="3.5" fill="var(--tx)" visibility="hidden"/>

      <text x="${padL}" y="${h - 5}" font-size="11" text-anchor="start" fill="var(--fg-muted)">${tStart}</text>
      <text x="${padL + pw / 2}" y="${h - 5}" font-size="11" text-anchor="middle" fill="var(--fg-muted)">${tMid}</text>
      <text x="${w - padR}" y="${h - 5}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${tEnd}</text>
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

  const w = Math.max(320, Math.round(box.clientWidth || 460));
  const h = 180;
  const padL = 56;
  const padR = 12;
  const padT = 14;
  const padB = 24;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const gbUnit = bytesPerTrafficGB(unitBase);
  const mbUnit = unitBase === 1000 ? 1_000_000 : 1024 ** 2;
  const gbLabel = trafficUnitLabel(unitBase);
  const mbLabel = unitBase === 1000 ? "MB" : "MiB";

  const totals = pts.map((p) => (p.rx_bytes || 0) + (p.tx_bytes || 0));
  const rawMaxBytes = Math.max(mbUnit * 10, ...totals);
  const useGB = rawMaxBytes >= gbUnit;
  const unitDiv = useGB ? gbUnit : mbUnit;
  const unitName = useGB ? gbLabel : mbLabel;
  const niceMaxVal = niceCeiling(rawMaxBytes / unitDiv);
  const maxBytes = niceMaxVal * unitDiv;

  const sumRx = pts.reduce((a, p) => a + (p.rx_bytes || 0), 0);
  const sumTx = pts.reduce((a, p) => a + (p.tx_bytes || 0), 0);
  const defaultSummary = tr(
    `区间累计 ↓${fmtGB(sumRx, unitBase)} ${gbLabel} · ↑${fmtGB(sumTx, unitBase)} ${gbLabel} (合计 ${fmtGB(sumRx + sumTx, unitBase)} ${gbLabel})`,
    `Window Sum ↓${fmtGB(sumRx, unitBase)} ${gbLabel} · ↑${fmtGB(sumTx, unitBase)} ${gbLabel} (Total ${fmtGB(sumRx + sumTx, unitBase)} ${gbLabel})`
  );
  readout.textContent = defaultSummary;
  readout.title = defaultSummary;

  const useStackedArea = pts.length > 60;
  const tStart = fmtTimeCN(pts[0].bucket_ts, includeDate);
  const tMid = fmtTimeCN(pts[Math.floor(pts.length / 2)].bucket_ts, includeDate);
  const tEnd = fmtTimeCN(pts[pts.length - 1].bucket_ts, includeDate);
  const maxTickLabel = `${fmtAxisNum(niceMaxVal)} ${unitName}`;
  const midTickLabel = `${fmtAxisNum(niceMaxVal / 2)} ${unitName}`;

  const step = pw / pts.length;
  const xAreaAt = (i: number) =>
    pts.length === 1 ? padL + pw / 2 : padL + (i / (pts.length - 1)) * pw;
  const yRxAt = (p: HistoryPoint) => padT + ph - ((p.rx_bytes || 0) / maxBytes) * ph;
  const yTotAt = (p: HistoryPoint) =>
    padT + ph - (((p.rx_bytes || 0) + (p.tx_bytes || 0)) / maxBytes) * ph;

  let seriesSvg = "";
  let hoverSvg = "";

  if (useStackedArea) {
    const rxTopCoords = pts.map((p, i) => `${xAreaAt(i).toFixed(1)},${yRxAt(p).toFixed(1)}`);
    const totTopCoords = pts.map((p, i) => `${xAreaAt(i).toFixed(1)},${yTotAt(p).toFixed(1)}`);
    const rxTopLine = rxTopCoords.join(" ");
    const totTopLine = totTopCoords.join(" ");
    const rxArea = `${xAreaAt(0).toFixed(1)},${(padT + ph).toFixed(1)} ${rxTopLine} ${xAreaAt(pts.length - 1).toFixed(1)},${(padT + ph).toFixed(1)}`;
    const txArea = `${totTopLine} ${[...rxTopCoords].reverse().join(" ")}`;
    seriesSvg = `
      <polygon points="${rxArea}" fill="var(--rx)" fill-opacity="0.22"/>
      <polygon points="${txArea}" fill="var(--tx)" fill-opacity="0.22"/>
      <polyline points="${rxTopLine}" fill="none" stroke="var(--rx)" stroke-width="1.5" stroke-linejoin="round"/>
      <polyline points="${totTopLine}" fill="none" stroke="var(--tx)" stroke-width="1.5" stroke-linejoin="round"/>
    `;
    hoverSvg = `
      <line id="net-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + ph}" stroke="var(--fg-muted)" stroke-dasharray="2 2" visibility="hidden"/>
      <circle id="net-rx-dot" cx="0" cy="0" r="3.5" fill="var(--rx)" visibility="hidden"/>
      <circle id="net-tx-dot" cx="0" cy="0" r="3.5" fill="var(--tx)" visibility="hidden"/>
    `;
  } else {
    const barW = Math.max(2.5, Math.min(18, step * 0.68));
    seriesSvg = pts
      .map((p, i) => {
        const rxH = ((p.rx_bytes || 0) / maxBytes) * ph;
        const txH = ((p.tx_bytes || 0) / maxBytes) * ph;
        const x = padL + i * step + (step - barW) / 2;
        const yRx = padT + ph - rxH;
        const yTx = yRx - txH;
        return `
          <g data-bar-idx="${i}">
            <rect x="${x.toFixed(1)}" y="${yRx.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, rxH).toFixed(1)}" rx="1.5" fill="var(--rx)" fill-opacity="0.82"/>
            <rect x="${x.toFixed(1)}" y="${yTx.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, txH).toFixed(1)}" rx="1.5" fill="var(--tx)" fill-opacity="0.82"/>
          </g>
        `;
      })
      .join("");
    hoverSvg = `<rect id="net-hover-band" x="0" y="${padT}" width="${step.toFixed(1)}" height="${ph}" rx="3" fill="var(--rx)" fill-opacity="0.12" visibility="hidden"/>`;
  }

  const ariaLabel = useStackedArea
    ? tr("分时段上下行流量堆叠面积图", "Inbound and outbound traffic stacked area chart")
    : tr("分时段上下行流量堆叠柱状图", "Inbound and outbound traffic stacked bar chart");

  box.innerHTML = `
    <svg id="svg-net-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${ariaLabel}">
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph / 2}" x2="${w - padR}" y2="${padT + ph / 2}" stroke="var(--border)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + ph}" x2="${w - padR}" y2="${padT + ph}" stroke="var(--border-strong)"/>
      ${useStackedArea ? "" : hoverSvg}
      <text x="${padL - 6}" y="${padT + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${maxTickLabel}</text>
      <text x="${padL - 6}" y="${padT + ph / 2 + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${midTickLabel}</text>
      <text x="${padL - 6}" y="${padT + ph + 4}" font-size="11" text-anchor="end" fill="var(--fg-muted)">0</text>
      ${seriesSvg}
      ${useStackedArea ? hoverSvg : ""}
      <text x="${padL}" y="${h - 5}" font-size="11" text-anchor="start" fill="var(--fg-muted)">${tStart}</text>
      <text x="${padL + pw / 2}" y="${h - 5}" font-size="11" text-anchor="middle" fill="var(--fg-muted)">${tMid}</text>
      <text x="${w - padR}" y="${h - 5}" font-size="11" text-anchor="end" fill="var(--fg-muted)">${tEnd}</text>
    </svg>
  `;

  const svg = document.getElementById("svg-net-chart") as SVGSVGElement | null;
  if (!svg) return;

  const hoverBand = document.getElementById("net-hover-band");
  const hair = document.getElementById("net-crosshair");
  const rxDot = document.getElementById("net-rx-dot");
  const txDot = document.getElementById("net-tx-dot");

  svg.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * w;
    const ratio = Math.max(0, Math.min(1, (relX - padL) / pw));
    const idx = useStackedArea
      ? Math.round(ratio * (pts.length - 1))
      : Math.max(0, Math.min(pts.length - 1, Math.floor(ratio * pts.length)));
    const p = pts[idx];
    if (!p) return;

    if (useStackedArea && hair && rxDot && txDot) {
      const cx = xAreaAt(idx).toFixed(1);
      hair.setAttribute("x1", cx);
      hair.setAttribute("x2", cx);
      hair.setAttribute("visibility", "visible");
      rxDot.setAttribute("cx", cx);
      rxDot.setAttribute("cy", yRxAt(p).toFixed(1));
      rxDot.setAttribute("visibility", "visible");
      txDot.setAttribute("cx", cx);
      txDot.setAttribute("cy", yTotAt(p).toFixed(1));
      txDot.setAttribute("visibility", "visible");
    } else if (hoverBand) {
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
    if (hair) hair.setAttribute("visibility", "hidden");
    if (rxDot) rxDot.setAttribute("visibility", "hidden");
    if (txDot) txDot.setAttribute("visibility", "hidden");
    readout.textContent = defaultSummary;
    readout.title = defaultSummary;
  });
}
