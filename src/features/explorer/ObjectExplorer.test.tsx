import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../../api/client";
import { mockServer, resetMockServerState } from "../../api/mockServer";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore } from "../../stores/useTabStore";
import { ObjectExplorer } from "./ObjectExplorer";

async function seedConnections(): Promise<void> {
  const list = await import("../../api/client").then(({ ipc }) => ipc.listConnections());
  useConnectionStore.setState({
    connections: list,
    statuses: { "conn-local": "connected" },
    expandedNodes: {},
    caches: {},
    filterQuery: "",
    selectedConnectionId: "conn-local",
    selectedDatabase: {},
  });
}
beforeEach(async () => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  await seedConnections();
  useAppStore.setState({ toasts: [], activityLogs: [] });
  useTabStore.setState({ tabs: [], activeTabId: null });
});
afterEach(() => resetIpcTransport());

describe("ObjectExplorer", () => {
  it("lazy-loads connection -> database -> tables in sequence", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);

    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await waitFor(() => expect(screen.getByTestId("database-row-opencat_demo")).toBeInTheDocument());
    expect(useConnectionStore.getState().caches["conn-local"]?.tables.opencat_demo).toBeUndefined();

    fireEvent.click(screen.getByTestId("database-row-opencat_demo"));
    await waitFor(() => expect(screen.getByTestId("table-row-users")).toBeInTheDocument());
    expect(screen.getByTestId("table-row-benchmark_10000")).toBeInTheDocument();
    expect(screen.getByTestId("view-row-active_users")).toBeInTheDocument();
    expect(screen.getByTestId("connection-icon-conn-local")).toHaveClass("text-blue-500");
    expect(screen.getByTestId("database-icon-opencat_demo")).toHaveClass("text-green-600");
    expect(screen.getByTestId("table-icon-users")).toHaveClass("text-slate-500");

    fireEvent.click(screen.getByTestId("table-row-users"));
    expect(useTabStore.getState().tabs[0]).toMatchObject({
      type: "table-data",
      connectionId: "conn-local",
      database: "opencat_demo",
      table: "users",
    });
  });

  it("filters connections and loaded objects by search query", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await screen.findByTestId("database-row-opencat_demo");
    fireEvent.click(screen.getByTestId("database-row-opencat_demo"));
    await screen.findByTestId("table-row-users");

    const input = screen.getByLabelText("筛选对象");
    fireEvent.change(input, { target: { value: "benchmark" } });
    expect(screen.getByTestId("table-row-benchmark_10000")).toBeInTheDocument();
    expect(screen.queryByTestId("table-row-users")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "只读示例 B" } });
    expect(screen.getByTestId("connection-row-conn-prod")).toBeInTheDocument();
    expect(screen.queryByTestId("connection-row-conn-local")).not.toBeInTheDocument();
  });

  it("opens a viewport-clamped context menu with table actions", async () => {
    const dropSpy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(800);
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await screen.findByTestId("database-row-opencat_demo");
    fireEvent.click(screen.getByTestId("database-row-opencat_demo"));
    await screen.findByTestId("table-row-users");

    fireEvent.contextMenu(screen.getByTestId("table-row-users"), { clientX: 795, clientY: 790 });
    const menu = screen.getByTestId("context-menu");
    expect(screen.getByText("打开表数据")).toBeInTheDocument();
    expect(screen.getByText("复制建表 DDL")).toBeInTheDocument();
    expect(screen.getByText("删除表")).toBeInTheDocument();
    expect(Number.parseFloat(menu.style.left)).toBeLessThanOrEqual(800 - 208 - 8);
    dropSpy.mockRestore();
  });

  it("disables create/drop/design actions for read-only profiles and explains why", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-staging"), { clientX: 80, clientY: 90 });
    expect(screen.getByRole("menuitem", { name: /新建数据库/ })).toBeDisabled();
    fireEvent.pointerDown(document.body);
    fireEvent.click(screen.getByLabelText("展开 只读示例 A"));
    await screen.findByTestId("database-row-analytics");
    fireEvent.contextMenu(screen.getByTestId("database-row-analytics"), { clientX: 80, clientY: 90 });
    expect(screen.getByRole("menuitem", { name: /删除数据库/ })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /新建表/ })).toBeDisabled();
  });

  it("starts a query from the connection context menu", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /新建查询/ }));
    expect(useTabStore.getState().tabs[0]?.type).toBe("query");
    expect(useTabStore.getState().tabs[0]?.database).toBe("opencat_demo");
  });

  it("supports keyboard roving, Escape close, and Enter activation in the context menu", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    const menu = screen.getByTestId("context-menu");
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[0]));

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[1]);
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[0]);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("context-menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    const reopened = screen.getByTestId("context-menu");
    await waitFor(() => expect(document.activeElement).toBe(within(reopened).getAllByRole("menuitem")[0]));
    const items = within(reopened).getAllByRole("menuitem");
    const queryIndex = items.findIndex((item) => item.textContent?.includes("新建查询"));
    for (let index = 0; index < queryIndex; index += 1) {
      fireEvent.keyDown(window, { key: "ArrowDown" });
    }
    const target = document.activeElement as HTMLElement;
    expect(target.textContent).toContain("新建查询");
    fireEvent.keyDown(window, { key: "Enter" });
    expect(useTabStore.getState().tabs[0]?.type).toBe("query");
  });

  it("synchronizes the selected connection and database when interacting with database objects", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    const databaseRow = await screen.findByTestId("database-row-opencat_demo");

    fireEvent.click(databaseRow);
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    expect(databaseRow).toHaveAttribute("aria-selected", "true");
    expect(databaseRow).toHaveAttribute("data-selected", "true");
    expect(databaseRow).toHaveClass("bg-accent/[0.07]");

    await screen.findByTestId("table-row-users");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.doubleClick(screen.getByTestId("table-row-users"));
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");

    fireEvent.contextMenu(screen.getByTestId("view-row-active_users"), { clientX: 80, clientY: 90 });
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.pointerDown(document.body);

    fireEvent.doubleClick(screen.getByTestId("table-row-users"));
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");

    // Re-select another connection, then ensure a database right-click selects
    // both the connection and its database again.
    useConnectionStore.getState().selectConnection("conn-staging");
    useConnectionStore.getState().setSelectedDatabase("conn-staging", "analytics");
    fireEvent.contextMenu(databaseRow, { clientX: 80, clientY: 90 });
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.pointerDown(document.body);
    fireEvent.doubleClick(databaseRow);
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
  });

  it("prefers the selected database when creating a query from the connection context menu", async () => {
    useConnectionStore.getState().setSelectedDatabase("conn-local", "analytics");
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /新建查询/ }));
    expect(useTabStore.getState().tabs[0]).toMatchObject({
      type: "query",
      connectionId: "conn-local",
      database: "analytics",
    });
  });

  it("selects table, view, and routine nodes on click, double-click, and context menu", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await screen.findByTestId("database-row-opencat_demo");
    fireEvent.click(screen.getByTestId("database-row-opencat_demo"));
    await screen.findByTestId("table-row-users");

    fireEvent.click(screen.getByTestId("table-row-users"));
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.pointerDown(document.body);
    fireEvent.click(screen.getByTestId("view-row-active_users"));
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.pointerDown(document.body);

    const routine = await screen.findByText("sp_refresh_user_stats");
    fireEvent.click(routine);
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
    fireEvent.pointerDown(document.body);
    fireEvent.contextMenu(routine, { clientX: 80, clientY: 90 });
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
  });
});

describe("ObjectExplorer request sequencing and state cleanup", () => {
  it("discards stale database list responses and ignores connect results after disconnect", async () => {
    const { ipc } = await import("../../api/client");
    const originalList = ipc.listDatabases.bind(ipc);
    let resolveFirst: ((value: Awaited<ReturnType<typeof ipc.listDatabases>>) => void) | null = null;
    const firstPromise = new Promise<Awaited<ReturnType<typeof ipc.listDatabases>>>((resolve) => {
      resolveFirst = resolve;
    });
    let listCalls = 0;
    const listSpy = vi.spyOn(ipc, "listDatabases").mockImplementation((request) => {
      listCalls += 1;
      if (listCalls === 1) return firstPromise;
      return originalList(request);
    });
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    // Trigger two refreshes of the same connection.
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await waitFor(() => expect(listCalls).toBe(1));
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    // First request resolves late with stale data: it must be ignored.
    (resolveFirst as ((value: Awaited<ReturnType<typeof ipc.listDatabases>>) => void) | null)?.([{ name: "stale_db", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", tableCount: 1 }]);
    await waitFor(() => expect(useConnectionStore.getState().caches["conn-local"]?.databases?.some((db) => db.name === "stale_db")).not.toBe(true));
    listSpy.mockRestore();

    // A superseded connect resolution must not overwrite a newer request.
    const originalDisconnect = ipc.disconnectConnection.bind(ipc);
    useConnectionStore.setState({ statuses: { "conn-local": "disconnected" }, expandedNodes: {}, caches: {}, selectedDatabase: {} });
    const connectResolvers: Array<(value: Awaited<ReturnType<typeof ipc.connectConnection>>) => void> = [];
    const connectPromise = new Promise<Awaited<ReturnType<typeof ipc.connectConnection>>>((resolve) => {
      connectResolvers.push(resolve);
    });
    const connectSpy = vi.spyOn(ipc, "connectConnection").mockReturnValue(connectPromise);
    const disconnectSpy = vi.spyOn(ipc, "disconnectConnection").mockResolvedValue(null);
    fireEvent.click(screen.getByLabelText("展开 本地开发 MySQL"));
    await waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
    useConnectionStore.getState().setStatus("conn-local", "connected");
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    const disconnectItem = screen.getByRole("menuitem", { name: /断开/ });
    fireEvent.click(disconnectItem);
    await waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));
    for (const resolve of connectResolvers) resolve("connected");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(useConnectionStore.getState().statuses["conn-local"]).not.toBe("connected");
    connectSpy.mockRestore();
    disconnectSpy.mockRestore();
    void originalDisconnect;
  });

  it("clears connection state, caches, selection, and tabs after deleting a connection", async () => {
    useConnectionStore.setState({
      connections: await import("../../api/client").then(({ ipc }) => ipc.listConnections()),
      statuses: { "conn-local": "connected" },
      expandedNodes: { "conn:conn-local": true },
      caches: { "conn-local": { databases: [{ name: "opencat_demo", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", tableCount: 1 }], tables: {}, views: {}, routines: {} } },
      filterQuery: "",
      selectedConnectionId: "conn-local",
      selectedDatabase: { "conn-local": "opencat_demo" },
    });
    const tabId = useTabStore.getState().openTableData({ connectionId: "conn-local", database: "opencat_demo", table: "users" });
    expect(useTabStore.getState().tabs.map((tab) => tab.id)).toContain(tabId);
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除连接/ }));
    await waitFor(() => expect(useConnectionStore.getState().connections.some((item) => item.id === "conn-local")).toBe(false));
    const state = useConnectionStore.getState();
    expect(state.caches["conn-local"]).toBeUndefined();
    expect(state.expandedNodes["conn:conn-local"]).toBeUndefined();
    expect(state.selectedDatabase["conn-local"]).toBeUndefined();
    expect(state.statuses["conn-local"]).toBeUndefined();
    expect(useTabStore.getState().tabs.some((tab) => tab.connectionId === "conn-local")).toBe(false);
  });

  it("closes tabs, clears selected database, and reloads databases after dropping a database", async () => {
    useConnectionStore.setState({
      connections: await import("../../api/client").then(({ ipc }) => ipc.listConnections()),
      statuses: { "conn-local": "connected" },
      expandedNodes: { "conn:conn-local": true, "db:conn-local:opencat_demo": true },
      caches: {},
      filterQuery: "",
      selectedConnectionId: "conn-local",
      selectedDatabase: { "conn-local": "opencat_demo" },
    });
    const tabId = useTabStore.getState().openTableData({ connectionId: "conn-local", database: "opencat_demo", table: "users" });
    expect(useTabStore.getState().tabs.map((tab) => tab.id)).toContain(tabId);
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /刷新/ }));
    await screen.findByTestId("database-row-opencat_demo");
    fireEvent.contextMenu(screen.getByTestId("database-row-opencat_demo"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除数据库/ }));
    const input = await screen.findByLabelText("确认对象名称");
    fireEvent.change(input, { target: { value: "opencat_demo" } });
    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    await waitFor(() => expect(useTabStore.getState().tabs.some((tab) => tab.id === tabId)).toBe(false));
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("database-row-opencat_demo")).not.toBeInTheDocument());
  });

  it("bounds concurrent metadata refreshes when refreshing all connected profiles", async () => {
    const connected = Array.from({ length: 5 }, (_, index) => ({
      ...useConnectionStore.getState().connections[0]!,
      id: `bulk-${index}`,
      name: `Bulk ${index}`,
    }));
    useConnectionStore.setState({
      connections: connected,
      statuses: Object.fromEntries(connected.map((connection) => [connection.id, "connected" as const])),
      caches: {},
    });
    let active = 0;
    let peak = 0;
    const original = ipc.listDatabases.bind(ipc);
    const spy = vi.spyOn(ipc, "listDatabases").mockImplementation(async (request) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      const result = await original(request);
      active -= 1;
      return result;
    });
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.click(screen.getByLabelText("刷新对象浏览器"));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(5));
    expect(peak).toBeLessThanOrEqual(2);
    spy.mockRestore();
  });
});
