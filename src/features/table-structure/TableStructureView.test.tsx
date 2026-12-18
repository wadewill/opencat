import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../../api/client";
import { mockServer, resetMockServerState } from "../../api/mockServer";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type TableStructureTab } from "../../stores/useTabStore";
import { TableStructureView } from "./TableStructureView";

function seedStructureTab(): TableStructureTab {
  const tabId = useTabStore.getState().openTableStructure({ connectionId: "conn-local", database: "opencat_demo", table: "users" });
  return useTabStore.getState().tabs.find((item) => item.id === tabId) as TableStructureTab;
}

function Harness({ tabId }: { tabId: string }) {
  const tab = useTabStore((state) => state.tabs.find((item) => item.id === tabId)) as TableStructureTab | undefined;
  return tab ? <TableStructureView tab={tab} /> : null;
}

beforeEach(() => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  useTabStore.setState({ tabs: [], activeTabId: null, pendingCloseTabId: null });
  useAppStore.setState({ toasts: [], activityLogs: [] });
});
afterEach(() => resetIpcTransport());

describe("TableStructureView", () => {
  it("renders columns, indexes, foreign keys, and DDL sub-tabs", async () => {
    const tab = seedStructureTab();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("bigint unsigned");
    expect(screen.getByText("用户 ID（精确 64 位整数）")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /索引/ }));
    expect(await screen.findByText("idx_users_email")).toBeInTheDocument();
    expect(screen.getByTestId("table-structure-view").textContent).toContain("PRIMARY");

    fireEvent.click(screen.getByRole("tab", { name: /外键/ }));
    expect(screen.getByText("此表没有外键约束")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /DDL/ }));
    expect(screen.getByTestId("ddl-content").textContent).toContain("CREATE TABLE `users`");
    expect(screen.getByRole("button", { name: /复制 DDL/ })).toBeInTheDocument();
  });

  it("submits alter-table operations through preview and apply", async () => {
    const tab = seedStructureTab();
    const alterSpy = vi.spyOn(ipc, "alterTable");
    render(<TableStructureView tab={tab} />);
    await screen.findByText("bigint unsigned");

    fireEvent.click(screen.getByRole("button", { name: /添加字段/ }));
    fireEvent.change(screen.getByLabelText("字段名"), { target: { value: "nickname" } });
    fireEvent.change(screen.getByLabelText("字段类型"), { target: { value: "varchar(80)" } });
    fireEvent.change(screen.getByLabelText("字段注释"), { target: { value: "昵称 🐱" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));

    expect(await screen.findByText("nickname")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /预览 & 应用/ }));
    const dialog = await screen.findByRole("dialog", { name: "预览结构变更" });
    expect(within(dialog).getByText(/addColumn/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认应用" }));

    await waitFor(() => expect(alterSpy).toHaveBeenCalledTimes(1));
    expect(alterSpy.mock.calls[0]?.[0]).toMatchObject({
      connectionId: "conn-local",
      schema: "opencat_demo",
      table: "users",
      operations: [expect.objectContaining({ kind: "addColumn", column: expect.objectContaining({ name: "nickname", columnType: "varchar(80)" }) })],
    });
    await waitFor(() => expect(useAppStore.getState().toasts.some((item) => item.title === "表结构已更新")).toBe(true));
    alterSpy.mockRestore();
  });

  it("adds and previews an index alteration", async () => {
    const tab = seedStructureTab();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("bigint unsigned");
    fireEvent.click(screen.getByRole("tab", { name: /索引/ }));
    fireEvent.click(screen.getByRole("button", { name: /添加索引/ }));
    fireEvent.change(screen.getByLabelText("索引名称"), { target: { value: "idx_users_name" } });
    fireEvent.change(screen.getByLabelText("索引列"), { target: { value: "name" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(await screen.findByText("idx_users_name")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /预览 & 应用/ }));
    expect(await screen.findByText(/addIndex/)).toBeInTheDocument();
  });
});

describe("TableStructureView dirty guard and read-only propagation", () => {
  it("persists dirty state and refuses to discard unsaved edits on refresh", async () => {
    const tab = seedStructureTab();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("bigint unsigned");

    fireEvent.click(screen.getByRole("button", { name: /添加字段/ }));
    fireEvent.change(screen.getByLabelText("字段名"), { target: { value: "nickname" } });
    fireEvent.change(screen.getByLabelText("字段类型"), { target: { value: "varchar(80)" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      expect(current).toMatchObject({ dirty: true, pendingOpCount: 1 });
    });
    expect(await screen.findByTestId("structure-dirty-indicator")).toHaveTextContent("待应用 1 项");

    // Refresh must not silently drop pending DDL operations.
    fireEvent.click(screen.getByRole("button", { name: /刷新/ }));
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      expect(current).toMatchObject({ dirty: true, pendingOpCount: 1 });
    });
    expect(await screen.findByText("nickname")).toBeInTheDocument();
    expect(useAppStore.getState().toasts.some((item) => item.title === "有未应用的更改")).toBe(true);

    // Explicit discard clears dirty state.
    fireEvent.click(screen.getByRole("button", { name: "放弃更改" }));
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      expect(current).toMatchObject({ dirty: false, pendingOpCount: 0 });
    });
  });

  it("disables edits and explains read-only profiles", async () => {
    const { ipc } = await import("../../api/client");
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
    const tabId = useTabStore.getState().openTableStructure({ connectionId: "conn-staging", database: "analytics", table: "events" });
    const tab = useTabStore.getState().tabs.find((item) => item.id === tabId) as TableStructureTab;
    render(<TableStructureView tab={tab} />);
    await screen.findByRole("button", { name: /预览 & 应用/ });
    expect(screen.getByRole("button", { name: /预览 & 应用/ })).toBeDisabled();
    const addColumn = screen.getByRole("button", { name: /添加字段/ });
    expect(addColumn).toBeDisabled();
    expect(screen.getByText(/只读连接/)).toBeInTheDocument();
  });

  it("keeps pending structure edits and comment drafts across tab switch remounts", async () => {
    const tab = seedStructureTab();
    const { unmount } = render(<Harness tabId={tab.id} />);
    await screen.findByText("bigint unsigned");

    fireEvent.click(screen.getByRole("button", { name: /添加字段/ }));
    fireEvent.change(screen.getByLabelText("字段名"), { target: { value: "nickname" } });
    fireEvent.change(screen.getByLabelText("字段类型"), { target: { value: "varchar(80)" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => {
      const current = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      expect(current).toMatchObject({ dirty: true, pendingOpCount: 1 });
    });

    // Simulate switching away (inactive panes unmount) and back.
    unmount();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("bigint unsigned");
    expect(await screen.findByText("nickname")).toBeInTheDocument();
    expect(await screen.findByTestId("structure-dirty-indicator")).toHaveTextContent("待应用 1 项");
    const current = useTabStore.getState().tabs.find((item) => item.id === tab.id) as TableStructureTab;
    expect(current.pendingOps).toHaveLength(1);
  });
});
