import type { CellValue, QueryColumn } from "../types/ipc";

/** Default page size for the table-data browser (keeps initial loads bounded). */
export const DEFAULT_TABLE_PAGE_SIZE = 1_000;
export const MAX_TABLE_PAGE_SIZE = 5_000;
export const DEFAULT_QUERY_PAGE_SIZE = 1_000;
export const TABLE_PAGE_SIZE_OPTIONS = [100, 500, 1_000, 2_000, 5_000] as const;

/** Default safety budget for ad-hoc SELECT results without an explicit LIMIT. */
export const DEFAULT_QUERY_ROW_LIMIT = 1_000;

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

/**
 * Format database timestamps deterministically without letting the browser
 * reinterpret MySQL's timezone-less `YYYY-MM-DD HH:MM:SS` strings as local or
 * UTC wall-clock time (which shifts values across timezones). Explicit UTC ISO
 * strings are converted to the local display timezone; timezone-less MySQL
 * datetime strings are displayed verbatim because the server did not attach a
 * timezone to them.
 */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const trimmed = value.trim();
  if (!trimmed) return "—";
  const hasExplicitZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const mysqlWallClock = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed);
  if (mysqlWallClock && !hasExplicitZone) {
    return trimmed.replace("T", " ");
  }
  if (!hasExplicitZone) {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
    if (dateOnly) return trimmed;
    return trimmed;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return trimmed;
  // Use a deterministic, timezone-explicit ISO rendering so output never
  // depends on the browser's local timezone or locale data.
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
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
      return escapeSqlString(value.value);
    case "number":
      return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value) ? value.value : `'${value.value}'`;
    case "bool":
      return value.value ? "TRUE" : "FALSE";
    case "json":
      return escapeSqlString(value.value);
    case "bytes":
      return value.hex && /^[0-9a-fA-F]*$/.test(value.hex) && value.hex.length % 2 === 0
        ? `X'${value.hex.toUpperCase()}'`
        : "X''";
  }
}

/** Matches the backend's pinned NO_BACKSLASH_ESCAPES literal escaping. */
export function escapeSqlString(value: string): string {
  if (value.includes("\0")) {
    const bytes = Array.from(new TextEncoder().encode(value))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return `CONVERT(0x${bytes} USING utf8mb4)`;
  }
  return `'${value.replace(/'/g, "''")}'`;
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

export function binaryTypeLabel(columnType: string | undefined, isBinary?: boolean): string {
  const type = (columnType ?? "").toLowerCase();
  if (type.startsWith("bit")) return "BIT";
  if (type.startsWith("geometry") || type.startsWith("point") || type.startsWith("linestring") || type.startsWith("polygon") || type.startsWith("multipoint") || type.startsWith("multilinestring") || type.startsWith("multipolygon") || type.startsWith("geometrycollection")) return "GEOMETRY";
  if (type.includes("varbinary")) return "VARBINARY";
  if (type.includes("binary")) return "BINARY";
  if (type.includes("tinyblob")) return "TINYBLOB";
  if (type.includes("mediumblob")) return "MEDIUMBLOB";
  if (type.includes("longblob")) return "LONGBLOB";
  if (type.includes("blob")) return "BLOB";
  return isBinary ? "BINARY" : "BLOB";
}

/** Display width in terminal/CJK columns (East Asian wide characters count 2). */
export function unicodeDisplayWidth(text: string): number {
  let width = 0;
  for (const char of Array.from(text)) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint === 0) continue;
    const combining = /\p{Mark}/u.test(char);
    if (combining) continue;
    const wide =
      (codePoint >= 0x1100 && codePoint <= 0x115f) ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
      (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
      (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd) ||
      (codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff);
    width += wide ? 2 : 1;
  }
  return width;
}

export function cellKey(value: CellValue): string {
  return JSON.stringify(value);
}

export function estimateColumnWidth(name: string, columnType?: string): number {
  const type = (columnType ?? "").toLowerCase();
  let width = Math.max(80, unicodeDisplayWidth(name) * 8 + 48);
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
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index];
    if (!column) continue;
    widths[`${index}:${column.name}`] = estimateColumnWidth(column.name, column.columnType);
  }
  return widths;
}

/** Deterministic unique key for result columns, including duplicate names. */
export function columnKey(column: QueryColumn, index: number): string {
  return `${index}:${column.name}`;
}

export function columnNameMap(columns: QueryColumn[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index];
    if (column && !map.has(column.name)) map.set(column.name, index);
  }
  return map;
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

export interface ParsedJsonCell {
  valid: boolean;
  value: unknown;
  formatted: string;
  compact: string;
}

/** Parses JSON exactly once and returns both compact and pretty forms. */
export function parseJsonCell(value: string): ParsedJsonCell {
  try {
    const parsed: unknown = JSON.parse(value);
    return {
      valid: true,
      value: parsed,
      formatted: JSON.stringify(parsed, null, 2),
      compact: JSON.stringify(parsed),
    };
  } catch {
    return { valid: false, value: undefined, formatted: value, compact: value.replace(/\s+/g, " ") };
  }
}

export function validateHexInput(raw: string): { valid: boolean; message?: string } {
  const hex = raw.replace(/\s+/g, "").replace(/^0x/i, "");
  if (hex.length % 2 !== 0) return { valid: false, message: "十六进制字节长度必须为偶数" };
  if (!/^[0-9a-fA-F]*$/.test(hex)) return { valid: false, message: "十六进制输入只能包含 0-9 和 A-F" };
  return { valid: true };
}

export function normalizeHexInput(raw: string): string {
  return raw.replace(/\s+/g, "").replace(/^0x/i, "").toUpperCase();
}

export function isValidJsonInput(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

export function isNumericColumn(column: QueryColumn): boolean {
  const type = `${column.columnType} ${column.dataType}`.toLowerCase();
  return /(?:^|\s)(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|year|serial)(?:\(|\s|$)/.test(type) && !type.includes("tinyint(1)");
}

export function isJsonColumn(column: QueryColumn): boolean {
  return `${column.columnType} ${column.dataType}`.toLowerCase().includes("json");
}

export function numericInputValid(raw: string, unsigned = false): boolean {
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return false;
  if (unsigned && trimmed.startsWith("-")) return false;
  return true;
}

export const CHARSET_COLLATIONS: Record<string, string[]> = {
  utf8mb4: ["utf8mb4_0900_ai_ci", "utf8mb4_general_ci", "utf8mb4_unicode_ci", "utf8mb4_bin"],
  utf8mb3: ["utf8mb3_general_ci", "utf8mb3_unicode_ci", "utf8mb3_bin"],
  latin1: ["latin1_swedish_ci", "latin1_general_ci", "latin1_bin"],
  ascii: ["ascii_general_ci", "ascii_bin"],
  binary: ["binary"],
  ucs2: ["ucs2_general_ci", "ucs2_bin"],
  utf16: ["utf16_general_ci", "utf16_bin"],
  utf16le: ["utf16le_general_ci", "utf16le_bin"],
  utf32: ["utf32_general_ci", "utf32_bin"],
  cp1250: ["cp1250_general_ci", "cp1250_bin"],
  cp1251: ["cp1251_general_ci", "cp1251_bin"],
  cp1256: ["cp1256_general_ci", "cp1256_bin"],
  cp1257: ["cp1257_general_ci", "cp1257_bin"],
};

export function defaultCollationForCharset(charset: string): string {
  const normalized = charset.toLowerCase() === "utf8" ? "utf8mb3" : charset.toLowerCase();
  return CHARSET_COLLATIONS[normalized]?.[0] ?? "utf8mb4_0900_ai_ci";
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

/** Client-side mirror of the backend's MySQL 8 column-type validator. */
export function validateMysqlColumnType(input: string): { valid: boolean; message?: string } {
  const trimmed = input.trim();
  if (!trimmed) return { valid: false, message: "请输入字段类型" };
  if (trimmed.length > 160) return { valid: false, message: "字段类型过长" };
  if (/[;\0\x00-\x1f]/.test(trimmed)) return { valid: false, message: "字段类型包含非法字符" };
  const lower = trimmed.toLowerCase();
  let base = lower;
  let args: string | null = null;
  const openIndex = lower.indexOf("(");
  if (openIndex >= 0) {
    const closeIndex = lower.lastIndexOf(")");
    if (closeIndex < openIndex) return { valid: false, message: "字段类型参数不完整" };
    args = lower.slice(openIndex + 1, closeIndex).trim();
    if (!args || args.includes("(") || args.includes(")")) return { valid: false, message: "字段类型参数无效" };
    const suffix = lower.slice(closeIndex + 1).trim();
    base = suffix ? `${lower.slice(0, openIndex).trim()} ${suffix}` : lower.slice(0, openIndex).trim();
  }
  const rawWords = base.split(/\s+/).filter(Boolean);
  if (rawWords.length === 0 || rawWords.length > 3) return { valid: false, message: "不支持的 MySQL 字段类型" };
  let words = rawWords;
  if (rawWords.join(" ") === "double precision") words = ["double"];
  else if (rawWords.join(" ") === "character varying") words = ["varchar"];
  else if (rawWords.join(" ") === "national char" || rawWords.join(" ") === "national character") words = ["char"];
  else if (rawWords.join(" ") === "national varchar" || rawWords.join(" ") === "national character varying") words = ["varchar"];
  const typeName = words[0] ?? "";
  const enumLike = typeName === "enum" || typeName === "set";
  const allowedChars = Array.from(lower).every((char) => {
    if (/[a-z0-9_(),\s]/.test(char)) return true;
    return enumLike && ["'", "\\", '"'].includes(char);
  });
  if (!allowedChars) return { valid: false, message: "字段类型包含不支持的字符" };
  let unsigned = false;
  let varying = false;
  for (const modifier of words.slice(1)) {
    if (modifier === "unsigned") {
      if (unsigned) return { valid: false, message: "字段类型重复 UNSIGNED" };
      unsigned = true;
    } else if (modifier === "signed") {
      if (unsigned) return { valid: false, message: "字段类型不能同时包含 SIGNED 和 UNSIGNED" };
    } else if (modifier === "zerofill") {
      // allowed
    } else if (modifier === "varying") {
      if (varying) return { valid: false, message: "字段类型重复 VARYING" };
      varying = true;
    } else {
      return { valid: false, message: `不支持的字段类型修饰符：${modifier}` };
    }
  }
  const integerTypes = ["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "year"];
  const numericArgs = ["decimal", "dec", "numeric", "fixed", "float", "double", "real"];
  const stringTypes = ["char", "varchar", "binary", "varbinary"];
  const fixedTypes = [
    "bit", "bool", "boolean", "json", "geometry", "point", "linestring", "polygon",
    "multipoint", "multilinestring", "multipolygon", "geometrycollection", "enum", "set",
    "tinyblob", "blob", "mediumblob", "longblob", "tinytext", "text", "mediumtext", "longtext",
    "date", "datetime", "timestamp", "time",
  ];
  if (integerTypes.includes(typeName)) {
    if (args !== null && !/^\d+$/.test(args)) return { valid: false, message: "整数显示宽度必须为正整数" };
    if (args !== null && Number(args) > 255) return { valid: false, message: "整数显示宽度超限" };
  } else if (stringTypes.includes(typeName)) {
    if (args !== null && !/^\d+$/.test(args)) return { valid: false, message: "长度参数必须为正整数" };
    if (args !== null && Number(args) > 65535) return { valid: false, message: "长度参数超限" };
  } else if (numericArgs.includes(typeName)) {
    if (args !== null && !/^\d+(?:\s*,\s*\d+)?$/.test(args)) return { valid: false, message: "精度参数必须为数字" };
  } else if (typeName === "enum" || typeName === "set") {
    if (args === null || args.trim() === "") return { valid: false, message: "ENUM/SET 必须提供成员列表" };
  } else if (typeName === "bit") {
    if (args !== null && !/^\d+$/.test(args)) return { valid: false, message: "BIT 位宽必须为整数" };
  } else if (["datetime", "timestamp", "time"].includes(typeName)) {
    if (args !== null && !/^[0-6]$/.test(args)) return { valid: false, message: "小数秒精度必须为 0–6" };
  } else if (fixedTypes.includes(typeName)) {
    if (args !== null) return { valid: false, message: "该类型不接受参数" };
  } else {
    return { valid: false, message: `不支持的 MySQL 字段类型：${trimmed}` };
  }
  return { valid: true };
}
