import { describe, expect, it, vi } from "vitest";

import {
  callCommand,
  ipc,
  IpcError,
  isTauriRuntime,
  resetIpcTransport,
  setIpcTransport,
  setMockIpcHandler,
} from "./client";

describe("typed IPC client", () => {
  it("detects a browser environment without Tauri", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("routes calls through a pluggable mock adapter and unwraps errors", async () => {
    const handler = vi.fn(async (_command: string, _request: unknown) => [
      {
        id: "conn-1",
        name: "Local",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        sslMode: "preferred" as const,
        readOnly: false,
      },
    ]);
    setMockIpcHandler(handler);

    const connections = await ipc.listConnections();
    expect(connections).toHaveLength(1);
    expect(handler).toHaveBeenCalledWith("list_connections", undefined);

    resetIpcTransport();
    setIpcTransport(async () => {
      throw { code: "QUERY_FAILED", message: "syntax error", mysqlErrno: 1064, sqlState: "42000" };
    });

    await expect(callCommand("cancel_query", { connectionId: "c", queryId: "q" })).rejects.toEqual(
      expect.objectContaining({
        name: "IpcError",
        code: "QUERY_FAILED",
        mysqlErrno: 1064,
        sqlState: "42000",
      }),
    );
    await expect(
      callCommand("cancel_query", { connectionId: "c", queryId: "q" }),
    ).rejects.toBeInstanceOf(IpcError);
  });
});
