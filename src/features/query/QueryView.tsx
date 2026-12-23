import {
  AlignLeft,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Clock,
  Database,
  Download,
  History,
  Loader2,
  Play,
  Save,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import DataGrid from "../../components/DataGrid";
import { ExportModal } from "../../components/ExportModal";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { DEFAULT_QUERY_PAGE_SIZE, formatDateTime, formatDuration, formatNumber, isEditableTarget } from "../../lib/utils";
import { isReadOnlySql } from "../../lib/sql";
import { reportIpcError, useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type QueryTab } from "../../stores/useTabStore";
import type { QueryHistoryItem, QueryResultSet, SavedQueryItem } from "../../types/ipc";
import { cn } from "../../lib/utils";
import { SqlEditor, type SqlEditorHandle } from "./SqlEditor";

interface QueryViewProps {
  tab: QueryTab;
  active?: boolean;
}

function QueryViewComponent({ tab, active = true }: QueryViewProps) {
  const updateTab = useTabStore((state) => state.updateTab);
  const nextQueryId = useTabStore((state) => state.nextQueryId);
  const clearTabResults = useTabStore((state) => state.clearTabResults);
  // Narrow selectors: subscribing to the whole `caches` map re-rendered every
  // open query tab whenever any connection's schema cache changed.
  const databases = useConnectionStore((state) => state.caches[tab.connectionId]?.databases);
  const connection = useConnectionStore((state) => state.connections.find((item) => item.id === tab.connectionId));
  const databaseList = useMemo(() => databases ?? [], [databases]);

  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [resultPage, setResultPage] = useState(0);
  const [activePane, setActivePane] = useState<"results" | "messages">("results");
  const editorRef = useRef<SqlEditorHandle>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<QueryHistoryItem[]>([]);
  const [savedQueries, setSavedQueries] = useState<SavedQueryItem[]>([]);
  const [drawerSearch, setDrawerSearch] = useState("");
  const [drawerTab, setDrawerTab] = useState<"history" | "saved">("saved");
  const [exportIndex, setExportIndex] = useState<number | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState(tab.savedName ?? "");
  const [saveDescription, setSaveDescription] = useState("");
  const [saveTags, setSaveTags] = useState("");
  const [savingQuery, setSavingQuery] = useState(false);
  const [splitRatio, setSplitRatio] = useState(tab.resultsPaneRatio);
  const splitRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const executionSerialRef = useRef(0);
  const runningRef = useRef(tab.running);
  runningRef.current = tab.running;
  const sqlTextRef = useRef(tab.sqlText);
  sqlTextRef.current = tab.sqlText;

  useEffect(() => {
    return () => {
      executionSerialRef.current += 1;
      runningRef.current = false;
      const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      if (latest?.type === "query" && latest.running && latest.queryId) {
        void ipc
          .cancelQuery({ connectionId: latest.connectionId, queryId: latest.queryId })
          .catch(() => undefined);
        useAppStore.getState().addActivity({
          kind: "query",
          title: "查询已取消",
          sql: sqlTextRef.current,
          success: false,
          errorCode: "QUERY_CANCELLED",
          errorMessage: "查询标签页已卸载",
        });
        updateTab<QueryTab>(latest.id, { running: false, queryId: null });
      }
    };
    // `tab.id` is stable for the lifetime of this mounted QueryView instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setSplitRatio(tab.resultsPaneRatio);
  }, [tab.resultsPaneRatio]);

  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      if (!draggingRef.current || !splitRef.current) return;
      const rect = splitRef.current.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.max(0.2, Math.min(0.78, (event.clientY - rect.top) / rect.height));
      setSplitRatio(ratio);
    };
    const onUp = (): void => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      if (latest?.type === "query") {
        updateTab<QueryTab>(tab.id, { resultsPaneRatio: splitRatio });
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [splitRatio, tab.id, updateTab]);

  const loadDrawers = useCallback(async (): Promise<void> => {
    try {
      const [historyItems, saved] = await Promise.all([
        ipc.listQueryHistory({ connectionId: tab.connectionId, limit: 100 }),
        ipc.listSavedQueries(),
      ]);
      setHistory(historyItems);
      setSavedQueries(saved);
    } catch (error: unknown) {
      reportIpcError(error, "加载查询历史失败");
    }
  }, [tab.connectionId]);

  useEffect(() => {
    if (historyOpen) void loadDrawers();
  }, [historyOpen, loadDrawers]);

  useEffect(() => {
    if (!saveOpen) return;
    setSaveName(tab.savedName ?? "");
    setSaveTags("");
    setSaveDescription("");
  }, [saveOpen, tab.savedName]);

  const execute = useCallback(
    async (overrideSql?: string): Promise<void> => {
      if (runningRef.current) {
        useAppStore.getState().pushToast({ kind: "info", title: "当前查询仍在运行", message: "请等待完成或先停止查询。" });
        return;
      }
      const editorValue = editorRef.current?.getValue();
      const sql = overrideSql ?? (editorValue !== undefined && editorValue.length > 0 ? editorValue : sqlTextRef.current);
      if (!sql.trim()) {
        useAppStore.getState().pushToast({ kind: "info", title: "请输入要执行的 SQL" });
        return;
      }
      if (connection?.readOnly && !isReadOnlySql(sql)) {
        useAppStore.getState().pushToast({
          kind: "warning",
          title: "只读连接",
          message: "只读配置不允许执行写操作；仍可执行 SELECT/SHOW/DESCRIBE/EXPLAIN。",
        });
        return;
      }
      const serial = ++executionSerialRef.current;
      const queryId = nextQueryId();
      const startedAt = performance.now();
      runningRef.current = true;
      updateTab<QueryTab>(tab.id, {
        running: true,
        queryId,
        error: null,
        messageSummary: null,
        results: [],
      });
      setActiveResultIndex(0);
      setResultPage(0);
      setActivePane("results");
      try {
        const response = await ipc.executeMultiQuery({
          connectionId: tab.connectionId,
          queryId,
          schema: tab.database,
          sql,
          maxRows: null,
          timeoutMs: 30000,
        });
        if (serial !== executionSerialRef.current) return;
        runningRef.current = false;
        updateTab<QueryTab>(tab.id, {
          running: false,
          queryId: null,
          results: response.results,
          error: null,
          messageSummary: {
            sql,
            durationMs: response.totalExecutionTimeMs,
            affectedRows: response.results.reduce((sum, result) => sum + result.affectedRows, 0),
            rowCount: response.results.reduce((sum, result) => sum + result.rowCount, 0),
            warnings: response.results.flatMap((result) => result.warnings),
          },
        });
        setActiveResultIndex(0);
        setActivePane(response.results.some((result) => result.columns.length > 0) ? "results" : "messages");
        useAppStore.getState().addActivity({
          kind: "query",
          title: `执行查询 · ${response.results.length} 条语句`,
          sql,
          durationMs: response.totalExecutionTimeMs,
          affectedRows: response.results.reduce((sum, result) => sum + result.affectedRows, 0),
          success: true,
        });
        if (historyOpen) void loadDrawers();
      } catch (error: unknown) {
        if (serial !== executionSerialRef.current) return;
        runningRef.current = false;
        const appError = {
          code: typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "INTERNAL",
          message: error instanceof Error ? error.message : String(error),
          mysqlErrno: typeof error === "object" && error !== null && "mysqlErrno" in error ? ((error as { mysqlErrno?: number }).mysqlErrno) : undefined,
          sqlState: typeof error === "object" && error !== null && "sqlState" in error ? ((error as { sqlState?: string }).sqlState) : undefined,
        };
        const durationMs = Math.round(performance.now() - startedAt);
        updateTab<QueryTab>(tab.id, {
          running: false,
          queryId: null,
          error: {
            code: appError.code ?? "INTERNAL",
            message: appError.message,
            mysqlErrno: appError.mysqlErrno,
            sqlState: appError.sqlState,
            statement: sql,
          },
          messageSummary: {
            sql,
            durationMs,
            affectedRows: 0,
            rowCount: 0,
            warnings: [],
          },
        });
        setActivePane("messages");
        reportIpcError(error, "查询执行失败", { sql, durationMs });
      } finally {
        if (serial === executionSerialRef.current) {
          runningRef.current = false;
        }
      }
    },
    // `tab.sqlText` is read through a ref: depending on it directly rebuilt
    // `execute` (and the CodeMirror keymap closures) on every keystroke.
    [connection?.readOnly, historyOpen, loadDrawers, nextQueryId, tab.connectionId, tab.database, tab.id, updateTab],
  );

  const handleRunSelection = useCallback(
    (selection: string | null): void => {
      if (selection && selection.trim()) void execute(selection);
      else void execute();
    },
    [execute],
  );

  const runAll = useCallback((): void => {
    void execute();
  }, [execute]);

  const handleClearResults = (): void => {
    if (tab.running) return;
    clearTabResults(tab.id);
    setActiveResultIndex(0);
    setResultPage(0);
    setActivePane("results");
    setExportIndex(null);
  };

  const handleStop = async (): Promise<void> => {
    if (!tab.queryId) return;
    try {
      await ipc.cancelQuery({ connectionId: tab.connectionId, queryId: tab.queryId });
      useAppStore.getState().pushToast({ kind: "info", title: "已请求取消查询" });
    } catch (error: unknown) {
      reportIpcError(error, "取消查询失败");
    }
  };

  const handleFormat = async (): Promise<void> => {
    const currentSql = sqlTextRef.current;
    if (!currentSql.trim()) return;
    try {
      // Loaded on demand: the formatter is ~100 KB of the bundle and is only
      // needed when the user actually asks to format.
      const { format } = await import("sql-formatter");
      const formatted = format(currentSql, { language: "mysql", tabWidth: 2, keywordCase: "upper" });
      updateTab<QueryTab>(tab.id, { sqlText: formatted, dirty: true });
    } catch (error: unknown) {
      useAppStore.getState().pushToast({ kind: "warning", title: "SQL 格式化失败", message: error instanceof Error ? error.message : "无法解析 SQL" });
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!saveName.trim()) return;
    setSavingQuery(true);
    try {
      const saved = await ipc.saveQuery({
        id: tab.savedId,
        name: saveName.trim(),
        description: saveDescription.trim() || null,
        sql: sqlTextRef.current,
        connectionId: tab.connectionId,
        schema: tab.database,
        tags: saveTags.split(",").map((tag) => tag.trim()).filter(Boolean),
      });
      updateTab<QueryTab>(tab.id, {
        savedId: saved.id,
        savedName: saved.name,
        title: saved.name,
        dirty: false,
      });
      setSavedQueries((items) => [saved, ...items.filter((item) => item.id !== saved.id)]);
      setSaveOpen(false);
      useAppStore.getState().pushToast({ kind: "success", title: "查询已保存", message: saved.name });
    } catch (error: unknown) {
      reportIpcError(error, "保存查询失败");
    } finally {
      setSavingQuery(false);
    }
  };

  const openSaved = (item: SavedQueryItem): void => {
    updateTab<QueryTab>(tab.id, {
      sqlText: item.sql,
      savedId: item.id,
      savedName: item.name,
      title: item.name,
      dirty: false,
    });
    setHistoryOpen(false);
  };

  const deleteSaved = async (id: string): Promise<void> => {
    try {
      await ipc.deleteSavedQuery({ id });
      setSavedQueries((items) => items.filter((item) => item.id !== id));
      if (tab.savedId === id) updateTab<QueryTab>(tab.id, { savedId: null, savedName: null });
      useAppStore.getState().pushToast({ kind: "success", title: "已删除保存的查询" });
    } catch (error: unknown) {
      reportIpcError(error, "删除保存查询失败");
    }
  };

  const clearHistory = async (): Promise<void> => {
    try {
      await ipc.clearQueryHistory({ connectionId: tab.connectionId });
      setHistory([]);
      useAppStore.getState().pushToast({ kind: "success", title: "查询历史已清空" });
    } catch (error: unknown) {
      reportIpcError(error, "清空历史失败");
    }
  };

  const filteredHistory = useMemo(
    () => history.filter((item) => !drawerSearch.trim() || item.sql.toLowerCase().includes(drawerSearch.trim().toLowerCase())),
    [drawerSearch, history],
  );
  const filteredSaved = useMemo(
    () =>
      savedQueries.filter((item) => {
        const q = drawerSearch.trim().toLowerCase();
        return !q || item.name.toLowerCase().includes(q) || item.sql.toLowerCase().includes(q) || item.tags.some((tag) => tag.toLowerCase().includes(q));
      }),
    [drawerSearch, savedQueries],
  );

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isEditableTarget(event.target)) return;
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        if (event.shiftKey) runAll();
        else void execute();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, execute, runAll]);

  const activeResult: QueryResultSet | undefined = activePane === "results" ? tab.results[activeResultIndex] : undefined;
  const resultPageSize = DEFAULT_QUERY_PAGE_SIZE;
  const resultPageCount = Math.max(1, Math.ceil((activeResult?.rows.length ?? 0) / resultPageSize));
  const safeResultPage = Math.min(resultPage, resultPageCount - 1);
  const activeResultRows = useMemo(() => {
    if (!activeResult) return [];
    const start = safeResultPage * resultPageSize;
    return activeResult.rows.slice(start, start + resultPageSize);
  }, [activeResult, safeResultPage]);
  const exportResult = exportIndex !== null ? tab.results[exportIndex] ?? null : activeResult ?? null;
  const exportSql = exportResult?.statement ?? tab.messageSummary?.sql ?? sqlTextRef.current;
  const canExport = Boolean(exportResult && exportResult.columns.length > 0);

  const selectDatabase = (database: string): void => {
    const nextDb = database || null;
    updateTab<QueryTab>(tab.id, { database: nextDb });
    useConnectionStore.getState().selectConnection(tab.connectionId);
    useConnectionStore.getState().setSelectedDatabase(tab.connectionId, nextDb);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 bg-surface" data-testid="query-view">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface px-3 py-1.5">
          <div className="relative">
            <Database size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
            <select
              aria-label="查询数据库"
              value={tab.database ?? ""}
              onChange={(event) => selectDatabase(event.target.value)}
              className="h-7 appearance-none rounded-md border border-line bg-app pl-6 pr-6 font-mono text-[11px] text-ink outline-none focus:border-accent"
            >
              <option value="">(无默认数据库)</option>
              {tab.database && !databaseList.some((database) => database.name === tab.database) ? (
                <option value={tab.database}>{tab.database}</option>
              ) : null}
              {databaseList.map((database) => (
                <option key={database.name} value={database.name}>{database.name}</option>
              ))}
            </select>
          </div>
          <div className="mx-1 h-4 w-px bg-line" />
          <Button size="xs" variant="primary" icon={tab.running ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />} disabled={tab.running} onClick={() => void execute()}>
            运行全部
          </Button>
          <Button size="xs" variant="subtle" disabled={tab.running} onClick={() => void handleRunSelection(editorRef.current?.getSelection() ?? null)} title="执行选中 SQL，未选中时执行完整脚本">
            运行选中 / 运行
          </Button>
          <Button size="xs" variant="ghost" icon={<Square size={11} />} disabled={!tab.running} onClick={() => void handleStop()}>
            停止查询
          </Button>
          <div className="mx-1 h-4 w-px bg-line" />
          <Button size="xs" variant="ghost" icon={<AlignLeft size={12} />} onClick={() => void handleFormat()}>
            格式化 SQL
          </Button>
          <Button size="xs" variant="ghost" icon={<Save size={12} />} onClick={() => setSaveOpen(true)}>
            保存查询
          </Button>
          <Button size="xs" variant={historyOpen ? "subtle" : "ghost"} icon={<History size={12} />} onClick={() => setHistoryOpen((open) => !open)}>
            历史 & 收藏
          </Button>
          <div className="ml-auto flex items-center gap-1.5 text-[10px] text-muted">
            <span className="hidden font-mono sm:inline">⌘/Ctrl+Enter 运行</span>
            {connection?.readOnly ? <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">只读连接</span> : null}
          </div>
        </div>

        <div ref={splitRef} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 min-w-0 overflow-hidden" style={{ height: `${splitRatio * 100}%` }}>
            <SqlEditor
              ref={editorRef}
              value={tab.sqlText}
              onChange={(value) => updateTab<QueryTab>(tab.id, { sqlText: value, dirty: true })}
              onRunSelection={handleRunSelection}
              onRunAll={runAll}
              onFormat={() => void handleFormat()}
              connectionId={tab.connectionId}
              database={tab.database}
              readOnly={Boolean(connection?.readOnly)}
              active={active}
            />
          </div>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整编辑器与结果区域高度"
            onPointerDown={() => {
              draggingRef.current = true;
              document.body.style.cursor = "row-resize";
              document.body.style.userSelect = "none";
            }}
            className="group flex h-1.5 shrink-0 cursor-row-resize items-center justify-center border-y border-line bg-raised/50 hover:bg-accent/20"
          >
            <span className="h-0.5 w-8 rounded-full bg-line transition-colors group-hover:bg-accent/60" />
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-9 shrink-0 items-end gap-0.5 border-b border-line bg-raised/30 px-2">
              {tab.results.map((result, index) => (
                <button
                  key={index}
                  type="button"
                  aria-label={`结果 ${index + 1}`}
                  onClick={() => {
                    setActivePane("results");
                    setActiveResultIndex(index);
                    setResultPage(0);
                  }}
                  className={cn(
                    "relative inline-flex h-8 max-w-[180px] items-center gap-1.5 rounded-t-md px-3 text-[11px] font-medium transition-colors",
                    activePane === "results" && activeResultIndex === index ? "bg-surface text-accent" : "text-muted hover:bg-surface/60 hover:text-ink",
                  )}
                >
                  <span>结果 {index + 1}</span>
                  <span className="rounded bg-raised px-1 font-mono text-[9px]">{formatNumber(result.rowCount)}</span>
                  {result.truncated ? <span className="rounded bg-warning/15 px-1 text-[9px] text-warning">截断</span> : null}
                  {activePane === "results" && activeResultIndex === index ? <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" /> : null}
                </button>
              ))}
              <button
                type="button"
                aria-label="消息"
                onClick={() => setActivePane("messages")}
                className={cn(
                  "relative inline-flex h-8 items-center gap-1.5 rounded-t-md px-3 text-[11px] font-medium transition-colors",
                  activePane === "messages" ? "bg-surface text-accent" : "text-muted hover:bg-surface/60 hover:text-ink",
                )}
              >
                <Terminal size={11} />
                消息
                {tab.error ? <span className="h-1.5 w-1.5 rounded-full bg-danger" /> : null}
              </button>
              <div className="ml-auto flex h-8 items-center gap-1.5 pb-1">
                {activeResult ? <span className="font-mono text-[10px] text-muted">{formatDuration(activeResult.executionTimeMs)}</span> : null}
                <Button size="xs" variant="ghost" icon={<X size={12} />} disabled={tab.running || tab.results.length === 0} onClick={handleClearResults}>
                  清空结果
                </Button>
                <Button size="xs" variant="ghost" icon={<Download size={12} />} disabled={!canExport} onClick={() => setExportIndex(activeResultIndex)}>
                  导出
                </Button>
              </div>
            </div>

            <div className="relative min-h-0 flex-1">
              {tab.results.length === 0 && activePane === "results" ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted">
                  <Terminal size={24} className="text-muted/35" />
                  <p>编写 SQL 后按 ⌘/Ctrl+Enter 运行</p>
                  <p className="text-[10px] text-muted/70">支持多语句执行，每个语句返回独立结果标签</p>
                </div>
              ) : null}
              {activePane === "results" && activeResult ? (
                <div className="flex h-full min-h-0 flex-col">
                  {activeResult.truncated ? (
                    <div
                      className="flex shrink-0 items-center justify-between gap-2 border-b border-warning/25 bg-warning/10 px-3 py-1.5 text-[10px] text-warning"
                      data-testid="query-truncated-banner"
                    >
                      <span>结果已按安全上限截断，仅展示前 {formatNumber(activeResult.rowCount)} 行；可在 SQL 中增加 LIMIT / OFFSET 翻页查看后续数据。</span>
                    </div>
                  ) : null}
                  <div className="min-h-0 flex-1">
                    <DataGrid
                      columns={activeResult.columns}
                      rows={activeResultRows}
                      height="100%"
                      showRowNumbers
                      testId="query-result-grid"
                      emptyState="查询成功，返回 0 行"
                    />
                  </div>
                  <div className="flex h-9 shrink-0 items-center justify-between border-t border-line bg-raised/40 px-3 text-[11px] text-muted">
                    <span className="tabular-nums">
                      第 {formatNumber(safeResultPage * resultPageSize + (activeResultRows.length > 0 ? 1 : 0))}–{formatNumber(Math.min((safeResultPage + 1) * resultPageSize, activeResult.rows.length))} 行 / 共 {formatNumber(activeResult.rows.length)} 行
                    </span>
                    <div className="flex items-center gap-1">
                      <Button size="xs" variant="ghost" aria-label="查询结果上一页" disabled={safeResultPage <= 0} onClick={() => setResultPage((page) => Math.max(0, page - 1))} icon={<ChevronLeft size={13} />} />
                      <span className="min-w-[64px] text-center font-mono tabular-nums text-[10px]">{safeResultPage + 1} / {resultPageCount}</span>
                      <Button size="xs" variant="ghost" aria-label="查询结果下一页" disabled={safeResultPage + 1 >= resultPageCount} onClick={() => setResultPage((page) => Math.min(resultPageCount - 1, page + 1))} icon={<ChevronRight size={13} />} />
                    </div>
                  </div>
                </div>
              ) : null}
              {activePane === "messages" ? (
                <div className="h-full overflow-auto p-4" data-testid="query-messages">
                  {tab.error ? (
                    <div role="alert" className="mb-4 rounded-lg border border-danger/30 bg-danger/10 p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2 font-semibold text-danger">
                        <span>执行失败</span>
                        <span className="rounded bg-danger/15 px-1.5 py-0.5 font-mono text-[10px]">{tab.error.code}</span>
                        {tab.error.mysqlErrno !== undefined ? <span className="rounded bg-danger/15 px-1.5 py-0.5 font-mono text-[10px]">errno {tab.error.mysqlErrno}</span> : null}
                        {tab.error.sqlState ? <span className="rounded bg-danger/15 px-1.5 py-0.5 font-mono text-[10px]">SQLSTATE {tab.error.sqlState}</span> : null}
                      </div>
                      <p className="mt-2 break-words leading-5 text-danger/95">{tab.error.message}</p>
                      {tab.error.statement ? (
                        <pre className="mt-2 overflow-auto rounded bg-danger/10 p-2 font-mono text-[11px] leading-5 text-ink">{tab.error.statement}</pre>
                      ) : null}
                    </div>
                  ) : null}
                  {tab.messageSummary ? (
                    <div className="space-y-3">
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        <Stat label="语句数" value={String(tab.results.length || 1)} />
                        <Stat label="总耗时" value={formatDuration(tab.messageSummary.durationMs)} />
                        <Stat label="影响行数" value={formatNumber(tab.messageSummary.affectedRows)} />
                        <Stat label="返回行数" value={formatNumber(tab.messageSummary.rowCount)} />
                      </div>
                      {tab.messageSummary.warnings.length > 0 ? (
                        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning">
                          {tab.messageSummary.warnings.map((warning, index) => <p key={index}>Warning: {warning}</p>)}
                        </div>
                      ) : null}
                      <div className="space-y-1.5">
                        <span className="text-[11px] font-medium text-muted">执行摘要</span>
                        <pre className="overflow-auto rounded-lg border border-line bg-app p-3 font-mono text-[11px] leading-5 text-ink">{tab.messageSummary.sql}</pre>
                      </div>
                    </div>
                  ) : !tab.error ? (
                    <div className="flex h-full items-center justify-center text-xs text-muted">尚无执行消息</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {historyOpen ? (
        <aside className="flex w-[300px] shrink-0 flex-col border-l border-line bg-surface" data-testid="history-drawer">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-line px-3">
            <div className="flex items-center gap-1" role="tablist">
              <button type="button" role="tab" aria-selected={drawerTab === "saved"} onClick={() => setDrawerTab("saved")} className={cn("rounded-md px-2 py-1 text-xs font-medium", drawerTab === "saved" ? "bg-accent/10 text-accent" : "text-muted hover:text-ink")}>
                <Bookmark size={12} className="mr-1 inline" />收藏
              </button>
              <button type="button" role="tab" aria-selected={drawerTab === "history"} onClick={() => setDrawerTab("history")} className={cn("rounded-md px-2 py-1 text-xs font-medium", drawerTab === "history" ? "bg-accent/10 text-accent" : "text-muted hover:text-ink")}>
                <Clock size={12} className="mr-1 inline" />历史
              </button>
            </div>
            <button type="button" aria-label="关闭历史抽屉" onClick={() => setHistoryOpen(false)} className="rounded p-1 text-muted hover:bg-raised hover:text-ink">
              <X size={14} />
            </button>
          </div>
          <div className="relative shrink-0 p-2">
            <Search size={12} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" />
            <input
              aria-label="搜索历史与收藏"
              value={drawerSearch}
              onChange={(event) => setDrawerSearch(event.target.value)}
              placeholder={drawerTab === "history" ? "搜索历史 SQL…" : "搜索名称、SQL、标签…"}
              className="h-7 w-full rounded-md border border-line bg-app pl-7 pr-2 text-[11px] text-ink outline-none focus:border-accent"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            {drawerTab === "history" ? (
              <>
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[10px] text-muted">{filteredHistory.length} 条记录</span>
                  <button type="button" onClick={() => void clearHistory()} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted hover:bg-danger/10 hover:text-danger">
                    <Trash2 size={10} />清空历史
                  </button>
                </div>
                {filteredHistory.length === 0 ? (
                  <p className="px-2 py-6 text-center text-[11px] text-muted">暂无查询历史</p>
                ) : (
                  filteredHistory.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        updateTab<QueryTab>(tab.id, { sqlText: item.sql, dirty: true });
                        setHistoryOpen(false);
                      }}
                      className="mb-1.5 block w-full rounded-lg border border-line bg-app/60 p-2.5 text-left transition-colors hover:border-accent/40 hover:bg-raised"
                    >
                      <div className="mb-1 flex items-center gap-1.5 text-[10px] text-muted">
                        <span className="truncate">{formatDateTime(item.executedAt)}</span>
                        <span>·</span>
                        <span className="font-mono">{formatDuration(item.durationMs)}</span>
                        {!item.success ? <span className="ml-auto rounded bg-danger/15 px-1 text-danger">失败</span> : <span className="ml-auto font-mono">{item.rowCount} 行</span>}
                      </div>
                      <pre className="line-clamp-3 whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-ink/85">{item.sql}</pre>
                    </button>
                  ))
                )}
              </>
            ) : (
              <>
                {filteredSaved.length === 0 ? (
                  <p className="px-2 py-6 text-center text-[11px] text-muted">暂无保存的查询</p>
                ) : (
                  filteredSaved.map((item) => (
                    <div key={item.id} className="mb-1.5 rounded-lg border border-line bg-app/60 p-2.5 hover:border-accent/40">
                      <div className="flex items-start justify-between gap-2">
                        <button type="button" onClick={() => openSaved(item)} className="min-w-0 flex-1 text-left">
                          <p className="truncate text-xs font-semibold text-ink">{item.name}</p>
                          {item.description ? <p className="mt-0.5 line-clamp-1 text-[10px] text-muted">{item.description}</p> : null}
                        </button>
                        <button type="button" aria-label={`删除保存查询 ${item.name}`} onClick={() => void deleteSaved(item.id)} className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger">
                          <Trash2 size={11} />
                        </button>
                      </div>
                      <pre className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-muted">{item.sql}</pre>
                      {item.tags.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {item.tags.map((tag) => <span key={tag} className="rounded bg-accent/10 px-1.5 py-0.5 text-[9px] text-accent">{tag}</span>)}
                        </div>
                      ) : null}
                      <button type="button" onClick={() => openSaved(item)} className="mt-2 text-[10px] font-medium text-accent hover:underline">打开到编辑器</button>
                    </div>
                  ))
                )}
              </>
            )}
          </div>
        </aside>
      ) : null}

      <Modal
        open={saveOpen}
        title="保存查询"
        onClose={() => setSaveOpen(false)}
        widthClass="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setSaveOpen(false)}>取消</Button>
            <Button variant="primary" icon={savingQuery ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} disabled={!saveName.trim() || savingQuery} onClick={() => void handleSave()}>
              {savingQuery ? "保存中…" : "保存"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-[11px] text-muted">名称</span>
            <input autoFocus aria-label="保存名称" value={saveName} onChange={(event) => setSaveName(event.target.value)} className="h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none focus:border-accent" placeholder="我的查询" />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-muted">描述</span>
            <input aria-label="保存描述" value={saveDescription} onChange={(event) => setSaveDescription(event.target.value)} className="h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none focus:border-accent" placeholder="可选说明" />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-muted">标签（逗号分隔）</span>
            <input aria-label="保存标签" value={saveTags} onChange={(event) => setSaveTags(event.target.value)} className="h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none focus:border-accent" placeholder="用户, 报表" />
          </label>
        </div>
      </Modal>

      <ExportModal
        open={exportIndex !== null}
        connectionId={tab.connectionId}
        schema={tab.database}
        sql={exportSql}
        resultSet={exportResult}
        defaultFilename={`query-result-${(exportIndex ?? 0) + 1}`}
        onClose={() => setExportIndex(null)}
      />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-raised/40 px-3 py-2">
      <p className="text-[10px] text-muted">{label}</p>
      <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-ink">{value}</p>
    </div>
  );
}

export const QueryView = memo(QueryViewComponent);
export default QueryView;
