import { create } from "zustand";

import type {
  ConnectionStatus,
  ConnectionSummary,
  DatabaseInfo,
  RoutineInfo,
  TableInfo,
  ViewInfo,
} from "../types/ipc";

export interface SchemaCache {
  databases?: DatabaseInfo[];
  tables: Record<string, TableInfo[]>;
  views: Record<string, ViewInfo[]>;
  routines: Record<string, RoutineInfo[]>;
}

interface ConnectionState {
  connections: ConnectionSummary[];
  statuses: Record<string, ConnectionStatus>;
  expandedNodes: Record<string, boolean>;
  caches: Record<string, SchemaCache>;
  filterQuery: string;
  selectedConnectionId: string | null;
  selectedDatabase: Record<string, string | null>;
  setConnections: (connections: ConnectionSummary[]) => void;
  setStatus: (connectionId: string, status: ConnectionStatus) => void;
  setExpanded: (nodeKey: string, expanded: boolean) => void;
  toggleExpanded: (nodeKey: string) => void;
  ensureCache: (connectionId: string) => SchemaCache;
  setDatabases: (connectionId: string, databases: DatabaseInfo[]) => void;
  setTables: (connectionId: string, schema: string, tables: TableInfo[]) => void;
  setViews: (connectionId: string, schema: string, views: ViewInfo[]) => void;
  setRoutines: (connectionId: string, schema: string, routines: RoutineInfo[]) => void;
  invalidateConnection: (connectionId: string) => void;
  invalidateSchema: (connectionId: string, schema: string) => void;
  setFilterQuery: (query: string) => void;
  selectConnection: (connectionId: string | null) => void;
  setSelectedDatabase: (connectionId: string, database: string | null) => void;
  removeConnection: (connectionId: string) => void;
}

const emptyCache = (): SchemaCache => ({ tables: {}, views: {}, routines: {} });

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  connections: [],
  statuses: {},
  expandedNodes: {},
  caches: {},
  filterQuery: "",
  selectedConnectionId: null,
  selectedDatabase: {},
  setConnections: (connections) => set({ connections }),
  setStatus: (connectionId, status) =>
    set((state) => ({ statuses: { ...state.statuses, [connectionId]: status } })),
  setExpanded: (nodeKey, expanded) =>
    set((state) => ({ expandedNodes: { ...state.expandedNodes, [nodeKey]: expanded } })),
  toggleExpanded: (nodeKey) =>
    set((state) => ({ expandedNodes: { ...state.expandedNodes, [nodeKey]: !state.expandedNodes[nodeKey] } })),
  ensureCache: (connectionId) => {
    const existing = get().caches[connectionId];
    if (existing) return existing;
    set((state) => ({ caches: { ...state.caches, [connectionId]: emptyCache() } }));
    return emptyCache();
  },
  setDatabases: (connectionId, databases) =>
    set((state) => {
      const cache = state.caches[connectionId] ?? emptyCache();
      return { caches: { ...state.caches, [connectionId]: { ...cache, databases } } };
    }),
  setTables: (connectionId, schema, tables) =>
    set((state) => {
      const cache = state.caches[connectionId] ?? emptyCache();
      return {
        caches: {
          ...state.caches,
          [connectionId]: { ...cache, tables: { ...cache.tables, [schema]: tables } },
        },
      };
    }),
  setViews: (connectionId, schema, views) =>
    set((state) => {
      const cache = state.caches[connectionId] ?? emptyCache();
      return {
        caches: {
          ...state.caches,
          [connectionId]: { ...cache, views: { ...cache.views, [schema]: views } },
        },
      };
    }),
  setRoutines: (connectionId, schema, routines) =>
    set((state) => {
      const cache = state.caches[connectionId] ?? emptyCache();
      return {
        caches: {
          ...state.caches,
          [connectionId]: { ...cache, routines: { ...cache.routines, [schema]: routines } },
        },
      };
    }),
  invalidateConnection: (connectionId) =>
    set((state) => {
      const next = { ...state.caches };
      delete next[connectionId];
      return { caches: next };
    }),
  invalidateSchema: (connectionId, schema) =>
    set((state) => {
      const cache = state.caches[connectionId];
      if (!cache) return state;
      const tables = { ...cache.tables };
      const views = { ...cache.views };
      const routines = { ...cache.routines };
      delete tables[schema];
      delete views[schema];
      delete routines[schema];
      return {
        caches: { ...state.caches, [connectionId]: { ...cache, tables, views, routines } },
      };
    }),
  setFilterQuery: (filterQuery) => set({ filterQuery }),
  selectConnection: (selectedConnectionId) => set({ selectedConnectionId }),
  setSelectedDatabase: (connectionId, database) =>
    set((state) => ({
      selectedDatabase: { ...state.selectedDatabase, [connectionId]: database },
    })),
  removeConnection: (connectionId) =>
    set((state) => {
      const caches = { ...state.caches };
      delete caches[connectionId];
      const statuses = { ...state.statuses };
      delete statuses[connectionId];
      const selectedDatabase = { ...state.selectedDatabase };
      delete selectedDatabase[connectionId];
      const expandedNodes = { ...state.expandedNodes };
      for (const key of Object.keys(expandedNodes)) {
        if (
          key === `conn:${connectionId}` ||
          key === `db:${connectionId}` ||
          key.startsWith(`db:${connectionId}:`) ||
          key.startsWith(`schema:${connectionId}:`)
        ) {
          delete expandedNodes[key];
        }
      }
      const connections = state.connections.filter((item) => item.id !== connectionId);
      const selectedConnectionId =
        state.selectedConnectionId === connectionId
          ? connections[0]?.id ?? null
          : state.selectedConnectionId;
      return {
        connections,
        caches,
        statuses,
        expandedNodes,
        selectedDatabase,
        selectedConnectionId,
      };
    }),
}));
