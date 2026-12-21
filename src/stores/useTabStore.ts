import { create } from "zustand";

import type { AlterTableOp, QueryResultSet, SortSpec } from "../types/ipc";
import { DEFAULT_TABLE_PAGE_SIZE } from "../lib/utils";

export type TabType = "table-data" | "table-structure" | "query";

export interface EditableCell {
  column: string;
  value: import("../types/ipc").CellValue;
}

export interface PendingRowMutation {
  kind: "insert" | "update" | "delete";
  rowKey: string;
  primaryKey?: Record<string, import("../types/ipc").CellValue>;
  changes?: Record<string, import("../types/ipc").CellValue>;
  originalRow?: import("../types/ipc").CellValue[];
  deleted?: boolean;
}

export interface BaseTab {
  id: string;
  type: TabType;
  title: string;
  connectionId: string;
  database: string | null;
}

export interface TableDataTab extends BaseTab {
  type: "table-data";
  table: string;
  page: number;
  pageSize: number;
  sorts: SortSpec[];
  whereClause: string;
  dirty: boolean;
  pendingEdits: Record<string, PendingRowMutation>;
  insertedRows: number[];
  addedRows: import("../types/ipc").CellValue[][];
}

export interface TableStructureTab extends BaseTab {
  type: "table-structure";
  table: string;
  activeSubTab: "columns" | "indexes" | "foreignKeys" | "ddl";
  dirty: boolean;
  pendingOpCount: number;
  pendingOps: AlterTableOp[];
  commentDraft: string | null;
}

export interface QueryTab extends BaseTab {
  type: "query";
  queryId: string | null;
  sqlText: string;
  results: QueryResultSet[];
  messageSummary: { sql: string; durationMs: number; affectedRows: number; rowCount: number; warnings: string[] } | null;
  error: { code: string; message: string; mysqlErrno?: number; sqlState?: string; statement?: string } | null;
  running: boolean;
  dirty: boolean;
  savedId: string | null;
  savedName: string | null;
  resultsPaneRatio: number;
  showSidebar: boolean;
}

export type WorkspaceTab = TableDataTab | TableStructureTab | QueryTab;

interface OpenTableOptions {
  connectionId: string;
  database: string;
  table: string;
  title?: string;
}

interface OpenQueryOptions {
  connectionId: string;
  database: string | null;
  sql?: string;
  title?: string;
}

interface TabState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  pendingCloseTabId: string | null;
  pendingCloseOthersId: string | null;
  openTableData: (options: OpenTableOptions) => string;
  openTableStructure: (options: OpenTableOptions) => string;
  openQuery: (options: OpenQueryOptions) => string;
  setActiveTab: (id: string) => void;
  updateTab: <T extends WorkspaceTab>(id: string, updater: Partial<T> | ((tab: T) => Partial<T>)) => void;
  closeTab: (id: string) => void;
  requestCloseTab: (id: string) => void;
  confirmCloseTab: (id: string) => void;
  cancelCloseTab: () => void;
  closeOtherTabs: (keepId: string) => void;
  requestCloseOthers: (keepId: string) => void;
  confirmCloseOthers: (keepId: string) => void;
  closeAllTabs: () => void;
  closeTabsForConnection: (connectionId: string) => void;
  markTableDirty: (tabId: string) => void;
  resetTableEdits: (tabId: string) => void;
  markStructureDirty: (tabId: string, dirty: boolean, pendingOpCount?: number) => void;
  closeTabsForDatabase: (connectionId: string, database: string) => void;
  nextQueryId: () => string;
}

let queryCounter = 0;

export function isTabDirty(tab: WorkspaceTab): boolean {
  if (tab.type === "query" || tab.type === "table-data" || tab.type === "table-structure") return tab.dirty;
  return false;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export const useTabStore = create<TabState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  pendingCloseTabId: null,
  pendingCloseOthersId: null,
  openTableData: ({ connectionId, database, table }) => {
    const existing = get().tabs.find(
      (tab): tab is TableDataTab =>
        tab.type === "table-data" && tab.connectionId === connectionId && tab.database === database && tab.table === table,
    );
    if (existing) {
      set({ activeTabId: existing.id });
      return existing.id;
    }
    const id = newId("table");
    const tab: TableDataTab = {
      id,
      type: "table-data",
      title: `${database}.${table}`,
      connectionId,
      database,
      table,
      page: 0,
      pageSize: DEFAULT_TABLE_PAGE_SIZE,
      sorts: [],
      whereClause: "",
      dirty: false,
      pendingEdits: {},
      insertedRows: [],
      addedRows: [],
    };
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: id }));
    return id;
  },
  openTableStructure: ({ connectionId, database, table }) => {
    const existing = get().tabs.find(
      (tab): tab is TableStructureTab =>
        tab.type === "table-structure" && tab.connectionId === connectionId && tab.database === database && tab.table === table,
    );
    if (existing) {
      set({ activeTabId: existing.id });
      return existing.id;
    }
    const id = newId("structure");
    const tab: TableStructureTab = {
      id,
      type: "table-structure",
      title: `${table} · 结构`,
      connectionId,
      database,
      table,
      activeSubTab: "columns",
      dirty: false,
      pendingOpCount: 0,
      pendingOps: [],
      commentDraft: null,
    };
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: id }));
    return id;
  },
  openQuery: ({ connectionId, database, sql, title }) => {
    queryCounter += 1;
    const id = newId("query");
    const tab: QueryTab = {
      id,
      type: "query",
      title: title ?? `未命名查询 ${queryCounter}`,
      connectionId,
      database,
      sqlText: sql ?? "",
      results: [],
      messageSummary: null,
      error: null,
      running: false,
      queryId: null,
      dirty: false,
      savedId: null,
      savedName: null,
      resultsPaneRatio: 0.48,
      showSidebar: false,
    };
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: id }));
    return id;
  },
  setActiveTab: (id) => {
    if (get().tabs.some((tab) => tab.id === id)) set({ activeTabId: id });
  },
  updateTab: (id, updater) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => {
        if (tab.id !== id) return tab;
        const patch = typeof updater === "function" ? updater(tab as never) : updater;
        return { ...tab, ...patch } as WorkspaceTab;
      }),
    })),
  closeTab: (id) => {
    const tabs = get().tabs;
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    const remaining = tabs.filter((tab) => tab.id !== id);
    let activeTabId = get().activeTabId;
    if (activeTabId === id) {
      activeTabId = remaining[Math.min(index, remaining.length - 1)]?.id ?? null;
    }
    set({ tabs: remaining, activeTabId, pendingCloseTabId: null });
  },
  requestCloseTab: (id) => {
    const tab = get().tabs.find((item) => item.id === id);
    if (!tab) return;
    const dirty = isTabDirty(tab);
    if (dirty) {
      set({ pendingCloseTabId: id });
    } else {
      get().closeTab(id);
    }
  },
  confirmCloseTab: (id) => get().closeTab(id),
  cancelCloseTab: () => set({ pendingCloseTabId: null, pendingCloseOthersId: null }),
  closeOtherTabs: (keepId) => {
    const remaining = get().tabs.filter((tab) => tab.id === keepId);
    set({ tabs: remaining, activeTabId: remaining[0]?.id ?? null, pendingCloseOthersId: null });
  },
  requestCloseOthers: (keepId) => {
    const others = get().tabs.filter((tab) => tab.id !== keepId);
    const hasDirty = others.some(isTabDirty);
    if (hasDirty) set({ pendingCloseOthersId: keepId });
    else get().closeOtherTabs(keepId);
  },
  confirmCloseOthers: (keepId) => get().closeOtherTabs(keepId),
  closeAllTabs: () => set({ tabs: [], activeTabId: null, pendingCloseTabId: null, pendingCloseOthersId: null }),
  closeTabsForConnection: (connectionId) => {
    const remaining = get().tabs.filter((tab) => tab.connectionId !== connectionId);
    const activeExists = remaining.some((tab) => tab.id === get().activeTabId);
    set({
      tabs: remaining,
      activeTabId: activeExists ? get().activeTabId : (remaining[remaining.length - 1]?.id ?? null),
      pendingCloseTabId: null,
      pendingCloseOthersId: null,
    });
  },
  closeTabsForDatabase: (connectionId, database) => {
    const remaining = get().tabs.filter((tab) => !(tab.connectionId === connectionId && tab.database === database));
    const activeExists = remaining.some((tab) => tab.id === get().activeTabId);
    set({
      tabs: remaining,
      activeTabId: activeExists ? get().activeTabId : (remaining[remaining.length - 1]?.id ?? null),
      pendingCloseTabId: null,
      pendingCloseOthersId: null,
    });
  },
  markTableDirty: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, dirty: true } : tab)),
    })),
  resetTableEdits: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId && tab.type === "table-data"
          ? { ...tab, dirty: false, pendingEdits: {}, insertedRows: [], addedRows: [] }
          : tab,
      ),
    })),
  markStructureDirty: (tabId, dirty, pendingOpCount = 0) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId && tab.type === "table-structure" ? { ...tab, dirty, pendingOpCount } : tab,
      ),
    })),
  nextQueryId: () => newId("q"),
}));
