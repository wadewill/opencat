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

function stripSqlLiteralsAndComments(sql: string): string {
  let output = "";
  let index = 0;
  let quote: "'" | '"' | "`" | null = null;
  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];
    if (quote) {
      if (char === quote) {
        if (next === quote) index += 2;
        else { quote = null; index += 1; }
      } else index += 1;
      output += " ";
      continue;
    }
    if (char === "-" && next === "-" && (sql[index + 2] === undefined || /\s/.test(sql[index + 2] ?? ""))) {
      index += 2;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      output += " ";
      continue;
    }
    if (char === "#") {
      index += 1;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      output += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
      output += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      index += 1;
      output += " ";
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

const READ_ONLY_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER", "TRUNCATE", "GRANT",
  "REVOKE", "CALL", "LOAD", "LOCK", "UNLOCK", "KILL", "FLUSH", "RESET", "RENAME", "REPAIR",
  "OPTIMIZE", "ANALYZE", "PREPARE", "EXECUTE", "DEALLOCATE", "INTO",
]);

/** Mirrors the Rust backend read-only SQL classifier (conservative, fail closed). */
export function isReadOnlySql(sql: string): boolean {
  if (!sql.trim()) return false;
  const statements = splitSqlStatements(sql);
  if (statements.length !== 1) return false;
  // A single trailing semicolon is punctuation, not a stacked statement — it
  // must stay usable on read-only connections (mirrors the Rust classifier).
  const raw = (statements[0]?.text ?? "").replace(/;+\s*$/, "");
  const stripped = stripSqlLiteralsAndComments(raw).trim();
  if (!stripped) return false;
  const upper = stripped.toUpperCase();
  if (upper.includes("INTO OUTFILE") || upper.includes("INTO DUMPFILE") || upper.includes("FOR UPDATE") || upper.includes("LOCK IN SHARE MODE")) return false;
  let index = 0;
  while (stripped[index] === "(") index += 1;
  const keyword = (/^[A-Za-z_]+/.exec(stripped.slice(index).trimStart())?.[0] ?? "").toUpperCase();
  if (keyword === "WITH") {
    const tokens = upper.split(/[^A-Z0-9_]+/).filter(Boolean);
    if (tokens.some((token) => READ_ONLY_KEYWORDS.has(token))) return false;
    return tokens.includes("SELECT") || tokens.includes("SHOW");
  }
  if (!["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"].includes(keyword)) return false;
  if (keyword === "SHOW" || keyword === "DESCRIBE" || keyword === "DESC") return true;
  const tokens = upper.split(/[^A-Z0-9_]+/).filter(Boolean);
  return !tokens.some((token) => READ_ONLY_KEYWORDS.has(token));
}
