import { Columns3, Copy, FileCode2, Plus, Table2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { isTabDirty, useTabStore, type WorkspaceTab } from "../../stores/useTabStore";

function tabIcon(tab: WorkspaceTab) {
  if (tab.type === "table-data") return <Table2 size={13} />;
  if (tab.type === "table-structure") return <Columns3 size={13} />;
  return <FileCode2 size={13} />;
}

interface TabStripProps {
  onNewQuery?: () => void;
}

export function TabStrip({ onNewQuery }: TabStripProps) {
  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const setActiveTab = useTabStore((state) => state.setActiveTab);
  const requestCloseTab = useTabStore((state) => state.requestCloseTab);
  const requestCloseOthers = useTabStore((state) => state.requestCloseOthers);

  const selectTab = useCallback(
    (tab: WorkspaceTab): void => {
      useConnectionStore.getState().selectConnection(tab.connectionId);
      if (tab.database) useConnectionStore.getState().setSelectedDatabase(tab.connectionId, tab.database);
      setActiveTab(tab.id);
    },
    [setActiveTab],
  );
  const trackRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabElementRefs = useRef(new Map<string, HTMLDivElement>());
  const [overflowing, setOverflowing] = useState(false);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; tabId: string; title: string } | null>(null);

  const syncOverflow = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = track.scrollWidth - track.clientWidth;
    setOverflowing(maxScroll > 1);
    setCanScrollLeft(track.scrollLeft > 1);
    setCanScrollRight(track.scrollLeft < maxScroll - 1);
  }, []);

  useLayoutEffect(() => {
    syncOverflow();
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => syncOverflow());
    observer.observe(track);
    for (const element of tabElementRefs.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [syncOverflow, tabs.length]);

  useEffect(() => {
    syncOverflow();
  }, [activeTabId, syncOverflow, tabs]);

  useEffect(() => {
    if (!activeTabId) return;
    const element = tabElementRefs.current.get(activeTabId);
    if (!element) return;
    element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    const timer = window.setTimeout(syncOverflow, 180);
    return () => window.clearTimeout(timer);
  }, [activeTabId, syncOverflow]);

  const scrollBy = (direction: -1 | 1): void => {
    const track = trackRef.current;
    if (!track) return;
    const distance = Math.max(120, Math.floor(track.clientWidth * 0.7));
    track.scrollBy({ left: direction * distance, behavior: "smooth" });
  };

  useEffect(() => {
    if (!contextMenu) return;
    const close = (): void => setContextMenu(null);
    const closeOnPointer = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        close();
        return;
      }
      const menu = menuRef.current;
      if (!menu) return;
      if (event.key === "Enter" || event.key === " ") {
        const active = document.activeElement as HTMLButtonElement | null;
        if (active && active.getAttribute("role") === "menuitem" && !active.disabled) {
          event.preventDefault();
          active.click();
        }
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
      if (items.length === 0) return;
      event.preventDefault();
      const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      let nextIndex = activeIndex;
      if (event.key === "ArrowDown") nextIndex = (activeIndex + 1 + items.length) % items.length;
      else if (event.key === "ArrowUp") nextIndex = (activeIndex - 1 + items.length) % items.length;
      else if (event.key === "Home") nextIndex = 0;
      else nextIndex = items.length - 1;
      items[nextIndex]?.focus();
    };
    window.addEventListener("pointerdown", closeOnPointer);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const frame = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const rect = menu.getBoundingClientRect();
      setContextMenu((current) => {
        if (!current) return null;
        const x = Math.max(8, Math.min(current.x, window.innerWidth - rect.width - 8));
        const y = Math.max(8, Math.min(current.y, window.innerHeight - rect.height - 8));
        return x === current.x && y === current.y ? current : { ...current, x, y };
      });
      menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [contextMenu]);

  if (tabs.length === 0) return null;

  return (
    <div className="flex h-9 shrink-0 items-end border-b border-line bg-app/70" data-testid="tab-strip">
      {overflowing ? (
        <button
          type="button"
          aria-label="向左滚动标签"
          disabled={!canScrollLeft}
          onClick={() => scrollBy(-1)}
          className="flex h-full w-6 shrink-0 items-center justify-center text-muted hover:bg-raised disabled:opacity-30"
        >
          ‹
        </button>
      ) : null}
      <div className="flex h-full min-w-0 flex-1 items-end overflow-hidden">
        <div
          ref={trackRef}
          role="tablist"
          aria-label="工作区标签页"
          onScroll={syncOverflow}
          className="flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            const dirty = isTabDirty(tab);
            return (
              <div
                key={tab.id}
                ref={(element) => {
                  if (element) tabElementRefs.current.set(tab.id, element);
                  else tabElementRefs.current.delete(tab.id);
                }}
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                data-testid={`tab-${tab.id}`}
                onClick={() => selectTab(tab)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectTab(tab);
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) requestCloseTab(tab.id);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                    tabId: tab.id,
                    title: tab.title,
                  });
                }}
                className={cn(
                  "group relative flex h-8 min-w-[112px] max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-[11px] transition-colors",
                  active
                    ? "border-line bg-surface text-ink shadow-[0_-1px_2px_rgb(15_23_42/0.03)]"
                    : "border-transparent bg-transparent text-muted hover:bg-raised/70 hover:text-ink",
                )}
                title={`${tab.title}${dirty ? " · 未保存" : ""}`}
              >
                <span className={cn("shrink-0", active ? "text-accent" : "text-muted/70")}>{tabIcon(tab)}</span>
                <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                {dirty ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" data-testid={`tab-dirty-${tab.id}`} title="有未保存修改" /> : null}
                <button
                  type="button"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    requestCloseTab(tab.id);
                  }}
                  className={cn(
                    "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-raised hover:text-ink",
                    active ? "opacity-70" : "opacity-0 group-hover:opacity-100",
                  )}
                >
                  <X size={11} />
                </button>
                {active ? <span className="absolute inset-x-0 bottom-0 h-0.5 bg-accent" /> : null}
              </div>
            );
          })}
        </div>
        {overflowing ? (
          <button
            type="button"
            aria-label="向右滚动标签"
            disabled={!canScrollRight}
            onClick={() => scrollBy(1)}
            className="flex h-full w-6 shrink-0 items-center justify-center text-muted hover:bg-raised disabled:opacity-30"
          >
            ›
          </button>
        ) : null}
        {onNewQuery ? (
          <button
            type="button"
            aria-label="新建查询"
            title="新建查询 (⌘/Ctrl+T)"
            data-testid="tab-strip-new-query"
            onClick={onNewQuery}
            className="mx-1 flex h-6 w-6 shrink-0 items-center justify-center self-center rounded-md text-muted transition-colors hover:bg-raised hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
          >
            <Plus size={14} />
          </button>
        ) : null}
      </div>
      {contextMenu ? (
        <div
          ref={menuRef}
          role="menu"
          data-testid="tab-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y, width: 184 }}
          className="fixed z-[130] rounded-lg border border-line bg-surface p-1 text-ink shadow-2xl"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              requestCloseTab(contextMenu.tabId);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-ink hover:bg-raised"
          >
            <X size={12} /> 关闭当前标签页
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={tabs.length <= 1}
            onClick={() => {
              setContextMenu(null);
              requestCloseOthers(contextMenu.tabId);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-ink hover:bg-raised disabled:opacity-35"
          >
            <Columns3 size={12} /> 关闭其他标签页
          </button>
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              requestCloseOthers(contextMenu.tabId);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted hover:bg-raised"
          >
            <Copy size={12} /> 仅保留当前标签页
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default TabStrip;
