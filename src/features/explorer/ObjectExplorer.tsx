import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Copy,
  Database,
  Edit3,
  FileCode2,
  FolderPlus,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Table2,
  Terminal,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { Modal } from "../../components/ui/Modal";
import { Button } from "../../components/ui/Button";
import { clearAutocompleteCache } from "../../lib/autocompleteCache";
import { scheduleMetadataRequest } from "../../lib/storeScheduling";
import { reportIpcError, useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useTabStore } from "../../stores/useTabStore";
import type { ConnectionSummary, DatabaseInfo } from "../../types/ipc";
import { CHARSET_COLLATIONS, cn, defaultCollationForCharset, formatNumber } from "../../lib/utils";
import { ConnectionModal, type ConnectionModalMode } from "../connections/ConnectionModal";

interface MenuState {
  x: number;
  y: number;
  kind: "connection" | "database" | "table" | "view" | "routine";
  connectionId: string;
  database?: string;
  name?: string;
}

interface MenuItem {
  label: string;
  icon?: React.ReactNode;
  action: () => void;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
}

interface ObjectExplorerProps {
  onCreateTable: (connectionId: string, database: string) => void;
}

const MENU_WIDTH = 208;

export function ObjectExplorer({ onCreateTable }: ObjectExplorerProps) {
  const connections = useConnectionStore((state) => state.connections);
  const statuses = useConnectionStore((state) => state.statuses);
  const expanded = useConnectionStore((state) => state.expandedNodes);
  const caches = useConnectionStore((state) => state.caches);
  const filterQuery = useConnectionStore((state) => state.filterQuery);
  const setFilterQuery = useConnectionStore((state) => state.setFilterQuery);
  const setSelectedDatabase = useConnectionStore((state) => state.setSelectedDatabase);
  const setExpanded = useConnectionStore((state) => state.setExpanded);
  const selectedConnectionId = useConnectionStore((state) => state.selectedConnectionId);
  const selectedDatabase = useConnectionStore((state) => state.selectedDatabase);
  const setStatus = useConnectionStore((state) => state.setStatus);
  const setConnections = useConnectionStore((state) => state.setConnections);
  const removeConnection = useConnectionStore((state) => state.removeConnection);
  const invalidateConnection = useConnectionStore((state) => state.invalidateConnection);
  const invalidateSchema = useConnectionStore((state) => state.invalidateSchema);

  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [connectionModal, setConnectionModal] = useState<{ open: boolean; mode: ConnectionModalMode; connection: ConnectionSummary | null }>({
    open: false,
    mode: "create",
    connection: null,
  });
  const [createDbTarget, setCreateDbTarget] = useState<string | null>(null);
  const [createDbName, setCreateDbName] = useState("");
  const [createDbCharset, setCreateDbCharset] = useState("utf8mb4");
  const [createDbCollation, setCreateDbCollation] = useState("utf8mb4_0900_ai_ci");
  const [creatingDb, setCreatingDb] = useState(false);
  const databaseRequestSerials = useRef<Record<string, number>>({});
  const schemaRequestSerials = useRef<Record<string, number>>({});
  const connectionRequestSerials = useRef<Record<string, number>>({});
  const menuRef = useRef<HTMLDivElement>(null);
  const [dropTarget, setDropTarget] = useState<{ kind: "database" | "table" | "view"; connectionId: string; database: string; table?: string; name: string } | null>(null);
  const [dropConfirmText, setDropConfirmText] = useState("");
  const [dropping, setDropping] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Map<string, number>>(new Map());
  const refreshingAllRef = useRef(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      databaseRequestSerials.current = {};
      schemaRequestSerials.current = {};
      connectionRequestSerials.current = {};
    };
  }, []);

  const markLoading = useCallback((key: string, value: boolean) => {
    if (!mountedRef.current) return;
    setLoadingKeys((previous) => {
      const next = new Set(previous);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const nextDatabaseRequest = useCallback((connectionId: string): number => {
    const next = (databaseRequestSerials.current[connectionId] ?? 0) + 1;
    databaseRequestSerials.current[connectionId] = next;
    return next;
  }, []);

  const nextSchemaRequest = useCallback((connectionId: string, database: string): number => {
    const key = `${connectionId}:${database}`;
    const next = (schemaRequestSerials.current[key] ?? 0) + 1;
    schemaRequestSerials.current[key] = next;
    return next;
  }, []);

  const nextConnectionRequest = useCallback((connectionId: string): number => {
    const next = (connectionRequestSerials.current[connectionId] ?? 0) + 1;
    connectionRequestSerials.current[connectionId] = next;
    return next;
  }, []);

  const loadDatabases = useCallback(
    async (connectionId: string): Promise<void> => {
      const key = `db:${connectionId}`;
      if (inFlightRef.current.has(key)) return;
      const serial = nextDatabaseRequest(connectionId);
      inFlightRef.current.set(key, serial);
      markLoading(key, true);
      try {
        const databases = await scheduleMetadataRequest(() => ipc.listDatabases({ connectionId }));
        if (databaseRequestSerials.current[connectionId] !== serial || !mountedRef.current) return;
        useConnectionStore.getState().setDatabases(connectionId, databases);
      } catch (error: unknown) {
        if (databaseRequestSerials.current[connectionId] !== serial || !mountedRef.current) return;
        reportIpcError(error, "加载数据库列表失败");
      } finally {
        if (inFlightRef.current.get(key) === serial) inFlightRef.current.delete(key);
        if (databaseRequestSerials.current[connectionId] === serial) markLoading(key, false);
      }
    },
    [markLoading, nextDatabaseRequest],
  );

  const loadDatabaseObjects = useCallback(
    async (connectionId: string, database: string): Promise<void> => {
      const key = `schema:${connectionId}:${database}`;
      if (inFlightRef.current.has(key)) return;
      const serial = nextSchemaRequest(connectionId, database);
      inFlightRef.current.set(key, serial);
      markLoading(key, true);
      try {
        const [tables, views, routines] = await Promise.all([
          scheduleMetadataRequest(() => ipc.listTables({ connectionId, schema: database })),
          scheduleMetadataRequest(() => ipc.listViews({ connectionId, schema: database })),
          scheduleMetadataRequest(() => ipc.listRoutines({ connectionId, schema: database })),
        ]);
        if (schemaRequestSerials.current[`${connectionId}:${database}`] !== serial || !mountedRef.current) return;
        const store = useConnectionStore.getState();
        store.setTables(connectionId, database, tables);
        store.setViews(connectionId, database, views);
        store.setRoutines(connectionId, database, routines);
      } catch (error: unknown) {
        if (schemaRequestSerials.current[`${connectionId}:${database}`] !== serial || !mountedRef.current) return;
        reportIpcError(error, "加载数据库对象失败");
      } finally {
        if (inFlightRef.current.get(key) === serial) inFlightRef.current.delete(key);
        if (mountedRef.current && schemaRequestSerials.current[`${connectionId}:${database}`] === serial) markLoading(key, false);
      }
    },
    [markLoading, nextSchemaRequest],
  );

  const connect = useCallback(
    async (connectionId: string, expandAfter = false): Promise<void> => {
      const serial = nextConnectionRequest(connectionId);
      setStatus(connectionId, "connecting");
      try {
        const status = await ipc.connectConnection({ connectionId });
        if (connectionRequestSerials.current[connectionId] !== serial || !mountedRef.current) return;
        setStatus(connectionId, status);
        useAppStore.getState().pushToast({ kind: "success", title: "连接成功", message: connectionId });
        await loadDatabases(connectionId);
        if (connectionRequestSerials.current[connectionId] === serial && expandAfter) setExpanded(`conn:${connectionId}`, true);
      } catch (error: unknown) {
        if (connectionRequestSerials.current[connectionId] !== serial || !mountedRef.current) return;
        setStatus(connectionId, "error");
        reportIpcError(error, "连接失败");
      }
    },
    [loadDatabases, nextConnectionRequest, setExpanded, setStatus],
  );

  const disconnect = useCallback(
    async (connectionId: string): Promise<void> => {
      nextConnectionRequest(connectionId);
      nextDatabaseRequest(connectionId);
      for (const key of Object.keys(schemaRequestSerials.current)) {
        if (key.startsWith(`${connectionId}:`)) schemaRequestSerials.current[key] = (schemaRequestSerials.current[key] ?? 0) + 1;
      }
      for (const key of Array.from(inFlightRef.current.keys())) {
        if (key === `db:${connectionId}` || key.startsWith(`schema:${connectionId}:`)) {
          inFlightRef.current.delete(key);
        }
      }
      try {
        await ipc.disconnectConnection({ connectionId });
        if (!mountedRef.current) return;
        setStatus(connectionId, "disconnected");
        invalidateConnection(connectionId);
        clearAutocompleteCache(connectionId);
        setLoadingKeys((previous) => {
          const next = new Set(previous);
          for (const key of Array.from(next)) {
            if (
              key === "conn:" + connectionId ||
              key === "db:" + connectionId ||
              key.startsWith("schema:" + connectionId + ":")
            ) {
              next.delete(key);
            }
          }
          return next;
        });
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        reportIpcError(error, "断开连接失败");
      } finally {
        for (const key of Array.from(inFlightRef.current.keys())) {
          if (key === `db:${connectionId}` || key.startsWith(`schema:${connectionId}:`)) {
            inFlightRef.current.delete(key);
          }
        }
      }
    },
    [invalidateConnection, nextConnectionRequest, nextDatabaseRequest, setStatus],
  );

  const toggleConnection = useCallback(
    async (connectionId: string, forceConnect = false): Promise<void> => {
      const status = useConnectionStore.getState().statuses[connectionId] ?? "disconnected";
      if (status === "connected" && !forceConnect) {
        await disconnect(connectionId);
        return;
      }
      await connect(connectionId, true);
    },
    [connect, disconnect],
  );

  const toggleConnectionNode = useCallback(
    async (connectionId: string): Promise<void> => {
      const key = `conn:${connectionId}`;
      const isOpen = Boolean(useConnectionStore.getState().expandedNodes[key]);
      if (isOpen) {
        setExpanded(key, false);
        return;
      }
      const status = useConnectionStore.getState().statuses[connectionId] ?? "disconnected";
      if (status !== "connected") {
        await connect(connectionId, true);
      } else {
        setExpanded(key, true);
        if (!useConnectionStore.getState().caches[connectionId]?.databases) {
          await loadDatabases(connectionId);
        }
      }
    },
    [connect, loadDatabases, setExpanded],
  );

  const toggleDatabaseNode = useCallback(
    async (connectionId: string, database: string): Promise<void> => {
      const key = `db:${connectionId}:${database}`;
      const isOpen = Boolean(useConnectionStore.getState().expandedNodes[key]);
      if (isOpen) {
        setExpanded(key, false);
        return;
      }
      setExpanded(key, true);
      const cache = useConnectionStore.getState().caches[connectionId];
      if (!cache?.tables[database]) {
        await loadDatabaseObjects(connectionId, database);
      }
    },
    [loadDatabaseObjects, setExpanded],
  );

  const openQuery = useCallback((connectionId: string, database: string | null, sql?: string): void => {
    useTabStore.getState().openQuery({ connectionId, database, sql });
  }, []);

  // Stable handlers passed to the memoized tree nodes. Creating them inline
  // invalidated every `DatabaseNode` on each parent render.
  const handleToggleDatabase = useCallback(
    (connectionId: string, database: string): void => {
      useConnectionStore.getState().selectConnection(connectionId);
      setSelectedDatabase(connectionId, database);
      void toggleDatabaseNode(connectionId, database);
    },
    [setSelectedDatabase, toggleDatabaseNode],
  );

  const handleOpenTable = useCallback(
    (connectionId: string, database: string, table: string, mode: "data" | "structure"): void => {
      useConnectionStore.getState().selectConnection(connectionId);
      useConnectionStore.getState().setSelectedDatabase(connectionId, database);
      if (mode === "data") useTabStore.getState().openTableData({ connectionId, database, table });
      else useTabStore.getState().openTableStructure({ connectionId, database, table });
    },
    [],
  );

  const handleOpenView = useCallback((connectionId: string, database: string, view: string): void => {
    useConnectionStore.getState().selectConnection(connectionId);
    useConnectionStore.getState().setSelectedDatabase(connectionId, database);
    useTabStore.getState().openTableData({ connectionId, database, table: view });
  }, []);

  const handleRefreshConnection = useCallback(
    async (connectionId: string): Promise<void> => {
      invalidateConnection(connectionId);
      const status = useConnectionStore.getState().statuses[connectionId] ?? "disconnected";
      if (status === "connected") {
        await loadDatabases(connectionId);
        if (!mountedRef.current) return;
        const cache = useConnectionStore.getState().caches[connectionId];
        if (cache?.databases) {
          const expanded = cache.databases
            .map((database) => database.name)
            .filter((database) => useConnectionStore.getState().expandedNodes[`db:${connectionId}:${database}`]);
          const queue = [...expanded];
          const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
            while (queue.length > 0) {
              const database = queue.shift();
              if (!database) break;
              await loadDatabaseObjects(connectionId, database);
            }
          });
          await Promise.all(workers);
        }
      }
    },
    [invalidateConnection, loadDatabaseObjects, loadDatabases],
  );

  const handleRefreshAllObjects = useCallback(async (): Promise<void> => {
    if (refreshingAllRef.current) return;
    refreshingAllRef.current = true;
    setRefreshingAll(true);
    try {
      const queue = connections
        .filter((connection) => (useConnectionStore.getState().statuses[connection.id] ?? "disconnected") === "connected")
        .map((connection) => connection.id);
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length > 0) {
          const connectionId = queue.shift();
          if (!connectionId) break;
          await handleRefreshConnection(connectionId);
        }
      });
      await Promise.all(workers);
    } finally {
      refreshingAllRef.current = false;
      if (mountedRef.current) setRefreshingAll(false);
    }
  }, [connections, handleRefreshConnection]);

  const handleRefreshSchema = useCallback(
    async (connectionId: string, database: string): Promise<void> => {
      await loadDatabaseObjects(connectionId, database);
    },
    [loadDatabaseObjects],
  );

  const handleCopy = (text: string, label = "已复制"): void => {
    void navigator.clipboard?.writeText(text);
    useAppStore.getState().pushToast({ kind: "success", title: label, message: text.slice(0, 90) });
  };

  const copyCreateDdl = async (connectionId: string, database: string, table: string): Promise<void> => {
    try {
      const structure = await ipc.getTableStructure({ connectionId, schema: database, table });
      const ddl = structure.createStatement ?? `-- ${database}.${table} 无 DDL`;
      handleCopy(ddl, "建表 DDL 已复制");
    } catch (error: unknown) {
      reportIpcError(error, "读取建表 DDL 失败");
    }
  };

  const handleCreateDatabase = async (): Promise<void> => {
    if (!createDbTarget || !createDbName.trim()) return;
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(createDbName.trim())) {
      useAppStore.getState().pushToast({ kind: "warning", title: "数据库名称无效", message: "只能包含字母、数字、下划线和 $，且不能以数字开头" });
      return;
    }
    setCreatingDb(true);
    try {
      const database = await ipc.createDatabase({
        connectionId: createDbTarget,
        name: createDbName.trim(),
        charset: createDbCharset,
        collation: createDbCollation,
      });
      await loadDatabases(createDbTarget);
      if (!mountedRef.current) return;
      useAppStore.getState().pushToast({ kind: "success", title: "数据库已创建", message: database.name });
      setCreateDbTarget(null);
      setCreateDbName("");
    } catch (error: unknown) {
      reportIpcError(error, "创建数据库失败");
    } finally {
      setCreatingDb(false);
    }
  };

  const handleDrop = async (): Promise<void> => {
    if (!dropTarget) return;
    setDropping(true);
    try {
      if (dropTarget.kind === "database") {
        await ipc.dropDatabase({ connectionId: dropTarget.connectionId, database: dropTarget.database });
        for (const key of Object.keys(schemaRequestSerials.current)) {
          if (key.startsWith(`${dropTarget.connectionId}:${dropTarget.database}`)) {
            schemaRequestSerials.current[key] = (schemaRequestSerials.current[key] ?? 0) + 1;
          }
        }
        setLoadingKeys((previous) => {
          const next = new Set(previous);
          for (const key of Array.from(next)) {
            if (key.startsWith(`schema:${dropTarget.connectionId}:${dropTarget.database}`)) next.delete(key);
          }
          return next;
        });
        useConnectionStore.getState().invalidateConnection(dropTarget.connectionId);
        if (useConnectionStore.getState().selectedDatabase[dropTarget.connectionId] === dropTarget.database) {
          useConnectionStore.getState().setSelectedDatabase(dropTarget.connectionId, null);
        }
        useTabStore.getState().closeTabsForDatabase(dropTarget.connectionId, dropTarget.database);
        await loadDatabases(dropTarget.connectionId);
      } else {
        await ipc.dropTable({ connectionId: dropTarget.connectionId, schema: dropTarget.database, table: dropTarget.table ?? dropTarget.name });
        invalidateSchema(dropTarget.connectionId, dropTarget.database);
        await loadDatabaseObjects(dropTarget.connectionId, dropTarget.database);
      }
      if (!mountedRef.current) return;
      useAppStore.getState().pushToast({ kind: "success", title: "已删除", message: dropTarget.name });
      setDropTarget(null);
      setDropConfirmText("");
    } catch (error: unknown) {
      reportIpcError(error, "删除失败");
    } finally {
      setDropping(false);
    }
  };

  const openMenu = useCallback((event: React.MouseEvent, state: Omit<MenuState, "x" | "y">): void => {
    event.preventDefault();
    event.stopPropagation();
    const x = Math.min(event.clientX, Math.max(8, window.innerWidth - MENU_WIDTH - 8));
    const y = Math.min(event.clientY, Math.max(8, window.innerHeight - 120));
    setMenu({ ...state, x, y });
  }, []);

  useEffect(() => {
    if (!menu) return;
    const frame = window.requestAnimationFrame(() => {
      const element = menuRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      setMenu((current) => {
        if (!current) return null;
        const nextX = Math.max(8, Math.min(current.x, window.innerWidth - rect.width - 8));
        const nextY = Math.max(8, Math.min(current.y, window.innerHeight - rect.height - 8));
        if (nextX === current.x && nextY === current.y) return current;
        return { ...current, x: nextX, y: nextY };
      });
      const firstItem = element.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
      firstItem?.focus();
    });
    const close = (): void => setMenu(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        close();
        return;
      }
      const element = menuRef.current;
      if (!element) return;
      if (event.key === "Enter" || event.key === " ") {
        const active = document.activeElement as HTMLButtonElement | null;
        if (active?.getAttribute("role") === "menuitem" && !active.disabled) {
          event.preventDefault();
          active.click();
        }
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
      const items = Array.from(element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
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
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const filteredConnections = useMemo(() => {
    const query = filterQuery.trim().toLowerCase();
    if (!query) return connections;
    return connections.filter((connection) => {
      if (`${connection.name} ${connection.host} ${connection.username}`.toLowerCase().includes(query)) return true;
      const cache = caches[connection.id];
      if (!cache) return false;
      const databaseMatches = cache.databases?.some((database) => database.name.toLowerCase().includes(query));
      if (databaseMatches) return true;
      return Object.values(cache.tables).some((tables) => tables.some((table) => table.name.toLowerCase().includes(query)));
    });
  }, [caches, connections, filterQuery]);

  const menuItems: MenuItem[] = useMemo(() => {
    if (!menu) return [];
    const { kind, connectionId, database, name } = menu;
    const connection = connections.find((item) => item.id === connectionId);
    const isConnected = (statuses[connectionId] ?? "disconnected") === "connected";
    const readOnly = Boolean(connection?.readOnly);
    if (kind === "connection") {
      return [
        {
          label: isConnected ? "断开连接" : "连接",
          icon: isConnected ? <Unplug size={13} /> : <Plug size={13} />,
          action: () => void toggleConnection(connectionId),
        },
        { label: "编辑连接", icon: <Edit3 size={13} />, action: () => {
          if (connection) setConnectionModal({ open: true, mode: "edit", connection });
        } },
        { label: "复制连接", icon: <Copy size={13} />, action: () => {
          if (connection) setConnectionModal({ open: true, mode: "duplicate", connection });
        } },
        { label: "新建数据库", icon: <FolderPlus size={13} />, disabled: readOnly, action: () => setCreateDbTarget(connectionId) },
        {
          label: "新建查询",
          icon: <Terminal size={13} />,
          action: () =>
            openQuery(
              connectionId,
              useConnectionStore.getState().selectedDatabase[connectionId] ?? connection?.database ?? null,
            ),
        },
        { label: "刷新", icon: <RefreshCw size={13} />, action: () => void handleRefreshConnection(connectionId) },
        {
          label: "删除连接",
          icon: <Trash2 size={13} />,
          danger: true,
          dividerBefore: true,
          action: () => {
            void ipc.deleteConnection({ id: connectionId }).then(async () => {
              connectionRequestSerials.current[connectionId] = (connectionRequestSerials.current[connectionId] ?? 0) + 1;
              databaseRequestSerials.current[connectionId] = (databaseRequestSerials.current[connectionId] ?? 0) + 1;
              for (const key of Object.keys(schemaRequestSerials.current)) {
                if (key.startsWith(`${connectionId}:`)) schemaRequestSerials.current[key] = (schemaRequestSerials.current[key] ?? 0) + 1;
              }
              setLoadingKeys((previous) => {
                const next = new Set(previous);
                for (const key of Array.from(next)) {
                  if (key === `conn:${connectionId}` || key === `db:${connectionId}` || key.startsWith(`schema:${connectionId}:`)) next.delete(key);
                }
                return next;
              });
              useTabStore.getState().closeTabsForConnection(connectionId);
              clearAutocompleteCache(connectionId);
              removeConnection(connectionId);
              const list = await ipc.listConnections();
              setConnections(list);
              if (!useConnectionStore.getState().selectedConnectionId && list[0]) {
                useConnectionStore.getState().selectConnection(list[0].id);
              }
              useAppStore.getState().pushToast({ kind: "success", title: "连接已删除", message: connection?.name });
            }).catch((error: unknown) => reportIpcError(error, "删除连接失败"));
          },
        },
      ];
    }
    if (kind === "database") {
      return [
        { label: "新建查询", icon: <Terminal size={13} />, action: () => openQuery(connectionId, database ?? null) },
        { label: "新建表", icon: <Plus size={13} />, disabled: readOnly, action: () => onCreateTable(connectionId, database ?? "") },
        { label: "刷新", icon: <RefreshCw size={13} />, action: () => void handleRefreshSchema(connectionId, database ?? "") },
        {
          label: "删除数据库",
          icon: <Trash2 size={13} />,
          danger: true,
          disabled: readOnly,
          dividerBefore: true,
          action: () => {
            if (!database) return;
            setDropConfirmText("");
            setDropTarget({ kind: "database", connectionId, database, name: database });
          },
        },
      ];
    }
    if (kind === "table") {
      const tableName = name ?? "";
      const db = database ?? "";
      return [
        { label: "打开表数据", icon: <Table2 size={13} />, action: () => useTabStore.getState().openTableData({ connectionId, database: db, table: tableName }) },
        { label: "设计 / 查看表结构", icon: <Columns3 size={13} />, action: () => useTabStore.getState().openTableStructure({ connectionId, database: db, table: tableName }) },
        { label: "新建查询", icon: <Terminal size={13} />, action: () => openQuery(connectionId, db, `SELECT *\nFROM \`${tableName}\`\nLIMIT 100;`) },
        { label: "复制表名", icon: <Copy size={13} />, action: () => handleCopy(tableName, "表名已复制") },
        { label: "复制建表 DDL", icon: <FileCode2 size={13} />, action: () => void copyCreateDdl(connectionId, db, tableName) },
        { label: "刷新", icon: <RefreshCw size={13} />, action: () => void handleRefreshSchema(connectionId, db) },
        {
          label: "删除表",
          icon: <Trash2 size={13} />,
          danger: true,
          disabled: readOnly,
          dividerBefore: true,
          action: () => {
            setDropConfirmText("");
            setDropTarget({ kind: "table", connectionId, database: db, table: tableName, name: tableName });
          },
        },
      ];
    }
    if (kind === "view") {
      const viewName = name ?? "";
      const db = database ?? "";
      return [
        { label: "打开视图数据", icon: <Table2 size={13} />, action: () => useTabStore.getState().openTableData({ connectionId, database: db, table: viewName }) },
        { label: "复制名称", icon: <Copy size={13} />, action: () => handleCopy(viewName, "视图名已复制") },
        {
          label: "删除视图",
          icon: <Trash2 size={13} />,
          danger: true,
          disabled: readOnly,
          dividerBefore: true,
          action: () => {
            setDropConfirmText("");
            setDropTarget({ kind: "view", connectionId, database: db, table: viewName, name: viewName });
          },
        },
      ];
    }
    return [{ label: "新建查询", icon: <Terminal size={13} />, action: () => openQuery(connectionId, database ?? null) }];
  }, [connections, handleRefreshConnection, handleRefreshSchema, menu, nextConnectionRequest, nextDatabaseRequest, onCreateTable, openQuery, removeConnection, selectedConnectionId, setConnections, statuses, toggleConnection]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-testid="object-explorer">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-2.5">
        <div className="relative min-w-0 flex-1">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            aria-label="筛选对象"
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            placeholder="筛选连接、数据库、表…"
            className="h-7 w-full rounded-md border border-line bg-app pl-7 pr-7 text-[11px] text-ink outline-none placeholder:text-muted/60 focus:border-accent focus:ring-2 focus:ring-accent/15"
          />
          {filterQuery ? (
            <button type="button" aria-label="清除筛选" onClick={() => setFilterQuery("")} className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:bg-raised hover:text-ink">
              <X size={12} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="刷新对象浏览器"
          title="刷新"
          disabled={refreshingAll}
          onClick={() => void handleRefreshAllObjects()}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-raised hover:text-ink disabled:cursor-wait disabled:opacity-50"
        >
          <RefreshCw size={13} className={cn(refreshingAll && "animate-spin")} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto py-1.5" onClick={() => setMenu(null)}>
        {filteredConnections.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <Database size={22} className="mx-auto mb-2 text-muted/40" />
            <p className="text-xs text-muted">{filterQuery ? "没有匹配的对象" : "还没有连接"}</p>
            {!filterQuery ? (
              <Button className="mt-3" size="xs" variant="primary" icon={<Plus size={12} />} onClick={() => setConnectionModal({ open: true, mode: "create", connection: null })}>
                新建连接
              </Button>
            ) : null}
          </div>
        ) : (
          filteredConnections.map((connection) => {
            const status = statuses[connection.id] ?? "disconnected";
            const connKey = `conn:${connection.id}`;
            const isExpanded = Boolean(expanded[connKey]) || (Boolean(filterQuery) && Boolean(caches[connection.id]?.databases));
            const cache = caches[connection.id];
            const statusLabel = status === "connected" ? "已连接" : status === "connecting" ? "连接中" : status === "error" ? "错误" : "未连接";
            return (
              <div key={connection.id} data-testid={`connection-node-${connection.id}`}>
                <div
                  role="treeitem"
                  aria-expanded={isExpanded}
                  tabIndex={0}
                  data-testid={`connection-row-${connection.id}`}
                  onDoubleClick={() => {
                    if (status === "connected") void toggleConnectionNode(connection.id);
                    else void connect(connection.id, true);
                  }}
                  onContextMenu={(event) => openMenu(event, { kind: "connection", connectionId: connection.id })}
                  onClick={(event) => {
                    event.stopPropagation();
                    useConnectionStore.getState().selectConnection(connection.id);
                  }}
                  className={cn(
                    "group mx-1.5 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-ink hover:bg-raised",
                    selectedConnectionId === connection.id && "bg-accent/[0.07]",
                  )}
                >
                  <button
                    type="button"
                    aria-label={`展开 ${connection.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      void toggleConnectionNode(connection.id);
                    }}
                    className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-muted hover:text-ink"
                  >
                    {status === "connecting" ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : isExpanded ? (
                      <ChevronDown size={13} />
                    ) : (
                      <ChevronRight size={13} />
                    )}
                  </button>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: connection.color ?? "#64748b" }} />
                  <Server size={13} data-testid={`connection-icon-${connection.id}`} className="shrink-0 text-blue-500" />
                  <span className="min-w-0 flex-1 truncate font-medium">{connection.name}</span>
                  <span
                    data-testid={`connection-status-${connection.id}`}
                    title={statusLabel}
                    className={cn(
                      "shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-medium",
                      status === "connected" && "bg-success/15 text-success",
                      status === "connecting" && "bg-warning/15 text-warning",
                      status === "error" && "bg-danger/15 text-danger",
                      status === "disconnected" && "bg-raised text-muted/80",
                    )}
                  >
                    {statusLabel}
                  </span>
                  <button
                    type="button"
                    aria-label={status === "connected" ? `断开 ${connection.name}` : `连接 ${connection.name}`}
                    title={status === "connected" ? "断开连接" : "连接"}
                    onClick={(event) => {
                      event.stopPropagation();
                      void toggleConnection(connection.id);
                    }}
                    className="hidden shrink-0 rounded p-1 text-muted hover:bg-surface hover:text-ink group-hover:inline-flex"
                  >
                    {status === "connected" ? <Unplug size={12} /> : <Plug size={12} />}
                  </button>
                </div>

                {isExpanded ? (
                  <div className="ml-2 border-l border-line/60 pl-1">
                    {!cache?.databases ? (
                      <div className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] text-muted">
                        <Loader2 size={11} className="animate-spin" /> 加载数据库…
                      </div>
                    ) : (
                      cache.databases
                        .map((database) => ({
                          database,
                          visibility: databaseVisibility(database.name, cache, filterQuery),
                        }))
                        .filter((entry) => entry.visibility.visible)
                        .map(({ database, visibility }) => {
                          const dbKey = `db:${connection.id}:${database.name}`;
                          const dbOpen = Boolean(expanded[dbKey]) || visibility.hasMatchingChild;
                          const dbLoading = loadingKeys.has(`schema:${connection.id}:${database.name}`);
                          return (
                            <div key={database.name}>
                              <DatabaseNode
                                connectionId={connection.id}
                                database={database}
                                selected={
                                  selectedConnectionId === connection.id &&
                                  selectedDatabase[connection.id] === database.name
                                }
                                expanded={dbOpen}
                                loading={dbLoading}
                                filterQuery={filterQuery}
                                cache={cache}
                                onToggle={handleToggleDatabase}
                                onContextMenu={openMenu}
                                onOpenTable={handleOpenTable}
                                onOpenView={handleOpenView}
                              />
                            </div>
                          );
                        })
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {menu ? (
        <div
          ref={menuRef}
          role="menu"
          data-testid="context-menu"
          style={{ left: menu.x, top: menu.y, width: MENU_WIDTH }}
          className="fixed z-[120] rounded-lg border border-line bg-surface p-1 text-ink shadow-2xl"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {menuItems.map((item) => (
            <div key={item.label}>
              {item.dividerBefore ? <div className="my-1 border-t border-line" /> : null}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                title={item.disabled ? "只读连接不允许执行写操作" : undefined}
                onClick={() => {
                  if (item.disabled) return;
                  setMenu(null);
                  item.action();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  if (item.disabled) return;
                  setMenu(null);
                  item.action();
                }}
                className={cn(
                  "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-35",
                  item.danger ? "text-danger hover:bg-danger/10" : "text-ink hover:bg-raised",
                )}
              >
                <span className="shrink-0 opacity-80">{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <ConnectionModal
        open={connectionModal.open}
        mode={connectionModal.mode}
        connection={connectionModal.connection}
        onClose={() => setConnectionModal({ open: false, mode: "create", connection: null })}
      />

      <Modal
        open={Boolean(createDbTarget)}
        title="新建数据库"
        subtitle="使用 utf8mb4 安全存储 CJK 与 Emoji"
        onClose={() => setCreateDbTarget(null)}
        widthClass="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateDbTarget(null)}>取消</Button>
            <Button variant="primary" disabled={!createDbName.trim() || creatingDb} onClick={() => void handleCreateDatabase()}>
              {creatingDb ? "创建中…" : "创建数据库"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium text-muted">数据库名称</span>
            <input
              autoFocus
              aria-label="数据库名称"
              value={createDbName}
              onChange={(event) => setCreateDbName(event.target.value)}
              placeholder="my_new_database"
              className="h-9 w-full rounded-md border border-line bg-app px-3 font-mono text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium text-muted">字符集</span>
            <select
              aria-label="字符集"
              value={createDbCharset}
              onChange={(event) => {
                const next = event.target.value;
                setCreateDbCharset(next);
                setCreateDbCollation(defaultCollationForCharset(next));
              }}
              className="h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none focus:border-accent"
            >
              {Object.keys(CHARSET_COLLATIONS).map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium text-muted">排序规则</span>
            <select
              aria-label="排序规则"
              value={createDbCollation}
              onChange={(event) => setCreateDbCollation(event.target.value)}
              className="h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none focus:border-accent"
            >
              {(CHARSET_COLLATIONS[createDbCharset] ?? []).map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(dropTarget)}
        title={dropTarget?.kind === "database" ? "删除数据库" : dropTarget?.kind === "view" ? "删除视图" : "删除表"}
        message={`此操作将永久删除 ${dropTarget?.database ?? ""}.${dropTarget?.name ?? ""} 及其数据，且无法撤销。`}
        confirmLabel="永久删除"
        requireText={dropTarget?.name}
        inputValue={dropConfirmText}
        onInputChange={setDropConfirmText}
        busy={dropping}
        onCancel={() => {
          setDropTarget(null);
          setDropConfirmText("");
        }}
        onConfirm={() => void handleDrop()}
      />
    </div>
  );
}

type SchemaCacheEntry = NonNullable<ReturnType<typeof useConnectionStore.getState>["caches"][string]>;

interface DatabaseVisibility {
  visible: boolean;
  hasMatchingChild: boolean;
}

/**
 * One pass over a database's objects instead of two (`isDatabaseVisible` plus
 * `hasMatchingChild` used to scan every table, view and routine twice per
 * database on every keystroke).
 */
function databaseVisibility(database: string, cache: SchemaCacheEntry, query: string): DatabaseVisibility {
  const q = query.trim().toLowerCase();
  if (!q) return { visible: true, hasMatchingChild: false };
  if (database.toLowerCase().includes(q)) return { visible: true, hasMatchingChild: false };
  const hasMatch =
    (cache.tables[database] ?? []).some((table) => table.name.toLowerCase().includes(q)) ||
    (cache.views[database] ?? []).some((view) => view.name.toLowerCase().includes(q)) ||
    (cache.routines[database] ?? []).some((routine) => routine.name.toLowerCase().includes(q));
  return { visible: hasMatch, hasMatchingChild: hasMatch };
}

interface DatabaseNodeProps {
  connectionId: string;
  database: DatabaseInfo;
  selected: boolean;
  expanded: boolean;
  loading: boolean;
  filterQuery: string;
  cache: SchemaCacheEntry;
  onToggle: (connectionId: string, database: string) => void;
  onOpenTable: (connectionId: string, database: string, table: string, mode: "data" | "structure") => void;
  onOpenView: (connectionId: string, database: string, view: string) => void;
  onContextMenu: (event: React.MouseEvent, target: { kind: "database" | "table" | "view" | "routine"; connectionId: string; database: string; name: string }) => void;
}

const DatabaseNode = memo(function DatabaseNode({
  connectionId,
  database,
  selected,
  expanded,
  loading,
  filterQuery,
  cache,
  onToggle,
  onOpenTable,
  onOpenView,
  onContextMenu,
}: DatabaseNodeProps) {
  const q = filterQuery.trim().toLowerCase();
  const tables = (cache.tables[database.name] ?? []).filter((table) => !q || table.name.toLowerCase().includes(q));
  const views = (cache.views[database.name] ?? []).filter((view) => !q || view.name.toLowerCase().includes(q));
  const routines = (cache.routines[database.name] ?? []).filter((routine) => !q || routine.name.toLowerCase().includes(q));
  const schemaLoaded = Array.isArray(cache.tables[database.name]);

  return (
    <div data-testid={`database-node-${database.name}`}>
      <div
        role="treeitem"
        aria-expanded={expanded}
        aria-selected={selected}
        data-selected={selected ? "true" : "false"}
        data-testid={`database-row-${database.name}`}
        onClick={(event) => {
          event.stopPropagation();
          useConnectionStore.getState().selectConnection(connectionId);
          useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
          onToggle(connectionId, database.name);
        }}
        onContextMenu={(event) => {
          useConnectionStore.getState().selectConnection(connectionId);
          useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
          onContextMenu(event, { kind: "database", connectionId, database: database.name, name: database.name });
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
          useConnectionStore.getState().selectConnection(connectionId);
          useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
          onToggle(connectionId, database.name);
        }}
        className={cn(
          "mx-1 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-ink hover:bg-raised",
          selected && "bg-accent/[0.07]",
        )}
      >
        <span className="flex h-5 w-4 shrink-0 items-center justify-center text-muted">
          {loading ? <Loader2 size={12} className="animate-spin" /> : expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
        <Database size={13} data-testid={`database-icon-${database.name}`} className="shrink-0 text-green-600" />
        <span className="min-w-0 flex-1 truncate">{database.name}</span>
        {database.tableCount !== undefined && database.tableCount !== null ? (
          <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 font-mono text-[9px] text-muted">{database.tableCount}</span>
        ) : null}
      </div>

      {expanded ? (
        <div className="ml-3 border-l border-line/50 pl-1">
          {loading && !schemaLoaded ? (
            <div className="flex items-center gap-1.5 px-3 py-1 text-[11px] text-muted">
              <Loader2 size={11} className="animate-spin" /> 加载对象…
            </div>
          ) : (
            <>
              {tables.length > 0 ? <GroupLabel label="表" count={tables.length} /> : null}
              {tables.map((table) => (
                <div
                  key={table.name}
                  role="treeitem"
                  data-testid={`table-row-${table.name}`}
                  title={`${table.engine ?? "InnoDB"} · ${formatNumber(table.rowCount)} 行 · ${table.comment || "无注释"}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenTable(connectionId, database.name, table.name, "data");
                  }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                    onOpenTable(connectionId, database.name, table.name, "data");
                  }}
                  onContextMenu={(event) => {
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                    onContextMenu(event, { kind: "table", connectionId, database: database.name, name: table.name });
                  }}
                  className="mx-1 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-ink hover:bg-raised"
                >
                  <span className="w-4 shrink-0" />
                  <Table2 size={13} data-testid={`table-icon-${table.name}`} className="shrink-0 text-slate-500" />
                  <span className="min-w-0 flex-1 truncate">{table.name}</span>
                  {table.rowCount !== undefined && table.rowCount !== null ? (
                    <span className="shrink-0 font-mono text-[9px] text-muted/80">{formatNumber(table.rowCount)}</span>
                  ) : null}
                </div>
              ))}
              {views.length > 0 ? <GroupLabel label="视图" count={views.length} /> : null}
              {views.map((view) => (
                <div
                  key={view.name}
                  role="treeitem"
                  data-testid={`view-row-${view.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenView(connectionId, database.name, view.name);
                  }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                    onOpenView(connectionId, database.name, view.name);
                  }}
                  onContextMenu={(event) => {
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                    onContextMenu(event, { kind: "view", connectionId, database: database.name, name: view.name });
                  }}
                  className="mx-1 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-ink hover:bg-raised"
                >
                  <span className="w-4 shrink-0" />
                  <Columns3 size={13} className="shrink-0 text-violet-500" />
                  <span className="min-w-0 flex-1 truncate">{view.name}</span>
                  {view.isUpdatable ? <span className="shrink-0 rounded bg-success/10 px-1 py-0.5 text-[8px] text-success">RW</span> : null}
                </div>
              ))}
              {routines.length > 0 ? <GroupLabel label="存储过程 / 函数" count={routines.length} /> : null}
              {routines.map((routine) => (
                <div
                  key={`${routine.kind}-${routine.name}`}
                  role="treeitem"
                  title={routine.comment ?? routine.name}
                  onContextMenu={(event) => {
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                    onContextMenu(event, { kind: "routine", connectionId, database: database.name, name: routine.name });
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                  }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    useConnectionStore.getState().selectConnection(connectionId);
                    useConnectionStore.getState().setSelectedDatabase(connectionId, database.name);
                  }}
                  className="mx-1 flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-ink hover:bg-raised"
                >
                  <span className="w-4 shrink-0" />
                  <FileCode2 size={13} className="shrink-0 text-amber-500" />
                  <span className="min-w-0 flex-1 truncate">{routine.name}</span>
                  <span className="shrink-0 font-mono text-[8px] uppercase text-muted/70">{routine.kind === "procedure" ? "PROC" : "FUNC"}</span>
                </div>
              ))}
              {tables.length === 0 && views.length === 0 && routines.length === 0 && schemaLoaded ? (
                <div className="px-4 py-1.5 text-[11px] text-muted">此数据库中暂无对象</div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
});

function GroupLabel({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted/80">
      <span>{label}</span>
      <span className="font-mono text-[9px] opacity-70">{count}</span>
    </div>
  );
}

export default ObjectExplorer;
