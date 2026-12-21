import { beforeEach, describe, expect, it } from "vitest";

import { resetMockFileSystem, resetMockServerState, createMockServer, mockFileContent } from "./mockServer";

let server: ReturnType<typeof createMockServer>;

beforeEach(() => {
  resetMockServerState();
  resetMockFileSystem();
  server = createMockServer();
});

describe("mock server contract parity", () => {
  it("exports CSV with BOM, CRLF quoting, formula guards, and numeric cells unchanged", async () => {
    const response = await server("export_query_result", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      sql: "SELECT 1 AS id, '=SUM(A1)' AS formula, 'a,b\"c' AS quoted, 42 AS amount",
      format: "csv",
      destinationPath: "~/Downloads/contract.csv",
      overwrite: true,
      includeHeaders: true,
      nullAs: "NULL",
    }) as { rowCount: number };
    expect(response.rowCount).toBe(1);
    const content = mockFileContent("~/Downloads/contract.csv") ?? "";
    expect(content.startsWith("\uFEFF")).toBe(true);
    expect(content).toContain("\r\n");
    expect(content).toContain("'=SUM(A1)");
    expect(content).toContain('"a,b""c"');
    expect(content).not.toContain("'42");
  });

  it("exports JSON with deterministic unique keys and preserves exact values", async () => {
    await server("export_query_result", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      sql: "SELECT 1 AS id, 2 AS id, NULL AS id",
      format: "json",
      destinationPath: "~/Downloads/dupes.json",
      overwrite: true,
      includeHeaders: true,
    });
    const parsed = JSON.parse(mockFileContent("~/Downloads/dupes.json") ?? "[]") as Array<Record<string, unknown>>;
    expect(parsed[0]).toMatchObject({ id: "1", id_2: "2", id_3: null });
  });

  it("renders IS NULL filters and rejects NULL primary keys like the backend", async () => {
    const filtered = await server("fetch_table_data", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      table: "users",
      page: 0,
      pageSize: 10,
      whereClause: "bio IS NULL",
    }) as { totalRows: number; rows: unknown[][] };
    expect(filtered.totalRows).toBeGreaterThan(0);
    expect(filtered.rows.length).toBeGreaterThan(0);

    await expect(server("apply_table_changes", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      table: "users",
      mutations: [{ kind: "delete", primaryKey: { id: { kind: "null" } } }],
      previewOnly: true,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("rejects write operations on read-only profiles but allows SELECT exports", async () => {
    await expect(server("execute_multi_query", {
      connectionId: "conn-staging",
      queryId: "q1",
      schema: "analytics",
      sql: "DELETE FROM events",
      timeoutMs: 1000,
    })).rejects.toMatchObject({ code: "READ_ONLY" });

    const ok = await server("export_query_result", {
      connectionId: "conn-staging",
      schema: "analytics",
      sql: "SELECT * FROM events LIMIT 1",
      format: "csv",
      destinationPath: "~/Downloads/ro.csv",
      overwrite: true,
      includeHeaders: true,
    }) as { rowCount: number };
    expect(ok.rowCount).toBe(1);

    await expect(server("export_query_result", {
      connectionId: "conn-staging",
      schema: "analytics",
      sql: "UPDATE events SET event_name = 'x'",
      format: "csv",
      destinationPath: "~/Downloads/ro-write.csv",
      overwrite: true,
      includeHeaders: true,
    })).rejects.toMatchObject({ code: "READ_ONLY" });
  });

  it("enforces overwrite confirmation and rejects invalid nullAs", async () => {
    const request = {
      connectionId: "conn-local",
      schema: "opencat_demo",
      sql: "SELECT 1 AS id",
      format: "csv" as const,
      destinationPath: "~/Downloads/existing.csv",
      includeHeaders: true,
    };
    await server("export_query_result", { ...request, overwrite: true });
    await expect(server("export_query_result", { ...request, overwrite: false })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(server("export_query_result", { ...request, overwrite: true, nullAs: "=" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("supports query cancellation and timeout errors", async () => {
    const promise = server("execute_multi_query", {
      connectionId: "conn-local",
      queryId: "slow-1",
      schema: "opencat_demo",
      sql: "SELECT SLEEP(2)",
      timeoutMs: 20,
    });
    const assertion = expect(promise).rejects.toMatchObject({ code: "QUERY_CANCELLED" });
    await assertion;
  });

  it("enforces a 1,000-row default for bare SELECT * while honoring explicit LIMIT", async () => {
    const capped = await server("execute_multi_query", {
      connectionId: "conn-local",
      queryId: "cap-default",
      schema: "opencat_demo",
      sql: "SELECT * FROM benchmark_10000",
    }) as { results: Array<{ rowCount: number; truncated: boolean }> };
    expect(capped.results[0]).toMatchObject({ rowCount: 1000, truncated: true });

    const explicit = await server("execute_multi_query", {
      connectionId: "conn-local",
      queryId: "cap-explicit-limit",
      schema: "opencat_demo",
      sql: "SELECT * FROM benchmark_10000 LIMIT 1500",
    }) as { results: Array<{ rowCount: number; truncated: boolean }> };
    expect(explicit.results[0]).toMatchObject({ rowCount: 1500, truncated: true });

    const explicitMax = await server("execute_multi_query", {
      connectionId: "conn-local",
      queryId: "cap-explicit-max",
      schema: "opencat_demo",
      sql: "SELECT * FROM benchmark_10000",
      maxRows: 1200,
    }) as { results: Array<{ rowCount: number; truncated: boolean }> };
    expect(explicitMax.results[0]).toMatchObject({ rowCount: 1200, truncated: true });
  });

  it("defaults table pages to 1,000 rows and returns column comments", async () => {
    const page = await server("fetch_table_data", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      table: "benchmark_10000",
      page: 0,
      pageSize: 0,
    }) as { rows: unknown[][]; totalRows: number; pageSize: number };
    expect(page.pageSize).toBe(1000);
    expect(page.rows).toHaveLength(1000);
    expect(page.totalRows).toBe(10_000);

    const users = await server("fetch_table_data", {
      connectionId: "conn-local",
      schema: "opencat_demo",
      table: "users",
      page: 0,
      pageSize: 100,
    }) as { columns: Array<{ name: string; comment?: string | null }> };
    expect(users.columns.find((column) => column.name === "name")?.comment).toBe("姓名，支持中文与 Emoji");
  });
});
