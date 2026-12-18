import { fireEvent, render, screen } from "@testing-library/react";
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
});
