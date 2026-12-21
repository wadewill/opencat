import { CheckCircle2, Download, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { ipc } from "../api/client";
import type { ExportFormat, ExportResponse, ExportSource, QueryResultSet } from "../types/ipc";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { reportIpcError } from "../stores/useAppStore";

interface ExportModalProps {
  open: boolean;
  connectionId: string;
  schema?: string | null;
  table?: string | null;
  sql?: string | null;
  resultSet?: QueryResultSet | null;
  defaultFilename?: string;
  onClose: () => void;
}

/**
 * Upper bound on rows sent through IPC for a "result set" export. Larger
 * exports should re-run the statement (the SQL source path streams on the
 * backend) instead of pushing every cell through the WebView bridge.
 */
const RESULT_SET_EXPORT_LIMIT = 5_000;

const formats: Array<{ value: ExportFormat; label: string; ext: string; detail: string }> = [
  { value: "csv", label: "CSV (UTF-8 BOM)", ext: "csv", detail: "Excel 兼容，包含 UTF-8 BOM 与公式注入防护" },
  { value: "json", label: "JSON", ext: "json", detail: "结构化数组，完整保留类型与重复列名" },
  { value: "sqlInsert", label: "SQL INSERT", ext: "sql", detail: "可执行的 INSERT 语句" },
];

export function ExportModal({
  open,
  connectionId,
  schema,
  table,
  sql,
  resultSet,
  defaultFilename = "opencat-export",
  onClose,
}: ExportModalProps) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [includeHeaders, setIncludeHeaders] = useState(true);
  const [insertTableName, setInsertTableName] = useState(table ?? "");
  const [destinationPath, setDestinationPath] = useState("");
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<ExportResponse | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setConfirmOverwrite(false);
      setValidationError(null);
      return;
    }
    setResult(null);
    setConfirmOverwrite(false);
    setValidationError(null);
    setInsertTableName(table ?? "");
    const selected = formats.find((item) => item.value === format) ?? formats[0];
    setDestinationPath(`~/Downloads/${defaultFilename}.${selected?.ext ?? "csv"}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultFilename, open, table]);

  useEffect(() => {
    if (!open || !result) return;
    if (result.destinationPath && result.destinationPath !== destinationPath) setConfirmOverwrite(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destinationPath, open]);

  const handleFormatChange = (next: ExportFormat): void => {
    setFormat(next);
    setConfirmOverwrite(false);
    const selected = formats.find((item) => item.value === next);
    setDestinationPath((previous) => {
      const base = previous.replace(/\.(csv|json|sql)$/i, "");
      return base ? `${base}.${selected?.ext ?? "csv"}` : `~/Downloads/${defaultFilename}.${selected?.ext ?? "csv"}`;
    });
  };

  const buildSource = (): { sql?: string | null; source?: ExportSource | null } => {
    if (resultSet) {
      // Only the rows on screen are shipped over IPC. Sending the whole result
      // set (up to a million rows) serialized every cell through the bridge and
      // made the backend clone it again.
      const visibleRows = resultSet.rows.slice(0, RESULT_SET_EXPORT_LIMIT);
      return {
        source: {
          kind: "resultSet",
          columns: resultSet.columns.map((column) => column.name),
          rows: visibleRows,
          truncated: resultSet.truncated || visibleRows.length < resultSet.rows.length,
          statement: resultSet.statement ?? sql ?? null,
        },
      };
    }
    return { sql: sql ?? null };
  };

  const handleExport = async (overwrite = false): Promise<void> => {
    setValidationError(null);
    const destination = destinationPath.trim();
    if (!destination) {
      setValidationError("请输入输出文件路径");
      return;
    }
    if (format === "sqlInsert" && !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(insertTableName.trim())) {
      setValidationError("SQL INSERT 表名只能包含字母、数字、下划线和 $，且不能以数字开头");
      return;
    }
    const hasSource = resultSet || (sql && sql.trim());
    if (!hasSource) {
      setValidationError("当前没有可导出的结果");
      return;
    }
    setExporting(true);
    try {
      const sourceData = buildSource();
      const response = await ipc.exportQueryResult({
        connectionId,
        schema: schema ?? null,
        sql: sourceData.sql ?? null,
        source: sourceData.source ?? null,
        format,
        tableName: format === "sqlInsert" ? insertTableName.trim() : null,
        destinationPath: destination,
        overwrite,
        includeHeaders,
        nullAs: "NULL",
        maxRows: null,
      });
      setResult(response);
      setConfirmOverwrite(false);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "";
      if (!overwrite && /exist|覆盖|overwrite/i.test(message)) {
        setConfirmOverwrite(true);
      } else {
        reportIpcError(error, "导出失败");
      }
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="导出查询结果"
      subtitle={table ? `来源表：${table}` : resultSet ? `当前显示结果 · ${resultSet.rowCount} 行` : "选择导出格式与目标路径"}
      onClose={onClose}
      widthClass="max-w-lg"
      testId="export-modal"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
          {confirmOverwrite ? (
            <>
              <Button variant="ghost" onClick={() => setConfirmOverwrite(false)} disabled={exporting}>
                取消覆盖
              </Button>
              <Button variant="danger" icon={exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} onClick={() => void handleExport(true)} disabled={exporting}>
                {exporting ? "导出中…" : "确认覆盖并导出"}
              </Button>
            </>
          ) : (
            <Button variant="primary" icon={exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} onClick={() => void handleExport(false)} disabled={exporting}>
              {exporting ? "导出中…" : "开始导出"}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <span className="text-[11px] font-medium text-muted">导出格式</span>
          <div className="grid gap-2">
            {formats.map((item) => (
              <label
                key={item.value}
                className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 transition-colors ${
                  format === item.value ? "border-accent bg-accent/5" : "border-line hover:bg-raised/60"
                }`}
              >
                <input type="radio" name="export-format" value={item.value} checked={format === item.value} onChange={() => handleFormatChange(item.value)} className="accent-accent" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-ink">{item.label}</div>
                  <div className="text-[11px] text-muted">{item.detail}</div>
                </div>
              </label>
            ))}
          </div>
        </div>

        <label className="block space-y-1.5">
          <span className="text-[11px] font-medium text-muted">输出文件路径</span>
          <input
            aria-label="输出文件路径"
            value={destinationPath}
            onChange={(event) => {
              setDestinationPath(event.target.value);
              setConfirmOverwrite(false);
            }}
            className="h-9 w-full rounded-md border border-line bg-app px-3 font-mono text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
        </label>

        {format === "csv" ? (
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={includeHeaders} onChange={(event) => setIncludeHeaders(event.target.checked)} className="accent-accent" />
            包含列标题行
          </label>
        ) : null}

        {format === "sqlInsert" ? (
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium text-muted">SQL INSERT 表名</span>
            <input
              aria-label="SQL INSERT 表名"
              value={insertTableName}
              onChange={(event) => setInsertTableName(event.target.value)}
              placeholder="table_name"
              className="h-9 w-full rounded-md border border-line bg-app px-3 font-mono text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
          </label>
        ) : null}

        {validationError ? (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger/10 p-3 text-xs text-danger">
            {validationError}
          </div>
        ) : null}

        {confirmOverwrite ? (
          <div role="alertdialog" aria-label="确认覆盖文件" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
            <p className="font-medium">目标文件已存在</p>
            <p className="mt-1 leading-5">继续导出将覆盖现有文件。请确认路径无误后点击“确认覆盖并导出”。</p>
          </div>
        ) : null}

        {result ? (
          <div role="status" className="flex items-start gap-2.5 rounded-lg border border-success/30 bg-success/10 p-3 text-xs text-success">
            <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-medium">{result.message}</p>
              <p className="mt-1 font-mono text-[11px] opacity-85">
                {result.rowCount} 行 · {result.bytesWritten} bytes · {result.destinationPath}
                {result.truncated ? " · 已截断" : ""}
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

export default ExportModal;
