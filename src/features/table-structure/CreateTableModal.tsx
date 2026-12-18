import { Check, Loader2, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { ipc } from "../../api/client";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { reportIpcError, useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore } from "../../stores/useTabStore";
import type { ColumnDefinition, CreateTableRequest, IndexSchema } from "../../types/ipc";
import { CHARSET_COLLATIONS, cn, defaultCollationForCharset, validateMysqlColumnType } from "../../lib/utils";

interface CreateTableModalProps {
  open: boolean;
  connectionId: string;
  database: string;
  onClose: () => void;
  onCreated?: (table: string) => void;
}

interface ColumnDraft extends ColumnDefinition {
  key: string;
}

function emptyColumn(index: number): ColumnDraft {
  return {
    key: `col-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 5)}`,
    name: "",
    columnType: "varchar(255)",
    nullable: true,
    defaultValue: null,
    autoIncrement: false,
    primaryKey: false,
    unique: false,
    comment: null,
  };
}

const inputClass = "h-8 w-full rounded-md border border-line bg-app px-2 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/15";

export function CreateTableModal({ open, connectionId, database, onClose, onCreated }: CreateTableModalProps) {
  const readOnly = useConnectionStore((state) => (state.connections.find((item) => item.id === connectionId)?.readOnly ?? false));
  const [tableName, setTableName] = useState("");
  const [engine, setEngine] = useState("InnoDB");
  const [charset, setCharset] = useState("utf8mb4");
  const [collation, setCollation] = useState("utf8mb4_0900_ai_ci");
  const [comment, setComment] = useState("");
  const [columns, setColumns] = useState<ColumnDraft[]>([{ ...emptyColumn(0), name: "id", columnType: "bigint unsigned", nullable: false, autoIncrement: true, primaryKey: true }]);
  const [defaultValueDrafts, setDefaultValueDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setTableName("");
    setEngine("InnoDB");
    setCharset("utf8mb4");
    setCollation("utf8mb4_0900_ai_ci");
    setComment("");
    setDefaultValueDrafts({});
    setError("");
    setColumns([{ ...emptyColumn(0), name: "id", columnType: "bigint unsigned", nullable: false, autoIncrement: true, primaryKey: true }]);
  }, [open]);

  const updateColumn = <K extends keyof ColumnDraft>(key: string, field: K, value: ColumnDraft[K]): void => {
    setColumns((items) => items.map((item) => (item.key === key ? { ...item, [field]: value } : item)));
  };

  const addColumn = (): void => {
    setColumns((items) => [...items, emptyColumn(items.length)]);
  };

  const removeColumn = (key: string): void => {
    setColumns((items) => items.filter((item) => item.key !== key));
  };

  const handleCreate = async (): Promise<void> => {
    if (readOnly) {
      setError("只读连接不允许创建表");
      return;
    }
    if (!tableName.trim()) {
      setError("请输入表名");
      return;
    }
    const cleaned = columns
      .filter((item) => item.name.trim())
      .map((item) => ({
        ...item,
        name: item.name.trim(),
        columnType: item.columnType.trim() || "varchar(255)",
        defaultValue: defaultValueDrafts[item.key]?.trim() ? defaultValueDrafts[item.key]!.trim() : null,
      }));
    if (cleaned.length === 0) {
      setError("至少需要定义一个字段");
      return;
    }
    const duplicate = new Set<string>();
    for (const column of cleaned) {
      if (duplicate.has(column.name)) {
        setError(`字段名重复：${column.name}`);
        return;
      }
      duplicate.add(column.name);
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(column.name)) {
        setError(`字段名包含非法字符：${column.name}`);
        return;
      }
      const typeCheck = validateMysqlColumnType(column.columnType);
      if (!typeCheck.valid) {
        setError(`字段类型无效：${column.columnType}（${typeCheck.message ?? "不支持的语法"}）`);
        return;
      }
      if (column.autoIncrement && !/^(?:tinyint|smallint|mediumint|int|integer|bigint)\b/i.test(column.columnType)) {
        setError(`自动递增仅支持整数类型：${column.name}`);
        return;
      }
      if (column.autoIncrement && !column.primaryKey && !column.unique) {
        setError(`自增字段必须为主键或唯一索引：${column.name}`);
        return;
      }
      if (column.primaryKey && column.nullable) {
        setError(`主键字段不能为 NULL：${column.name}`);
        return;
      }
      if (column.primaryKey) {
        const type = column.columnType.toLowerCase();
        if (/(?:text|blob|json|geometry)/.test(type)) {
          setError(`该类型不能作为主键：${column.name}`);
          return;
        }
      }
    }
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(tableName.trim())) {
      setError("表名只能包含字母、数字、下划线和 $，且不能以数字开头");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const indexes: IndexSchema[] = [];
      const pk = cleaned.filter((item) => item.primaryKey).map((item) => item.name);
      if (pk.length > 0) {
        indexes.push({ name: "PRIMARY", columns: pk, unique: true, primary: true, indexType: "BTREE", comment: null });
      }
      for (const item of cleaned.filter((column) => column.unique)) {
        indexes.push({ name: `uniq_${tableName.trim()}_${item.name}`, columns: [item.name], unique: true, primary: false, indexType: "BTREE", comment: null });
      }
      const request: CreateTableRequest = {
        connectionId,
        schema: database,
        table: tableName.trim(),
        columns: cleaned.map(({ key: _key, ...definition }) => definition),
        indexes,
        foreignKeys: [],
        engine,
        charset,
        collation,
        comment: comment.trim() || null,
      };
      await ipc.createTable(request);
      await useConnectionStore.getState().invalidateSchema(connectionId, database);
      const tables = await ipc.listTables({ connectionId, schema: database });
      useConnectionStore.getState().setTables(connectionId, database, tables);
      useAppStore.getState().pushToast({ kind: "success", title: "表已创建", message: `${database}.${tableName.trim()}` });
      useAppStore.getState().addActivity({ kind: "mutation", title: `新建表 ${tableName.trim()}`, success: true });
      useTabStore.getState().openTableData({ connectionId, database, table: tableName.trim() });
      onCreated?.(tableName.trim());
      onClose();
    } catch (err: unknown) {
      reportIpcError(err, "创建表失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="新建表"
      subtitle={`${database || "未选择数据库"} · 可视化设计字段`}
      onClose={onClose}
      widthClass="max-w-4xl"
      testId="create-table-modal"
      footer={
        <>
          {error ? <span className="mr-auto text-xs text-danger">{error}</span> : null}
          <Button variant="ghost" onClick={onClose} disabled={saving}>取消</Button>
          <Button variant="primary" icon={saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} onClick={() => void handleCreate()} disabled={saving || readOnly} title={readOnly ? "只读连接不允许创建表" : undefined}>
            {saving ? "创建中…" : "创建表"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {readOnly ? (
          <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">只读连接不允许创建表，请切换到可写连接后重试。</div>
        ) : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1">
            <span className="text-[11px] text-muted">表名</span>
            <input aria-label="表名" autoFocus value={tableName} onChange={(event) => setTableName(event.target.value)} className={cn(inputClass, "font-mono")} placeholder="new_table" />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-muted">引擎</span>
            <select aria-label="存储引擎" value={engine} onChange={(event) => setEngine(event.target.value)} className={inputClass}>
              <option value="InnoDB">InnoDB</option>
              <option value="MyISAM">MyISAM</option>
              <option value="MEMORY">MEMORY</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-muted">字符集</span>
            <select
              aria-label="表字符集"
              value={charset}
              onChange={(event) => {
                const next = event.target.value;
                setCharset(next);
                setCollation(defaultCollationForCharset(next));
              }}
              className={inputClass}
            >
              {Object.keys(CHARSET_COLLATIONS).map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-muted">排序规则</span>
            <select aria-label="表排序规则" value={collation} onChange={(event) => setCollation(event.target.value)} className={inputClass}>
              {(CHARSET_COLLATIONS[charset] ?? []).map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-muted">注释</span>
            <input aria-label="表注释" value={comment} onChange={(event) => setComment(event.target.value)} className={inputClass} placeholder="可选" />
          </label>
        </div>

        <div className="overflow-hidden rounded-lg border border-line">
          <div className="flex items-center justify-between border-b border-line bg-raised/60 px-3 py-2">
            <span className="text-xs font-semibold">字段定义</span>
            <Button size="xs" variant="subtle" icon={<Plus size={12} />} onClick={addColumn}>添加字段</Button>
          </div>
          <div className="max-h-[42vh] overflow-auto">
            <table className="w-full min-w-[760px] border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 bg-raised text-[10px] uppercase tracking-wide text-muted">
                <tr className="border-b border-line">
                  <th className="px-2 py-2 font-medium">字段名</th>
                  <th className="px-2 py-2 font-medium">类型</th>
                  <th className="w-[150px] px-2 py-2 font-medium">默认值</th>
                  <th className="px-2 py-2 text-center font-medium">可空</th>
                  <th className="px-2 py-2 text-center font-medium">主键</th>
                  <th className="px-2 py-2 text-center font-medium">自增</th>
                  <th className="px-2 py-2 font-medium">注释</th>
                  <th className="w-9 px-2 py-2" />
                </tr>
              </thead>
              <tbody>
                {columns.map((column) => (
                  <tr key={column.key} className="border-b border-line/60">
                    <td className="p-1.5">
                      <input aria-label="字段名" value={column.name} onChange={(event) => updateColumn(column.key, "name", event.target.value)} className={cn(inputClass, "font-mono")} placeholder="id" />
                    </td>
                    <td className="p-1.5">
                      <input aria-label="字段类型" value={column.columnType} onChange={(event) => updateColumn(column.key, "columnType", event.target.value)} className={cn(inputClass, "font-mono")} placeholder="varchar(255)" />
                    </td>
                    <td className="p-1.5">
                      <input
                        aria-label="默认值"
                        value={defaultValueDrafts[column.key] ?? ""}
                        onChange={(event) => setDefaultValueDrafts((previous) => ({ ...previous, [column.key]: event.target.value }))}
                        className={cn(inputClass, "font-mono")}
                        placeholder="NULL"
                      />
                    </td>
                    <td className="p-1.5 text-center">
                      <input type="checkbox" aria-label="允许为空" checked={column.nullable} disabled={column.primaryKey} onChange={(event) => updateColumn(column.key, "nullable", event.target.checked)} className="accent-accent" />
                    </td>
                    <td className="p-1.5 text-center">
                      <input type="checkbox" aria-label="主键" checked={column.primaryKey} onChange={(event) => updateColumn(column.key, "primaryKey", event.target.checked)} className="accent-accent" />
                    </td>
                    <td className="p-1.5 text-center">
                      <input type="checkbox" aria-label="自动递增" checked={column.autoIncrement} onChange={(event) => updateColumn(column.key, "autoIncrement", event.target.checked)} className="accent-accent" />
                    </td>
                    <td className="p-1.5">
                      <input aria-label="字段注释" value={column.comment ?? ""} onChange={(event) => updateColumn(column.key, "comment", event.target.value || null)} className={inputClass} placeholder="注释" />
                    </td>
                    <td className="p-1.5 text-center">
                      <button type="button" aria-label="删除字段" disabled={columns.length <= 1} onClick={() => removeColumn(column.key)} className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-30">
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </Modal>
  );
}

export default CreateTableModal;
