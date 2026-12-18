import { AlertTriangle, CheckCircle2, PanelBottom, Trash2, X } from "lucide-react";

import { formatDateTime, formatDuration } from "../../lib/utils";
import { useAppStore } from "../../stores/useAppStore";

interface ActivityLogDrawerProps {
  height: number;
  onResizeStart: () => void;
}

export function ActivityLogDrawer({ height, onResizeStart }: ActivityLogDrawerProps) {
  const logs = useAppStore((state) => state.activityLogs);
  const clearActivities = useAppStore((state) => state.clearActivities);
  const setLogDrawerOpen = useAppStore((state) => state.setLogDrawerOpen);

  return (
    <>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整活动日志高度"
        onPointerDown={onResizeStart}
        className="group flex h-1.5 shrink-0 cursor-row-resize items-center justify-center border-t border-line bg-raised/40 hover:bg-accent/20"
      >
        <span className="h-0.5 w-8 rounded-full bg-line transition-colors group-hover:bg-accent/60" />
      </div>
      <section
        className="flex shrink-0 flex-col border-t border-line bg-surface"
        style={{ height: `${height}px` }}
        data-testid="activity-log-drawer"
        aria-label="活动日志"
      >
        <header className="flex h-8 shrink-0 items-center justify-between border-b border-line bg-raised/30 px-3">
          <div className="flex items-center gap-2 text-[11px] font-medium text-ink">
            <PanelBottom size={12} className="text-muted" />
            活动日志
            <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[9px] text-muted">{logs.length}</span>
          </div>
          <div className="flex items-center gap-0.5">
            <button type="button" onClick={clearActivities} disabled={logs.length === 0} className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] text-muted hover:bg-raised hover:text-ink disabled:opacity-35">
              <Trash2 size={11} /> 清空
            </button>
            <button type="button" aria-label="收起日志" onClick={() => setLogDrawerOpen(false)} className="rounded p-1 text-muted hover:bg-raised hover:text-ink">
              <X size={12} />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-auto">
          {logs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[11px] text-muted/70">
              查询、写入与连接事件将记录在这里
            </div>
          ) : (
            <div className="divide-y divide-line/50">
              {logs.map((log) => (
                <div key={log.id} className="flex items-start gap-2 px-3 py-1.5 text-[11px] hover:bg-raised/30" data-testid="activity-log-item">
                  {log.success ? (
                    <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-success" />
                  ) : (
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-danger" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink">{log.title}</span>
                      {log.durationMs !== undefined ? <span className="font-mono text-[10px] text-muted">{formatDuration(log.durationMs)}</span> : null}
                      {log.affectedRows !== undefined ? <span className="rounded bg-raised px-1 text-[9px] text-muted">{log.affectedRows} rows</span> : null}
                      {!log.success && log.errorCode ? <span className="rounded bg-danger/15 px-1 font-mono text-[9px] text-danger">{log.errorCode}</span> : null}
                      {!log.success && log.mysqlErrno !== undefined ? <span className="rounded bg-danger/15 px-1 font-mono text-[9px] text-danger">errno {log.mysqlErrno}</span> : null}
                      {!log.success && log.sqlState ? <span className="rounded bg-danger/15 px-1 font-mono text-[9px] text-danger">SQLSTATE {log.sqlState}</span> : null}
                      <span className="ml-auto shrink-0 font-mono text-[9px] text-muted/70">{formatDateTime(log.timestamp)}</span>
                    </div>
                    {!log.success && log.errorMessage ? <p className="mt-0.5 break-words text-[10px] text-danger">{log.errorMessage}</p> : null}
                    {log.sql ? <pre className="mt-0.5 max-h-16 overflow-hidden whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-muted">{log.sql}</pre> : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

export default ActivityLogDrawer;
