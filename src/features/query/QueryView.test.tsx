import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

    fireEvent.click(screen.getByRole("button", { name: "清空结果" }));
    await waitFor(() => {
      const cleared = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(cleared.results).toEqual([]);
      expect(cleared.messageSummary).toBeNull();
    });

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

describe("QueryView database selection and SQL editor context menu", () => {
  it("renders a fallback option for an unloaded tab database and synchronizes the selected database", async () => {
    const tab = await setupQuery("SELECT 1");
    render(<QueryView tab={tab} />);
    const select = screen.getByLabelText("查询数据库") as HTMLSelectElement;
    expect(select.value).toBe("opencat_demo");
    expect(within(select).getByRole("option", { name: "opencat_demo" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "(无默认数据库) selected" })).not.toBeInTheDocument();

    act(() => {
      useConnectionStore.getState().setDatabases("conn-local", [
        { name: "opencat_demo", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", tableCount: 5 },
        { name: "analytics", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", tableCount: 2 },
      ]);
    });
    await waitFor(() => expect(within(select).getByRole("option", { name: "analytics" })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: "analytics" } });
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.database).toBe("analytics");
    });
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("analytics");

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.database).toBeNull();
    });
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBeNull();
  });

  it("opens an accessible bilingual editor context menu with correct disabled states and supports keyboard activation, undo/redo, format, and clear", async () => {
    const tab = await setupQuery("select id from users");
    render(<QueryView tab={tab} />);
    const content = screen.getByLabelText("SQL 查询编辑器");

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    const menu = screen.getByTestId("sql-editor-context-menu");
    expect(menu).toHaveAttribute("role", "menu");
    expect(screen.getByRole("menuitem", { name: /运行选中 \(Run Selection\)/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /运行全部 \(Run All\)/ })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /格式化 SQL \(Format SQL\)/ })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /剪切 \(Cut\)/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /复制 \(Copy\)/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /粘贴 \(Paste\)/ })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /全选 \(Select All\)/ })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /撤销 \(Undo\)/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /重做 \(Redo\)/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /清空 \(Clear\)/ })).toBeEnabled();

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /运行全部 \(Run All\)/ })));

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect((document.activeElement as HTMLElement).textContent).toContain("格式化 SQL");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "End" });
    expect((document.activeElement as HTMLElement).textContent).toContain("清空");
    fireEvent.keyDown(window, { key: "Home" });
    expect((document.activeElement as HTMLElement).textContent).toContain("运行全部");

    fireEvent.keyDown(window, { key: "End" });
    expect((document.activeElement as HTMLElement).textContent).toContain("清空");
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    const restoredMenu = screen.getByTestId("sql-editor-context-menu");
    fireEvent.click(within(restoredMenu).getByRole("menuitem", { name: /撤销 \(Undo\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("select id from users");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /重做 \(Redo\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    const escapeMenu = screen.getByTestId("sql-editor-context-menu");
    await waitFor(() => expect(document.activeElement).toBe(within(escapeMenu).getByRole("menuitem", { name: /粘贴 \(Paste\)/ })));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("sql-editor-context-menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /撤销 \(Undo\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("select id from users");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /清空 \(Clear\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    const emptyMenu = screen.getByTestId("sql-editor-context-menu");
    expect(within(emptyMenu).getByRole("menuitem", { name: /运行全部 \(Run All\)/ })).toBeDisabled();
    expect(within(emptyMenu).getByRole("menuitem", { name: /格式化 SQL \(Format SQL\)/ })).toBeDisabled();
    expect(within(emptyMenu).getByRole("menuitem", { name: /全选 \(Select All\)/ })).toBeDisabled();
    expect(within(emptyMenu).getByRole("menuitem", { name: /清空 \(Clear\)/ })).toBeDisabled();
    expect(within(emptyMenu).getByRole("menuitem", { name: /撤销 \(Undo\)/ })).toBeEnabled();

    fireEvent.click(within(emptyMenu).getByRole("menuitem", { name: /撤销 \(Undo\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("select id from users");
    });

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    expect(screen.getByTestId("sql-editor-context-menu")).toBeInTheDocument();
    fireEvent.pointerDown(content);
    expect(screen.queryByTestId("sql-editor-context-menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent(window, new Event("resize"));
    expect(screen.queryByTestId("sql-editor-context-menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent(window, new Event("scroll"));
    expect(screen.queryByTestId("sql-editor-context-menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /格式化 SQL \(Format SQL\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toContain("SELECT");
      expect(updated.sqlText).toContain("FROM");
    });
  });

  it("supports clipboard cut/copy/paste with CodeMirror document sync and safe clipboard failure handling", async () => {
    const tab = await setupQuery("SELECT abc");
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue("x");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText },
    });
    render(<QueryView tab={tab} />);
    const content = screen.getByLabelText("SQL 查询编辑器");

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /全选 \(Select All\)/ }));
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /复制 \(Copy\)/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("SELECT abc"));

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /粘贴 \(Paste\)/ }));
    await waitFor(() => expect(readText).toHaveBeenCalled());
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("x");
    });

    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /全选 \(Select All\)/ }));
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /剪切 \(Cut\)/ }));
    await waitFor(() => expect(useAppStore.getState().toasts.some((item) => item.title === "无法剪切")).toBe(true));
    expect((useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab).sqlText).toBe("x");

    readText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /粘贴 \(Paste\)/ }));
    await waitFor(() => expect(useAppStore.getState().toasts.some((item) => item.title === "无法粘贴")).toBe(true));

    readText.mockResolvedValueOnce("z");
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /粘贴 \(Paste\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("z");
    });
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /全选 \(Select All\)/ }));
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /剪切 \(Cut\)/ }));
    await waitFor(() => {
      const updated = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
      expect(updated.sqlText).toBe("");
    });
    expect(writeText).toHaveBeenLastCalledWith("z");
  });

  it("keeps editing context actions enabled on read-only connections while running actions respect read-only SQL validation", async () => {
    const list = await ipc.listConnections();
    const staging = list.find((item) => item.id === "conn-staging");
    if (!staging) throw new Error("expected staging profile");
    useConnectionStore.setState({
      connections: list,
      statuses: { "conn-staging": "connected" },
      selectedConnectionId: "conn-staging",
      selectedDatabase: {},
      caches: {},
      expandedNodes: {},
      filterQuery: "",
    });
    const tabId = useTabStore.getState().openQuery({
      connectionId: "conn-staging",
      database: "analytics",
      sql: "DELETE FROM events",
    });
    const tab = useTabStore.getState().tabs.find((item) => item.id === tabId) as QueryTab;
    const execSpy = vi.spyOn(ipc, "executeMultiQuery");
    render(<QueryView tab={tab} />);
    const content = screen.getByLabelText("SQL 查询编辑器");
    fireEvent.contextMenu(content, { clientX: 20, clientY: 20 });
    const menu = screen.getByTestId("sql-editor-context-menu");
    expect(within(menu).getByRole("menuitem", { name: /剪切 \(Cut\)/ })).toBeDisabled();
    expect(within(menu).getByRole("menuitem", { name: /粘贴 \(Paste\)/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: /格式化 SQL \(Format SQL\)/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: /清空 \(Clear\)/ })).toBeEnabled();

    expect(within(menu).getByRole("menuitem", { name: /运行全部 \(Run All\)/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: /运行选中 \(Run Selection\)/ })).toBeDisabled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /运行全部 \(Run All\)/ }));
    await waitFor(() => expect(useAppStore.getState().toasts.some((item) => item.title === "只读连接")).toBe(true));
    expect(execSpy).not.toHaveBeenCalled();

    useTabStore.getState().updateTab<QueryTab>(tab.id, { sqlText: "SELECT 1" });
    const selectTab = useTabStore.getState().tabs.find((item) => item.id === tab.id) as QueryTab;
    const { unmount } = render(<QueryView tab={selectTab} />);
    const selectContent = screen.getAllByLabelText("SQL 查询编辑器").at(-1)!;
    fireEvent.contextMenu(selectContent, { clientX: 20, clientY: 20 });
    const selectMenu = screen.getAllByTestId("sql-editor-context-menu").at(-1)!;
    expect(within(selectMenu).getByRole("menuitem", { name: /运行全部 \(Run All\)/ })).toBeEnabled();
    fireEvent.click(within(selectMenu).getByRole("menuitem", { name: /运行全部 \(Run All\)/ }));
    return unmount();
  });
});
