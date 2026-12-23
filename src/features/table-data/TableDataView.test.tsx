import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../../api/client";
import { mockServer, resetMockServerState } from "../../api/mockServer";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type TableDataTab } from "../../stores/useTabStore";
import { TableDataView } from "./TableDataView";

function Harness({ tabId }: { tabId: string }) {
  const tab = useTabStore((state) => state.tabs.find((item) => item.id === tabId)) as TableDataTab | undefined;
  return tab ? <TableDataView tab={tab} /> : null;
}

async function setupTable(table = "users", database = "opencat_demo"): Promise<TableDataTab> {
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
  const tabId = useTabStore.getState().openTableData({ connectionId: "conn-local", database, table });
  return useTabStore.getState().tabs.find((item) => item.id === tabId) as TableDataTab;
}

beforeEach(() => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  useAppStore.setState({ toasts: [], activityLogs: [] });
  useTabStore.setState({ tabs: [], activeTabId: null, pendingCloseTabId: null });
});
afterEach(() => resetIpcTransport());

describe("TableDataView", () => {
  it("paginates, sorts, and applies a WHERE filter", async () => {
    const tab = await setupTable();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("9007199254740993");

    expect(screen.getByText(/1–50 \/ 50 行/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "上一页" }));
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    fireEvent.click(screen.getByTestId("header-id"));
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ type: "table-data", sorts: [{ column: "id", direction: "asc" }] }));
    expect(screen.getByTestId("header-id").textContent).toContain("▲");

    fireEvent.change(screen.getByLabelText("WHERE 筛选条件"), { target: { value: "status = 'inactive'" } });
    fireEvent.click(screen.getByRole("button", { name: "应用" }));
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ whereClause: "status = 'inactive'" }));
    expect(screen.getByTestId("table-data-grid").querySelectorAll("[data-testid^='grid-row-']").length).toBe(1);
  });

  it("requests zero-based pages and renders the next page correctly", async () => {
    const fetchSpy = vi.spyOn(ipc, "fetchTableData");
    const tab = await setupTable("benchmark_10000");
    render(<Harness tabId={tab.id} />);
    expect(await screen.findByText("1–1,000 / 10,000 行", {}, { timeout: 30_000 })).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 0, pageSize: 1000 }));

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ page: 1 }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 1, pageSize: 1000 })),
    );
    expect(await screen.findByText("1,001–2,000 / 10,000 行", {}, { timeout: 30_000 })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("当前页码"), { target: { value: "10" } });
    fireEvent.keyDown(screen.getByLabelText("当前页码"), { key: "Enter" });
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ page: 9 }));
    expect(await screen.findByText("9,001–10,000 / 10,000 行", {}, { timeout: 30_000 })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("每页行数"), { target: { value: "5000" } });
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ page: 0, pageSize: 5000 }));
    expect(await screen.findByText("1–5,000 / 10,000 行", {}, { timeout: 30_000 })).toBeInTheDocument();
    fetchSpy.mockRestore();
  });

  it("shows optional Chinese column comments and allows hiding them", async () => {
    const tab = await setupTable("users");
    render(<Harness tabId={tab.id} />);
    expect(await screen.findByTestId("column-comment-name", {}, { timeout: 30_000 })).toHaveTextContent("姓名，支持中文与 Emoji");
    fireEvent.click(screen.getByRole("button", { name: "隐藏注释" }));
    expect(screen.queryByTestId("column-comment-name")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "显示注释" }));
    expect(await screen.findByTestId("column-comment-name", {}, { timeout: 30_000 })).toBeInTheDocument();
  });

  it("adds, edits rows, previews generated SQL, and commits", async () => {
    const tab = await setupTable();
    const applySpy = vi.spyOn(ipc, "applyTableChanges");
    const { rerender } = render(<TableDataView tab={tab} />);
    await screen.findByText("9007199254740993");

    fireEvent.click(screen.getByRole("button", { name: /新增行/ }));
    let latest = useTabStore.getState().tabs.find((item) => item.id === tab.id) as TableDataTab;
    expect(latest.addedRows).toHaveLength(1);
    rerender(<TableDataView tab={latest} />);

    const nameCell = await screen.findByTestId("cell-0-name");
    fireEvent.doubleClick(nameCell);
    const input = screen.getByLabelText("编辑 name");
    fireEvent.change(input, { target: { value: "新用户 🚀" } });
    fireEvent.keyDown(input, { key: "Enter" });
    latest = useTabStore.getState().tabs.find((item) => item.id === tab.id) as TableDataTab;
    expect(latest.dirty).toBe(true);

    rerender(<TableDataView tab={latest} />);
    fireEvent.click(screen.getByRole("button", { name: /预览 & 保存修改/ }));
    const modal = await screen.findByTestId("sql-preview-modal");
    expect(within(modal).getByText(/INSERT INTO/)).toBeInTheDocument();
    expect(within(modal).getByText(/新用户 🚀/)).toBeInTheDocument();
    expect(applySpy).toHaveBeenCalledWith(expect.objectContaining({ previewOnly: true }));

    fireEvent.click(within(modal).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(applySpy).toHaveBeenCalledWith(expect.objectContaining({ previewOnly: false })));
    await waitFor(() => expect(useTabStore.getState().tabs.find((item) => item.id === tab.id)).toMatchObject({ dirty: false, addedRows: [] }));
    applySpy.mockRestore();
  });

  it("shows the no-primary-key read-only banner", async () => {
    const tab = await setupTable("audit_logs");
    render(<TableDataView tab={tab} />);
    expect(await screen.findByTestId("no-pk-banner")).toBeInTheDocument();
    expect(screen.getByText(/没有主键/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /新增行/ })).toBeDisabled();
  });
});

describe("TableDataView read-only, empty string, and validation semantics", () => {
  it("disables write controls and explains read-only connections", async () => {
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
    const tabId = useTabStore.getState().openTableData({ connectionId: "conn-staging", database: "analytics", table: "events" });
    const tab = useTabStore.getState().tabs.find((item) => item.id === tabId) as TableDataTab;
    render(<TableDataView tab={tab} />);
    await screen.findByText(/只读连接/);
    expect(screen.getByRole("button", { name: /新增行/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /删除行/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /预览 & 保存修改/ })).toBeDisabled();
  });

  it("preserves intentional empty strings in inserted rows instead of converting them to NULL", async () => {
    const tab = await setupTable();
    render(<Harness tabId={tab.id} />);
    await screen.findByText("9007199254740993");
    fireEvent.click(screen.getByRole("button", { name: /新增行/ }));
    const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id) as TableDataTab;
    expect(latest.addedRows[0]?.[1]).toEqual({ kind: "text", value: "" });

    const applySpy = vi.spyOn(ipc, "applyTableChanges").mockResolvedValue({
      previewOnly: true,
      statements: [],
      applied: false,
      affectedRows: 0,
      executionTimeMs: 1,
    });
    // Harness already renders the view; the new row is present in its tab state.
    fireEvent.click(screen.getByRole("button", { name: /预览 & 保存修改/ }));
    await waitFor(() => expect(applySpy).toHaveBeenCalled());
    const mutations = applySpy.mock.calls[0]?.[0]?.mutations ?? [];
    expect(mutations[0]).toMatchObject({ kind: "insert", values: expect.objectContaining({ name: { kind: "text", value: "" } }) });
    applySpy.mockRestore();
  });

  it("maps literal text NULL to a text cell and offers explicit NULL/empty actions", async () => {
    const { DataGrid } = await import("../../components/DataGrid");
    const cols = [{ name: "note", columnType: "varchar(20)", dataType: "varchar", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false }];
    const onCellEdit = vi.fn();
    render(<DataGrid columns={cols} rows={[[{ kind: "text", value: "NULL" }]]} editable onCellEdit={onCellEdit} />);
    fireEvent.click(screen.getByLabelText("编辑单元格 1-note"));
    fireEvent.click(screen.getByLabelText("设为 NULL"));
    expect(onCellEdit).toHaveBeenLastCalledWith(0, 0, { kind: "null" });
    fireEvent.click(screen.getByLabelText("编辑单元格 1-note"));
    fireEvent.click(screen.getByLabelText("设为空字符串"));
    expect(onCellEdit).toHaveBeenLastCalledWith(0, 0, { kind: "text", value: "" });
  });
});

describe("TableDataView loading guard", () => {
  it("ignores page and refresh triggers while a table fetch is in flight", async () => {
    const tab = await setupTable("benchmark_10000");
    let resolveFirst: ((value: Awaited<ReturnType<typeof ipc.fetchTableData>>) => void) | null = null;
    const originalFetch = ipc.fetchTableData.bind(ipc);
    const firstPromise = new Promise<Awaited<ReturnType<typeof ipc.fetchTableData>>>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const fetchSpy = vi.spyOn(ipc, "fetchTableData").mockImplementation(async (request) => {
      calls += 1;
      if (calls === 1) return firstPromise;
      return originalFetch(request);
    });
    render(<Harness tabId={tab.id} />);
    await waitFor(() => expect(calls).toBe(1));
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
    expect(calls).toBe(1);

    const resolve = resolveFirst as ((value: Awaited<ReturnType<typeof ipc.fetchTableData>>) => void) | null;
    resolve?.(await originalFetch({
      connectionId: tab.connectionId,
      schema: tab.database,
      table: tab.table,
      page: 0,
      pageSize: tab.pageSize,
      sorts: [],
      whereClause: null,
    }));
    await waitFor(() => expect(screen.getByRole("button", { name: "下一页" })).toBeEnabled());
    fetchSpy.mockRestore();
  });
});
