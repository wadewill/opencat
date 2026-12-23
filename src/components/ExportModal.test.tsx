import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../api/client";
import { mockServer, resetMockFileSystem, resetMockServerState } from "../api/mockServer";
import { ExportModal } from "./ExportModal";
import type { QueryResultSet } from "../types/ipc";

beforeEach(() => {
  resetMockServerState();
  resetMockFileSystem();
  setMockIpcHandler((command, request) => mockServer(command, request));
});

afterEach(() => resetIpcTransport());

describe("ExportModal", () => {
  it("exports the displayed result set without re-executing SQL and sends explicit tableName", async () => {
    const execSpy = vi.spyOn(ipc, "executeMultiQuery");
    const exportSpy = vi.spyOn(ipc, "exportQueryResult");
    const resultSet: QueryResultSet = {
      columns: [{ name: "id", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
      rows: [[{ kind: "number", value: "7" }]],
      rowCount: 1,
      affectedRows: 0,
      lastInsertId: null,
      executionTimeMs: 1,
      warnings: [],
      statement: "SELECT SLEEP(10) AS id",
      truncated: false,
    };
    render(
      <ExportModal
        open
        connectionId="conn-local"
        schema="opencat_demo"
        sql="SELECT SLEEP(10) AS id"
        resultSet={resultSet}
        defaultFilename="archive"
        onClose={() => undefined}
      />,
    );
    // Choose SQL INSERT and set the explicit table name.
    fireEvent.click(screen.getByLabelText(/SQL INSERT/));
    fireEvent.change(screen.getByDisplayValue("~/Downloads/archive.sql"), { target: { value: "~/Downloads/archive.sql" } });
    const tableInput = screen.queryByLabelText(/INSERT 表名/);
    if (tableInput) fireEvent.change(tableInput, { target: { value: "archive_users" } });
    fireEvent.click(screen.getByRole("button", { name: "开始导出" }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));
    const payload = exportSpy.mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      connectionId: "conn-local",
      sql: null,
      source: { kind: "resultSet", columns: ["id"], rows: [[{ kind: "number", value: "7" }]] },
      format: "sqlInsert",
      overwrite: false,
    });
    expect(payload?.tableName).toBe("archive_users");
    expect(execSpy).not.toHaveBeenCalled();
    exportSpy.mockRestore();
    execSpy.mockRestore();
  });

  it("prompts before overwriting an existing destination and retries with overwrite=true", async () => {
    const exportSpy = vi.spyOn(ipc, "exportQueryResult");
    setMockIpcHandler(async (command, request) => {
      if (command === "export_query_result") {
        const req = request as { destinationPath?: string; overwrite?: boolean };
        if (req.destinationPath === "~/Downloads/exists.csv" && !req.overwrite) {
          const error = Object.assign(new Error("Export destination already exists; set overwrite=true"), { code: "INVALID_INPUT" });
          throw error;
        }
        if (req.destinationPath === "~/Downloads/exists.csv" && req.overwrite) {
          return {
            format: "csv",
            destinationPath: "~/Downloads/exists.csv",
            bytesWritten: 10,
            rowCount: 1,
            truncated: false,
            message: "Exported 1 row(s)",
          };
        }
      }
      return mockServer(command, request);
    });
    render(
      <ExportModal
        open
        connectionId="conn-local"
        sql="SELECT 1 AS id"
        defaultFilename="exists"
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始导出" }));
    expect(await screen.findByRole("button", { name: "确认覆盖并导出" })).toBeInTheDocument();
    expect(exportSpy).toHaveBeenCalledWith(expect.objectContaining({ overwrite: false }));

    fireEvent.click(screen.getByRole("button", { name: "确认覆盖并导出" }));
    await waitFor(() => expect(exportSpy).toHaveBeenLastCalledWith(expect.objectContaining({ overwrite: true })));
    expect(await screen.findByRole("status")).toHaveTextContent("Exported 1 row(s)");
    exportSpy.mockRestore();
  });
});

describe("ExportModal cancellation", () => {
  it("passes a unique queryId and cancels an in-flight export from the cancel button", async () => {
    const exportSpy = vi.spyOn(ipc, "exportQueryResult").mockImplementation(() => new Promise(() => undefined));
    const cancelSpy = vi.spyOn(ipc, "cancelQuery").mockResolvedValue(null);
    render(
      <ExportModal
        open
        connectionId="conn-local"
        sql="SELECT SLEEP(10)"
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始导出" }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));
    const queryId = exportSpy.mock.calls[0]?.[0]?.queryId;
    expect(queryId).toBeTruthy();
    expect(queryId).toMatch(/^[0-9a-f-]{16,}|^export-/i);

    fireEvent.click(screen.getByRole("button", { name: "取消导出" }));
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith({ connectionId: "conn-local", queryId }));
    exportSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it("cancels the active query when the component unmounts during export", async () => {
    const exportSpy = vi.spyOn(ipc, "exportQueryResult").mockImplementation(() => new Promise(() => undefined));
    const cancelSpy = vi.spyOn(ipc, "cancelQuery").mockResolvedValue(null);
    const { unmount } = render(
      <ExportModal open connectionId="conn-local" sql="SELECT 1" onClose={() => undefined} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始导出" }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));
    const queryId = exportSpy.mock.calls[0]?.[0]?.queryId;
    unmount();
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith({ connectionId: "conn-local", queryId }));
    exportSpy.mockRestore();
    cancelSpy.mockRestore();
  });
});
