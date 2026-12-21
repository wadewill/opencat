import { describe, expect, it } from "vitest";

import { isReadOnlySql, splitSqlStatements } from "./sql";

describe("splitSqlStatements", () => {
  it("keeps semicolons inside strings, identifiers and comments", () => {
    const statements = splitSqlStatements("SELECT 'a;b'; SELECT `we;ird`; -- c;omment\nSELECT 3;");
    expect(statements.map((item) => item.text)).toEqual(["SELECT 'a;b'", "SELECT `we;ird`", "-- c;omment\nSELECT 3"]);
  });
});

describe("isReadOnlySql", () => {
  it("accepts read-only statements, with or without a trailing semicolon", () => {
    for (const sql of [
      "SELECT 1",
      "SELECT 1;",
      "SHOW TABLES;",
      "DESCRIBE users",
      "EXPLAIN SELECT * FROM users",
      "WITH recent AS (SELECT id FROM t) SELECT * FROM recent;",
      "SELECT 'DELETE FROM users' AS harmless",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(true);
    }
  });

  it("rejects writes, stacked statements and file/locking clauses", () => {
    for (const sql of [
      "SELECT 1; DELETE FROM users",
      "SELECT 1; SELECT 2",
      "UPDATE t SET a = 1",
      "DELETE FROM t",
      "DROP TABLE t",
      "SELECT * FROM users INTO OUTFILE '/tmp/x'",
      "SELECT * FROM users FOR UPDATE",
      "WITH x AS (SELECT 1) DELETE FROM users",
      "",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(false);
    }
  });
});
