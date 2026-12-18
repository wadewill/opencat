import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";

import { useAppStore, type ToastItem } from "../../stores/useAppStore";

const styles: Record<ToastItem["kind"], string> = {
  success: "border-success/30 bg-surface",
  error: "border-danger/40 bg-surface",
  info: "border-line bg-surface",
  warning: "border-warning/40 bg-surface",
};

const iconStyles: Record<ToastItem["kind"], string> = {
  success: "text-success",
  error: "text-danger",
  info: "text-accent",
  warning: "text-warning",
};

export function Toasts() {
  const toasts = useAppStore((state) => state.toasts);
  const dismissToast = useAppStore((state) => state.dismissToast);

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[200] flex w-[min(420px,calc(100vw-2rem))] flex-col gap-2">
      {toasts.map((toast) => {
        const Icon = toast.kind === "success" ? CheckCircle2 : toast.kind === "error" ? AlertTriangle : Info;
        return (
          <div
            key={toast.id}
            role={toast.kind === "error" ? "alert" : "status"}
            className={`pointer-events-auto flex items-start gap-3 rounded-lg border p-3 shadow-xl ${styles[toast.kind]}`}
          >
            <Icon size={17} className={`mt-0.5 shrink-0 ${iconStyles[toast.kind]}`} />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-ink">{toast.title}</p>
              {toast.message ? <p className="mt-0.5 break-words text-xs leading-5 text-muted">{toast.message}</p> : null}
              {toast.code ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[10px] text-muted">
                  <span className="rounded bg-raised px-1.5 py-0.5">{toast.code}</span>
                  {toast.mysqlErrno !== undefined ? (
                    <span className="rounded bg-raised px-1.5 py-0.5">errno {toast.mysqlErrno}</span>
                  ) : null}
                  {toast.sqlState ? (
                    <span className="rounded bg-raised px-1.5 py-0.5">SQLSTATE {toast.sqlState}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => dismissToast(toast.id)}
              className="shrink-0 rounded p-1 text-muted hover:bg-raised hover:text-ink"
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
