import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { MySQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";

import {
  AUTOCOMPLETE_CONCURRENCY,
  AUTOCOMPLETE_PREWARM_LIMIT,
  getCachedTableColumns,
  loadTableColumns,
} from "../../lib/autocompleteCache";
import { isReadOnlySql } from "../../lib/sql";
import { cn } from "../../lib/utils";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";

export interface SqlEditorHandle {
  getSelection: () => string | null;
  getValue: () => string;
}

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  onRunSelection: (selection: string | null) => void;
  onRunAll: () => void;
  onFormat?: () => void;
  connectionId: string;
  database: string | null;
  readOnly?: boolean;
  active?: boolean;
}

const MENU_WIDTH = 236;
const MENU_HEIGHT_ESTIMATE = 350;

interface ContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  dividerBefore?: boolean;
  action: () => void;
}

interface EditorContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

const lightTheme = EditorView.theme(
  {
    "&": {
      color: "rgb(var(--color-text))",
      backgroundColor: "rgb(var(--color-surface))",
      fontSize: "13px",
    },
    ".cm-content": {
      caretColor: "rgb(var(--color-accent))",
      fontFamily: '"JetBrains Mono", "SF Mono", "PingFang SC", monospace',
      padding: "10px 0",
    },
    ".cm-gutters": {
      backgroundColor: "rgb(var(--color-surface))",
      color: "rgb(var(--color-text-muted))",
      borderRight: "1px solid rgb(var(--color-border))",
      fontFamily: '"SF Mono", Menlo, monospace',
    },
    ".cm-activeLineGutter": { backgroundColor: "rgb(var(--color-surface-raised))" },
    ".cm-activeLine": { backgroundColor: "rgb(var(--color-surface-raised) / 0.45)" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
      backgroundColor: "rgb(var(--color-selection) / 0.55)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-cursor": { borderLeftColor: "rgb(var(--color-accent))" },
    ".cm-tooltip": {
      backgroundColor: "rgb(var(--color-surface))",
      border: "1px solid rgb(var(--color-border))",
      borderRadius: "8px",
      boxShadow: "0 12px 32px rgb(15 23 42 / 0.14)",
      overflow: "hidden",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "rgb(var(--color-accent))",
      color: "rgb(var(--color-accent-fg))",
    },
  },
  { dark: false },
);

export const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
  { value, onChange, onRunSelection, onRunAll, onFormat, connectionId, database, readOnly = false, active = true },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncingRef = useRef(false);
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const callbacksRef = useRef({ onChange, onRunSelection, onRunAll, onFormat });
  callbacksRef.current = { onChange, onRunSelection, onRunAll, onFormat };
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const theme = useAppStore((state) => state.theme);
  // Subscribe to this connection's cache only: selecting the whole `caches` map
  // re-rendered every open editor whenever any schema list changed.
  const cache = useConnectionStore((state) => state.caches[connectionId]);
  const [columnsByTable, setColumnsByTable] = useState<Record<string, string[]>>({});
  const [contextMenu, setContextMenu] = useState<EditorContextMenuState | null>(null);
  /** Tables whose columns were already requested in this editor instance. */
  const requestedColumnsRef = useRef<Set<string>>(new Set());
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!contextMenu) return;
    setContextMenu((current) => (current ? null : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, value]);

  useEffect(() => {
    requestedColumnsRef.current.clear();
    setColumnsByTable({});
  }, [connectionId, database]);

  const focusEditor = useCallback((): void => {
    viewRef.current?.focus();
  }, []);

  const reportClipboardIssue = useCallback((action: string): void => {
    useAppStore.getState().pushToast({
      kind: "warning",
      title: `无法${action}`,
      message: "当前环境不支持剪贴板访问或未授予权限。",
    });
  }, []);

  const cutSelection = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    const text = view.state.sliceDoc(from, to);
    if (!navigator.clipboard?.writeText) {
      reportClipboardIssue("剪切");
      return;
    }
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(() => {
        const current = viewRef.current;
        if (!current) return;
        if (to > current.state.doc.length || current.state.sliceDoc(from, to) !== text) return;
        current.dispatch({
          changes: { from, to, insert: "" },
          selection: EditorSelection.cursor(from),
        });
        current.focus();
      })
      .catch(() => reportClipboardIssue("剪切"));
  }, [reportClipboardIssue]);

  const copySelection = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    if (!navigator.clipboard?.writeText) {
      reportClipboardIssue("复制");
      return;
    }
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(view.state.sliceDoc(from, to)))
      .then(() => viewRef.current?.focus())
      .catch(() => reportClipboardIssue("复制"));
  }, [reportClipboardIssue]);

  const pasteAtSelection = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    if (!navigator.clipboard?.readText) {
      reportClipboardIssue("粘贴");
      return;
    }
    void Promise.resolve()
      .then(() => navigator.clipboard.readText())
      .then((text) => {
        const current = viewRef.current;
        if (!current) return;
        const { from, to } = current.state.selection.main;
        current.dispatch({
          changes: { from, to, insert: text },
          selection: EditorSelection.cursor(from + text.length),
        });
        current.focus();
      })
      .catch(() => reportClipboardIssue("粘贴"));
  }, [reportClipboardIssue]);

  const selectAll = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      selection: EditorSelection.single(0, view.state.doc.length),
    });
    view.focus();
  }, []);

  const undoEdit = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    undo(view);
    view.focus();
  }, []);

  const redoEdit = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    redo(view);
    view.focus();
  }, []);

  const clearDocument = useCallback((): void => {
    const view = viewRef.current;
    if (!view || view.state.doc.length === 0) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "" },
      selection: EditorSelection.cursor(0),
    });
    view.focus();
  }, []);

  const runSelectionFromMenu = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const selected = from === to ? null : view.state.sliceDoc(from, to);
    const statement = selected ?? view.state.doc.toString();
    if (readOnlyRef.current && !isReadOnlySql(statement)) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许执行写操作，但仍可浏览查询结果。" });
      view.focus();
      return;
    }
    callbacksRef.current.onRunSelection(selected);
    view.focus();
  }, []);

  const runAllFromMenu = useCallback((): void => {
    const view = viewRef.current;
    if (!view) return;
    if (readOnlyRef.current && !isReadOnlySql(view.state.doc.toString())) {
      useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许执行写操作，但仍可浏览查询结果。" });
      view.focus();
      return;
    }
    callbacksRef.current.onRunAll();
    view.focus();
  }, []);

  const openContextMenu = useCallback(
    (event: React.MouseEvent | MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const view = viewRef.current;
      if (!view) return;
      const hasText = view.state.doc.length > 0;
      const hasNonWhitespace = view.state.doc.toString().trim().length > 0;
      const hasSelection = !view.state.selection.main.empty;
      const items: ContextMenuItem[] = [
        {
          id: "run-selection",
          label: "运行选中 (Run Selection)",
          shortcut: "⌘/Ctrl+Enter",
          disabled: !hasSelection,
          action: runSelectionFromMenu,
        },
        {
          id: "run-all",
          label: "运行全部 (Run All)",
          shortcut: "⌘/Ctrl+Shift+Enter",
          disabled: !hasNonWhitespace,
          action: runAllFromMenu,
        },
        {
          id: "format",
          label: "格式化 SQL (Format SQL)",
          disabled: !hasNonWhitespace || !callbacksRef.current.onFormat,
          action: () => {
            callbacksRef.current.onFormat?.();
            viewRef.current?.focus();
          },
        },
        {
          id: "cut",
          label: "剪切 (Cut)",
          shortcut: "⌘/Ctrl+X",
          disabled: !hasSelection,
          dividerBefore: true,
          action: cutSelection,
        },
        {
          id: "copy",
          label: "复制 (Copy)",
          shortcut: "⌘/Ctrl+C",
          disabled: !hasSelection,
          action: copySelection,
        },
        { id: "paste", label: "粘贴 (Paste)", shortcut: "⌘/Ctrl+V", action: pasteAtSelection },
        { id: "select-all", label: "全选 (Select All)", shortcut: "⌘/Ctrl+A", disabled: !hasText, action: selectAll },
        {
          id: "undo",
          label: "撤销 (Undo)",
          shortcut: "⌘/Ctrl+Z",
          disabled: undoDepth(view.state) === 0,
          dividerBefore: true,
          action: undoEdit,
        },
        {
          id: "redo",
          label: "重做 (Redo)",
          shortcut: "⌘/Ctrl+Shift+Z",
          disabled: redoDepth(view.state) === 0,
          action: redoEdit,
        },
        { id: "clear", label: "清空 (Clear)", disabled: !hasText, action: clearDocument },
      ];
      const x = Math.max(8, Math.min(event.clientX, window.innerWidth - MENU_WIDTH - 8));
      const y = Math.max(8, Math.min(event.clientY, window.innerHeight - MENU_HEIGHT_ESTIMATE));
      setContextMenu({ x, y, items });
    },
    [clearDocument, copySelection, cutSelection, pasteAtSelection, redoEdit, runAllFromMenu, runSelectionFromMenu, selectAll, undoEdit],
  );

  useEffect(() => {
    if (!contextMenu) return;
    const frame = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const rect = menu.getBoundingClientRect();
      setContextMenu((current) => {
        if (!current) return null;
        const x = Math.max(8, Math.min(current.x, window.innerWidth - rect.width - 8));
        const y = Math.max(8, Math.min(current.y, window.innerHeight - rect.height - 8));
        return x === current.x && y === current.y ? current : { ...current, x, y };
      });
      menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
    });
    const close = (): void => setContextMenu(null);
    const closeOnPointer = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        focusEditor();
        return;
      }
      const menu = menuRef.current;
      if (!menu) return;
      if (event.key === "Enter" || event.key === " ") {
        const active = document.activeElement as HTMLButtonElement | null;
        if (active?.getAttribute("role") === "menuitem" && !active.disabled) {
          event.preventDefault();
          active.click();
        }
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
      if (items.length === 0) return;
      event.preventDefault();
      const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      let nextIndex = activeIndex;
      if (event.key === "ArrowDown") nextIndex = (activeIndex + 1 + items.length) % items.length;
      else if (event.key === "ArrowUp") nextIndex = (activeIndex - 1 + items.length) % items.length;
      else if (event.key === "Home") nextIndex = 0;
      else nextIndex = items.length - 1;
      items[nextIndex]?.focus();
    };
    window.addEventListener("pointerdown", closeOnPointer);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", closeOnPointer);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu, focusEditor]);

  useImperativeHandle(ref, () => ({
    getSelection: () => {
      const view = viewRef.current;
      if (!view) return null;
      const { from, to } = view.state.selection.main;
      return from === to ? null : view.state.sliceDoc(from, to);
    },
    getValue: () => viewRef.current?.state.doc.toString() ?? value,
  }));

  const schema = useMemo<SQLNamespace>(() => {
    const namespace: Record<string, Record<string, string[]>> = {};
    if (!cache) return {};
    // Only populate completion hints for the selected database. Listing every
    // database in this connection made CodeMirror consider hundreds of tables
    // we will never query.
    const databases = database ? [database] : [];
    for (const db of databases) {
      const tableMap: Record<string, string[]> = {};
      for (const table of cache.tables[db] ?? []) {
        const cached = getCachedTableColumns(connectionId, db, table.name);
        const local = columnsByTable[`${db}.${table.name}`];
        tableMap[table.name] = cached ?? local ?? [];
      }
      namespace[db] = tableMap;
    }
    return namespace;
  }, [cache, columnsByTable, connectionId, database]);

  useEffect(() => {
    if (!active) return;
    if (!cache || !database) {
      requestedColumnsRef.current.clear();
      setColumnsByTable({});
      return;
    }
    const tables = cache.tables[database] ?? [];
    if (tables.length === 0) return;
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    const sqlForHints = valueRef.current.toLowerCase();
    const mentioned = tables
      .map((table) => table.name)
      .filter((tableName) => sqlForHints.includes(tableName.toLowerCase()))
      .slice(0, AUTOCOMPLETE_PREWARM_LIMIT);
    const pendingKeys = new Set<string>();
    const pending: Array<{ schema: string; table: string }> = [];
    const enqueue = (tableName: string): void => {
      const key = `${database}.${tableName}`;
      if (pendingKeys.has(key)) return;
      if (requestedColumnsRef.current.has(key)) return;
      if (getCachedTableColumns(connectionId, database, tableName)) {
        requestedColumnsRef.current.add(key);
        return;
      }
      pendingKeys.add(key);
      requestedColumnsRef.current.add(key);
      pending.push({ schema: database, table: tableName });
    };

    // Explicitly mentioned tables take priority, even if they are beyond the
    // prewarm window. Prewarm remains a small bounded batch for a huge schema.
    for (const tableName of mentioned) enqueue(tableName);
    if (mentioned.length < AUTOCOMPLETE_PREWARM_LIMIT) {
      for (const table of tables) {
        if (pending.length >= AUTOCOMPLETE_PREWARM_LIMIT) break;
        enqueue(table.name);
      }
    }
    if (pending.length === 0) return;

    const queue = [...pending];
    const workers = Array.from({ length: Math.min(AUTOCOMPLETE_CONCURRENCY, queue.length) }, async () => {
      while (!cancelled) {
        const next = queue.shift();
        if (!next) break;
        const columns = await loadTableColumns(connectionId, next.schema, next.table, isCancelled);
        if (!columns || cancelled) continue;
        const localKey = `${next.schema}.${next.table}`;
        setColumnsByTable((previous) => (
          previous[localKey] === columns ? previous : { ...previous, [localKey]: columns }
        ));
      }
    });

    void Promise.all(workers);
    return () => {
      cancelled = true;
    };
  }, [active, cache, connectionId, database]);


  // When the user later types a table outside the initial 20-table prewarm
  // window, fetch just that table after a short debounce. This keeps typing
  // from creating one request per keystroke while still prioritizing the SQL
  // the user is actually writing.
  const pendingMentionKey = !active || !cache || !database
    ? ""
    : (cache.tables[database] ?? [])
        .map((table) => table.name)
        .filter((tableName) => value.toLowerCase().includes(tableName.toLowerCase()))
        .filter((tableName) => !getCachedTableColumns(connectionId, database, tableName))
        .slice(0, AUTOCOMPLETE_PREWARM_LIMIT)
        .join("\u0000");

  useEffect(() => {
    if (!active || !cache || !database || !pendingMentionKey) return;
    const tables = cache.tables[database] ?? [];
    const mentioned = tables
      .map((table) => table.name)
      .filter((tableName) => value.toLowerCase().includes(tableName.toLowerCase()))
      .filter((tableName) => !getCachedTableColumns(connectionId, database, tableName))
      .slice(0, AUTOCOMPLETE_PREWARM_LIMIT);
    if (mentioned.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const queue = [...mentioned];
      const workers = Array.from({ length: Math.min(AUTOCOMPLETE_CONCURRENCY, queue.length) }, async () => {
        while (!cancelled) {
          const tableName = queue.shift();
          if (!tableName) break;
          const columns = await loadTableColumns(connectionId, database, tableName, () => cancelled);
          if (!columns || cancelled) continue;
          const localKey = `${database}.${tableName}`;
          setColumnsByTable((previous) => (
            previous[localKey] === columns ? previous : { ...previous, [localKey]: columns }
          ));
        }
      });
      void Promise.all(workers);
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // `pendingMentionKey` changes only when a newly mentioned table enters the
    // bounded set, so ordinary typing does not restart the debounce.
  }, [active, cache, connectionId, database, pendingMentionKey]);

  useEffect(() => {
    if (!hostRef.current) return;
    const runSelectionKey = keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => {
          const { from, to } = view.state.selection.main;
          const selected = from === to ? null : view.state.sliceDoc(from, to);
          const statement = selected ?? view.state.doc.toString();
          if (readOnlyRef.current && !isReadOnlySql(statement)) {
            useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许执行写操作，但仍可浏览查询结果。" });
            return true;
          }
          callbacksRef.current.onRunSelection(selected);
          return true;
        },
      },
      {
        key: "Mod-Shift-Enter",
        run: (view) => {
          if (readOnlyRef.current && !isReadOnlySql(view.state.doc.toString())) {
            useAppStore.getState().pushToast({ kind: "warning", title: "只读连接", message: "只读配置不允许执行写操作，但仍可浏览查询结果。" });
            return true;
          }
          callbacksRef.current.onRunAll();
          return true;
        },
      },
    ]);

    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          bracketMatching(),
          closeBrackets(),
          indentOnInput(),
          autocompletion(),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          runSelectionKey,
          languageCompartment.current.of([]),
          themeCompartment.current.of(theme === "dark" ? oneDark : lightTheme),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": "SQL 查询编辑器", spellcheck: "false" }),
          EditorView.domEventHandlers({
            contextmenu: (_event, _view) => {
              openContextMenu(_event);
              return true;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !syncingRef.current) {
              callbacksRef.current.onChange(update.state.doc.toString());
            }
          }),
        ],
      }),
      parent: hostRef.current,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeCompartment.current.reconfigure(theme === "dark" ? oneDark : lightTheme),
    });
  }, [theme]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartment.current.reconfigure(
        sql({ dialect: MySQL, schema, defaultSchema: database ?? undefined, upperCaseKeywords: true }),
      ),
    });
  }, [database, schema]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() !== value) {
      syncingRef.current = true;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
      syncingRef.current = false;
    }
  }, [value]);

  return (
    <div className="relative h-full min-h-0 min-w-0 overflow-hidden">
      <div
        ref={hostRef}
        data-testid="sql-editor"
        onContextMenu={(event) => {
          if (!event.defaultPrevented) openContextMenu(event);
        }}
        className="h-full min-h-0 min-w-0 overflow-hidden [&_.cm-editor]:h-full [&_.cm-scroller]:overflow-auto"
      />
      {contextMenu ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="SQL 编辑器菜单"
          data-testid="sql-editor-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y, width: MENU_WIDTH }}
          className="fixed z-[130] rounded-lg border border-line bg-surface p-1 text-ink shadow-2xl"
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {contextMenu.items.map((item) => (
            <div key={item.id}>
              {item.dividerBefore ? <div className="my-1 border-t border-line" /> : null}
              <button
                type="button"
                role="menuitem"
                aria-label={item.label}
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return;
                  setContextMenu(null);
                  item.action();
                }}
                className={cn(
                  "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-35",
                  "text-ink hover:bg-raised",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.shortcut ? <span className="shrink-0 font-mono text-[9px] text-muted">{item.shortcut}</span> : null}
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
});

export default SqlEditor;
