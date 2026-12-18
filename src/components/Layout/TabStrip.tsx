import { Columns3, Copy, FileCode2, Table2, X } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { useTabStore, type WorkspaceTab } from "../../stores/useTabStore";

const MIN_WIDTH = 118;
const MAX_WIDTH = 210;
const ARROW_SPACE = 32;

function tabIcon(tab: WorkspaceTab) {
  if (tab.type === "table-data") return <Table2 size={13} />;
  if (tab.type === "table-structure") return <Columns3 size={13} />;
  return <FileCode2 size={13} />;
}

export function TabStrip() {
  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const setActiveTab = useTabStore((state) => state.setActiveTab);
  const requestCloseTab = useTabStore((state) => state.requestCloseTab);
  const requestCloseOthers = useTabStore((state) => state.requestCloseOthers);
  const [offset, setOffset] = useState(0);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; tabId: string; title: string } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = (): void => setContextMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [contextMenu]);

  if (tabs.length === 0) return null;

  const visibleCount = Math.max(1, Math.floor(((typeof window !== "undefined" ? window.innerWidth : 1280) - 320 - ARROW_SPACE) / MIN_WIDTH));
  const canScroll = tabs.length > 5;
  const maxOffset = Math.max(0, tabs.length - visibleCount);
  const clampedOffset = Math.min(offset, maxOffset);
  const visibleTabs = canScroll ? tabs.slice(clampedOffset, clampedOffset + visibleCount) : tabs;
  const hasPrev = clampedOffset > 0;
  const hasNext = clampedOffset < maxOffset;

  return (
    <div className="flex h-9 shrink-0 items-end border-b border-line bg-app/70" data-testid="tab-strip">
      {canScroll ? (
        <button
          type="button"
          aria-label="向左滚动标签"
          disabled={!hasPrev}
          onClick={() => setOffset((value) => Math.max(0, value - 1))}
          className="flex h-full w-7 shrink-0 items-center justify-center text-muted hover:bg-raised disabled:opacity-30"
        >
          ‹
        </button>
      ) : null}
      <div className="flex min-w-0 flex-1 items-end gap-0.5 overflow-hidden px-1">
        {visibleTabs.map((tab) => {
          const active = tab.id === activeTabId;
          const dirty = tab.type === "query" ? tab.dirty : tab.type === "table-data" ? tab.dirty : false;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              data-testid={`tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              onAuxClick={(event) => {
                if (event.button === 1) requestCloseTab(tab.id);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                const x = Math.min(event.clientX, Math.max(8, window.innerWidth - 200));
                const y = Math.min(event.clientY, Math.max(8, window.innerHeight - 128));
                setContextMenu({ x, y, tabId: tab.id, title: tab.title });
              }}
              style={{ minWidth: `${MIN_WIDTH}px`, maxWidth: `${MAX_WIDTH}px` }}
              className={cn(
                "group relative flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-[11px] transition-colors",
                active
                  ? "border-line bg-surface text-ink shadow-[0_-1px_2px_rgb(15_23_42/0.03)]"
                  : "border-transparent bg-transparent text-muted hover:bg-raised/70 hover:text-ink",
              )}
              title={`${tab.title}${dirty ? " · 未保存" : ""}`}
            >
              <span className={cn("shrink-0", active ? "text-accent" : "text-muted/70")}>{tabIcon(tab)}</span>
              <span className="min-w-0 flex-1 truncate">{tab.title}</span>
              {dirty ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" title="有未保存修改" /> : null}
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
      {canScroll ? (
        <button
          type="button"
          aria-label="向右滚动标签"
          disabled={!hasNext}
          onClick={() => setOffset((value) => Math.min(maxOffset, value + 1))}
          className="flex h-full w-7 shrink-0 items-center justify-center text-muted hover:bg-raised disabled:opacity-30"
        >
          ›
        </button>
      ) : null}
      {contextMenu ? (
        <div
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
              if (contextMenu) requestCloseOthers(contextMenu.tabId);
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
