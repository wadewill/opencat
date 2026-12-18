import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useTabStore } from "../../stores/useTabStore";
import { TabStrip } from "./TabStrip";

describe("TabStrip overflow geometry and dirty close guards", () => {
  beforeEach(() => {
    useTabStore.setState({
      tabs: [],
      activeTabId: null,
      pendingCloseTabId: null,
      pendingCloseOthersId: null,
    });
    vi.restoreAllMocks();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
  });

  it("shows overflow arrows based on measured scroll width and scrolls the active CJK tab into view", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const firstId = useTabStore.getState().openQuery({
      connectionId: "conn-local",
      database: "opencat_demo",
      title: "查询一：用户列表",
    });
    useTabStore.getState().openQuery({
      connectionId: "conn-local",
      database: "opencat_demo",
      title: "查询二：订单统计",
    });
    render(<TabStrip />);
    const track = screen.getByRole("tablist");
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 640 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 240 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, writable: true, value: 0 });

    act(() => {
      fireEvent.scroll(track);
    });

    expect(screen.getByRole("button", { name: "向右滚动标签" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "向左滚动标签" })).toBeDisabled();

    act(() => {
      useTabStore.getState().setActiveTab(firstId);
    });
    expect(scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ block: "nearest", inline: "nearest" }),
    );
  });

  it("keeps the overflow arrows hidden when all tabs fit", () => {
    useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "短标签" });
    render(<TabStrip />);
    const track = screen.getByRole("tablist");
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 160 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 240 });
    act(() => {
      fireEvent.scroll(track);
    });
    expect(screen.queryByRole("button", { name: "向右滚动标签" })).toBeNull();
    expect(screen.queryByRole("button", { name: "向左滚动标签" })).toBeNull();
  });

  it("routes X, middle click, and context-menu closes through the dirty guard", () => {
    useTabStore.getState().openTableStructure({
      connectionId: "conn-local",
      database: "opencat_demo",
      table: "users",
    });
    const structureTab = useTabStore.getState().tabs[0];
    if (!structureTab) throw new Error("expected structure tab");
    useTabStore.getState().markStructureDirty(structureTab.id, true, 2);
    render(<TabStrip />);

    fireEvent.click(screen.getByRole("button", { name: /关闭 users · 结构/ }));
    expect(useTabStore.getState().pendingCloseTabId).toBe(structureTab.id);
    expect(useTabStore.getState().tabs).toHaveLength(1);
    useTabStore.getState().cancelCloseTab();

    fireEvent(
      screen.getByTestId(`tab-${structureTab.id}`),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(useTabStore.getState().pendingCloseTabId).toBe(structureTab.id);
    useTabStore.getState().cancelCloseTab();

    fireEvent.contextMenu(screen.getByTestId(`tab-${structureTab.id}`), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: /关闭当前标签页/ }));
    expect(useTabStore.getState().pendingCloseTabId).toBe(structureTab.id);
    expect(useTabStore.getState().tabs).toHaveLength(1);
  });
});
