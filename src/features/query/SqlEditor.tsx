import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { MySQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import { isReadOnlySql } from "../../lib/sql";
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
  connectionId: string;
  database: string | null;
  readOnly?: boolean;
  active?: boolean;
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
  { value, onChange, onRunSelection, onRunAll, connectionId, database, readOnly = false, active = true },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncingRef = useRef(false);
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const callbacksRef = useRef({ onChange, onRunSelection, onRunAll });
  callbacksRef.current = { onChange, onRunSelection, onRunAll };
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const theme = useAppStore((state) => state.theme);
  // Subscribe to this connection's cache only: selecting the whole `caches` map
  // re-rendered every open editor whenever any schema list changed.
  const cache = useConnectionStore((state) => state.caches[connectionId]);
  const [columnsByTable, setColumnsByTable] = useState<Record<string, string[]>>({});
  /** Tables whose columns were already requested, so the effect cannot loop. */
  const requestedColumnsRef = useRef<Set<string>>(new Set());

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
    const databases = cache.databases?.map((item) => item.name) ?? Object.keys(cache.tables);
    for (const db of databases) {
      const tableMap: Record<string, string[]> = {};
      for (const table of cache.tables[db] ?? []) {
        tableMap[table.name] = columnsByTable[`${db}.${table.name}`] ?? [];
      }
      namespace[db] = tableMap;
    }
    return namespace;
  }, [cache, columnsByTable]);

  useEffect(() => {
    if (!active || !cache) return;
    let cancelled = false;
    const targetSchemas = database ? [database] : (cache.databases?.map((item) => item.name) ?? Object.keys(cache.tables));
    const pending: Array<{ schema: string; table: string }> = [];
    for (const db of targetSchemas) {
      for (const table of cache.tables[db] ?? []) {
        const key = `${db}.${table.name}`;
        if (requestedColumnsRef.current.has(key)) continue;
        requestedColumnsRef.current.add(key);
        pending.push({ schema: db, table: table.name });
      }
    }
    if (pending.length === 0) return;
    // Bounded concurrency: opening a schema with hundreds of tables used to fire
    // hundreds of `get_table_structure` calls at once (each of which issues
    // several INFORMATION_SCHEMA queries), stalling the backend for other tabs.
    const queue = [...pending];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      const results: Array<{ key: string; columns: string[] }> = [];
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        try {
          const structure = await ipc.getTableStructure({ connectionId, schema: next.schema, table: next.table });
          results.push({ key: `${next.schema}.${next.table}`, columns: structure.columns.map((column) => column.name) });
        } catch {
          // Column hints are optional; a failed lookup just means no completion
          // for that table.
        }
      }
      return results;
    });
    void Promise.all(workers).then((batches) => {
      if (cancelled) return;
      setColumnsByTable((previous) => {
        const next = { ...previous };
        for (const batch of batches) {
          for (const entry of batch) next[entry.key] = entry.columns;
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [active, cache, connectionId, database]);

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

  return <div ref={hostRef} data-testid="sql-editor" className="h-full min-h-0 min-w-0 overflow-hidden [&_.cm-editor]:h-full [&_.cm-scroller]:overflow-auto" />;
});

export default SqlEditor;
