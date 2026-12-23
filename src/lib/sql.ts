export interface SplitStatement {
  text: string;
  start: number;
  end: number;
}

export function splitSqlStatements(sql: string): SplitStatement[] {
  const statements: SplitStatement[] = [];
  let start = 0;
  let quote: "'" | '"' | "`" | null = null;
  let lineComment = false;
  let blockComment = false;

  const push = (endExclusive: number): void => {
    const raw = sql.slice(start, endExclusive);
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const leading = raw.indexOf(trimmed);
      statements.push({ text: trimmed, start: start + leading, end: start + leading + trimmed.length });
    }
  };

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (next === quote) {
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "-" && next === "-" && (sql[index + 2] === undefined || /\s/.test(sql[index + 2] ?? ""))) {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === ";") {
      push(index);
      start = index + 1;
    }
  }
  push(sql.length);
  return statements;
}

interface SqlScanResult {
  /** SQL with string literals, quoted identifiers and ordinary comments removed. */
  stripped: string;
  /** True when MySQL executable comments (`/*!`) or optimizer hints (`/*+`) appear. */
  hasExecutableComment: boolean;
  /** True when the input contains an unterminated string/comment or invalid quoting. */
  malformed: boolean;
}

/**
 * Strips literals and comments for the read-only preflight while actively
 * detecting features that can make a "comment" executable on MySQL/MariaDB.
 *
 * This is only a UX preflight. A database account with SELECT-only privileges
 * and backend/database permissions remain the final security boundary.
 */
function scanSql(sql: string): SqlScanResult {
  let stripped = "";
  let index = 0;
  let quote: "'" | '"' | "`" | null = null;
  let hasExecutableComment = false;
  let malformed = false;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (quote) {
      if (char === quote) {
        if (next === quote) {
          index += 2;
          stripped += " ";
          continue;
        }
        quote = null;
      }
      index += 1;
      stripped += " ";
      continue;
    }

    if (char === "-" && next === "-" && (sql[index + 2] === undefined || /[\s\x00-\x1f]/.test(sql[index + 2] ?? ""))) {
      index += 2;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      stripped += " ";
      continue;
    }
    if (char === "#") {
      index += 1;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      stripped += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      const marker = sql[index + 2] ?? "";
      if (marker === "!" || marker === "+") hasExecutableComment = true;
      const end = sql.indexOf("*/", index + 2);
      if (end === -1) {
        malformed = true;
        index = sql.length;
      } else {
        index = end + 2;
      }
      stripped += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      index += 1;
      stripped += " ";
      continue;
    }

    stripped += char;
    index += 1;
  }

  if (quote) malformed = true;
  return { stripped, hasExecutableComment, malformed };
}

const READ_ONLY_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER", "TRUNCATE", "GRANT",
  "REVOKE", "CALL", "LOAD", "LOCK", "UNLOCK", "KILL", "FLUSH", "RESET", "RENAME", "REPAIR",
  "OPTIMIZE", "ANALYZE", "PREPARE", "EXECUTE", "DEALLOCATE", "INTO", "HANDLER",
]);

const LOCKING_OR_FILE_CLAUSES = [
  "FOR SHARE",
  "FOR UPDATE",
  "LOCK IN SHARE MODE",
  "INTO OUTFILE",
  "INTO DUMPFILE",
];

function hasClause(upper: string, clause: string): boolean {
  return upper.split(/\s+/).join(" ").includes(clause);
}

function hasTopLevelFileOrLockClause(upper: string): boolean {
  for (const clause of LOCKING_OR_FILE_CLAUSES) {
    if (hasClause(upper, clause)) return true;
  }
  return false;
}

/**
 * Conservative read-only SQL preflight used by the UI before calling IPC.
 *
 * SECURITY NOTE: This is intentionally fail-closed for executable comments
 * (`/*!`), optimizer hints (`/*+`), locking reads and file exits, but it is
 * NOT a security boundary. The Rust backend classifier and the database
 * account/privileges are the final enforcement point; a read-only profile
 * must use a SELECT-only database user. Never relax this preflight as a
 * substitute for server-side authorization.
 */
export function isReadOnlySql(sql: string): boolean {
  if (!sql.trim()) return false;
  const statements = splitSqlStatements(sql);
  if (statements.length !== 1) return false;
  // A single trailing semicolon is punctuation, not a stacked statement — it
  // must stay usable on read-only connections (mirrors the Rust classifier).
  const raw = (statements[0]?.text ?? "").replace(/;+\s*$/, "");
  const scan = scanSql(raw);
  if (scan.hasExecutableComment || scan.malformed) return false;
  const stripped = scan.stripped.trim();
  if (!stripped) return false;
  const upper = stripped.toUpperCase();
  if (hasTopLevelFileOrLockClause(upper)) return false;
  let index = 0;
  while (stripped[index] === "(") index += 1;
  const keyword = (/^[A-Za-z_]+/.exec(stripped.slice(index).trimStart())?.[0] ?? "").toUpperCase();
  const tokens = upper.split(/[^A-Z0-9_]+/).filter(Boolean);
  if (keyword === "WITH") {
    if (tokens.some((token) => READ_ONLY_KEYWORDS.has(token))) return false;
    return tokens.includes("SELECT") || tokens.includes("SHOW");
  }
  if (!["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"].includes(keyword)) return false;
  if (keyword === "SHOW" || keyword === "DESCRIBE" || keyword === "DESC") return true;
  if (keyword === "EXPLAIN" && tokens[1] === "ANALYZE") return false;
  return !tokens.some((token) => READ_ONLY_KEYWORDS.has(token));
}
