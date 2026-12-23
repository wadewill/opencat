import { Database, Plus, Terminal } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { ipc } from "./api/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ActivityLogDrawer } from "./components/Layout/ActivityLogDrawer";
import { AppToolbar } from "./components/Layout/AppToolbar";
import { TabStrip } from "./components/Layout/TabStrip";
import { Button } from "./components/ui/Button";
import { ConfirmDialog } from "./components/ui/ConfirmDialog";
import { ConnectionModal, type ConnectionModalMode } from "./features/connections/ConnectionModal";
import { ObjectExplorer } from "./features/explorer/ObjectExplorer";
import { QueryView } from "./features/query/QueryView";
import { TableDataView } from "./features/table-data/TableDataView";
import { CreateTableModal } from "./features/table-structure/CreateTableModal";
import { TableStructureView } from "./features/table-structure/TableStructureView";
import { scheduleMetadataRequest } from "./lib/storeScheduling";
import { reportIpcError, syncInitialTheme, useAppStore } from "./stores/useAppStore";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useTabStore, type QueryTab } from "./stores/useTabStore";
import type { ConnectionStatus } from "./types/ipc";

const MemoTableDataView = memo(TableDataView);
const MemoTableStructureView = memo(TableStructureView);

/** Keep DOM/CodeMirror instances for the active tab plus four recent tabs. */
const MAX_MOUNTED_TABS = 5;
const MAX_HIDDEN_MOUNTED_TABS = MAX_MOUNTED_TABS - 1;

export function App() {
  const sidebarWidth = useAppStore((state) => state.sidebarWidth);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const logDrawerHeight = useAppStore((state) => state.logDrawerHeight);
  const setLogDrawerHeight = useAppStore((state) => state.setLogDrawerHeight);
  const logDrawerOpen = useAppStore((state) => state.logDrawerOpen);
  const toggleLogDrawer = useAppStore((state) => state.toggleLogDrawer);

  const connections = useConnectionStore((state) => state.connections);
  const statuses = useConnectionStore((state) => state.statuses);
  const setConnections = useConnectionStore((state) => state.setConnections);
  const setStatus = useConnectionStore((state) => state.setStatus);
  const selectConnection = useConnectionStore((state) => state.selectConnection);

  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const setActiveTab = useTabStore((state) => state.setActiveTab);
  const requestCloseTab = useTabStore((state) => state.requestCloseTab);
  const confirmCloseTab = useTabStore((state) => state.confirmCloseTab);
  const cancelCloseTab = useTabStore((state) => state.cancelCloseTab);
  const pendingCloseTabId = useTabStore((state) => state.pendingCloseTabId);
  const pendingCloseOthersId = useTabStore((state) => state.pendingCloseOthersId);
  const confirmCloseOthers = useTabStore((state) => state.confirmCloseOthers);
  const openQuery = useTabStore((state) => state.openQuery);

  const pendingCloseTab = tabs.find((tab) => tab.id === pendingCloseTabId);
  const pendingCloseOthers = tabs.find((tab) => tab.id === pendingCloseOthersId);

  const [bootstrapping, setBootstrapping] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [connectionModal, setConnectionModal] = useState<{ open: boolean; mode: ConnectionModalMode; connection: ReturnType<typeof useConnectionStore.getState>["connections"][number] | null }>({
    open: false,
    mode: "create",
    connection: null,
  });
  const [createTableTarget, setCreateTableTarget] = useState<{ connectionId: string; database: string } | null>(null);
  const resizingSidebar = useRef(false);
  const resizingLog = useRef(false);
  const refreshAllSerial = useRef(0);
  const refreshAllInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const [mountedTabIds, setMountedTabIds] = useState<Set<string>>(() => new Set(activeTabId ? [activeTabId] : []));
  const mountedLruRef = useRef<string[]>(activeTabId ? [activeTabId] : []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAllSerial.current += 1;
    };
  }, []);

  useEffect(() => {
    const openIds = new Set(tabs.map((tab) => tab.id));
    const ordered = mountedLruRef.current.filter((id) => openIds.has(id));
    if (activeTabId && openIds.has(activeTabId)) {
      const activeIndex = ordered.indexOf(activeTabId);
      if (activeIndex >= 0) ordered.splice(activeIndex, 1);
      ordered.push(activeTabId);
    }

    // Limit retained hidden panes to the most recently activated tabs. Older
    // tabs are unmounted and remount on demand, releasing their DOM and
    // CodeMirror instances while preserving store state.
    const retained = new Set<string>();
    if (activeTabId && openIds.has(activeTabId)) retained.add(activeTabId);
    let hiddenCount = 0;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const id = ordered[index];
      if (!id || id === activeTabId) continue;
      if (hiddenCount >= MAX_HIDDEN_MOUNTED_TABS) break;
      retained.add(id);
      hiddenCount += 1;
    }
    mountedLruRef.current = ordered.filter((id) => retained.has(id));
    setMountedTabIds((previous) => {
      if (retained.size === previous.size && Array.from(retained).every((id) => previous.has(id))) return previous;
      return retained;
    });
  }, [activeTabId, tabs]);

  useEffect(() => {
    syncInitialTheme();
  }, []);

  const loadConnections = useCallback(async (): Promise<void> => {
    try {
      const list = await ipc.listConnections();
      if (!mountedRef.current) return;
      setConnections(list);
      // Bounded concurrency: every profile was probed in parallel, which meant a
      // handful of saved connections produced a burst of IPC calls before the
      // workbench could render.
      const statusPairs: Array<readonly [string, ConnectionStatus]> = [];
      const queue = [...list];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length > 0) {
          const connection = queue.shift();
          if (!connection) break;
          try {
            const status = await ipc.getConnectionStatus({ connectionId: connection.id });
            if (!mountedRef.current) return;
            statusPairs.push([connection.id, status] as const);
          } catch {
            if (!mountedRef.current) return;
            statusPairs.push([connection.id, "disconnected"] as const);
          }
        }
      });
      await Promise.all(workers);
      if (!mountedRef.current) return;
      for (const [id, status] of statusPairs) setStatus(id, status);
      const initial = list.find((item) => statusPairs.find(([id]) => id === item.id)?.[1] === "connected") ?? list[0];
      if (initial) selectConnection(initial.id);
      if (!useConnectionStore.getState().selectedConnectionId && list[0]) {
        selectConnection(list[0].id);
      }
    } catch (error: unknown) {
      if (mountedRef.current) reportIpcError(error, "加载连接列表失败");
    } finally {
      if (mountedRef.current) setBootstrapping(false);
    }
  }, [selectConnection, setConnections, setStatus]);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  // Connections reported as connected on startup (for example after a backend
  // reconnect or in browser mock mode) should have their schema cache warmed so
  // the query database selector and explorer are immediately usable.
  useEffect(() => {
    const connectedIds = connections
      .filter((connection) => statuses[connection.id] === "connected")
      .map((connection) => connection.id);
    const missing = connectedIds.filter((connectionId) => !useConnectionStore.getState().caches[connectionId]?.databases);
    if (missing.length === 0) return;
    const queue = [...missing];
    let cancelled = false;
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (!cancelled) {
        const connectionId = queue.shift();
        if (!connectionId) break;
        try {
          const databases = await scheduleMetadataRequest(() => ipc.listDatabases({ connectionId }));
          if (cancelled) return;
          if ((useConnectionStore.getState().statuses[connectionId] ?? "disconnected") === "connected") {
            useConnectionStore.getState().setDatabases(connectionId, databases);
          }
        } catch (error: unknown) {
          if (!cancelled) reportIpcError(error, "加载数据库列表失败");
        }
      }
    });
    void Promise.all(workers);
    return () => {
      cancelled = true;
    };
  }, [connections, statuses]);

  useEffect(() => {
    if (!useTabStore.getState().activeTabId && tabs.length > 0) {
      setActiveTab(tabs[tabs.length - 1]?.id ?? "");
    }
  }, [setActiveTab, tabs]);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      if (resizingSidebar.current) {
        const next = Math.max(220, Math.min(520, event.clientX));
        setSidebarWidth(next);
      }
      if (resizingLog.current) {
        const next = Math.max(120, Math.min(480, window.innerHeight - event.clientY));
        setLogDrawerHeight(next);
      }
    };
    const onPointerUp = (): void => {
      if (resizingSidebar.current || resizingLog.current) {
        resizingSidebar.current = false;
        resizingLog.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [setLogDrawerHeight, setSidebarWidth]);

  const handleNewQuery = useCallback((): void => {
    const activeTab = useTabStore.getState().tabs.find((tab) => tab.id === useTabStore.getState().activeTabId);
    const selectedId =
      useConnectionStore.getState().selectedConnectionId ?? activeTab?.connectionId ?? connections[0]?.id ?? "";
    if (!selectedId) {
      setConnectionModal({ open: true, mode: "create", connection: null });
      useAppStore.getState().pushToast({ kind: "info", title: "先创建一个数据库连接" });
      return;
    }
    const connection = connections.find((item) => item.id === selectedId);
    const selectedDatabase = useConnectionStore.getState().selectedDatabase[selectedId];
    const candidateDatabase =
      selectedDatabase ?? (activeTab?.connectionId === selectedId ? activeTab.database : null) ?? connection?.database ?? null;
    const database = candidateDatabase || null;
    openQuery({ connectionId: selectedId, database });
  }, [connections, openQuery]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "w") {
        const activeId = useTabStore.getState().activeTabId;
        if (activeId) {
          event.preventDefault();
          requestCloseTab(activeId);
        }
      } else if (key === "t") {
        event.preventDefault();
        handleNewQuery();
      } else if (key === "`" || (event.shiftKey && key === "l")) {
        event.preventDefault();
        toggleLogDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleNewQuery, requestCloseTab, toggleLogDrawer]);

  const handleRefreshAll = useCallback(async (): Promise<void> => {
    if (refreshAllInFlightRef.current) return;
    refreshAllInFlightRef.current = true;
    const serial = ++refreshAllSerial.current;
    setRefreshing(true);
    try {
      const list = await ipc.listConnections();
      if (serial !== refreshAllSerial.current || !mountedRef.current) return;
      setConnections(list);
      const connectedIds = list
        .filter((connection) => (useConnectionStore.getState().statuses[connection.id] ?? "disconnected") === "connected")
        .map((connection) => connection.id);
      const queue = [...connectedIds];
      // Bounded shared queue: refresh all never launches N simultaneous
      // list_databases queries against every connection.
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length > 0) {
          const connectionId = queue.shift();
          if (!connectionId) break;
          try {
            const databases = await scheduleMetadataRequest(() => ipc.listDatabases({ connectionId }));
            if (serial !== refreshAllSerial.current || !mountedRef.current) return;
            if ((useConnectionStore.getState().statuses[connectionId] ?? "disconnected") === "connected") {
              useConnectionStore.getState().setDatabases(connectionId, databases);
            }
          } catch (error: unknown) {
            if (serial === refreshAllSerial.current && mountedRef.current) {
              reportIpcError(error, "刷新连接失败");
            }
          }
        }
      });
      await Promise.all(workers);
      if (serial !== refreshAllSerial.current || !mountedRef.current) return;
      useAppStore.getState().pushToast({ kind: "success", title: "已刷新连接与数据库列表" });
    } catch (error: unknown) {
      if (serial === refreshAllSerial.current && mountedRef.current) reportIpcError(error, "刷新失败");
    } finally {
      refreshAllInFlightRef.current = false;
      if (serial === refreshAllSerial.current && mountedRef.current) setRefreshing(false);
    }
  }, [setConnections]);

  return (
    <div className="flex h-screen min-h-0 w-screen min-w-0 flex-col overflow-hidden bg-app text-ink" data-testid="app-shell">
      <AppToolbar
        onNewConnection={() => setConnectionModal({ open: true, mode: "create", connection: null })}
        onNewQuery={handleNewQuery}
        onRefresh={() => void handleRefreshAll()}
        refreshing={refreshing}
      />

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <aside
          className="flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-line bg-surface"
          style={{ width: `${sidebarWidth}px` }}
          aria-label="对象浏览器"
        >
          <ErrorBoundary fallback={() => <PaneError label="对象浏览器" />}>
            <ObjectExplorer onCreateTable={(connectionId, database) => setCreateTableTarget({ connectionId, database })} />
          </ErrorBoundary>
        </aside>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整对象浏览器宽度"
          tabIndex={0}
          onPointerDown={() => {
            resizingSidebar.current = true;
            document.body.style.cursor = "col-resize";
            document.body.style.userSelect = "none";
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") setSidebarWidth(sidebarWidth - 16);
            if (event.key === "ArrowRight") setSidebarWidth(sidebarWidth + 16);
          }}
          className="group flex w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-app hover:bg-accent/15 focus:outline-none focus-visible:bg-accent/25"
        >
          <span className="h-8 w-0.5 rounded-full bg-line/80 transition-colors group-hover:bg-accent/60" />
        </div>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <TabStrip onNewQuery={handleNewQuery} />

          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {bootstrapping ? (
              <div className="flex h-full items-center justify-center text-xs text-muted">正在初始化工作区…</div>
            ) : tabs.length === 0 ? (
              <EmptyWorkspace
                hasConnections={connections.length > 0}
                onNewConnection={() => setConnectionModal({ open: true, mode: "create", connection: null })}
                onNewQuery={handleNewQuery}
              />
            ) : (
              tabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                const hasMounted = isActive || mountedTabIds.has(tab.id);
                return (
                  <div
                    key={tab.id}
                    className={isActive ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" : "hidden"}
                    data-testid={`workspace-tab-${tab.id}`}
                  >
                    {hasMounted ? (
                      <ErrorBoundary fallback={() => <PaneError label={tab.title} />}>
                        {tab.type === "table-data" ? <MemoTableDataView tab={tab} /> : null}
                        {tab.type === "table-structure" ? <MemoTableStructureView tab={tab} /> : null}
                        {tab.type === "query" ? <QueryView tab={tab as QueryTab} active={isActive} /> : null}
                      </ErrorBoundary>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          {logDrawerOpen ? (
            <ActivityLogDrawer
              height={logDrawerHeight}
              onResizeStart={() => {
                resizingLog.current = true;
                document.body.style.cursor = "row-resize";
                document.body.style.userSelect = "none";
              }}
            />
          ) : null}
        </main>
      </div>

      <ConnectionModal
        open={connectionModal.open}
        mode={connectionModal.mode}
        connection={connectionModal.connection}
        onClose={() => setConnectionModal({ open: false, mode: "create", connection: null })}
      />

      <CreateTableModal
        open={Boolean(createTableTarget)}
        connectionId={createTableTarget?.connectionId ?? ""}
        database={createTableTarget?.database ?? ""}
        onClose={() => setCreateTableTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(pendingCloseOthers)}
        title="关闭其他未保存的标签页？"
        message={`关闭其他标签页会丢弃其中尚未保存的更改（例如 “${pendingCloseOthers?.title ?? ""}”）。是否继续？`}
        confirmLabel="全部关闭"
        onCancel={cancelCloseTab}
        onConfirm={() => {
          if (pendingCloseOthersId) confirmCloseOthers(pendingCloseOthersId);
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingCloseTab)}
        title="关闭未保存的标签页？"
        message={`“${pendingCloseTab?.title ?? ""}” 包含尚未保存的更改。关闭后修改将丢失。`}
        confirmLabel="放弃并关闭"
        onCancel={cancelCloseTab}
        onConfirm={() => {
          if (pendingCloseTabId) confirmCloseTab(pendingCloseTabId);
        }}
      />

    </div>
  );
}

function PaneError({ label }: { label: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <Database size={22} className="text-muted/40" />
      <div>
        <p className="text-sm font-medium text-ink">“{label}” 暂时无法显示</p>
        <p className="mt-1 text-xs text-muted">应用已安全隔离该面板，其他工作区仍可正常使用。</p>
      </div>
      <Button size="xs" variant="subtle" onClick={() => window.location.reload()}>
        重新加载面板
      </Button>
    </div>
  );
}

function EmptyWorkspace({
  hasConnections,
  onNewConnection,
  onNewQuery,
}: {
  hasConnections: boolean;
  onNewConnection: () => void;
  onNewQuery: () => void;
}) {
  const connectedCount = useConnectionStore((state) => state.connections.filter((item) => state.statuses[item.id] === "connected").length);
  return (
    <div className="flex h-full items-center justify-center overflow-auto p-8">
      <div className="w-full max-w-xl">
        <div className="mb-6 flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent text-accent-fg shadow-sm">
            <Database size={21} />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-ink">OpenCat 工作台</h1>
            <p className="text-xs text-muted">选择左侧对象开始浏览，或打开一个新的 SQL 查询窗口。</p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <button type="button" onClick={onNewQuery} className="group rounded-xl border border-line bg-surface p-4 text-left shadow-sm transition-all hover:border-accent/40 hover:shadow-md">
            <span className="mb-2 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <Terminal size={16} />
            </span>
            <p className="text-sm font-medium text-ink">新建 SQL 查询</p>
            <p className="mt-1 text-xs leading-5 text-muted">多语句执行、智能补全与格式化，支持结果导出。</p>
            <span className="mt-3 inline-block font-mono text-[10px] text-muted/70">⌘/Ctrl + T</span>
          </button>
          <button type="button" onClick={onNewConnection} className="group rounded-xl border border-line bg-surface p-4 text-left shadow-sm transition-all hover:border-accent/40 hover:shadow-md">
            <span className="mb-2 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <Plus size={16} />
            </span>
            <p className="text-sm font-medium text-ink">新建 MySQL 连接</p>
            <p className="mt-1 text-xs leading-5 text-muted">配置 TLS、字符集与超时，测试后保存到本机。</p>
            <span className="mt-3 inline-block font-mono text-[10px] text-muted/70">{hasConnections ? `已有 ${connectedCount} 个活跃连接` : "开始配置第一个连接"}</span>
          </button>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2">
          {[
            ["精确数值", "BIGINT / DECIMAL 字符串无损展示"],
            ["安全二进制", "BLOB 十六进制预览，无乱码"],
            ["虚拟网格", "10,000 行 × 25 列 60fps 滚动"],
          ].map(([title, detail]) => (
            <div key={title} className="rounded-lg border border-line bg-raised/40 p-3">
              <p className="text-[11px] font-medium text-ink">{title}</p>
              <p className="mt-1 text-[10px] leading-4 text-muted">{detail}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default App;
