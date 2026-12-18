import type { CellValue, QueryColumn } from "../types/ipc";

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return new Intl.NumberFormat("en-US").format(value);
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function quoteIdent(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

export function sqlLiteral(value: CellValue): string {
  switch (value.kind) {
    case "null":
      return "NULL";
    case "text":
      return `'${value.value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
    case "number":
      return /^-?\d+(\.\d+)?$/.test(value.value) ? value.value : `'${value.value}'`;
    case "bool":
      return value.value ? "TRUE" : "FALSE";
    case "json":
      return `'${value.value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
    case "bytes":
      return value.hex ? `X'${value.hex.toUpperCase()}'` : "X''";
  }
}

export function cellText(value: CellValue): string {
  switch (value.kind) {
    case "null":
      return "NULL";
    case "text":
      return value.value;
    case "number":
      return value.value;
    case "bool":
      return value.value ? "TRUE" : "FALSE";
    case "json":
      return value.value;
    case "bytes":
      return `BLOB (${value.byteLen} B) ${value.preview}`;
  }
}

export function cellKey(value: CellValue): string {
  return JSON.stringify(value);
}

export function estimateColumnWidth(name: string, columnType?: string): number {
  const type = (columnType ?? "").toLowerCase();
  let width = Math.max(80, name.length * 8 + 48);
  if (type.includes("json")) width = Math.max(width, 200);
  if (type.includes("blob") || type.includes("binary")) width = Math.max(width, 220);
  if (type.includes("text") || type.includes("char")) width = Math.max(width, 150);
  if (type.includes("datetime") || type.includes("timestamp")) width = Math.max(width, 168);
  if (type.includes("decimal") || type.includes("bigint")) width = Math.max(width, 148);
  if (type.includes("tinyint")) width = Math.max(width, 92);
  return Math.min(420, width);
}

export function defaultColumnWidths(columns: QueryColumn[]): Record<string, number> {
  const widths: Record<string, number> = {};
  for (const column of columns) {
    widths[column.name] = estimateColumnWidth(column.name, column.columnType);
  }
  return widths;
}

export function downloadTextFile(filename: string, content: string, mime = "text/plain;charset=utf-8"): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function safeJsonPretty(value: string): { valid: boolean; formatted: string } {
  try {
    return { valid: true, formatted: JSON.stringify(JSON.parse(value), null, 2) };
  } catch {
    return { valid: false, formatted: value };
  }
}

export function hexDump(hex: string): string {
  const clean = hex.replace(/\s+/g, "").toUpperCase();
  const bytes: number[] = [];
  for (let index = 0; index < clean.length; index += 2) {
    const pair = clean.slice(index, index + 2);
    bytes.push(Number.parseInt(pair, 16) || 0);
  }
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.slice(offset, offset + 16);
    const hexPart = slice.map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(" ").padEnd(47);
    const ascii = slice
      .map((byte) => (byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : "."))
      .join("");
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hexPart}  |${ascii}|`);
  }
  return lines.join("\n");
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}
