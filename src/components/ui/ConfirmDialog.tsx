import { AlertTriangle } from "lucide-react";

import { Button } from "./Button";
import { Modal } from "./Modal";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  requireText?: string;
  inputValue?: string;
  onInputChange?: (value: string) => void;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "确认",
  requireText,
  inputValue = "",
  onInputChange,
  danger = true,
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const canConfirm = !requireText || inputValue.trim() === requireText;

  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      widthClass="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={!canConfirm || busy}
          >
            {busy ? "处理中…" : confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        {danger ? (
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
            <AlertTriangle size={17} />
          </span>
        ) : null}
        <div className="min-w-0 flex-1 space-y-3">
          <p className="text-sm leading-6 text-muted">{message}</p>
          {requireText ? (
            <label className="block space-y-1.5">
              <span className="text-xs text-muted">
                请输入 <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-ink">{requireText}</code> 以确认
              </span>
              <input
                autoFocus
                aria-label="确认对象名称"
                value={inputValue}
                onChange={(event) => onInputChange?.(event.target.value)}
                className="h-9 w-full rounded-md border border-line bg-app px-3 font-mono text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
              />
            </label>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
