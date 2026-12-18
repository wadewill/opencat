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
