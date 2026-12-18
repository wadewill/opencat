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
    if (trimmed.length > 0 && !trimmed.startsWith("--")) {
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
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) {
        if (next === quote) {
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "-" && next === "-") {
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
