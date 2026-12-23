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
  clearTabResults: (tabId: string) => void;
  nextQueryId: () => string;
}

let queryCounter = 0;

/** Result-memory budget across inactive query tabs. */
export const RESULT_MEMORY_ROW_BUDGET = 20_000;
export const RESULT_MEMORY_RESULT_BUDGET = 20;
interface ResultBudgetState {
  /** Oldest first, most recently accessed last. */
  accessOrder: string[];
  recentQueries: string[];
}

let resultBudget: ResultBudgetState = { accessOrder: [], recentQueries: [] };

function totalResultRows(results: QueryResultSet[]): number {
  return results.reduce((sum, result) => sum + Math.max(result.rowCount, result.rows.length), 0);
}

export const RESULT_MEMORY_RETAIN_RECENT_TABS = 3;

function enforceResultBudget(
  tabs: WorkspaceTab[],
  activeTabId: string | null,
  retainRecent = RESULT_MEMORY_RETAIN_RECENT_TABS,
): WorkspaceTab[] {
  let updated = tabs;
  let totalRows = 0;
  let totalResults = 0;
  for (const tab of tabs) {
    if (tab.type !== "query" || tab.results.length === 0) continue;
    totalRows += totalResultRows(tab.results);
    totalResults += tab.results.length;
  }

  // Keep the active tab and the most recently accessible query tabs. Only tabs
  // beyond the retention window and outside the row/result budget are evicted.
  const candidateIds = new Set(resultBudget.accessOrder);
  for (const tab of tabs) {
    if (tab.type === "query" && tab.results.length > 0 && !candidateIds.has(tab.id)) {
      resultBudget.accessOrder.push(tab.id);
      candidateIds.add(tab.id);
    }
  }
  const openQueryIds = new Set(tabs.filter((tab) => tab.type === "query").map((tab) => tab.id));
  resultBudget.recentQueries = resultBudget.recentQueries.filter((id) => openQueryIds.has(id));
  resultBudget.accessOrder = resultBudget.accessOrder.filter((id) => candidateIds.has(id));
  // Preserve the active tab plus the newest `retainRecent` *recently accessed
  // query* tabs. Recency is updated by setActiveTab, not by result insertion,
  // so a long-lived active tab does not push every history tab out on its own.
  const retained = new Set<string>();
  if (activeTabId) retained.add(activeTabId);
  for (const id of resultBudget.recentQueries.slice(-retainRecent)) retained.add(id);
  if (totalRows <= RESULT_MEMORY_ROW_BUDGET && totalResults <= RESULT_MEMORY_RESULT_BUDGET) {
    return updated;
  }

  for (const id of resultBudget.accessOrder) {
    if (totalRows <= RESULT_MEMORY_ROW_BUDGET && totalResults <= RESULT_MEMORY_RESULT_BUDGET) break;
    if (retained.has(id)) continue;
    const index = updated.findIndex((tab) => tab.id === id && tab.type === "query" && tab.results.length > 0);
    if (index === -1) continue;
    const tab = updated[index] as QueryTab;
    totalRows -= totalResultRows(tab.results);
    totalResults -= tab.results.length;
    updated = updated.map((entry) => entry.id === id ? { ...tab, results: [] } : entry);
  }

  // If the retention window alone still exceeds the budget, release older
  // non-active tabs in that window as a last resort while keeping the active tab.
  if (totalRows > RESULT_MEMORY_ROW_BUDGET || totalResults > RESULT_MEMORY_RESULT_BUDGET) {
    for (const id of resultBudget.accessOrder) {
      if (totalRows <= RESULT_MEMORY_ROW_BUDGET && totalResults <= RESULT_MEMORY_RESULT_BUDGET) break;
      if (id === activeTabId) continue;
      const index = updated.findIndex((tab) => tab.id === id && tab.type === "query" && tab.results.length > 0);
      if (index === -1) continue;
      const tab = updated[index] as QueryTab;
      totalRows -= totalResultRows(tab.results);
      totalResults -= tab.results.length;
      updated = updated.map((entry) => entry.id === id ? { ...tab, results: [] } : entry);
    }
  }
  return updated;
}

function touchTab(tabId: string | null): void {
  if (!tabId) return;
  resultBudget.accessOrder = [...resultBudget.accessOrder.filter((id) => id !== tabId), tabId];
}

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
    const state = get();
    if (!state.tabs.some((tab) => tab.id === id)) return;
    touchTab(id);
    resultBudget.recentQueries = [...resultBudget.recentQueries.filter((entry) => entry !== id), id];
    const tabs = enforceResultBudget(state.tabs, id);
    set({ activeTabId: id, tabs });
  },
  updateTab: (id, updater) =>
    set((state) => {
      const nextTabs = state.tabs.map((tab) => {
        if (tab.id !== id) return tab;
        const patch = typeof updater === "function" ? updater(tab as never) : updater;
        return { ...tab, ...patch } as WorkspaceTab;
      });
        return { tabs: enforceResultBudget(nextTabs, state.activeTabId) };
    }),
  closeTab: (id) => {
    const tabs = get().tabs;
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    const remaining = tabs.filter((tab) => tab.id !== id);
    let activeTabId = get().activeTabId;
    if (activeTabId === id) {
      activeTabId = remaining[Math.min(index, remaining.length - 1)]?.id ?? null;
    }
    touchTab(activeTabId);
    set({ tabs: enforceResultBudget(remaining, activeTabId), activeTabId, pendingCloseTabId: null });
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
    resultBudget.accessOrder = remaining.length > 0 ? [keepId] : [];
    resultBudget.recentQueries = remaining.length > 0 ? [keepId] : [];
    set({ tabs: remaining, activeTabId: remaining[0]?.id ?? null, pendingCloseOthersId: null });
  },
  requestCloseOthers: (keepId) => {
    const others = get().tabs.filter((tab) => tab.id !== keepId);
    const hasDirty = others.some(isTabDirty);
    if (hasDirty) set({ pendingCloseOthersId: keepId });
    else get().closeOtherTabs(keepId);
  },
  confirmCloseOthers: (keepId) => get().closeOtherTabs(keepId),
  closeAllTabs: () => {
    resultBudget.accessOrder = [];
    resultBudget.recentQueries = [];
    set({ tabs: [], activeTabId: null, pendingCloseTabId: null, pendingCloseOthersId: null });
  },
  closeTabsForConnection: (connectionId) => {
    const remaining = get().tabs.filter((tab) => tab.connectionId !== connectionId);
    const remainingIds = new Set(remaining.map((tab) => tab.id));
    resultBudget.accessOrder = resultBudget.accessOrder.filter((id) => remainingIds.has(id));
    resultBudget.recentQueries = resultBudget.recentQueries.filter((id) => remainingIds.has(id));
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
    const remainingIds = new Set(remaining.map((tab) => tab.id));
    resultBudget.accessOrder = resultBudget.accessOrder.filter((id) => remainingIds.has(id));
    resultBudget.recentQueries = resultBudget.recentQueries.filter((id) => remainingIds.has(id));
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
  clearTabResults: (tabId) =>
    set((state) => ({
      tabs: enforceResultBudget(
        state.tabs.map((tab) =>
          tab.id === tabId && tab.type === "query"
            ? { ...tab, results: [], error: null, messageSummary: null }
            : tab,
        ),
        state.activeTabId,
      ),
    })),
  nextQueryId: () => newId("q"),
}));

/** Test seam: reset the process-wide result-eviction LRU. */
export function resetResultBudgetForTests(): void {
  resultBudget = { accessOrder: [], recentQueries: [] };
}
