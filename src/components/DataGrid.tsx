import {
  createColumnHelper,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Edit3, Eye, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import { cn, defaultColumnWidths, hexDump, safeJsonPretty } from "../lib/utils";
import type { CellValue, QueryColumn } from "../types/ipc";
import { CellContent } from "./ui/CellContent";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";

const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 34;
const ROW_INDEX_WIDTH = 46;

export interface GridRowMeta {
  kind?: "inserted" | "updated" | "deleted" | "none";
}

export interface CellEditTarget {
  rowIndex: number;
  columnIndex: number;
}

interface DataGridProps {
  columns: QueryColumn[];
  rows: CellValue[][];
  primaryKeyColumns?: string[];
  editable?: boolean;
  height?: number | string;
  className?: string;
  rowMeta?: Record<number, GridRowMeta>;
  updatedCells?: Set<string>;
  selectedRowIndex?: number | null;
  onSelectRow?: (index: number) => void;
  onSort?: (column: string) => void;
  sort?: { column: string; direction: "asc" | "desc" } | null;
  onCellEdit?: (rowIndex: number, columnIndex: number, value: CellValue) => void;
  onInspect?: (rowIndex: number, columnIndex: number) => void;
  showRowNumbers?: boolean;
  emptyState?: React.ReactNode;
  testId?: string;
}

const columnHelper = createColumnHelper<CellValue[]>();

function isLongValue(value: CellValue): boolean {
  if (value.kind === "bytes" || value.kind === "json") return true;
  return value.kind === "text" && (value.value.length > 80 || value.value.includes("\n"));
}

function parseInputToCell(column: QueryColumn, raw: string, wasNull: boolean): CellValue {
  if (raw === "NULL" || (wasNull && raw === "")) return { kind: "null" };
  if (column.isBinary) {
    const hex = raw.replace(/\s+/g, "").replace(/^0x/i, "");
    return {
      kind: "bytes",
      hex,
      byteLen: Math.floor(hex.length / 2),
      preview: hex.toUpperCase().slice(0, 24).replace(/(..)/g, "$1 ").trim(),
    };
  }
  const type = `${column.columnType} ${column.dataType}`.toLowerCase();
  if (type.includes("json")) return { kind: "json", value: raw };
  if (type.includes("bool") || type.includes("tinyint(1)")) {
    return { kind: "bool", value: raw === "1" || raw.toLowerCase() === "true" };
  }
  if (type.includes("int") || type.includes("decimal") || type.includes("numeric") || type.includes("float") || type.includes("double")) {
    return { kind: "number", value: raw };
  }
  return { kind: "text", value: raw };
}

function rawEditableText(value: CellValue): string {
  switch (value.kind) {
    case "null": return "";
    case "text": return value.value;
    case "number": return value.value;
    case "bool": return value.value ? "1" : "0";
    case "json": return value.value;
    case "bytes": return value.hex;
  }
}

export function DataGrid({
  columns,
  rows,
  editable = false,
  height = "100%",
  className,
  rowMeta,
  updatedCells,
  selectedRowIndex = null,
  onSelectRow,
  onSort,
  sort,
  onCellEdit,
  onInspect,
  showRowNumbers = true,
  emptyState,
  testId = "data-grid",
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  const signature = useMemo(() => columns.map((column) => `${column.name}:${column.columnType}`).join("|"), [columns]);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => defaultColumnWidths(columns));

  useEffect(() => {
    setColumnWidths((previous) => {
      const defaults = defaultColumnWidths(columns);
      const next: Record<string, number> = {};
      for (const column of columns) next[column.name] = previous[column.name] ?? defaults[column.name] ?? 140;
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const [editTarget, setEditTarget] = useState<CellEditTarget | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editWasNull, setEditWasNull] = useState(false);
  const [inspectorTarget, setInspectorTarget] = useState<CellEditTarget | null>(null);
  const [inspectorDraft, setInspectorDraft] = useState("");
  const [inspectorWasNull, setInspectorWasNull] = useState(false);

  const resizingRef = useRef<{ column: string; startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      const state = resizingRef.current;
      if (!state) return;
      const nextWidth = Math.max(80, Math.min(420, state.startWidth + event.clientX - state.startX));
      setColumnWidths((previous) => ({ ...previous, [state.column]: nextWidth }));
    };
    const onPointerUp = (): void => {
      if (resizingRef.current) {
        resizingRef.current = null;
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
  }, []);

  const startResize = useCallback(
    (event: MouseEvent, columnName: string) => {
      event.preventDefault();
      event.stopPropagation();
      resizingRef.current = {
        column: columnName,
        startX: event.clientX,
        startWidth: columnWidths[columnName] ?? 140,
      };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [columnWidths],
  );

  const tableColumns = useMemo<ColumnDef<CellValue[], any>[]>(
    () =>
      columns.map((column, columnIndex) =>
        columnHelper.accessor((row) => row[columnIndex], {
          id: column.name,
          header: column.name,
          cell: (info) => info.getValue(),
          meta: { columnType: column.columnType, columnIndex },
        }) as unknown as ColumnDef<CellValue[], any>,
      ),
    [columns],
  );

  const table = useReactTable({
    data: rows,
    columns: tableColumns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (_row, index) => String(index),
  });

  const totalColumnWidth = columns.reduce((sum, column) => sum + (columnWidths[column.name] ?? 140), 0);
  const totalWidth = totalColumnWidth + (showRowNumbers ? ROW_INDEX_WIDTH : 0);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 14,
    scrollMargin: HEADER_HEIGHT,
    getItemKey: (index) => String(index),
  });

  const virtualRows = virtualizer.getVirtualItems();
  const totalHeight = Math.max(0, virtualizer.getTotalSize());
  const bodyHeight = Math.max(0, totalHeight - HEADER_HEIGHT);
  const hasVisibleViewport = (scrollRef.current?.clientHeight ?? 0) > 0;
  const useStaticFallback = rows.length > 0 && virtualRows.length === 0 && !hasVisibleViewport;

  const openEditor = (rowIndex: number, columnIndex: number): void => {
    if (!editable) return;
    const value = rows[rowIndex]?.[columnIndex] ?? { kind: "null" };
    setEditTarget({ rowIndex, columnIndex });
    setEditDraft(rawEditableText(value));
    setEditWasNull(value.kind === "null");
  };

  const openInspector = (rowIndex: number, columnIndex: number): void => {
    const value = rows[rowIndex]?.[columnIndex] ?? { kind: "null" };
    setInspectorTarget({ rowIndex, columnIndex });
    setInspectorWasNull(value.kind === "null");
    setInspectorDraft(value.kind === "null" ? "" : rawEditableText(value));
  };

  const commitEdit = (): void => {
    if (!editTarget || !onCellEdit) return;
    const column = columns[editTarget.columnIndex];
    if (!column) return;
    const next = parseInputToCell(column, editDraft, editWasNull && editDraft === "");
    onCellEdit(editTarget.rowIndex, editTarget.columnIndex, next);
    setEditTarget(null);
  };

  const cancelEdit = (): void => {
    setEditTarget(null);
    setEditDraft("");
  };

  const handleCellDoubleClick = (rowIndex: number, columnIndex: number): void => {
    const value = rows[rowIndex]?.[columnIndex];
    if (!value) return;
    if (isLongValue(value)) {
      if (onInspect) onInspect(rowIndex, columnIndex);
      else openInspector(rowIndex, columnIndex);
      return;
    }
    if (editable) openEditor(rowIndex, columnIndex);
    else openInspector(rowIndex, columnIndex);
  };

  const modalCell = inspectorTarget ? rows[inspectorTarget.rowIndex]?.[inspectorTarget.columnIndex] ?? { kind: "null" } : null;
  const modalColumn = inspectorTarget ? columns[inspectorTarget.columnIndex] : null;

  const inspectorBody = useMemo(() => {
    if (!modalCell) return null;
    if (modalCell.kind === "bytes") {
      return (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2 font-mono text-[11px] text-muted">
            <span className="rounded bg-raised px-2 py-1">BLOB · {modalCell.byteLen} bytes</span>
            <span className="rounded bg-raised px-2 py-1">0x{modalCell.hex.slice(0, 32)}…</span>
          </div>
          <pre data-testid="hex-dump" className="max-h-80 overflow-auto rounded-lg border border-line bg-app p-3 font-mono text-[11px] leading-5 text-ink">
            {hexDump(modalCell.hex)}
          </pre>
        </div>
      );
    }
    if (modalCell.kind === "json") {
      const parsed = safeJsonPretty(modalCell.value);
      return (
        <div className="space-y-3">
          <div
            className={cn(
              "inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-medium",
              parsed.valid ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
            )}
          >
            {parsed.valid ? "JSON 格式有效" : "JSON 语法无效"}
          </div>
          <textarea
            aria-label="JSON 内容"
            value={inspectorDraft}
            onChange={(event) => setInspectorDraft(event.target.value)}
            spellCheck={false}
            className="h-72 w-full resize-none rounded-lg border border-line bg-app p-3 font-mono text-xs leading-5 text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
          {parsed.valid ? (
            <pre className="max-h-36 overflow-auto rounded-lg border border-line bg-raised/60 p-3 font-mono text-[11px] leading-5 text-muted">
              {parsed.formatted}
            </pre>
          ) : null}
        </div>
      );
    }
    return (
      <textarea
        aria-label="单元格内容"
        value={inspectorDraft}
        onChange={(event) => setInspectorDraft(event.target.value)}
        spellCheck={false}
        className="h-60 w-full resize-none rounded-lg border border-line bg-app p-3 font-mono text-xs leading-5 text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
      />
    );
  }, [inspectorDraft, modalCell]);

  const saveInspector = (): void => {
    if (!inspectorTarget || !modalColumn || !onCellEdit) return;
    const columnIndex = inspectorTarget.columnIndex;
    let value: CellValue;
    if (inspectorWasNull && inspectorDraft === "") {
      value = { kind: "null" };
    } else if (modalColumn.isBinary) {
      const hex = inspectorDraft.replace(/\s+/g, "").replace(/^0x/i, "");
      value = { kind: "bytes", hex, byteLen: Math.floor(hex.length / 2), preview: hex.toUpperCase().slice(0, 24).replace(/(..)/g, "$1 ").trim() };
    } else if (modalColumn.dataType.toLowerCase() === "json" || modalColumn.columnType.toLowerCase().includes("json")) {
      value = { kind: "json", value: inspectorDraft };
    } else {
      const numeric = /^[+-]?\d+(\.\d+)?$/.test(inspectorDraft);
      const type = modalColumn.columnType.toLowerCase();
      if (numeric && (type.includes("int") || type.includes("decimal") || type.includes("numeric"))) {
        value = { kind: "number", value: inspectorDraft };
      } else {
        value = { kind: "text", value: inspectorDraft };
      }
    }
    onCellEdit(inspectorTarget.rowIndex, columnIndex, value);
    setInspectorTarget(null);
  };

  const renderBody = (): React.ReactNode => {
    if (rows.length === 0) {
      return (
        <div className="flex h-40 items-center justify-center px-6 text-center text-xs text-muted">
          {emptyState ?? "暂无数据"}
        </div>
      );
    }
    const renderedRows = useStaticFallback
      ? rows.slice(0, 100).map((_row, index) => ({
          key: `static-${index}`,
          index,
          start: index * ROW_HEIGHT,
          isStatic: true,
        }))
      : virtualRows.map((virtualRow) => ({
          key: virtualRow.key,
          index: virtualRow.index,
          start: Math.max(0, virtualRow.start - HEADER_HEIGHT),
          isStatic: false,
        }));
    return (
      <div
        style={{
          height: `${useStaticFallback ? renderedRows.length * ROW_HEIGHT : bodyHeight}px`,
          position: "relative",
          width: `${totalWidth}px`,
        }}
      >
        {renderedRows.map((virtualRow) => {
          const row = table.getRowModel().rows[virtualRow.index];
          if (!row) return null;
          const meta = rowMeta?.[virtualRow.index];
          const rowState = meta?.kind ?? "none";
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              data-testid={`grid-row-${virtualRow.index}`}
              ref={virtualRow.isStatic ? undefined : virtualizer.measureElement}
              onClick={() => onSelectRow?.(virtualRow.index)}
              style={{
                position: useStaticFallback ? "relative" : "absolute",
                top: 0,
                transform: useStaticFallback ? undefined : `translateY(${virtualRow.start}px)`,
                width: `${totalWidth}px`,
                height: `${ROW_HEIGHT}px`,
              }}
              className={cn(
                "group flex items-stretch border-b border-line/70 text-[12px] transition-colors",
                virtualRow.index % 2 === 1 ? "bg-raised/20" : "bg-surface",
                selectedRowIndex === virtualRow.index && "bg-accent/[0.08]",
                rowState === "inserted" && "bg-success/10 hover:bg-success/15",
                rowState === "updated" && "bg-warning/10 hover:bg-warning/15",
                rowState === "deleted" && "bg-danger/10 line-through opacity-70 hover:bg-danger/15",
              )}
            >
              {showRowNumbers ? (
                <div
                  className="flex shrink-0 items-center justify-end border-r border-line/70 px-2 font-mono text-[10px] text-muted"
                  style={{ width: `${ROW_INDEX_WIDTH}px`, minWidth: `${ROW_INDEX_WIDTH}px`, maxWidth: `${ROW_INDEX_WIDTH}px`, flex: "0 0 auto" }}
                >
                  {virtualRow.index + 1}
                </div>
              ) : null}
              {row.getVisibleCells().map((cell, columnIndex) => {
                const column = columns[columnIndex];
                if (!column) return null;
                const width = columnWidths[column.name] ?? 140;
                const value = rows[virtualRow.index]?.[columnIndex] ?? { kind: "null" };
                const isEdited = updatedCells?.has(`${virtualRow.index}:${columnIndex}`) ?? false;
                const isEditing = editTarget?.rowIndex === virtualRow.index && editTarget.columnIndex === columnIndex;
                return (
                  <div
                    key={cell.id}
                    data-testid={`cell-${virtualRow.index}-${column.name}`}
                    data-column={column.name}
                    className={cn(
                      "group/cell relative flex min-w-0 items-center overflow-hidden whitespace-nowrap border-r border-line/60 px-2.5",
                      isEdited && !isEditing && "bg-amber-400/15 ring-1 ring-inset ring-amber-500/30",
                      column.dataType.toLowerCase().includes("int") || column.dataType.toLowerCase().includes("decimal") || column.dataType.toLowerCase().includes("numeric")
                        ? "justify-end"
                        : "justify-start",
                    )}
                    style={{
                      width: `${width}px`,
                      minWidth: `${width}px`,
                      maxWidth: `${width}px`,
                      flex: "0 0 auto",
                      boxSizing: "border-box",
                      height: `${ROW_HEIGHT}px`,
                    }}
                    onDoubleClick={() => handleCellDoubleClick(virtualRow.index, columnIndex)}
                  >
                    {isEditing ? (
                      <div className="flex w-full items-center gap-1">
                        <input
                          autoFocus
                          aria-label={`编辑 ${column.name}`}
                          value={editDraft}
                          onChange={(event) => setEditDraft(event.target.value)}
                          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              commitEdit();
                            } else if (event.key === "Escape") {
                              event.preventDefault();
                              cancelEdit();
                            }
                          }}
                          className="h-6 min-w-0 flex-1 rounded border border-accent bg-app px-1.5 font-mono text-[11px] text-ink outline-none ring-2 ring-accent/20"
                        />
                        <button
                          type="button"
                          aria-label="设为 NULL"
                          title="设为 NULL"
                          onClick={() => {
                            if (!editTarget || !onCellEdit) return;
                            onCellEdit(editTarget.rowIndex, editTarget.columnIndex, { kind: "null" });
                            setEditTarget(null);
                          }}
                          className="shrink-0 rounded bg-raised px-1 py-0.5 font-mono text-[8px] font-semibold text-muted hover:text-ink"
                        >
                          NULL
                        </button>
                        <button
                          type="button"
                          aria-label="提交编辑"
                          onClick={commitEdit}
                          className="rounded p-0.5 text-success hover:bg-success/10"
                        >
                          <Check size={13} />
                        </button>
                        <button
                          type="button"
                          aria-label="取消编辑"
                          onClick={cancelEdit}
                          className="rounded p-0.5 text-muted hover:bg-raised"
                        >
                          <X size={13} />
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className={cn("min-w-0 flex-1", value.kind === "number" ? "text-right" : "")}>
                          <CellContent value={value} />
                        </div>
                        {true ? (
                          <div className="absolute right-1 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded bg-surface/95 pl-1 shadow-sm group-hover/cell:flex">
                            {editable ? (
                              <button
                                type="button"
                                aria-label={`编辑单元格 ${virtualRow.index + 1}-${column.name}`}
                                title="编辑单元格"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openEditor(virtualRow.index, columnIndex);
                                }}
                                className="rounded p-1 text-muted hover:bg-raised hover:text-ink"
                              >
                                <Edit3 size={11} />
                              </button>
                            ) : null}
                            <button
                              type="button"
                              aria-label={`检查单元格 ${virtualRow.index + 1}-${column.name}`}
                              title="查看单元格详情"
                              onClick={(event) => {
                                event.stopPropagation();
                                if (onInspect) onInspect(virtualRow.index, columnIndex);
                                else openInspector(virtualRow.index, columnIndex);
                              }}
                              className="rounded p-1 text-muted hover:bg-raised hover:text-ink"
                            >
                              <Eye size={11} />
                            </button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div
      ref={scrollRef}
      role="grid"
      aria-label="数据表格"
      data-testid={testId}
      className={cn("relative min-w-0 overflow-auto bg-surface outline-none", className)}
      style={{ height }}
    >
      <div style={{ width: `${totalWidth}px`, minWidth: "100%" }}>
        <div
          role="row"
          className="sticky top-0 z-20 flex items-stretch border-b border-line bg-raised/95 backdrop-blur-sm"
          style={{ height: `${HEADER_HEIGHT}px`, width: `${totalWidth}px` }}
        >
          {showRowNumbers ? (
            <div
              className="flex shrink-0 items-center justify-end border-r border-line px-2 font-mono text-[10px] text-muted"
              style={{ width: `${ROW_INDEX_WIDTH}px`, minWidth: `${ROW_INDEX_WIDTH}px`, maxWidth: `${ROW_INDEX_WIDTH}px`, flex: "0 0 auto" }}
            >
              #
            </div>
          ) : null}
          {table.getHeaderGroups()[0]?.headers.map((header, columnIndex) => {
            const column = columns[columnIndex];
            if (!column) return null;
            const width = columnWidths[column.name] ?? 140;
            const isSorted = sort?.column === column.name;
            const numeric = column.dataType.toLowerCase().includes("int") || column.dataType.toLowerCase().includes("decimal") || column.dataType.toLowerCase().includes("numeric");
            return (
              <div
                key={header.id}
                role="columnheader"
                data-testid={`header-${column.name}`}
                className={cn(
                  "group relative flex shrink-0 select-none items-center border-r border-line px-2.5 text-[11px] font-semibold text-ink/90",
                  onSort ? "cursor-pointer hover:bg-raised" : "",
                  numeric ? "justify-end" : "justify-start",
                )}
                style={{
                  width: `${width}px`,
                  minWidth: `${width}px`,
                  maxWidth: `${width}px`,
                  flex: "0 0 auto",
                  boxSizing: "border-box",
                  height: `${HEADER_HEIGHT}px`,
                }}
                onClick={() => onSort?.(column.name)}
                title={`${column.name} · ${column.columnType}`}
              >
                <span className="truncate">{column.name}</span>
                {column.isPrimaryKey ? <span className="ml-1 shrink-0 font-mono text-[9px] text-warning">PK</span> : null}
                {isSorted ? (
                  <span className="ml-1 shrink-0 font-mono text-[10px] text-accent" aria-label={sort?.direction === "asc" ? "升序" : "降序"}>
                    {sort?.direction === "asc" ? "▲" : "▼"}
                  </span>
                ) : null}
                <span
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`调整 ${column.name} 列宽`}
                  onPointerDown={(event) => startResize(event as unknown as MouseEvent, column.name)}
                  onClick={(event) => event.stopPropagation()}
                  className="absolute -right-[3px] top-0 z-30 h-full w-[6px] cursor-col-resize hover:bg-accent/40"
                />
              </div>
            );
          })}
        </div>
        <div role="rowgroup">{renderBody()}</div>
      </div>

      <Modal
        open={Boolean(inspectorTarget && modalCell)}
        title={`单元格详情 · ${modalColumn?.name ?? ""}`}
        subtitle={
          inspectorTarget
            ? `第 ${inspectorTarget.rowIndex + 1} 行 · ${modalColumn?.columnType ?? ""}`
            : undefined
        }
        onClose={() => setInspectorTarget(null)}
        widthClass="max-w-2xl"
        testId="cell-inspector"
        footer={
          <>
            <Button
              variant="ghost"
              icon={<Eye size={14} />}
              onClick={() => {
                if (!modalCell) return;
                let content = "";
                if (modalCell.kind === "bytes") content = modalCell.hex;
                else if (modalCell.kind === "json") content = safeJsonPretty(modalCell.value).formatted;
                else if (modalCell.kind === "null") content = "";
                else if (modalCell.kind === "bool") content = String(modalCell.value);
                else content = modalCell.value;
                void navigator.clipboard?.writeText(content);
              }}
            >
              复制
            </Button>
            {editable && onCellEdit ? (
              <>
                <Button
                  variant="ghost"
                  onClick={() => {
                    if (!inspectorTarget || !modalColumn || !onCellEdit) return;
                    onCellEdit(inspectorTarget.rowIndex, inspectorTarget.columnIndex, { kind: "null" });
                    setInspectorTarget(null);
                  }}
                >
                  设为 NULL
                </Button>
                <Button variant="primary" icon={<Check size={14} />} onClick={saveInspector}>
                  保存
                </Button>
              </>
            ) : null}
          </>
        }
      >
        {inspectorBody}
      </Modal>
    </div>
  );
}

export default DataGrid;
