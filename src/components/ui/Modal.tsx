import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";

interface ModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  widthClass?: string;
  testId?: string;
}

interface ModalStackEntry {
  id: string;
  order: number;
}

const modalStack: ModalStackEntry[] = [];
let modalOrderCounter = 0;
let previousBodyOverflow = "";

function nextModalOrder(): number {
  modalOrderCounter += 1;
  return modalOrderCounter;
}

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden) return false;
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
    return false;
  }
  return element.closest("[hidden]") === null;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => isElementVisible(element) || element === document.activeElement);
}

export function Modal({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  widthClass = "max-w-2xl",
  testId,
}: ModalProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const modalId = useRef({
    id: `modal-${Math.random().toString(36).slice(2)}`,
    order: nextModalOrder(),
  });
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const restoreTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
    const id = modalId.current.id;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restoreFocusRef.current = previouslyFocused;
    modalStack.push({ id, order: modalId.current.order });
    modalStack.sort((left, right) => left.order - right.order);
    if (modalStack.length === 1) {
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    const focusTimer = window.setTimeout(() => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = focusableElements(dialog);
      const target = focusable.find((element) => element.hasAttribute("autofocus")) ?? focusable[0] ?? dialog;
      target.focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (modalStack[modalStack.length - 1]?.id !== id) return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    const restoreTarget = restoreFocusRef.current;
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown, true);
      const index = modalStack.findIndex((entry) => entry.id === id);
      if (index >= 0) modalStack.splice(index, 1);
      if (modalStack.length === 0) document.body.style.overflow = previousBodyOverflow;
      if (restoreTimerRef.current !== null) {
        window.clearTimeout(restoreTimerRef.current);
        restoreTimerRef.current = null;
      }
      const restore = restoreTarget;
      if (restore && restore.isConnected) {
        restoreTimerRef.current = window.setTimeout(() => {
          restoreTimerRef.current = null;
          if (!restore.isConnected) return;
          if (document.activeElement === document.body || document.activeElement === null) {
            restore.focus();
          }
        }, 0);
      }
    };
  }, [open]);

  useEffect(() => () => {
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
  }, []);

  if (!open) return null;

  const isTopmost = () => modalStack[modalStack.length - 1]?.id === modalId.current.id;

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && isTopmost()) onClose();
      }}
      role="presentation"
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        className={cn(
          "flex max-h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-line bg-surface text-ink shadow-2xl outline-none",
          widthClass,
        )}
      >
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-sm font-semibold tracking-tight">{title}</h2>
            {subtitle ? <p className="mt-0.5 truncate text-xs text-muted">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-5">{children}</div>
        {footer ? (
          <footer className="flex items-center justify-end gap-2 border-t border-line bg-raised/40 px-5 py-3">
            {footer}
          </footer>
        ) : null}
      </section>
    </div>,
    document.body,
  );
}
