import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useConnectionStore } from "../../stores/useConnectionStore";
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
    useConnectionStore.setState({
      selectedConnectionId: null,
      selectedDatabase: {},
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

  it("synchronizes the selected connection and database when switching tabs", () => {
    const localId = useTabStore.getState().openQuery({
      connectionId: "conn-local",
      database: "opencat_demo",
      title: "本地查询",
    });
    const stagingId = useTabStore.getState().openTableStructure({
      connectionId: "conn-staging",
      database: "analytics",
      table: "events",
    });
    useConnectionStore.getState().selectConnection("conn-local");
    render(<TabStrip />);

    fireEvent.click(screen.getByTestId(`tab-${stagingId}`));
    expect(useTabStore.getState().activeTabId).toBe(stagingId);
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-staging");
    expect(useConnectionStore.getState().selectedDatabase["conn-staging"]).toBe("analytics");

    fireEvent.click(screen.getByTestId(`tab-${localId}`));
    expect(useConnectionStore.getState().selectedConnectionId).toBe("conn-local");
    expect(useConnectionStore.getState().selectedDatabase["conn-local"]).toBe("opencat_demo");
  });

  it("renders the new-query button with keyboard hint and calls onNewQuery only when provided", () => {
    useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "短标签" });
    const onNewQuery = vi.fn();
    const { rerender } = render(<TabStrip onNewQuery={onNewQuery} />);
    const button = screen.getByTestId("tab-strip-new-query");
    expect(button).toHaveAttribute("aria-label", "新建查询");
    expect(button).toHaveAttribute("title", "新建查询 (⌘/Ctrl+T)");
    expect(button).toContainElement(button.querySelector("svg"));
    fireEvent.click(button);
    expect(onNewQuery).toHaveBeenCalledTimes(1);

    rerender(<TabStrip />);
    expect(screen.queryByTestId("tab-strip-new-query")).not.toBeInTheDocument();
  });

  it("keeps the new-query button and both overflow arrows outside the horizontal tab track", () => {
    useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "查询一" });
    useTabStore.getState().openQuery({ connectionId: "conn-local", database: "opencat_demo", title: "查询二" });
    render(<TabStrip onNewQuery={() => undefined} />);
    const track = screen.getByRole("tablist");
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 800 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 240 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, writable: true, value: 0 });
    act(() => fireEvent.scroll(track));

    const strip = screen.getByTestId("tab-strip");
    const left = screen.getByRole("button", { name: "向左滚动标签" });
    const right = screen.getByRole("button", { name: "向右滚动标签" });
    const plus = screen.getByTestId("tab-strip-new-query");
    expect(strip).toContainElement(plus);
    expect(track).not.toContainElement(plus);
    expect(track).not.toContainElement(left);
    expect(track).not.toContainElement(right);
    expect(right.previousElementSibling).toBe(track);
    expect(plus.previousElementSibling).toBe(right);
    expect(track).not.toHaveClass("flex-1");
    expect(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(right.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
