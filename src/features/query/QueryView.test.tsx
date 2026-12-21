import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../../api/client";
import { mockServer, resetMockServerState } from "../../api/mockServer";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type QueryTab } from "../../stores/useTabStore";
import { QueryView } from "./QueryView";

async function setupQuery(sql: string): Promise<QueryTab> {
  const list = await ipc.listConnections();
  useConnectionStore.setState({
    connections: list,
    statuses: { "conn-local": "connected" },
    selectedConnectionId: "conn-local",
    selectedDatabase: {},
    caches: {},
    expandedNodes: {},
    filterQuery: "",
  });
  const tabId = useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", sql });
  return useTabStore.getState().tabs.find((item) => item.id === tabId) as QueryTab;
}

beforeEach(() => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  useTabStore.setState({ tabs: [], activeTabId: null, pendingCloseTabId: null });
  useAppStore.setState({ toasts: [], activityLogs: [] });
});
afterEach(() => resetIpcTransport());

describe("QueryView", () => {
  it("executes multi-statement SQL into multiple result tabs and messages", async () => {
    const tab = await setupQuery("SELECT 1 + 1 AS two; SELECT VERSION() AS version;");
    const { rerender } = render(<QueryView tab={tab} />);

    fireEvent.click(screen.getByRole("button", { name: /运行全部/ }));
    await waitFor(() => expect(useTabStore.getState().tabs.find((item) => item.id === tab.id)).toMatchObject({ running: false }));
    const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    expect(updated.results).toHaveLength(2);

    rerender(<QueryView tab={updated} />);
    expect(screen.getAllByRole("button", { name: /结果 \d/ }).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole("button", { name: /结果 2/ }));
    expect(await screen.findByText("8.4.2-mock-opencat")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "消息" }));
    expect(screen.getByTestId("query-messages")).toBeInTheDocument();
    expect(screen.getByText("语句数")).toBeInTheDocument();
    expect(screen.getByText("影响行数")).toBeInTheDocument();
  });

  it("formats SQL and manages saved queries and query history", async () => {
    const tab = await setupQuery("select id,name from users where status='active' order by id desc");
    render(<QueryView tab={tab} />);

    fireEvent.click(screen.getByRole("button", { name: /格式化 SQL/ }));
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(current.sqlText).toContain("SELECT");
      expect(current.sqlText).toContain("FROM");
      expect(current.sqlText).toContain("ORDER BY");
    });

    fireEvent.click(screen.getByRole("button", { name: /历史 & 收藏/ }));
    const drawer = await screen.findByTestId("history-drawer");
    await waitFor(() => expect(within(drawer).getByText("活跃用户 Top 20")).toBeInTheDocument());

    fireEvent.click(within(drawer).getByText("活跃用户 Top 20"));
    const opened = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    expect(opened.sqlText).toContain("SELECT id, name, email, balance, is_vip");
    expect(opened.title).toBe("活跃用户 Top 20");

    fireEvent.click(screen.getByRole("button", { name: /历史 & 收藏/ }));
    const reopened = await screen.findByTestId("history-drawer");
    fireEvent.click(within(reopened).getByRole("tab", { name: /历史/ }));
    await waitFor(() => expect(within(reopened).getByText(/SELECT status, COUNT/)).toBeInTheDocument());
  });

  it("saves the current query via Save Query modal", async () => {
    const tab = await setupQuery("SELECT 42 AS answer;");
    const saveSpy = vi.spyOn(ipc, "saveQuery");
    render(<QueryView tab={tab} />);
    fireEvent.click(screen.getByRole("button", { name: /保存查询/ }));
    const dialog = await screen.findByRole("dialog", { name: "保存查询" });
    fireEvent.change(within(dialog).getByLabelText("保存名称"), { target: { value: "答案查询" } });
    fireEvent.change(within(dialog).getByLabelText("保存标签"), { target: { value: "测试, 常用" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(saveSpy.mock.calls[0]?.[0]).toMatchObject({
      name: "答案查询",
      sql: "SELECT 42 AS answer;",
      tags: ["测试", "常用"],
    });
    saveSpy.mockRestore();
  });
});

describe("QueryView execution ordering and read-only policy", () => {
  it("ignores stale slow responses and never overwrites a newer fast result", async () => {
    const tab = await setupQuery("SELECT 1 AS fast");
    const slowResolvers: Array<(value: Awaited<ReturnType<typeof ipc.executeMultiQuery>>) => void> = [];
    const slowPromise = new Promise<Awaited<ReturnType<typeof ipc.executeMultiQuery>>>((resolve) => {
      slowResolvers.push(resolve);
    });
    let calls = 0;
    const execSpy = vi.spyOn(ipc, "executeMultiQuery").mockImplementation(async (request) => {
      calls += 1;
      if (calls === 1) return slowPromise;
      return {
        queryId: request.queryId,
        results: [{
          columns: [{ name: "fast", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
          rows: [[{ kind: "number", value: "1" }]],
          rowCount: 1,
          affectedRows: 0,
          lastInsertId: null,
          executionTimeMs: 1,
          warnings: [],
          statement: request.sql,
          truncated: false,
        }],
        totalExecutionTimeMs: 1,
      };
    });

    const { rerender } = render(<QueryView tab={tab} />);
    fireEvent.click(screen.getByRole("button", { name: /运行全部/ }));
    await waitFor(() => expect(calls).toBe(1));
    let running = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    expect(running.running).toBe(true);
    rerender(<QueryView tab={running} />);
    expect(screen.getByRole("button", { name: /运行全部/ })).toBeDisabled();
    // A forced second execution (e.g. programmatic path) supersedes the first.
    fireEvent.click(screen.getByRole("button", { name: /运行全部/ }));
    expect(calls).toBe(1);

    // Reset the store into a simulated second run whose fast response lands while
    // the first slow promise is still unresolved; the stale slow response later
    // must be ignored by the per-tab execution serial.
    for (const resolve of slowResolvers) resolve({
      queryId: "slow",
      results: [{
        columns: [{ name: "slow", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
        rows: [[{ kind: "number", value: "99" }]],
        rowCount: 1,
        affectedRows: 0,
        lastInsertId: null,
        executionTimeMs: 10,
        warnings: [],
        statement: "SELECT SLEEP(10)",
        truncated: false,
      }],
      totalExecutionTimeMs: 10,
    });
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(current.running).toBe(false);
      expect(current.results[0]?.columns[0]?.name).toBe("slow");
    });
    execSpy.mockRestore();
  });

  it("blocks write statements on read-only profiles while allowing SELECT", async () => {
    const list = await ipc.listConnections();
    useConnectionStore.setState({
      connections: list,
      statuses: { "conn-staging": "connected" },
      selectedConnectionId: "conn-staging",
      selectedDatabase: {},
      caches: {},
      expandedNodes: {},
      filterQuery: "",
    });
    const tabId = useTabStore.getState().openQuery({ connectionId: "conn-staging", database: "analytics", sql: "DELETE FROM events" });
    const tab = useTabStore.getState().tabs.find((item) => item.id === tabId) as QueryTab;
    const execSpy = vi.spyOn(ipc, "executeMultiQuery");
    render(<QueryView tab={tab} />);

    fireEvent.click(screen.getByRole("button", { name: /运行全部/ }));
    await waitFor(() => expect(useAppStore.getState().toasts.some((item) => item.title === "只读连接")).toBe(true));
    expect(execSpy).not.toHaveBeenCalled();

    const selectSpy = vi.spyOn(ipc, "executeMultiQuery").mockResolvedValue({
      queryId: "q",
      results: [],
      totalExecutionTimeMs: 1,
    });
    useTabStore.getState().updateTab<QueryTab>(tab.id, { sqlText: "SELECT 1" });
    const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    const { unmount } = render(<QueryView tab={updated} />);
    fireEvent.click(screen.getAllByRole("button", { name: /运行全部/ }).at(-1)!);
    await waitFor(() => expect(selectSpy).toHaveBeenCalled());
    unmount();
    selectSpy.mockRestore();
    execSpy.mockRestore();
  });

  it("shows the 1,000-row safety truncation hint and paginates returned rows", async () => {
    const tab = await setupQuery("SELECT * FROM big_table");
    const columns = [{ name: "id", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false, comment: "主键" }];
    const rows = Array.from({ length: 1_500 }, (_, index) => [{ kind: "number" as const, value: String(index + 1) }]);
    const execSpy = vi.spyOn(ipc, "executeMultiQuery").mockImplementation(async (request) => ({
      queryId: request.queryId,
      results: [{
        columns,
        rows,
        rowCount: rows.length,
        affectedRows: 0,
        lastInsertId: null,
        executionTimeMs: 1,
        warnings: [],
        statement: request.sql,
        truncated: true,
      }],
      totalExecutionTimeMs: 1,
    }));

    const { rerender } = render(<QueryView tab={tab} />);
    fireEvent.click(screen.getByRole("button", { name: /运行全部/ }));
    await waitFor(() => expect(useTabStore.getState().tabs.find((item) => item.id === tab.id)).toMatchObject({ running: false }));
    const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    rerender(<QueryView tab={updated} />);

    expect(await screen.findByTestId("query-truncated-banner")).toHaveTextContent("1,500 行");
    expect(screen.getByTestId("column-comment-id")).toHaveTextContent("主键");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查询结果下一页" }));
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByText(/1,001–1,500 行/)).toBeInTheDocument();
    expect(screen.getByTestId("query-result-grid")).toHaveAttribute("aria-rowcount", "501");
    execSpy.mockRestore();
  });
});
