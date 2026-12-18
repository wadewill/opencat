import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetIpcTransport, setMockIpcHandler } from "../../api/client";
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

    fireEvent.change(input, { target: { value: "生产只读" } });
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

  it("starts a query from the connection context menu", async () => {
    render(<ObjectExplorer onCreateTable={() => undefined} />);
    fireEvent.contextMenu(screen.getByTestId("connection-row-conn-local"), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: /新建查询/ }));
    expect(useTabStore.getState().tabs[0]?.type).toBe("query");
  });
});
