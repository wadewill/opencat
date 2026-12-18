import { CheckCircle2, Download, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { ipc } from "../api/client";
import type { ExportFormat, ExportResponse } from "../types/ipc";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { reportIpcError } from "../stores/useAppStore";

interface ExportModalProps {
  open: boolean;
  connectionId: string;
  schema?: string | null;
  table?: string | null;
  sql: string;
  defaultFilename?: string;
  onClose: () => void;
}

const formats: Array<{ value: ExportFormat; label: string; ext: string; detail: string }> = [
  { value: "csv", label: "CSV (UTF-8 BOM)", ext: "csv", detail: "Excel 兼容，包含 UTF-8 BOM" },
  { value: "json", label: "JSON", ext: "json", detail: "结构化数组，完整保留类型" },
  { value: "sqlInsert", label: "SQL INSERT", ext: "sql", detail: "可执行的 INSERT 语句" },
];

export function ExportModal({
  open,
  connectionId,
  schema,
  table,
  sql,
  defaultFilename = "opencat-export",
  onClose,
}: ExportModalProps) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [includeHeaders, setIncludeHeaders] = useState(true);
  const [insertTableName, setInsertTableName] = useState(table ?? "");
  const [destinationPath, setDestinationPath] = useState("");
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<ExportResponse | null>(null);

  useEffect(() => {
    if (!open) return;
    setResult(null);
    setInsertTableName(table ?? "");
    const selected = formats.find((item) => item.value === format) ?? formats[0];
    setDestinationPath(`~/Downloads/${defaultFilename}.${selected?.ext ?? "csv"}`);
  }, [defaultFilename, format, open, table]);

  const handleFormatChange = (next: ExportFormat): void => {
    setFormat(next);
    const selected = formats.find((item) => item.value === next);
    setDestinationPath((previous) => {
      const base = previous.replace(/\.(csv|json|sql)$/i, "");
      return base ? `${base}.${selected?.ext ?? "csv"}` : `~/Downloads/${defaultFilename}.${selected?.ext ?? "csv"}`;
    });
  };

  const handleExport = async (): Promise<void> => {
    setExporting(true);
    try {
      const exportSql =
        format === "sqlInsert" && insertTableName.trim()
          ? `-- opencat insert table: ${insertTableName.trim()}\n${sql}`
          : sql;
      const response = await ipc.exportQueryResult({
        connectionId,
        schema: schema ?? null,
        sql: exportSql,
        format,
        destinationPath: destinationPath.trim() || null,
        includeHeaders,
        nullAs: "NULL",
        maxRows: null,
      });
      setResult(response);
    } catch (error: unknown) {
      reportIpcError(error, "导出失败");
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="导出查询结果"
      subtitle={table ? `来源表：${table}` : "选择导出格式与目标路径"}
      onClose={onClose}
      widthClass="max-w-lg"
      testId="export-modal"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
          <Button variant="primary" icon={exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} onClick={() => void handleExport()} disabled={exporting}>
            {exporting ? "导出中…" : "开始导出"}
          </Button>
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
            onChange={(event) => setDestinationPath(event.target.value)}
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

        {result ? (
          <div role="status" className="flex items-start gap-2.5 rounded-lg border border-success/30 bg-success/10 p-3 text-xs text-success">
            <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-medium">{result.message}</p>
              <p className="mt-1 font-mono text-[11px] opacity-85">
                {result.rowCount} 行 · {result.bytesWritten} bytes · {result.destinationPath}
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

export default ExportModal;
