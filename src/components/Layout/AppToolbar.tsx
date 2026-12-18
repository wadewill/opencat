import { Database, Moon, PanelBottom, Plus, RefreshCw, Sun, Terminal } from "lucide-react";

import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore } from "../../stores/useTabStore";
import { cn } from "../../lib/utils";

interface AppToolbarProps {
  onNewConnection: () => void;
  onNewQuery: () => void;
  onRefresh: () => void;
  refreshing?: boolean;
}

export function AppToolbar({ onNewConnection, onNewQuery, onRefresh, refreshing = false }: AppToolbarProps) {
  const theme = useAppStore((state) => state.theme);
  const toggleTheme = useAppStore((state) => state.toggleTheme);
  const toggleLogDrawer = useAppStore((state) => state.toggleLogDrawer);
  const logDrawerOpen = useAppStore((state) => state.logDrawerOpen);
  const connections = useConnectionStore((state) => state.connections);
  const statuses = useConnectionStore((state) => state.statuses);
  const selectedConnectionId = useConnectionStore((state) => state.selectedConnectionId);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const tabs = useTabStore((state) => state.tabs);
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activeConnectionId = activeTab?.connectionId ?? selectedConnectionId;
  const activeConnection = connections.find((item) => item.id === activeConnectionId);
  const activeStatus = activeConnectionId ? statuses[activeConnectionId] ?? "disconnected" : "disconnected";
  const connectedCount = connections.filter((item) => statuses[item.id] === "connected").length;

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex shrink-0 items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent text-accent-fg shadow-sm">
            <Database size={15} aria-hidden="true" />
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-ink">OpenCat</span>
          <span className="hidden rounded bg-raised px-1.5 py-0.5 font-mono text-[9px] font-medium uppercase tracking-wide text-muted sm:inline">
            MySQL
          </span>
        </div>

        <div className="mx-0.5 h-5 w-px bg-line" />

        <button
          type="button"
          onClick={onNewConnection}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-xs font-medium text-ink shadow-sm transition-colors hover:bg-raised"
        >
          <Plus size={13} />
          <span className="hidden sm:inline">新建连接</span>
        </button>
        <button
          type="button"
          onClick={onNewQuery}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-xs font-medium text-ink shadow-sm transition-colors hover:bg-raised"
        >
          <Terminal size={13} />
          <span className="hidden sm:inline">新建查询</span>
        </button>
        <button
          type="button"
          aria-label="刷新全部"
          title="刷新连接与对象"
          onClick={onRefresh}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-ink shadow-sm transition-colors hover:bg-raised"
        >
          <RefreshCw size={13} className={cn(refreshing && "animate-spin")} />
        </button>
      </div>

      <div className="flex min-w-0 items-center gap-2">
        <div className="hidden items-center gap-2 rounded-md border border-line bg-raised/60 px-2.5 py-1 text-[11px] lg:flex" data-testid="connection-quick-status">
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", activeStatus === "connected" ? "bg-success" : activeStatus === "connecting" ? "animate-pulse bg-warning" : activeStatus === "error" ? "bg-danger" : "bg-muted/50")} />
          <span className="max-w-[150px] truncate text-ink">{activeConnection?.name ?? "未选择连接"}</span>
          <span className="text-muted">· {connectedCount}/{connections.length} 活跃</span>
        </div>
        <button
          type="button"
          onClick={toggleLogDrawer}
          aria-label={logDrawerOpen ? "隐藏活动日志" : "显示活动日志"}
          title="活动日志"
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
            logDrawerOpen ? "border-accent/30 bg-accent/10 text-accent" : "border-line bg-surface text-muted hover:bg-raised hover:text-ink",
          )}
        >
          <PanelBottom size={13} />
          <span className="hidden xl:inline">日志</span>
        </button>
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
          title={theme === "dark" ? "浅色主题" : "深色主题"}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-surface px-2 text-[11px] font-medium text-ink transition-colors hover:bg-raised"
        >
          {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
          <span className="hidden xl:inline">{theme === "dark" ? "浅色" : "深色"}</span>
        </button>
      </div>
    </header>
  );
}

export default AppToolbar;
