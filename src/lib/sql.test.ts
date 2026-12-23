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

describe("isReadOnlySql preflight hardening", () => {
  it("rejects MySQL executable comments and optimizer hints", () => {
    for (const sql of [
      "/*!50000 SELECT 1 */",
      "SELECT /*!50000 SLEEP(1) */ 1",
      "SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1",
      "SELECT 1 /*! INTO OUTFILE '/tmp/x' */",
      "WITH x AS (SELECT 1) SELECT /*!50000 * FROM users */ 1",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(false);
    }
  });

  it("rejects locking reads, share locks, file exits and CALL", () => {
    for (const sql of [
      "SELECT * FROM users FOR SHARE",
      "SELECT * FROM users FOR UPDATE",
      "SELECT * FROM users LOCK IN SHARE MODE",
      "SELECT * FROM users INTO OUTFILE '/tmp/users.csv'",
      "SELECT * FROM users INTO DUMPFILE '/tmp/users.bin'",
      "CALL rotate_audit_logs()",
      "CALL sp_refresh_user_stats()",
      "WITH x AS (SELECT 1) SELECT * FROM x FOR SHARE",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(false);
    }
  });

  it("keeps ordinary comments, literals and CTE SELECTs valid while rejecting unmatched quotes", () => {
    expect(isReadOnlySql("SELECT /* ordinary note */ 1 -- trailing note\n;")).toBe(true);
    expect(isReadOnlySql("SELECT '/*! not executable */' AS text")).toBe(true);
    expect(isReadOnlySql("SELECT 'FOR UPDATE' AS text")).toBe(true);
    expect(isReadOnlySql("SELECT 'unterminated")).toBe(false);
  });
});

describe("isReadOnlySql EXPLAIN safety", () => {
  it("rejects EXPLAIN ANALYZE while allowing plain EXPLAIN SELECT", () => {
    expect(isReadOnlySql("EXPLAIN ANALYZE SELECT * FROM users")).toBe(false);
    expect(isReadOnlySql("EXPLAIN SELECT * FROM users")).toBe(true);
  });
});
