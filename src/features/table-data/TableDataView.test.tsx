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
    await screen.findByText("1–100 / 10,000 行");
    expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 0, pageSize: 100 }));

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(useTabStore.getState().tabs[0]).toMatchObject({ page: 1 }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 1, pageSize: 100 })),
    );
    await screen.findByText("101–200 / 10,000 行");
    fetchSpy.mockRestore();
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
    fireEvent.click(screen.getByRole("button", { name: /预览 & 保存/ }));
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
