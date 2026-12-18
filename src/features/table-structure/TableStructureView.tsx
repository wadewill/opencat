import {
  Check,
  Columns3,
  Copy,
  FileCode2,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { reportIpcError, useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore, type TableStructureTab } from "../../stores/useTabStore";
import type {
  AlterTableOp,
  ColumnDefinition,
  ColumnSchema,
  IndexSchema,
  TableStructure,
} from "../../types/ipc";
import { cn, validateMysqlColumnType } from "../../lib/utils";

interface TableStructureViewProps {
  tab: TableStructureTab;
}

const SUB_TABS: Array<{ key: TableStructureTab["activeSubTab"]; label: string; icon: React.ReactNode }> = [
  { key: "columns", label: "字段", icon: <Columns3 size={13} /> },
  { key: "indexes", label: "索引", icon: <KeyRound size={13} /> },
  { key: "foreignKeys", label: "外键", icon: <Link2 size={13} /> },
  { key: "ddl", label: "DDL", icon: <FileCode2 size={13} /> },
];

function defFromSchema(column: ColumnSchema): ColumnDefinition {
  return {
    name: column.name,
    columnType: column.columnType,
    nullable: column.nullable,
    defaultValue: column.defaultValue ?? null,
    autoIncrement: column.isAutoIncrement,
    primaryKey: column.isPrimaryKey,
    unique: false,
    comment: column.comment ?? null,
  };
}

const cellInput = "h-7 w-full rounded border border-line bg-app px-2 text-[11px] text-ink outline-none focus:border-accent";

interface ColumnFormProps {
  open: boolean;
  mode: "add" | "edit";
  initial?: ColumnDefinition | null;
  onClose: () => void;
  onSubmit: (definition: ColumnDefinition) => void;
}

function ColumnEditorModal({ open, mode, initial, onClose, onSubmit }: ColumnFormProps) {
  const [form, setForm] = useState<ColumnDefinition>(() => initial ?? {
    name: "",
    columnType: "varchar(255)",
    nullable: true,
    defaultValue: null,
    autoIncrement: false,
    primaryKey: false,
    unique: false,
    comment: null,
  });
  const [defaultDraft, setDefaultDraft] = useState("");
  const [commentDraft, setCommentDraft] = useState("");
  const [nameError, setNameError] = useState("");
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!open) return;
    const base = initial ?? {
      name: "",
      columnType: "varchar(255)",
      nullable: true,
      defaultValue: null,
      autoIncrement: false,
      primaryKey: false,
      unique: false,
      comment: null,
    };
    setForm(base);
    setDefaultDraft(base.defaultValue ?? "");
    setCommentDraft(base.comment ?? "");
    setNameError("");
    setFormError("");
  }, [initial, open]);

  const handleSubmit = (): void => {
    if (!form.name.trim()) {
      setNameError("请输入字段名");
      return;
    }
    if (!form.columnType.trim()) {
      setFormError("请输入字段类型");
      return;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(form.name.trim())) {
      setNameError("字段名只能包含字母、数字、下划线和 $，且不能以数字开头");
      return;
    }
    const typeCheck = validateMysqlColumnType(form.columnType);
    if (!typeCheck.valid) {
      setFormError(`字段类型无效：${typeCheck.message ?? "请使用例如 varchar(255) 或 decimal(12,2)"}`);
      return;
    }
    if (form.primaryKey && form.nullable) {
      setFormError("主键字段不能为 NULL");
      return;
    }
    if (form.autoIncrement && !/^(?:tinyint|smallint|mediumint|int|integer|bigint)\b/i.test(form.columnType.trim())) {
      setFormError("自动递增仅支持整数类型");
      return;
    }
    setFormError("");
    onSubmit({
      ...form,
      name: form.name.trim(),
      columnType: form.columnType.trim(),
      defaultValue: defaultDraft === "" ? null : defaultDraft,
      comment: commentDraft === "" ? null : commentDraft,
      nullable: form.primaryKey ? false : form.nullable,
    });
  };

  return (
    <Modal
      open={open}
      title={mode === "add" ? "添加字段" : `编辑字段 · ${initial?.name ?? ""}`}
      onClose={onClose}
      widthClass="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="primary" icon={<Check size={14} />} onClick={handleSubmit}>确定</Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <label className="col-span-1 space-y-1">
          <span className="text-[11px] text-muted">字段名</span>
          <input aria-label="字段名" autoFocus value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} className={cellInput} placeholder="column_name" />
          {nameError ? <span className="text-[10px] text-danger">{nameError}</span> : null}
          {formError ? <span className="text-[10px] text-danger">{formError}</span> : null}
        </label>
        <label className="col-span-1 space-y-1">
          <span className="text-[11px] text-muted">类型</span>
          <input aria-label="字段类型" value={form.columnType} onChange={(event) => setForm({ ...form, columnType: event.target.value })} className={cn(cellInput, "font-mono")} placeholder="varchar(255)" />
        </label>
        <label className="col-span-1 space-y-1">
          <span className="text-[11px] text-muted">默认值</span>
          <input aria-label="默认值" value={defaultDraft} onChange={(event) => setDefaultDraft(event.target.value)} className={cn(cellInput, "font-mono")} placeholder="NULL" />
        </label>
        <label className="col-span-1 space-y-1">
          <span className="text-[11px] text-muted">注释</span>
          <input aria-label="字段注释" value={commentDraft} onChange={(event) => setCommentDraft(event.target.value)} className={cellInput} placeholder="可选注释" />
        </label>
        <div className="col-span-2 flex flex-wrap gap-4 rounded-lg border border-line bg-raised/40 p-3">
          <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={form.nullable} disabled={form.primaryKey} onChange={(event) => setForm({ ...form, nullable: event.target.checked })} className="accent-accent" />
            允许为空
          </label>
          <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={form.primaryKey} onChange={(event) => setForm({ ...form, primaryKey: event.target.checked, nullable: event.target.checked ? false : form.nullable })} className="accent-accent" />
            主键
          </label>
          <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={form.autoIncrement} onChange={(event) => setForm({ ...form, autoIncrement: event.target.checked })} className="accent-accent" />
            自动递增
          </label>
          <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={form.unique} onChange={(event) => setForm({ ...form, unique: event.target.checked })} className="accent-accent" />
            唯一索引
          </label>
        </div>
      </div>
    </Modal>
  );
}

export function TableStructureView({ tab }: TableStructureViewProps) {
  const updateTab = useTabStore((state) => state.updateTab);
  const markStructureDirty = useTabStore((state) => state.markStructureDirty);
  const connection = useConnectionStore((state) => state.connections.find((item) => item.id === tab.connectionId));
  const readOnly = Boolean(connection?.readOnly);
  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const storeTab = useTabStore((state) => state.tabs.find((item) => item.id === tab.id));
  const pendingOps = storeTab?.type === "table-structure" ? storeTab.pendingOps : tab.pendingOps;
  const setPendingOps = useCallback(
    (updater: AlterTableOp[] | ((previous: AlterTableOp[]) => AlterTableOp[])): void => {
      const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      const previous = latest?.type === "table-structure" ? latest.pendingOps : [];
      const next = typeof updater === "function" ? updater(previous) : updater;
      updateTab<TableStructureTab>(tab.id, { pendingOps: next });
    },
    [tab.id, updateTab],
  );
  const [columnEditor, setColumnEditor] = useState<{ open: boolean; mode: "add" | "edit"; initial: ColumnDefinition | null; originalName?: string }>({
    open: false,
    mode: "add",
    initial: null,
  });
  const [indexEditor, setIndexEditor] = useState(false);
  const [indexName, setIndexName] = useState("");
  const [indexColumns, setIndexColumns] = useState("");
  const [indexUnique, setIndexUnique] = useState(false);
  const persistedCommentDraft = storeTab?.type === "table-structure" ? storeTab.commentDraft : tab.commentDraft;
  const commentDraft = persistedCommentDraft ?? structure?.comment ?? "";
  const setCommentDraft = useCallback(
    (value: string | ((previous: string) => string)): void => {
      const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      const fallback = structure?.comment ?? "";
      const previous = latest?.type === "table-structure" ? latest.commentDraft ?? fallback : fallback;
      const next = typeof value === "function" ? value(previous) : value;
      updateTab<TableStructureTab>(tab.id, { commentDraft: next === fallback ? null : next });
    },
    [structure?.comment, tab.id, updateTab],
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [applying, setApplying] = useState(false);

  const dirtyRef = useRef(false);
  dirtyRef.current = pendingOps.length > 0 || (structure !== null && commentDraft !== (structure.comment ?? ""));

  const load = useCallback(async (allowDirty = false): Promise<boolean> => {
    if (!tab.database) return false;
    if (dirtyRef.current && !allowDirty) {
      useAppStore.getState().pushToast({
        kind: "warning",
        title: "有未应用的更改",
        message: "请先应用或放弃当前表结构变更后再刷新。",
      });
      return false;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await ipc.getTableStructure({
        connectionId: tab.connectionId,
        schema: tab.database,
        table: tab.table,
      });
      const latest = useTabStore.getState().tabs.find((item) => item.id === tab.id);
      const hasPersistedEdits =
        latest?.type === "table-structure" &&
        (latest.pendingOps.length > 0 || latest.commentDraft !== null);
      setStructure(response);
      if (!hasPersistedEdits) {
        updateTab<TableStructureTab>(tab.id, {
          pendingOps: [],
          commentDraft: null,
          dirty: false,
          pendingOpCount: 0,
        });
      }
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "读取表结构失败");
      reportIpcError(err, "读取表结构失败");
      return false;
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, tab.database, tab.id, tab.table, updateTab]);

  useEffect(() => {
    // Initial mount may restore a tab that already has persisted pending ops;
    // load the base structure without clearing them. Manual refresh stays
    // guarded by the dirty check above.
    void load(true);
  }, [load]);

  const columns = useMemo(() => {
    let result = structure?.columns ?? [];
    for (const op of pendingOps) {
      if (op.kind === "addColumn") {
        result = [...result, {
          name: op.column.name,
          columnType: op.column.columnType,
          dataType: op.column.columnType.split("(")[0] ?? op.column.columnType,
          nullable: op.column.nullable,
          defaultValue: op.column.defaultValue ?? null,
          isPrimaryKey: op.column.primaryKey,
          isAutoIncrement: op.column.autoIncrement,
          isUnsigned: op.column.columnType.toLowerCase().includes("unsigned"),
          isBinary: op.column.columnType.toLowerCase().includes("blob"),
          charset: "utf8mb4",
          collation: "utf8mb4_0900_ai_ci",
          comment: op.column.comment ?? null,
          ordinalPosition: result.length + 1,
        }];
      } else if (op.kind === "dropColumn") {
        result = result.filter((column) => column.name !== op.name);
      } else if (op.kind === "modifyColumn") {
        result = result.map((column) => column.name === op.column.name ? {
          ...column,
          columnType: op.column.columnType,
          nullable: op.column.nullable,
          defaultValue: op.column.defaultValue ?? null,
          isPrimaryKey: op.column.primaryKey,
          isAutoIncrement: op.column.autoIncrement,
          comment: op.column.comment ?? null,
        } : column);
      }
    }
    return result;
  }, [pendingOps, structure?.columns]);

  const indexes = useMemo(() => {
    let result = structure?.indexes ?? [];
    for (const op of pendingOps) {
      if (op.kind === "addIndex") result = [...result, op.index];
      if (op.kind === "dropIndex") result = result.filter((item) => item.name !== op.name);
    }
    return result;
  }, [pendingOps, structure?.indexes]);

  const hasCommentChange = structure !== null && commentDraft !== (structure.comment ?? "");
  const dirty = pendingOps.length > 0 || hasCommentChange;
  const pendingOpCount = pendingOps.length + (hasCommentChange ? 1 : 0);

  useEffect(() => {
    markStructureDirty(tab.id, !readOnly && dirty, pendingOpCount);
  }, [dirty, markStructureDirty, pendingOpCount, readOnly, tab.id]);

  const applyColumn = (definition: ColumnDefinition): void => {
    if (readOnly) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读连接不允许修改表结构。" });
      return;
    }
    if (columns.some((column) => column.name === definition.name && columnEditor.mode === "add")) {
      useAppStore.getState().pushToast({ kind: "warning", title: "字段名已存在", message: definition.name });
      return;
    }
    if (columnEditor.mode === "add") {
      const previous = columns[columns.length - 1];
      setPendingOps((ops) => [
        ...ops,
        {
          kind: "addColumn",
          column: definition,
          position: previous ? { kind: "after", after: previous.name } : { kind: "first" },
        },
      ]);
    } else if (columnEditor.originalName && columnEditor.originalName !== definition.name) {
      setPendingOps((ops) => [
        ...ops,
        { kind: "renameColumn", oldName: columnEditor.originalName ?? "", newName: definition.name },
        { kind: "modifyColumn", column: definition },
      ]);
    } else {
      setPendingOps((ops) => [...ops, { kind: "modifyColumn", column: definition }]);
    }
    setColumnEditor({ open: false, mode: "add", initial: null });
  };

  const addIndex = (): void => {
    if (readOnly) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读连接不允许修改表结构。" });
      return;
    }
    const cols = indexColumns.split(",").map((item) => item.trim()).filter(Boolean);
    if (!indexName.trim() || cols.length === 0) {
      useAppStore.getState().pushToast({ kind: "warning", title: "请填写索引名称与列" });
      return;
    }
    if (indexes.some((item) => item.name === indexName.trim())) {
      useAppStore.getState().pushToast({ kind: "warning", title: "索引名称已存在", message: indexName.trim() });
      return;
    }
    const missing = cols.find((column) => !columns.some((item) => item.name === column));
    if (missing) {
      useAppStore.getState().pushToast({ kind: "warning", title: "索引列不存在", message: missing });
      return;
    }
    const idx: IndexSchema = {
      name: indexName.trim(),
      columns: cols,
      unique: indexUnique,
      primary: false,
      indexType: "BTREE",
      comment: null,
    };
    setPendingOps((ops) => [...ops, { kind: "addIndex", index: idx }]);
    setIndexEditor(false);
    setIndexName("");
    setIndexColumns("");
    setIndexUnique(false);
  };

  const discardChanges = (): void => {
    if (!structure) return;
    updateTab<TableStructureTab>(tab.id, {
      pendingOps: [],
      commentDraft: null,
      dirty: false,
      pendingOpCount: 0,
    });
    setPreviewOpen(false);
  };

  const handleApply = async (): Promise<void> => {
    if (!tab.database) return;
    if (readOnly) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读连接不允许修改表结构。" });
      return;
    }
    const ops: AlterTableOp[] = [...pendingOps];
    if (hasCommentChange) ops.push({ kind: "setComment", comment: commentDraft });
    if (ops.length === 0) return;
    setApplying(true);
    try {
      const response = await ipc.alterTable({
        connectionId: tab.connectionId,
        schema: tab.database,
        table: tab.table,
        operations: ops,
      });
      setStructure(response);
      updateTab<TableStructureTab>(tab.id, {
        pendingOps: [],
        commentDraft: null,
        dirty: false,
        pendingOpCount: 0,
      });
      setPreviewOpen(false);
      useAppStore.getState().pushToast({ kind: "success", title: "表结构已更新", message: `${ops.length} 项变更已应用` });
      useAppStore.getState().addActivity({ kind: "mutation", title: `修改表结构 ${tab.table}`, sql: `-- ${ops.length} ALTER TABLE 操作`, affectedRows: 0, success: true });
    } catch (err: unknown) {
      reportIpcError(err, "应用表结构变更失败");
    } finally {
      setApplying(false);
    }
  };

  const copyDdl = (): void => {
    void navigator.clipboard?.writeText(structure?.createStatement ?? "");
    useAppStore.getState().pushToast({ kind: "success", title: "DDL 已复制" });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-testid="table-structure-view">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-3">
        <div className="flex items-center gap-0.5" role="tablist" aria-label="表结构子标签">
          {SUB_TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab.activeSubTab === item.key}
              onClick={() => updateTab<TableStructureTab>(tab.id, { activeSubTab: item.key })}
              className={cn(
                "relative inline-flex h-10 items-center gap-1.5 px-3 text-xs font-medium transition-colors",
                tab.activeSubTab === item.key ? "text-accent" : "text-muted hover:text-ink",
              )}
            >
              {item.icon}
              {item.label}
              {item.key === "columns" ? <span className="rounded bg-raised px-1 font-mono text-[9px]">{columns.length}</span> : null}
              {item.key === "indexes" ? <span className="rounded bg-raised px-1 font-mono text-[9px]">{indexes.length}</span> : null}
              {tab.activeSubTab === item.key ? <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" /> : null}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          {readOnly ? <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">只读连接 · 结构只读</span> : null}
          {dirty ? <span className="text-[10px] font-medium text-warning" data-testid="structure-dirty-indicator">待应用 {pendingOpCount} 项</span> : null}
          {dirty ? <Button size="xs" variant="ghost" disabled={readOnly} onClick={discardChanges}>放弃更改</Button> : null}
          <Button size="xs" variant="ghost" icon={<RefreshCw size={12} className={loading ? "animate-spin" : ""} />} onClick={() => void load()}>刷新</Button>
          {tab.activeSubTab === "columns" ? (
            <Button size="xs" variant="subtle" icon={<Plus size={12} />} disabled={readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setColumnEditor({ open: true, mode: "add", initial: null })}>添加字段</Button>
          ) : null}
          {tab.activeSubTab === "indexes" ? (
            <Button size="xs" variant="subtle" icon={<Plus size={12} />} disabled={readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setIndexEditor(true)}>添加索引</Button>
          ) : null}
          <Button size="xs" variant="primary" icon={applying ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} disabled={!dirty || applying || readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setPreviewOpen(true)}>
            预览 & 应用
          </Button>
        </div>
      </div>

      {error ? <div role="alert" className="border-b border-danger/25 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div> : null}

      <div className="min-h-0 flex-1 overflow-auto">
        {loading && !structure ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <Loader2 size={15} className="animate-spin" /> 正在读取表结构…
          </div>
        ) : structure ? (
          <>
            {tab.activeSubTab === "columns" ? (
              <table className="w-full min-w-[860px] border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 bg-raised/95 text-[10px] uppercase tracking-wide text-muted backdrop-blur-sm">
                  <tr className="border-b border-line">
                    <th className="px-3 py-2 font-medium">字段名</th>
                    <th className="px-3 py-2 font-medium">类型</th>
                    <th className="px-3 py-2 font-medium">可空</th>
                    <th className="px-3 py-2 font-medium">主键</th>
                    <th className="px-3 py-2 font-medium">自增</th>
                    <th className="px-3 py-2 font-medium">默认值</th>
                    <th className="px-3 py-2 font-medium">字符集 / 排序规则</th>
                    <th className="px-3 py-2 font-medium">注释</th>
                    <th className="px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((column) => {
                    const isDirty = pendingOps.some((op) => op.kind === "modifyColumn" && op.column.name === column.name) || pendingOps.some((op) => op.kind === "addColumn" && op.column.name === column.name);
                    return (
                      <tr key={column.name} className={cn("border-b border-line/60 hover:bg-raised/30", isDirty && "bg-warning/10")}>
                        <td className="px-3 py-1.5 font-mono text-ink">{column.name}</td>
                        <td className="px-3 py-1.5 font-mono text-[11px] text-accent">{column.columnType}</td>
                        <td className="px-3 py-1.5">{column.nullable ? <span className="text-muted">YES</span> : <span className="font-medium text-ink">NO</span>}</td>
                        <td className="px-3 py-1.5">{column.isPrimaryKey ? <KeyRound size={12} className="text-warning" /> : <span className="text-muted/40">—</span>}</td>
                        <td className="px-3 py-1.5">{column.isAutoIncrement ? <span className="rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[9px] text-accent">AUTO</span> : <span className="text-muted/40">—</span>}</td>
                        <td className="max-w-[160px] truncate px-3 py-1.5 font-mono text-[11px] text-muted">{column.defaultValue ?? "NULL"}</td>
                        <td className="max-w-[160px] truncate px-3 py-1.5 font-mono text-[10px] text-muted">{column.charset ? `${column.charset}` : "—"}</td>
                        <td className="max-w-[180px] truncate px-3 py-1.5 text-muted" title={column.comment ?? ""}>{column.comment || "—"}</td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right">
                          <button type="button" aria-label={`编辑字段 ${column.name}`} disabled={readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setColumnEditor({ open: true, mode: "edit", initial: defFromSchema(column), originalName: column.name })} className="rounded p-1 text-muted hover:bg-raised hover:text-ink">
                            <Columns3 size={12} />
                          </button>
                          <button type="button" aria-label={`删除字段 ${column.name}`} disabled={readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setPendingOps((ops) => [...ops, { kind: "dropColumn", name: column.name }])} className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger">
                            <Trash2 size={12} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : null}

            {tab.activeSubTab === "indexes" ? (
              <table className="w-full min-w-[700px] border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 bg-raised/95 text-[10px] uppercase tracking-wide text-muted">
                  <tr className="border-b border-line">
                    <th className="px-3 py-2 font-medium">索引名</th>
                    <th className="px-3 py-2 font-medium">列</th>
                    <th className="px-3 py-2 font-medium">唯一 / 主键</th>
                    <th className="px-3 py-2 font-medium">类型</th>
                    <th className="px-3 py-2 font-medium">注释</th>
                    <th className="px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.map((idx) => (
                    <tr key={idx.name} className="border-b border-line/60 hover:bg-raised/30">
                      <td className="px-3 py-2 font-mono text-ink">{idx.name}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-muted">{idx.columns.join(", ")}</td>
                      <td className="px-3 py-2">
                        {idx.primary ? <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[9px] font-semibold text-warning">PRIMARY</span> : idx.unique ? <span className="rounded bg-accent/10 px-1.5 py-0.5 text-[9px] font-semibold text-accent">UNIQUE</span> : <span className="text-muted">—</span>}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-muted">{idx.indexType}</td>
                      <td className="px-3 py-2 text-muted">{idx.comment || "—"}</td>
                      <td className="px-3 py-2 text-right">
                        {!idx.primary ? (
                          <button type="button" aria-label={`删除索引 ${idx.name}`} disabled={readOnly} title={readOnly ? "只读连接不允许修改表结构" : undefined} onClick={() => setPendingOps((ops) => [...ops, { kind: "dropIndex", name: idx.name }])} className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger">
                            <Trash2 size={12} />
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}

            {tab.activeSubTab === "foreignKeys" ? (
              structure.foreignKeys.length === 0 ? (
                <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-muted">
                  <Link2 size={20} className="text-muted/40" />
                  此表没有外键约束
                </div>
              ) : (
                <table className="w-full min-w-[760px] border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-raised/95 text-[10px] uppercase tracking-wide text-muted">
                    <tr className="border-b border-line">
                      <th className="px-3 py-2 font-medium">约束名</th>
                      <th className="px-3 py-2 font-medium">列</th>
                      <th className="px-3 py-2 font-medium">引用表</th>
                      <th className="px-3 py-2 font-medium">引用列</th>
                      <th className="px-3 py-2 font-medium">ON UPDATE</th>
                      <th className="px-3 py-2 font-medium">ON DELETE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {structure.foreignKeys.map((fk) => (
                      <tr key={fk.name} className="border-b border-line/60 hover:bg-raised/30">
                        <td className="px-3 py-2 font-mono text-ink">{fk.name}</td>
                        <td className="px-3 py-2 font-mono text-[11px]">{fk.columns.join(", ")}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-accent">{fk.referencedSchema}.{fk.referencedTable}</td>
                        <td className="px-3 py-2 font-mono text-[11px]">{fk.referencedColumns.join(", ")}</td>
                        <td className="px-3 py-2 font-mono text-[10px] text-muted">{fk.onUpdate}</td>
                        <td className="px-3 py-2 font-mono text-[10px] text-muted">{fk.onDelete}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            ) : null}

            {tab.activeSubTab === "ddl" ? (
              <div className="relative h-full min-h-[280px]">
                <div className="absolute right-3 top-3 z-10">
                  <Button size="xs" variant="subtle" icon={<Copy size={12} />} onClick={copyDdl}>复制 DDL</Button>
                </div>
                <pre data-testid="ddl-content" className="h-full overflow-auto bg-app/50 p-4 pr-28 font-mono text-[12px] leading-6 text-ink">
                  {structure.createStatement ?? `-- ${tab.table} 无 DDL`}
                </pre>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted">无法加载表结构</div>
        )}
      </div>

      <div className="flex h-10 shrink-0 items-center gap-2 border-t border-line bg-raised/30 px-3">
        <label htmlFor="table-comment" className="shrink-0 text-[11px] text-muted">表注释</label>
        <input
          id="table-comment"
          value={commentDraft}
          disabled={readOnly}
          title={readOnly ? "只读连接不允许修改表注释" : undefined}
          onChange={(event) => setCommentDraft(event.target.value)}
          placeholder="为表添加说明…"
          className="h-7 min-w-0 flex-1 rounded border border-line bg-app px-2 text-[11px] text-ink outline-none focus:border-accent"
        />
        <span className="hidden shrink-0 font-mono text-[10px] text-muted sm:inline">
          {structure?.engine ?? "—"} · {structure?.charset ?? "—"} · {structure?.collation ?? "—"}
        </span>
      </div>

      <ColumnEditorModal
        open={columnEditor.open}
        mode={columnEditor.mode}
        initial={columnEditor.initial}
        onClose={() => setColumnEditor({ open: false, mode: "add", initial: null })}
        onSubmit={applyColumn}
      />

      <Modal
        open={indexEditor}
        title="添加索引"
        onClose={() => setIndexEditor(false)}
        widthClass="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setIndexEditor(false)}>取消</Button>
            <Button variant="primary" onClick={addIndex}>添加</Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-[11px] text-muted">索引名称</span>
            <input aria-label="索引名称" value={indexName} onChange={(event) => setIndexName(event.target.value)} className={cellInput} placeholder="idx_table_column" />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-muted">列（用逗号分隔）</span>
            <input aria-label="索引列" value={indexColumns} onChange={(event) => setIndexColumns(event.target.value)} className={cn(cellInput, "font-mono")} placeholder="status, created_at" />
          </label>
          <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={indexUnique} onChange={(event) => setIndexUnique(event.target.checked)} className="accent-accent" />
            唯一索引
          </label>
        </div>
      </Modal>

      <Modal
        open={previewOpen}
        title="预览结构变更"
        onClose={() => setPreviewOpen(false)}
        widthClass="max-w-xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPreviewOpen(false)} disabled={applying}>取消</Button>
            <Button variant="primary" icon={applying ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} onClick={() => void handleApply()} disabled={applying}>
              {applying ? "应用中…" : "确认应用"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-xs leading-5 text-muted">将向 <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-ink">{tab.database}.{tab.table}</code> 提交以下 {pendingOps.length + (hasCommentChange ? 1 : 0)} 项 ALTER TABLE 操作：</p>
          <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-app p-3 font-mono text-[11px] leading-5 text-ink">
            {[
              ...pendingOps.map((op) => JSON.stringify(op)),
              ...(hasCommentChange ? [JSON.stringify({ kind: "setComment", comment: commentDraft })] : []),
            ].join("\n")}
          </pre>
        </div>
      </Modal>
    </div>
  );
}

export default TableStructureView;
