import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App } from "./App";
import { resetIpcTransport, setMockIpcHandler } from "./api/client";
import { mockServer, resetMockServerState } from "./api/mockServer";
import { useAppStore } from "./stores/useAppStore";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useTabStore } from "./stores/useTabStore";

beforeEach(() => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  window.localStorage.clear();
  useAppStore.setState({ theme: "light", toasts: [], activityLogs: [], sidebarWidth: 280, logDrawerOpen: false });
  document.documentElement.dataset.theme = "light";
  useConnectionStore.setState({
    connections: [],
    statuses: {},
    expandedNodes: {},
    caches: {},
    filterQuery: "",
    selectedConnectionId: null,
    selectedDatabase: {},
  });
  useTabStore.setState({ tabs: [], activeTabId: null, pendingCloseTabId: null });
});

afterEach(() => {
  resetIpcTransport();
});

describe("OpenCat shell", () => {
  it("renders the desktop shell and switches theme", async () => {
    render(<App />);

    expect(screen.getByText("OpenCat")).toBeInTheDocument();
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();

    const themeButton = screen.getByRole("button", { name: "切换到深色主题" });
    fireEvent.click(themeButton);

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByRole("button", { name: "切换到浅色主题" })).toBeInTheDocument();
  });

  it("warms the database cache for already-connected profiles", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();
    await waitFor(() => {
      const cached = useConnectionStore.getState().caches["conn-local"]?.databases;
      expect(cached?.some((database) => database.name === "opencat_demo")).toBe(true);
    });
  });

  it("lazy-mounts workspace panes on first activation and keeps them mounted afterwards", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();

    const firstId = useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "Query A" });
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(1));

    // Add a second tab without activating it: it must not mount an editor.
    const secondId = useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "Query B" });
    useTabStore.setState((state) => ({
      tabs: state.tabs,
      activeTabId: firstId,
    }));
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(2));
    expect(screen.queryAllByLabelText("SQL 查询编辑器")).toHaveLength(1);

    // Activate the second tab: both panes stay mounted, only one is visible.
    useTabStore.getState().setActiveTab(secondId);
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(2));
    useTabStore.getState().setActiveTab(firstId);
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(2));
  });

  it("creates queries from the tab-strip plus button using the selected connection and selected database", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();
    act(() => {
      useConnectionStore.getState().selectConnection("conn-staging");
      useConnectionStore.getState().setSelectedDatabase("conn-staging", "analytics");
    });
    const initialId = useTabStore.getState().openQuery({
      connectionId: "conn-local",
      database: "opencat_demo",
      title: "已有查询",
    });
    await screen.findByTestId(`tab-${initialId}`);

    fireEvent.click(screen.getByTestId("tab-strip-new-query"));
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(2));
    expect(useTabStore.getState().tabs[1]).toMatchObject({
      type: "query",
      connectionId: "conn-staging",
      database: "analytics",
    });
  });

  it("uses the active tab connection/database when no selected connection is set and never passes an empty database string", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();
    act(() => {
      useConnectionStore.getState().selectConnection(null);
      useConnectionStore.getState().setSelectedDatabase("conn-local", null);
      const tabId = useTabStore.getState().openQuery({
        connectionId: "conn-local",
        database: "analytics",
        title: "当前查询",
      });
      useConnectionStore.getState().setSelectedDatabase("conn-local", null);
      useTabStore.setState({ activeTabId: tabId });
    });

    fireEvent.keyDown(window, { key: "t", metaKey: true });
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(2));
    const created = useTabStore.getState().tabs[1];
    expect(created).toMatchObject({ type: "query", connectionId: "conn-local", database: "analytics" });

    act(() => {
      useConnectionStore.getState().setSelectedDatabase("conn-local", null);
      useConnectionStore.getState().selectConnection("conn-local");
      const emptyTabId = useTabStore.getState().openQuery({
        connectionId: "conn-local",
        database: null,
        title: "空数据库查询",
      });
      useTabStore.setState({ activeTabId: emptyTabId });
    });
    fireEvent.click(screen.getAllByRole("button", { name: /新建查询/ })[0]!);
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(4));
    expect(useTabStore.getState().tabs[3]?.database).toBe("opencat_demo");
  });

  it("does not render floating toast overlays while preserving toast state and actions", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();
    act(() => {
      useAppStore.getState().pushToast({ kind: "success", title: "不应显示" });
    });
    expect(useAppStore.getState().toasts).toHaveLength(1);
    expect(screen.queryByText("不应显示")).not.toBeInTheDocument();
    const toastId = useAppStore.getState().toasts[0]?.id;
    expect(toastId).toBeTruthy();
    act(() => {
      if (toastId) useAppStore.getState().dismissToast(toastId);
    });
    expect(useAppStore.getState().toasts).toHaveLength(0);
  });
});

describe("App tab mount LRU", () => {
  it("unmounts closed and older inactive tab panes while preserving on-demand remounting", async () => {
    render(<App />);
    expect(await screen.findByText("本地开发 MySQL", {}, { timeout: 2000 })).toBeInTheDocument();

    const ids = Array.from({ length: 7 }, (_, index) =>
      useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: `LRU ${index}` }),
    );
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(1));
    for (const id of ids.slice(1)) {
      act(() => useTabStore.getState().setActiveTab(id));
    }
    // Active tab + at most four hidden tabs stay mounted; earlier panes are
    // disposed and can be remounted when activated again.
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(5));
    const oldest = ids[0]!;
    expect(within(screen.getByTestId(`workspace-tab-${oldest}`)).queryByLabelText("SQL 查询编辑器")).not.toBeInTheDocument();
    act(() => useTabStore.getState().setActiveTab(oldest));
    await waitFor(() => expect(screen.getAllByLabelText("SQL 查询编辑器")).toHaveLength(5));
    expect(within(screen.getByTestId(`workspace-tab-${oldest}`)).getByLabelText("SQL 查询编辑器")).toBeInTheDocument();

    const latest = ids.at(-1)!;
    act(() => useTabStore.getState().requestCloseTab(latest));
    await waitFor(() => expect(useTabStore.getState().tabs.some((tab) => tab.id === latest)).toBe(false));
    expect(screen.queryByTestId(`workspace-tab-${latest}`)).not.toBeInTheDocument();
  });
});
