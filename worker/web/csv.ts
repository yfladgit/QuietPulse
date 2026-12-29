/**
 * RFC 4180 CSV serialization with spreadsheet formula-injection neutralization.
 * Prefixes cells starting with =, +, -, @, \t, or \r with a leading single quote.
 */
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? "" : String(value);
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
