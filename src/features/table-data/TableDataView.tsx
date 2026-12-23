import {
  Check,
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Download,
  Filter,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import DataGrid, { type GridRowMeta } from "../../components/DataGrid";
import { ExportModal } from "../../components/ExportModal";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import {
  TABLE_PAGE_SIZE_OPTIONS,
  cellKey,
  formatDuration,
  formatNumber,
  quoteIdent,
} from "../../lib/utils";
import { reportIpcError, useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type TableDataTab } from "../../stores/useTabStore";
import type { ApplyChangesResponse, CellValue, QueryColumn, RowMutation, SortSpec, TableDataResponse } from "../../types/ipc";

interface TableDataViewProps {
  tab: TableDataTab;
}

interface PreviewState {
  response: ApplyChangesResponse;
  mutations: RowMutation[];
}

function columnType(column: QueryColumn): string {
  return `${column.columnType} ${column.dataType}`.toLowerCase();
}

function isAutoIncrementColumn(column: QueryColumn): boolean {
  return column.isPrimaryKey && (columnType(column).includes("int") || columnType(column).includes("serial"));
}

function defaultCell(column: QueryColumn): CellValue {
  const type = columnType(column);
  if (isAutoIncrementColumn(column)) return { kind: "null" };
  if (type.includes("json")) return { kind: "json", value: "{}" };
  if (type.includes("int") || type.includes("decimal") || type.includes("numeric")) return { kind: "number", value: "0" };
  if (type.includes("tinyint(1)") || type.includes("bool")) return { kind: "bool", value: false };
  return { kind: "text", value: "" };
}

export function TableDataView({ tab }: TableDataViewProps) {
  const updateTab = useTabStore((state) => state.updateTab);
  const resetTableEdits = useTabStore((state) => state.resetTableEdits);
  const connection = useConnectionStore((state) => state.connections.find((item) => item.id === tab.connectionId));
  const status = useConnectionStore((state) => state.statuses[tab.connectionId] ?? "disconnected");

  const [data, setData] = useState<TableDataResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [whereDraft, setWhereDraft] = useState(tab.whereClause);
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(tab.page + 1));
  const [showColumnComments, setShowColumnComments] = useState(() => {
    try {
      return window.localStorage.getItem("opencat.showColumnComments") !== "false";
    } catch {
      return true;
    }
  });
  const requestSerial = useRef(0);
  const mountedRef = useRef(true);
  const loadingIdentityRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSerial.current += 1;
    };
  }, []);

  const fetchData = useCallback(async (): Promise<void> => {
    const identity = JSON.stringify([
      tab.connectionId, tab.database, tab.table, tab.page, tab.pageSize, tab.sorts, tab.whereClause,
    ]);
    if (loadingIdentityRef.current === identity) return;
    loadingIdentityRef.current = identity;
    const serial = ++requestSerial.current;
    setLoading(true);
    setError(null);
    try {
      const response = await ipc.fetchTableData({
        connectionId: tab.connectionId,
        schema: tab.database,
        table: tab.table,
        page: tab.page,
        pageSize: tab.pageSize,
        sorts: tab.sorts,
        whereClause: tab.whereClause.trim() || null,
      });
      if (serial !== requestSerial.current || !mountedRef.current) return;
      setData(response);
      if (response.page !== tab.page) updateTab<TableDataTab>(tab.id, { page: response.page });
    } catch (err: unknown) {
      if (serial !== requestSerial.current || !mountedRef.current) return;
      setError(err instanceof Error ? err.message : "加载表数据失败");
      reportIpcError(err, "加载表数据失败");
    } finally {
      if (serial === requestSerial.current) {
        loadingIdentityRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, [tab.connectionId, tab.database, tab.page, tab.pageSize, tab.sorts, tab.table, tab.whereClause, tab.id, updateTab]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  useEffect(() => {
    setWhereDraft(tab.whereClause);
  }, [tab.whereClause]);

  useEffect(() => {
    setPageDraft(String(tab.page + 1));
  }, [tab.page]);

  const primaryKeyColumns = data?.primaryKeyColumns ?? [];
  const hasPrimaryKey = primaryKeyColumns.length > 0;
  const editable = hasPrimaryKey && !connection?.readOnly;

  const rows = useMemo(() => {
    const base = data?.rows ?? [];
    if (tab.addedRows.length === 0) return base;
    return [...tab.addedRows, ...base];
  }, [data?.rows, tab.addedRows]);

  const columnIndexByName = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < (data?.columns.length ?? 0); index += 1) {
      const column = data?.columns[index];
      if (column && !map.has(column.name)) map.set(column.name, index);
    }
    return map;
  }, [data?.columns]);

  const totalRows = data?.totalRows ?? rows.length;
  const totalRowsExact = data?.totalRowsExact !== false;
  const totalPages = Math.max(1, Math.ceil(totalRows / tab.pageSize));
  const startRow = data ? tab.page * tab.pageSize + 1 : 0;
  const endRow = data ? Math.min(tab.page * tab.pageSize + tab.pageSize, totalRows) : 0;

  const goToPage = (rawPage: number): void => {
    if (loading) return;
    const nextPage = Math.max(0, Math.min(totalPages - 1, Math.trunc(rawPage)));
    if (nextPage === tab.page) return;
    updateTab<TableDataTab>(tab.id, { page: nextPage });
    setPageDraft(String(nextPage + 1));
  };

  const commitPageDraft = (): void => {
    if (loading) return;
    const parsed = Number.parseInt(pageDraft, 10);
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(tab.page + 1));
      return;
    }
    goToPage(parsed - 1);
  };

  const toggleColumnComments = (): void => {
    setShowColumnComments((previous) => {
      const next = !previous;
      try {
        window.localStorage.setItem("opencat.showColumnComments", String(next));
      } catch {
        // Preference persistence is best-effort.
      }
      return next;
    });
  };

  // Build the row-index by primary key once per page. Pending-edit changes
  // then update only a tiny sparse map instead of walking every page row.
  const rowIndexByPrimaryKey = useMemo(() => {
    const map = new Map<string, number>();
    if (!data || primaryKeyColumns.length === 0) return map;
    const pkIndexes = primaryKeyColumns.map((column) => columnIndexByName.get(column) ?? -1);
    if (pkIndexes.some((index) => index < 0)) return map;
    for (let dataIndex = 0; dataIndex < data.rows.length; dataIndex += 1) {
      const row = data.rows[dataIndex];
      if (!row) continue;
      const key = `pk:${pkIndexes
        .map((columnIndex, i) => `${primaryKeyColumns[i]}=${cellKey(row[columnIndex] ?? { kind: "null" })}`)
        .join("&")}`;
      map.set(key, dataIndex);
    }
    return map;
  }, [columnIndexByName, data, primaryKeyColumns]);

  const editedStateByGridIndex = useMemo(() => {
    const map = new Map<number, "updated" | "deleted">();
    if (rowIndexByPrimaryKey.size === 0) return map;
    for (const [key, edit] of Object.entries(tab.pendingEdits)) {
      if (edit.kind !== "update" && edit.kind !== "delete") continue;
      const dataIndex = rowIndexByPrimaryKey.get(key);
      if (dataIndex === undefined) continue;
      map.set(dataIndex + tab.addedRows.length, edit.kind === "update" ? "updated" : "deleted");
    }
    return map;
  }, [rowIndexByPrimaryKey, tab.addedRows.length, tab.pendingEdits]);

  const insertedMeta = useMemo<GridRowMeta>(() => ({ kind: "inserted" }), []);
  const updatedMeta = useMemo<GridRowMeta>(() => ({ kind: "updated" }), []);
  const deletedMeta = useMemo<GridRowMeta>(() => ({ kind: "deleted" }), []);

  const rowMetaGetter = useCallback(
    (gridIndex: number): GridRowMeta | undefined => {
      if (gridIndex < tab.addedRows.length) return insertedMeta;
      const state = editedStateByGridIndex.get(gridIndex);
      if (state === "deleted") return deletedMeta;
      if (state === "updated") return updatedMeta;
      return undefined;
    },
    [deletedMeta, editedStateByGridIndex, insertedMeta, tab.addedRows.length, updatedMeta],
  );

  const updatedCellPredicate = useCallback(
    (gridIndex: number, columnIndex: number): boolean => {
      if (gridIndex < tab.addedRows.length) return false;
      const row = data?.rows[gridIndex - tab.addedRows.length];
      if (!row || !hasPrimaryKey) return false;
      const edit = tab.pendingEdits[rowKeyFor(row)];
      if (edit?.kind !== "update" || !edit.changes) return false;
      const column = data?.columns[columnIndex]?.name;
      return column !== undefined && Object.prototype.hasOwnProperty.call(edit.changes, column);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, hasPrimaryKey, tab.addedRows.length, tab.pendingEdits],
  );

  const rowKeyFor = (row: CellValue[]): string => {
    if (!data) return "";
    const map = primaryKeyColumns
      .map((column) => {
        const columnIndex = columnIndexByName.get(column) ?? -1;
        return `${column}=${cellKey(columnIndex >= 0 ? row[columnIndex] ?? { kind: "null" } : { kind: "null" })}`;
      })
      .join("&");
    return `pk:${map}`;
  };

  const primaryKeyMapFor = (row: CellValue[]): Record<string, CellValue> => {
    if (!data) return {};
    const result: Record<string, CellValue> = {};
    for (const column of primaryKeyColumns) {
      const columnIndex = columnIndexByName.get(column) ?? -1;
      result[column] = columnIndex >= 0 ? row[columnIndex] ?? { kind: "null" } : { kind: "null" };
    }
    return result;
  };

  const handleSort = (column: string): void => {
    if (loading) return;
    const current = tab.sorts[0];
    let sorts: SortSpec[] = [];
    if (!current || current.column !== column) sorts = [{ column, direction: "asc" }];
    else if (current.direction === "asc") sorts = [{ column, direction: "desc" }];
    else sorts = [];
    updateTab<TableDataTab>(tab.id, { sorts, page: 0 });
  };

  const applyWhere = (): void => {
    if (loading) return;
    updateTab<TableDataTab>(tab.id, { whereClause: whereDraft.trim(), page: 0 });
  };

  const clearWhere = (): void => {
    if (loading) return;
    setWhereDraft("");
    updateTab<TableDataTab>(tab.id, { whereClause: "", page: 0 });
  };

  const handleCellEdit = (gridIndex: number, columnIndex: number, value: CellValue): void => {
    if (connection?.readOnly) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许修改表数据。" });
      return;
    }
    if (!data || !editable) return;
    const column = data.columns[columnIndex];
    if (!column) return;
    if (gridIndex < tab.addedRows.length) {
      const nextAdded = tab.addedRows.map((row, index) => (index === gridIndex ? row.map((cell, i) => (i === columnIndex ? value : cell)) : row));
      updateTab<TableDataTab>(tab.id, { addedRows: nextAdded, dirty: true });
      return;
    }
    const dataIndex = gridIndex - tab.addedRows.length;
    const row = data.rows[dataIndex];
    if (!row) return;
    if (data.columns[columnIndex]?.isPrimaryKey) {
      useAppStore.getState().pushToast({ kind: "warning", title: "无法内联修改主键", message: "主键列暂时只读，可使用 SQL 修改。" });
      return;
    }
    const key = rowKeyFor(row);
    const existing = tab.pendingEdits[key];
    if (existing?.kind === "delete") return;
    const changes = { ...(existing?.kind === "update" ? existing.changes ?? {} : {}), [column.name]: value };
    if (cellKey(row[columnIndex] ?? { kind: "null" }) === cellKey(value)) {
      delete changes[column.name];
    }
    const pendingEdits = { ...tab.pendingEdits };
    if (Object.keys(changes).length === 0) delete pendingEdits[key];
    else pendingEdits[key] = { kind: "update", rowKey: key, primaryKey: primaryKeyMapFor(row), changes };
    updateTab<TableDataTab>(tab.id, { pendingEdits, dirty: Object.keys(pendingEdits).length > 0 || tab.addedRows.length > 0 });
  };

  const addRow = (): void => {
    if (!data || connection?.readOnly) return;
    const row = data.columns.map(defaultCell);
    for (const pk of primaryKeyColumns) {
      const index = columnIndexByName.get(pk) ?? -1;
      if (index >= 0 && data.columns[index] && !isAutoIncrementColumn(data.columns[index]) && row[index]?.kind === "number") {
        row[index] = { kind: "text", value: "" };
      }
    }
    updateTab<TableDataTab>(tab.id, { addedRows: [...tab.addedRows, row], dirty: true });
    setSelectedRow(0);
  };

  const markDeleteSelected = (): void => {
    if (!data || !hasPrimaryKey || selectedRow === null || connection?.readOnly) return;
    if (selectedRow < tab.addedRows.length) {
      const nextAdded = tab.addedRows.filter((_row, index) => index !== selectedRow);
      updateTab<TableDataTab>(tab.id, { addedRows: nextAdded, dirty: Object.keys(tab.pendingEdits).length > 0 || nextAdded.length > 0 });
      setSelectedRow(null);
      return;
    }
    const row = data.rows[selectedRow - tab.addedRows.length];
    if (!row) return;
    const key = rowKeyFor(row);
    const pendingEdits = { ...tab.pendingEdits };
    if (pendingEdits[key]?.kind === "delete") {
      delete pendingEdits[key];
    } else {
      pendingEdits[key] = { kind: "delete", rowKey: key, primaryKey: primaryKeyMapFor(row), deleted: true };
    }
    updateTab<TableDataTab>(tab.id, { pendingEdits, dirty: Object.keys(pendingEdits).length > 0 || tab.addedRows.length > 0 });
  };

  const buildMutations = (): RowMutation[] => {
    if (!data) return [];
    const mutations: RowMutation[] = [];
    for (const added of tab.addedRows) {
      const values: Record<string, CellValue> = {};
      data.columns.forEach((column, index) => {
        const cell = added[index] ?? { kind: "null" };
        if (cell.kind === "null" && isAutoIncrementColumn(column)) return;
        values[column.name] = cell;
      });
      mutations.push({ kind: "insert", values });
    }
    for (const edit of Object.values(tab.pendingEdits)) {
      if (edit.kind === "update" && edit.primaryKey && edit.changes && Object.keys(edit.changes).length > 0) {
        mutations.push({ kind: "update", primaryKey: edit.primaryKey, changes: edit.changes });
      } else if (edit.kind === "delete" && edit.primaryKey) {
        mutations.push({ kind: "delete", primaryKey: edit.primaryKey });
      }
    }
    return mutations;
  };

  const mutationCount = tab.addedRows.length + Object.keys(tab.pendingEdits).length;

  const handlePreview = async (): Promise<void> => {
    if (connection?.readOnly) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许保存表数据修改。" });
      return;
    }
    if (!data || mutationCount === 0) {
      useAppStore.getState().pushToast({ kind: "info", title: "没有待保存的修改" });
      return;
    }
    setPreviewLoading(true);
    try {
      const mutations = buildMutations();
      const response = await ipc.applyTableChanges({
        connectionId: tab.connectionId,
        schema: tab.database,
        table: tab.table,
        mutations,
        previewOnly: true,
      });
      setPreview({ response, mutations });
    } catch (err: unknown) {
      reportIpcError(err, "生成变更 SQL 失败");
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleCommit = async (): Promise<void> => {
    if (!preview) return;
    setCommitting(true);
    try {
      const response = await ipc.applyTableChanges({
        connectionId: tab.connectionId,
        schema: tab.database,
        table: tab.table,
        mutations: preview.mutations,
        previewOnly: false,
      });
      useAppStore.getState().pushToast({
        kind: "success",
        title: "修改已保存",
        message: `${response.affectedRows} 行受影响 · ${response.statements.length} 条 SQL`,
      });
      useAppStore.getState().addActivity({
        kind: "mutation",
        title: `提交 ${tab.table} 变更`,
        sql: response.statements.join("\n"),
        durationMs: response.executionTimeMs,
        affectedRows: response.affectedRows,
        success: true,
      });
      setPreview(null);
      resetTableEdits(tab.id);
      setSelectedRow(null);
      await fetchData();
    } catch (err: unknown) {
      reportIpcError(err, "保存修改失败");
    } finally {
      setCommitting(false);
    }
  };

  const handleDiscard = (): void => {
    resetTableEdits(tab.id);
    setSelectedRow(null);
    setDiscardOpen(false);
  };

  const selectSql = useMemo(() => {
    const columns = data?.columns.map((column) => quoteIdent(column.name)).join(", ") ?? "*";
    const where = tab.whereClause.trim() ? `\nWHERE ${tab.whereClause.trim()}` : "";
    const order = tab.sorts.length > 0 ? `\nORDER BY ${tab.sorts.map((sort) => `${quoteIdent(sort.column)} ${sort.direction.toUpperCase()}`).join(", ")}` : "";
    return `SELECT ${columns}\nFROM ${quoteIdent(tab.table)}${where}${order}\nLIMIT ${tab.pageSize} OFFSET ${tab.page * tab.pageSize};`;
  }, [data?.columns, tab.page, tab.pageSize, tab.sorts, tab.table, tab.whereClause]);

  const sort = tab.sorts[0] ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-testid="table-data-view">
      <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-1.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-accent/10 text-accent">
            <Filter size={11} />
          </span>
          <span className="max-w-[220px] truncate" title={`${tab.database}.${tab.table}`}>{tab.table}</span>
          {connection?.readOnly ? <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[9px] font-medium text-warning">只读连接</span> : null}
        </div>
        <div className="flex min-w-[220px] flex-1 items-center gap-1">
          <span className="shrink-0 font-mono text-[10px] font-semibold text-muted">WHERE</span>
          <input
            aria-label="WHERE 筛选条件"
            value={whereDraft}
            onChange={(event) => setWhereDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") applyWhere();
            }}
            placeholder="status = 'active' AND id > 10"
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-app px-2 font-mono text-[11px] text-ink outline-none placeholder:text-muted/50 focus:border-accent focus:ring-2 focus:ring-accent/15"
          />
          <Button size="xs" variant="subtle" disabled={!whereDraft.trim()} onClick={applyWhere}>应用</Button>
          {tab.whereClause || whereDraft ? (
            <Button size="xs" variant="ghost" icon={<X size={11} />} onClick={clearWhere}>清除</Button>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" icon={<RefreshCw size={12} className={loading ? "animate-spin" : ""} />} onClick={() => void fetchData()} disabled={loading}>
            刷新
          </Button>
          <Button size="xs" variant="subtle" icon={<Plus size={12} />} onClick={addRow} disabled={!data || !editable} title={!hasPrimaryKey ? "无主键表仅允许只读" : undefined}>
            新增行
          </Button>
          <Button size="xs" variant="subtle" icon={<Trash2 size={12} />} onClick={markDeleteSelected} disabled={!editable || selectedRow === null}>
            删除行
          </Button>
          <Button size="xs" variant="primary" icon={previewLoading ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} onClick={() => void handlePreview()} disabled={!editable || mutationCount === 0 || previewLoading}>
            预览 & 保存修改 {mutationCount > 0 ? `(${mutationCount})` : ""}
          </Button>
          <Button size="xs" variant="ghost" icon={<RotateCcw size={12} />} onClick={() => setDiscardOpen(true)} disabled={mutationCount === 0}>
            放弃修改
          </Button>
          <Button
            size="xs"
            variant={showColumnComments ? "subtle" : "ghost"}
            aria-pressed={showColumnComments}
            onClick={toggleColumnComments}
            title="显示或隐藏字段中文注释"
          >
            {showColumnComments ? "隐藏注释" : "显示注释"}
          </Button>
          <Button size="xs" variant="ghost" icon={<Download size={12} />} onClick={() => setExportOpen(true)} disabled={!data}>
            导出
          </Button>
        </div>
      </div>

      {connection?.readOnly ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/25 bg-warning/10 px-3 py-1.5 text-[11px] text-warning" data-testid="read-only-banner">
          <ShieldAlert size={14} className="shrink-0" />
          <span>当前连接配置为只读。新增、编辑、删除与保存修改均已禁用，后端会拒绝任何写入。</span>
        </div>
      ) : null}

      {!hasPrimaryKey && data ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/25 bg-warning/10 px-3 py-1.5 text-[11px] text-warning" data-testid="no-pk-banner">
          <ShieldAlert size={14} className="shrink-0" />
          <span>此表没有主键。为避免误改多行，行内编辑与删除已禁用，当前处于只读保护模式。</span>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="shrink-0 border-b border-danger/25 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        {loading && !data ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <Loader2 size={15} className="animate-spin" /> 正在加载数据…
          </div>
        ) : data ? (
          <DataGrid
            columns={data.columns}
            rows={rows}
            primaryKeyColumns={primaryKeyColumns}
            editable={editable}
            height="100%"
            rowMetaGetter={rowMetaGetter}
            updatedCell={updatedCellPredicate}
            selectedRowIndex={selectedRow}
            onSelectRow={setSelectedRow}
            onSort={handleSort}
            sort={sort}
            onCellEdit={handleCellEdit}
            testId="table-data-grid"
            showColumnComments={showColumnComments}
            emptyState={`${tab.table} 中没有符合条件的数据`}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted">无法加载表数据</div>
        )}
        {loading && data ? (
          <div className="pointer-events-none absolute right-3 top-3 flex items-center gap-1.5 rounded-md border border-line bg-surface/95 px-2 py-1 text-[10px] text-muted shadow-sm">
            <Loader2 size={11} className="animate-spin" /> 刷新中
          </div>
        ) : null}
      </div>

      <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-line bg-raised/40 px-3 text-[11px] text-muted">
        <div className="flex items-center gap-2">
          <span className="tabular-nums" title={totalRowsExact ? undefined : "行数为 INFORMATION_SCHEMA 估算值，可能与实际略有偏差"}>
            {totalRows === 0 ? "0 行" : `${formatNumber(startRow)}–${formatNumber(endRow)} / ${totalRowsExact ? "" : "约 "}${formatNumber(totalRows)} 行`}
          </span>
          {data ? <span className="hidden text-muted/70 sm:inline">· {formatDuration(data.executionTimeMs)}</span> : null}
          {status !== "connected" ? <span className="text-warning">· 连接未激活</span> : null}
        </div>
        <div className="flex items-center gap-1">
          <label className="flex items-center gap-1">
            <span>每页</span>
            <select
              aria-label="每页行数"
              value={tab.pageSize}
              disabled={loading}
              onChange={(event) => updateTab<TableDataTab>(tab.id, { pageSize: Number(event.target.value), page: 0 })}
              className="h-6 rounded border border-line bg-surface px-1 font-mono text-[10px] text-ink outline-none"
            >
              {TABLE_PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>{size}</option>
              ))}
            </select>
          </label>
          <Button size="xs" variant="ghost" aria-label="第一页" disabled={loading || tab.page <= 0} onClick={() => goToPage(0)} icon={<ChevronFirst size={13} />} />
          <Button size="xs" variant="ghost" aria-label="上一页" disabled={loading || tab.page <= 0} onClick={() => goToPage(tab.page - 1)} icon={<ChevronLeft size={13} />} />
          <label className="flex items-center gap-1 font-mono text-[10px]">
            <input
              aria-label="当前页码"
              type="number"
              min={1}
              max={totalPages}
              value={pageDraft}
              onChange={(event) => setPageDraft(event.target.value)}
              onBlur={commitPageDraft}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitPageDraft();
                if (event.key === "Escape") setPageDraft(String(tab.page + 1));
              }}
              className="h-6 w-12 rounded border border-line bg-surface px-1 text-right text-[10px] text-ink outline-none focus:border-accent"
            />
            <span>/ {formatNumber(totalPages)}</span>
          </label>
          <Button size="xs" variant="ghost" aria-label="下一页" disabled={loading || tab.page + 1 >= totalPages} onClick={() => goToPage(tab.page + 1)} icon={<ChevronRight size={13} />} />
          <Button size="xs" variant="ghost" aria-label="最后一页" disabled={loading || tab.page + 1 >= totalPages} onClick={() => goToPage(totalPages - 1)} icon={<ChevronLast size={13} />} />
        </div>
      </div>

      <Modal
        open={Boolean(preview)}
        title="预览并保存修改"
        subtitle={`${tab.database}.${tab.table} · 共 ${preview?.response.statements.length ?? 0} 条 SQL`}
        onClose={() => setPreview(null)}
        widthClass="max-w-3xl"
        testId="sql-preview-modal"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPreview(null)} disabled={committing}>取消</Button>
            <Button variant="primary" icon={committing ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} onClick={() => void handleCommit()} disabled={committing}>
              {committing ? "执行中…" : "确认执行"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
            <ShieldAlert size={15} className="shrink-0" />
            <span>请核对以下变更。所有语句将在同一个事务中执行；失败时自动回滚。</span>
          </div>
          <pre className="max-h-[46vh] overflow-auto rounded-lg border border-line bg-app p-3 font-mono text-[11px] leading-5 text-ink">
            {preview?.response.statements.join("\n\n") || "-- 无 SQL"}
          </pre>
        </div>
      </Modal>

      <ConfirmDialogSimple
        open={discardOpen}
        onCancel={() => setDiscardOpen(false)}
        onConfirm={handleDiscard}
      />

      <ExportModal
        open={exportOpen}
        connectionId={tab.connectionId}
        schema={tab.database}
        table={tab.table}
        sql={selectSql}
        defaultFilename={`${tab.table}-${new Date().toISOString().slice(0, 10)}`}
        onClose={() => setExportOpen(false)}
      />
    </div>
  );
}

function ConfirmDialogSimple({ open, onCancel, onConfirm }: { open: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Modal
      open={open}
      title="放弃所有修改？"
      onClose={onCancel}
      widthClass="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>继续编辑</Button>
          <Button variant="danger" onClick={onConfirm}>放弃修改</Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-muted">尚未提交的新增、编辑与删除操作都会被丢弃，此操作无法恢复。</p>
    </Modal>
  );
}

export default TableDataView;
