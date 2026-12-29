import { fmtTimeCN } from "./format";
import type { EventRecord } from "./types";

/**
 * RFC 4180 CSV serialization with spreadsheet formula-injection neutralization.
 * Prefixes cells starting with =, +, -, @, \t, or \r with a leading single quote.
 */
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? "" : String(value);
  // Collapse embedded CR/LF inside single-line fields while preserving formula-prefix guard
  if (FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsvDocument(headers: string[], rows: unknown[][], withBom = true): string {
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  return `${withBom ? "\uFEFF" : ""}${lines.join("\r\n")}\r\n`;
}

export function buildEventsCsv(events: EventRecord[]): string {
  const headers = [
    "Time (UTC+8)",
    "Timestamp",
    "Server ID",
    "Server Name",
    "Category",
    "Severity",
    "Title",
    "Detail",
    "Delivery Status",
    "Channel",
  ];
  const rows = events.map((e) => {
    const delivery =
      e.notified === 1
        ? "sent"
        : e.notified === -1
          ? "failed"
          : e.notify_channel === "quiet_hours"
            ? "quiet_hours"
            : "logged";
    return [
      fmtTimeCN(e.ts, true),
      e.ts,
      e.server_id,
      e.server_name,
      e.category,
      e.severity,
      e.title,
      e.detail,
      delivery,
      e.notify_channel || "",
    ];
  });
  return buildCsvDocument(headers, rows, true);
}
