import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Edit3, Eye, X } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import {
  binaryTypeLabel,
  cn,
  columnKey,
  defaultColumnWidths,
  hexDump,
  isJsonColumn,
  isNumericColumn,
  isValidJsonInput,
  normalizeHexInput,
  numericInputValid,
  parseJsonCell,
  unicodeDisplayWidth,
  validateHexInput,
} from "../lib/utils";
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
  /** O(1) row metadata lookup. Prefer this for paged data. */
  rowMetaGetter?: (rowIndex: number) => GridRowMeta | undefined;
  /** Legacy map form retained for callers with small in-memory datasets. */
  rowMeta?: Record<number, GridRowMeta>;
  /** O(1) edited-cell predicate. Prefer this for paged data. */
  updatedCell?: (rowIndex: number, columnIndex: number) => boolean;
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
  /** Show optional MySQL column comments beneath column names. */
  showColumnComments?: boolean;
}

function isLongValue(value: CellValue): boolean {
  if (value.kind === "bytes" || value.kind === "json") return true;
  return value.kind === "text" && (value.value.length > 80 || value.value.includes("\n"));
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

function validateCellInput(column: QueryColumn, raw: string): string | null {
  if (column.isBinary) {
    const check = validateHexInput(raw);
    return check.valid ? null : check.message ?? "无效的十六进制输入";
  }
  if (isJsonColumn(column) && !isValidJsonInput(raw)) return "JSON 语法无效";
  if (isNumericColumn(column) && !numericInputValid(raw, column.isUnsigned)) return "请输入有效的数字";
  return null;
}

function parseInputToCell(column: QueryColumn, raw: string): CellValue {
  if (column.isBinary) {
    const hex = normalizeHexInput(raw);
    return {
      kind: "bytes",
      hex,
      byteLen: hex.length / 2,
      preview: hex.slice(0, 24).replace(/(..)/g, "$1 ").trim(),
    };
  }
  if (isJsonColumn(column)) return { kind: "json", value: raw };
  const type = `${column.columnType} ${column.dataType}`.toLowerCase();
  if (type.includes("tinyint(1)") || type.includes("bool") || type.includes("boolean")) {
    return { kind: "bool", value: raw.trim() === "1" || raw.trim().toLowerCase() === "true" };
  }
  if (isNumericColumn(column)) return { kind: "number", value: raw.trim() };
  return { kind: "text", value: raw };
}

const WIDTH_SAMPLE_LIMIT = 120;

/**
 * Samples up to `WIDTH_SAMPLE_LIMIT` rows spread across the whole result set.
 * Sampling only the first 60 rows meant a wide value further down the page
 * produced a column that was too narrow and then jumped on the next page.
 */
function sampleRowIndexes(rowCount: number): number[] {
  if (rowCount <= WIDTH_SAMPLE_LIMIT) {
    return Array.from({ length: rowCount }, (_unused, index) => index);
  }
  const step = rowCount / WIDTH_SAMPLE_LIMIT;
  return Array.from({ length: WIDTH_SAMPLE_LIMIT }, (_unused, index) => Math.floor(index * step));
}

function estimateWidths(columns: QueryColumn[], rows: CellValue[][]): Record<string, number> {
  const widths = defaultColumnWidths(columns);
  const samples = sampleRowIndexes(rows.length);
  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const column = columns[columnIndex];
    if (!column) continue;
    const key = columnKey(column, columnIndex);
    let best = widths[key] ?? 140;
    for (const rowIndex of samples) {
      const cell = rows[rowIndex]?.[columnIndex];
      if (!cell || cell.kind === "null") continue;
      const text =
        cell.kind === "text" || cell.kind === "number" || cell.kind === "json"
          ? cell.value
          : cell.kind === "bool"
            ? cell.value
              ? "TRUE"
              : "FALSE"
            : cell.preview;
      const candidate = Math.min(420, Math.max(80, unicodeDisplayWidth(text.slice(0, 120)) * 7.2 + 34));
      if (candidate > best) best = candidate;
    }
    if (column.comment) {
      const commentWidth = Math.min(420, Math.max(110, unicodeDisplayWidth(column.comment.slice(0, 40)) * 7.2 + 52));
      if (commentWidth > best) best = commentWidth;
    }
    widths[key] = best;
  }
  return widths;
}

const GridCell = memo(function GridCell({
  value,
  column,
  width,
  isEdited,
  isEditing,
  editDraft,
  editError,
  editable,
  rowIndex,
  columnIndex,
  testId,
  onStartEdit,
  onDraftChange,
  onCommit,
  onCancel,
  onSetNull,
  onSetEmpty,
  onInspect,
}: {
  value: CellValue;
  column: QueryColumn;
  width: number;
  isEdited: boolean;
  isEditing: boolean;
  editDraft: string;
  editError: string | null;
  editable: boolean;
  rowIndex: number;
  columnIndex: number;
  testId: string;
  onStartEdit: (rowIndex: number, columnIndex: number) => void;
  onDraftChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onSetNull: () => void;
  onSetEmpty: () => void;
  onInspect: (rowIndex: number, columnIndex: number) => void;
}) {
  const numeric = isNumericColumn(column);
  return (
    <div
      data-testid={testId}
      data-column={column.name}
      data-column-index={columnIndex}
      data-column-key={`${columnIndex}:${column.name}`}
      className={cn(
        "group/cell relative flex min-w-0 items-center overflow-hidden whitespace-nowrap border-r border-line/60 px-2.5",
        isEdited && !isEditing && "bg-amber-400/15 ring-1 ring-inset ring-amber-500/30",
        numeric ? "justify-end" : "justify-start",
      )}
      style={{
        width: `${width}px`,
        minWidth: `${width}px`,
        maxWidth: `${width}px`,
        flex: "0 0 auto",
        boxSizing: "border-box",
        height: `${ROW_HEIGHT}px`,
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        if (isLongValue(value)) onInspect(rowIndex, columnIndex);
        else if (editable) onStartEdit(rowIndex, columnIndex);
        else onInspect(rowIndex, columnIndex);
      }}
    >
      {isEditing ? (
        <div className="flex w-full flex-col gap-0.5">
          <div className="flex w-full items-center gap-1">
            <input
              autoFocus
              aria-label={`编辑 ${column.name}`}
              aria-invalid={Boolean(editError)}
              value={editDraft}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  onCommit();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onCancel();
                }
              }}
              className={cn(
                "h-6 min-w-0 flex-1 rounded border bg-app px-1.5 font-mono text-[11px] text-ink outline-none ring-2",
                editError ? "border-danger ring-danger/20" : "border-accent ring-accent/20",
              )}
            />
            <button
              type="button"
              aria-label="设为 NULL"
              title="设为 SQL NULL"
              onClick={onSetNull}
              className="shrink-0 rounded bg-raised px-1 py-0.5 font-mono text-[8px] font-semibold text-muted hover:text-ink"
            >
              NULL
            </button>
            <button
              type="button"
              aria-label="设为空字符串"
              title="设为空字符串"
              onClick={onSetEmpty}
              className="shrink-0 rounded bg-raised px-1 py-0.5 font-mono text-[8px] text-muted hover:text-ink"
            >
              &quot;&quot;
            </button>
            <button type="button" aria-label="提交编辑" onClick={onCommit} className="rounded p-0.5 text-success hover:bg-success/10">
              <Check size={13} />
            </button>
            <button type="button" aria-label="取消编辑" onClick={onCancel} className="rounded p-0.5 text-muted hover:bg-raised">
              <X size={13} />
            </button>
          </div>
          {editError ? <span className="truncate text-[9px] text-danger">{editError}</span> : null}
        </div>
      ) : (
        <>
          <div className={cn("min-w-0 flex-1", value.kind === "number" ? "text-right" : "")}>
            <CellContent value={value} columnType={column.columnType} isBinary={column.isBinary} />
          </div>
          <div className="absolute right-1 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded bg-surface/95 pl-1 shadow-sm group-hover/cell:flex">
            {editable ? (
              <button
                type="button"
                aria-label={`编辑单元格 ${rowIndex + 1}-${column.name}`}
                title="编辑单元格"
                onClick={(event) => {
                  event.stopPropagation();
                  onStartEdit(rowIndex, columnIndex);
                }}
                className="rounded p-1 text-muted hover:bg-raised hover:text-ink"
              >
                <Edit3 size={11} />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`检查单元格 ${rowIndex + 1}-${column.name}`}
              title="查看单元格详情"
              onClick={(event) => {
                event.stopPropagation();
                onInspect(rowIndex, columnIndex);
              }}
              className="rounded p-1 text-muted hover:bg-raised hover:text-ink"
            >
              <Eye size={11} />
            </button>
          </div>
        </>
      )}
    </div>
  );
});


interface GridRowProps {
  rowIndex: number;
  start: number;
  isStatic: boolean;
  row: CellValue[];
  stateKey: string;
  columnsWithKeys: Array<{ column: QueryColumn; key: string; index: number }>;
  columnWidths: Record<string, number>;
  duplicateColumnNames: Set<string>;
  editable: boolean;
  showRowNumbers: boolean;
  totalWidth: number;
  selected: boolean;
  rowState: "inserted" | "updated" | "deleted" | "none";
  isCellEdited: (rowIndex: number, columnIndex: number) => boolean;
  /** Monotonic key of the edited columns for this row, for memo diagnostics. */
  editedSignature: string;
  /** `true` only for the single row that owns the inline editor. */
  isEditingRow: boolean;
  editTarget: CellEditTarget | null;
  editDraft: string;
  editError: string | null;
  onSelect: (index: number) => void;
  onStartEdit: (rowIndex: number, columnIndex: number) => void;
  onDraftChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onSetNull: () => void;
  onSetEmpty: () => void;
  onInspect: (rowIndex: number, columnIndex: number) => void;
}

const GridRow = memo(function GridRow({
  rowIndex,
  start,
  isStatic,
  row,
  stateKey,
  columnsWithKeys,
  columnWidths,
  duplicateColumnNames,
  editable,
  showRowNumbers,
  totalWidth,
  selected,
  rowState,
  isCellEdited,
  editedSignature,
  isEditingRow,
  editTarget,
  editDraft,
  editError,
  onSelect,
  onStartEdit,
  onDraftChange,
  onCommit,
  onCancel,
  onSetNull,
  onSetEmpty,
  onInspect,
}: GridRowProps) {
  void stateKey;
  void editedSignature;
  void isEditingRow;
  return (
    <div
      role="row"
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      data-testid={`grid-row-${rowIndex}`}
      onClick={() => onSelect(rowIndex)}
      style={{
        position: isStatic ? "relative" : "absolute",
        top: 0,
        transform: isStatic ? undefined : `translateY(${start}px)`,
        width: `${totalWidth}px`,
        height: `${ROW_HEIGHT}px`,
      }}
      className={cn(
        "group flex items-stretch border-b border-line/70 text-[12px]",
        rowIndex % 2 === 1 ? "bg-raised/20" : "bg-surface",
        selected && "bg-accent/[0.08]",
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
          {rowIndex + 1}
        </div>
      ) : null}
      {columnsWithKeys.map(({ column, key, index: columnIndex }) => {
        const value = row[columnIndex] ?? { kind: "null" };
        const width = columnWidths[key] ?? 140;
        const isEditing = isEditingRow && editTarget?.columnIndex === columnIndex;
        return (
          <GridCell
            key={key}
            value={value}
            column={column}
            width={width}
            isEdited={isCellEdited(rowIndex, columnIndex)}
            isEditing={isEditing}
            editDraft={isEditing ? editDraft : ""}
            editError={isEditing ? editError : null}
            editable={editable}
            rowIndex={rowIndex}
            columnIndex={columnIndex}
            testId={`cell-${rowIndex}-${column.name}${duplicateColumnNames.has(column.name) ? `-${columnIndex}` : ""}`}
            onStartEdit={onStartEdit}
            onDraftChange={onDraftChange}
            onCommit={onCommit}
            onCancel={onCancel}
            onSetNull={onSetNull}
            onSetEmpty={onSetEmpty}
            onInspect={onInspect}
          />
        );
      })}
    </div>
  );
}, areGridRowsEqual);

function areGridRowsEqual(previous: GridRowProps, next: GridRowProps): boolean {
  // `editDraft`/`editError` are intentionally NOT compared: they change on every
  // keystroke, and comparing them re-rendered every visible row while typing.
  // Only the row that actually owns the editor (`isEditingRow`) needs to
  // re-render, and it also receives the draft through the editor props.
  if (previous.isEditingRow || next.isEditingRow) {
    return (
      previous.rowIndex === next.rowIndex &&
      previous.row === next.row &&
      previous.isEditingRow === next.isEditingRow &&
      previous.editTarget?.columnIndex === next.editTarget?.columnIndex &&
      previous.editDraft === next.editDraft &&
      previous.editError === next.editError &&
      previous.onDraftChange === next.onDraftChange &&
      previous.onCommit === next.onCommit &&
      previous.onCancel === next.onCancel &&
      previous.onSetNull === next.onSetNull &&
      previous.onSetEmpty === next.onSetEmpty
    );
  }
  return (
    previous.rowIndex === next.rowIndex &&
    previous.start === next.start &&
    previous.isStatic === next.isStatic &&
    previous.row === next.row &&
    previous.columnsWithKeys === next.columnsWithKeys &&
    previous.columnWidths === next.columnWidths &&
    previous.duplicateColumnNames === next.duplicateColumnNames &&
    previous.editable === next.editable &&
    previous.showRowNumbers === next.showRowNumbers &&
    previous.totalWidth === next.totalWidth &&
    previous.selected === next.selected &&
    previous.rowState === next.rowState &&
    previous.isCellEdited === next.isCellEdited &&
    previous.editedSignature === next.editedSignature &&
    previous.onSelect === next.onSelect &&
    previous.onStartEdit === next.onStartEdit &&
    previous.onInspect === next.onInspect
  );
}

export function DataGrid({
  columns,
  rows,
  editable = false,
  height = "100%",
  className,
  rowMetaGetter,
  rowMeta,
  updatedCell,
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
  showColumnComments = true,
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  const columnsWithKeys = useMemo(
    () => columns.map((column, index) => ({ column, key: columnKey(column, index), index })),
    [columns],
  );
  const duplicateColumnNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const column of columns) counts.set(column.name, (counts.get(column.name) ?? 0) + 1);
    return new Set(Array.from(counts.entries()).filter(([, count]) => count > 1).map(([name]) => name));
  }, [columns]);
  // Widths are estimated once per column set (plus the first page of data), not
  // per page: re-estimating on every fetch made columns jump while paging.
  const columnSignature = useMemo(() => columnsWithKeys.map(({ key }) => key).join("|"), [columnsWithKeys]);
  const measuredSignatureRef = useRef<string | null>(null);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => estimateWidths(columns, rows));
  const defaults = useMemo(() => {
    if (measuredSignatureRef.current === columnSignature) return columnWidths;
    return estimateWidths(columns, rows);
    // `columnWidths` is read as the previous state, not a dependency: including
    // it would re-run on every manual resize.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnSignature, columns, rows]);

  useEffect(() => {
    setColumnWidths((previous) => {
      const next: Record<string, number> = {};
      for (const { key } of columnsWithKeys) {
        // A user-resized column always wins; otherwise fall back to the estimate.
        next[key] = previous[key] ?? defaults[key] ?? 140;
      }
      return next;
    });
    measuredSignatureRef.current = columnSignature;
  }, [columnsWithKeys, columnSignature, defaults]);

  const [editTarget, setEditTarget] = useState<CellEditTarget | null>(null);
  const [scrolling, setScrolling] = useState(false);
  const scrollEndTimer = useRef<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [inspectorTarget, setInspectorTarget] = useState<CellEditTarget | null>(null);
  const [inspectorDraft, setInspectorDraft] = useState("");
  const [inspectorError, setInspectorError] = useState<string | null>(null);

  const resizingRef = useRef<{ key: string; startX: number; startWidth: number } | null>(null);

  useEffect(
    () => () => {
      if (scrollEndTimer.current !== null) window.clearTimeout(scrollEndTimer.current);
    },
    [],
  );

  const handleGridScroll = useCallback((): void => {
    setScrolling(true);
    if (scrollEndTimer.current !== null) window.clearTimeout(scrollEndTimer.current);
    scrollEndTimer.current = window.setTimeout(() => {
      scrollEndTimer.current = null;
      setScrolling(false);
    }, 140);
  }, []);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      const state = resizingRef.current;
      if (!state) return;
      const nextWidth = Math.max(80, Math.min(420, state.startWidth + event.clientX - state.startX));
      setColumnWidths((previous) => ({ ...previous, [state.key]: nextWidth }));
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
    (event: MouseEvent, key: string) => {
      event.preventDefault();
      event.stopPropagation();
      resizingRef.current = { key, startX: event.clientX, startWidth: columnWidths[key] ?? 140 };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [columnWidths],
  );

  const totalColumnWidth = columnsWithKeys.reduce((sum, { key }) => sum + (columnWidths[key] ?? 140), 0);
  const totalWidth = totalColumnWidth + (showRowNumbers ? ROW_INDEX_WIDTH : 0);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    scrollMargin: HEADER_HEIGHT,
    getItemKey: (index) => String(index),
  });

  const virtualRows = virtualizer.getVirtualItems();
  const hasVisibleViewport = (scrollRef.current?.clientHeight ?? 0) > 0;
  const useStaticFallback = rows.length > 0 && virtualRows.length === 0 && !hasVisibleViewport;
  const renderedRows = useMemo(() => {
    if (useStaticFallback) {
      return rows.slice(0, 40).map((_row, index) => ({ key: `static-${index}`, index, start: index * ROW_HEIGHT, isStatic: true }));
    }
    return virtualRows.map((virtualRow) => ({
      key: virtualRow.key,
      index: virtualRow.index,
      start: Math.max(0, virtualRow.start - HEADER_HEIGHT),
      isStatic: false,
    }));
  }, [rows, useStaticFallback, virtualRows]);

  const openEditor = useCallback(
    (rowIndex: number, columnIndex: number): void => {
      if (!editable) return;
      const value = rows[rowIndex]?.[columnIndex] ?? { kind: "null" };
      setEditTarget({ rowIndex, columnIndex });
      setEditDraft(rawEditableText(value));
      setEditError(null);
    },
    [editable, rows],
  );

  const openInspector = useCallback(
    (rowIndex: number, columnIndex: number): void => {
      const value = rows[rowIndex]?.[columnIndex] ?? { kind: "null" };
      setInspectorTarget({ rowIndex, columnIndex });
      setInspectorDraft(value.kind === "null" ? "" : rawEditableText(value));
      setInspectorError(null);
    },
    [rows],
  );

  const handleInspect = useCallback(
    (rowIndex: number, columnIndex: number): void => {
      if (onInspect) onInspect(rowIndex, columnIndex);
      else openInspector(rowIndex, columnIndex);
    },
    [onInspect, openInspector],
  );

  const commitEdit = useCallback((): void => {
    if (!editTarget || !onCellEdit) return;
    const column = columns[editTarget.columnIndex];
    if (!column) return;
    const error = validateCellInput(column, editDraft);
    if (error) {
      setEditError(error);
      return;
    }
    onCellEdit(editTarget.rowIndex, editTarget.columnIndex, parseInputToCell(column, editDraft));
    setEditTarget(null);
    setEditError(null);
  }, [columns, editDraft, editTarget, onCellEdit]);

  const commitSpecial = useCallback(
    (value: CellValue): void => {
      if (!editTarget || !onCellEdit) return;
      onCellEdit(editTarget.rowIndex, editTarget.columnIndex, value);
      setEditTarget(null);
      setEditError(null);
    },
    [editTarget, onCellEdit],
  );

  const handleSelectRow = useCallback(
    (index: number): void => {
      onSelectRow?.(index);
    },
    [onSelectRow],
  );

  const handleDraftChange = useCallback((next: string): void => {
    setEditDraft(next);
    setEditError(null);
  }, []);

  const handleSetNull = useCallback((): void => {
    commitSpecial({ kind: "null" });
  }, [commitSpecial]);

  const handleSetEmpty = useCallback((): void => {
    if (!editTarget || !onCellEdit) return;
    const column = columns[editTarget.columnIndex];
    if (!column) return;
    commitSpecial(parseInputToCell(column, ""));
  }, [columns, commitSpecial, editTarget, onCellEdit]);

  const cancelEdit = useCallback((): void => {
    setEditTarget(null);
    setEditError(null);
  }, []);

  const modalCell = inspectorTarget ? rows[inspectorTarget.rowIndex]?.[inspectorTarget.columnIndex] ?? { kind: "null" } : null;
  const modalColumn = inspectorTarget ? columns[inspectorTarget.columnIndex] : null;
  const modalBinaryLabel = modalCell?.kind === "bytes" ? binaryTypeLabel(modalColumn?.columnType, modalColumn?.isBinary) : "";

  const inspectorBody = useMemo(() => {
    if (!modalCell) return null;
    if (modalCell.kind === "bytes") {
      return (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2 font-mono text-[11px] text-muted">
            <span className="rounded bg-raised px-2 py-1">{modalBinaryLabel} · {modalCell.byteLen} bytes</span>
            <span className="rounded bg-raised px-2 py-1">0x{modalCell.hex.slice(0, 32)}…</span>
          </div>
          <pre data-testid="hex-dump" className="max-h-80 overflow-auto rounded-lg border border-line bg-app p-3 font-mono text-[11px] leading-5 text-ink">
            {hexDump(modalCell.hex)}
          </pre>
        </div>
      );
    }
    if (modalCell.kind === "json") {
      const parsed = parseJsonCell(inspectorDraft);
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
            onChange={(event) => {
              setInspectorDraft(event.target.value);
              setInspectorError(null);
            }}
            spellCheck={false}
            className="h-72 w-full resize-none rounded-lg border border-line bg-app p-3 font-mono text-xs leading-5 text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
          {inspectorError ? <p className="text-[11px] text-danger">{inspectorError}</p> : null}
          {parsed.valid ? (
            <pre className="max-h-36 overflow-auto rounded-lg border border-line bg-raised/60 p-3 font-mono text-[11px] leading-5 text-muted">
              {parsed.formatted}
            </pre>
          ) : null}
        </div>
      );
    }
    return (
      <>
        <textarea
          aria-label="单元格内容"
          value={inspectorDraft}
          onChange={(event) => {
            setInspectorDraft(event.target.value);
            setInspectorError(null);
          }}
          spellCheck={false}
          className="h-60 w-full resize-none rounded-lg border border-line bg-app p-3 font-mono text-xs leading-5 text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
        {inspectorError ? <p className="mt-2 text-[11px] text-danger">{inspectorError}</p> : null}
      </>
    );
  }, [inspectorDraft, inspectorError, modalBinaryLabel, modalCell]);

  const saveInspector = (): void => {
    if (!inspectorTarget || !modalColumn || !onCellEdit) return;
    const error = validateCellInput(modalColumn, inspectorDraft);
    if (error) {
      setInspectorError(error);
      return;
    }
    onCellEdit(inspectorTarget.rowIndex, inspectorTarget.columnIndex, parseInputToCell(modalColumn, inspectorDraft));
    setInspectorTarget(null);
    setInspectorError(null);
  };

  const isCellUpdated = useCallback(
    (rowIndex: number, columnIndex: number): boolean => {
      if (updatedCell) return updatedCell(rowIndex, columnIndex);
      return updatedCells?.has(`${rowIndex}:${columnIndex}`) ?? false;
    },
    [updatedCell, updatedCells],
  );

  const editedSignatureForRow = useCallback(
    (rowIndex: number): string =>
      columnsWithKeys
        .map(({ index }) => (isCellUpdated(rowIndex, index) ? "1" : "0"))
        .join(""),
    [columnsWithKeys, isCellUpdated],
  );

  const getRowMeta = useCallback(
    (rowIndex: number): GridRowMeta | undefined => rowMetaGetter?.(rowIndex) ?? rowMeta?.[rowIndex],
    [rowMeta, rowMetaGetter],
  );

  return (
    <div
      ref={scrollRef}
      role="grid"
      aria-label="数据表格"
      aria-rowcount={rows.length + 1}
      aria-colcount={columns.length + (showRowNumbers ? 1 : 0)}
      data-testid={testId}
      onScroll={handleGridScroll}
      className={cn("relative min-w-0 overflow-auto bg-surface outline-none", className)}
      style={{ height }}
    >
      <div style={{ width: `${totalWidth}px`, minWidth: "100%" }}>
        <div
          role="row"
          className={cn(
            "sticky top-0 z-20 flex items-stretch border-b border-line bg-raised",
            !scrolling && "backdrop-blur-sm",
          )}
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
          {columnsWithKeys.map(({ column, key, index }) => {
            const width = columnWidths[key] ?? 140;
            const isSorted = sort?.column === column.name;
            const numeric = isNumericColumn(column);
            return (
              <div
                key={key}
                role="columnheader"
                data-testid={`header-${column.name}${duplicateColumnNames.has(column.name) ? `-${index}` : ""}`}
                data-column-index={index}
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
                title={showColumnComments && column.comment ? `${column.name} · ${column.columnType} · ${column.comment}` : `${column.name} · ${column.columnType}`}
              >
                <div className="flex min-w-0 flex-1 flex-col justify-center leading-tight">
                  <div className="flex min-w-0 items-center">
                    <span className="truncate">{column.name}</span>
                    {column.isPrimaryKey ? <span className="ml-1 shrink-0 font-mono text-[9px] text-warning">PK</span> : null}
                    {isSorted ? (
                      <span className="ml-1 shrink-0 font-mono text-[10px] text-accent" aria-label={sort?.direction === "asc" ? "升序" : "降序"}>
                        {sort?.direction === "asc" ? "▲" : "▼"}
                      </span>
                    ) : null}
                  </div>
                  {showColumnComments && column.comment ? (
                    <span
                      data-testid={`column-comment-${column.name}${duplicateColumnNames.has(column.name) ? `-${index}` : ""}`}
                      className="truncate text-[9px] font-normal leading-[11px] text-muted"
                      title={column.comment}
                    >
                      {column.comment}
                    </span>
                  ) : null}
                </div>
                <span
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`调整 ${column.name} 列宽`}
                  onPointerDown={(event) => startResize(event as unknown as MouseEvent, key)}
                  onClick={(event) => event.stopPropagation()}
                  className="absolute -right-[3px] top-0 z-30 h-full w-[6px] cursor-col-resize hover:bg-accent/40"
                />
              </div>
            );
          })}
        </div>
        <div
          role="rowgroup"
          style={{
            position: "relative",
            height: `${useStaticFallback ? renderedRows.length * ROW_HEIGHT : rows.length * ROW_HEIGHT}px`,
            width: `${totalWidth}px`,
          }}
        >
          {rows.length === 0 ? (
            <div className="flex h-40 items-center justify-center px-6 text-center text-xs text-muted" style={{ width: `${totalWidth}px` }}>
              {emptyState ?? "暂无数据"}
            </div>
          ) : (
            renderedRows.map((virtualRow) => {
              const row = rows[virtualRow.index] ?? [];
              const meta = getRowMeta(virtualRow.index);
              const rowState = meta?.kind ?? "none";
              const selected = selectedRowIndex === virtualRow.index;
              return (
                <GridRow
                  key={virtualRow.key}
                  rowIndex={virtualRow.index}
                  start={virtualRow.start}
                  isStatic={virtualRow.isStatic}
                  row={row}
                  stateKey={`${rowState}:${selected ? 1 : 0}`}
                  columnsWithKeys={columnsWithKeys}
                  columnWidths={columnWidths}
                  duplicateColumnNames={duplicateColumnNames}
                  editable={editable}
                  showRowNumbers={showRowNumbers}
                  totalWidth={totalWidth}
                  selected={selected}
                  rowState={rowState}
                  isCellEdited={isCellUpdated}
                  editedSignature={editedSignatureForRow(virtualRow.index)}
                  isEditingRow={editTarget?.rowIndex === virtualRow.index}
                  editTarget={editTarget}
                  editDraft={editDraft}
                  editError={editError}
                  onSelect={handleSelectRow}
                  onStartEdit={openEditor}
                  onDraftChange={handleDraftChange}
                  onCommit={commitEdit}
                  onCancel={cancelEdit}
                  onSetNull={handleSetNull}
                  onSetEmpty={handleSetEmpty}
                  onInspect={handleInspect}
                />
              );
            })
          )}
        </div>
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
                else if (modalCell.kind === "json") content = parseJsonCell(modalCell.value).formatted;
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
                <Button
                  variant="ghost"
                  onClick={() => setInspectorDraft("")}
                >
                  设为空字符串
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
