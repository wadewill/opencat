import { Braces } from "lucide-react";
import { memo } from "react";

import { binaryTypeLabel, cellText, cn, parseJsonCell } from "../../lib/utils";
import type { CellValue } from "../../types/ipc";

/**
 * Long values are truncated before being used as a `title`. A multi-megabyte
 * TEXT cell used to put its entire payload into a DOM attribute on every
 * rendered cell, which inflated the DOM and made hover tooltips unusable.
 */
const TITLE_PREVIEW_LIMIT = 512;

function titleFor(value: string): string | undefined {
  if (!value) return undefined;
  return value.length > TITLE_PREVIEW_LIMIT
    ? `${value.slice(0, TITLE_PREVIEW_LIMIT)}…`
    : value;
}

interface CellContentProps {
  value: CellValue;
  compact?: boolean;
  columnType?: string;
  isBinary?: boolean;
}

function CellContentComponent({ value, compact = false, columnType, isBinary }: CellContentProps) {
  switch (value.kind) {
    case "null":
      return (
        <span className="inline-flex items-center rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] font-medium italic tracking-wide text-muted/80">
          NULL
        </span>
      );
    case "text":
      if (value.value === "") {
        return (
          <span className="inline-flex items-center rounded border border-dashed border-line px-1.5 py-0.5 font-mono text-[10px] italic text-muted/60" title="空字符串 (empty string)">
            &quot;&quot;
          </span>
        );
      }
      return (
        <span className="block truncate text-ink" title={compact ? undefined : titleFor(value.value)}>
          {value.value}
        </span>
      );
    case "number":
      return (
        <span className="block w-full truncate text-right font-mono tabular-nums text-ink" title={titleFor(value.value)}>
          {value.value}
        </span>
      );
    case "bool":
      return (
        <span
          className={cn(
            "inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold",
            value.value
              ? "bg-success/15 text-success"
              : "bg-raised text-muted",
          )}
        >
          {value.value ? "TRUE" : "FALSE"}
        </span>
      );
    case "json": {
      const parsed = parseJsonCell(value.value);
      const preview = parsed.compact;
      return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5" title={titleFor(value.value)}>
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-accent/10 px-1 py-0.5 font-mono text-[9px] font-semibold uppercase text-accent">
            <Braces size={9} />
            JSON
          </span>
          <span className="truncate font-mono text-[11px] text-ink/90">{preview}</span>
        </span>
      );
    }
    case "bytes":
      {
        const label = binaryTypeLabel(columnType, isBinary);
        const isFallback = !isBinary && !/blob|binary|bit|geometry/i.test(columnType ?? "");
        return (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5" title={titleFor(value.hex)}>
            <span className="inline-flex shrink-0 items-center rounded bg-warning/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-warning">
              {label} ({value.byteLen} B)
            </span>
            {isFallback ? <span className="shrink-0 rounded bg-danger/10 px-1 text-[9px] text-danger">无效 UTF-8</span> : null}
            <span className="truncate font-mono text-[11px] uppercase text-muted">{value.preview}</span>
          </span>
        );
      }
  }
}

export const CellContent = memo(CellContentComponent);

export function CellTitle({ value }: { value: CellValue }) {
  return cellText(value);
}
