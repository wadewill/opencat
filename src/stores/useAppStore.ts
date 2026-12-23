import { create } from "zustand";

export type Theme = "light" | "dark";

export interface ToastItem {
  id: string;
  kind: "success" | "error" | "info" | "warning";
  title: string;
  message?: string;
  code?: string;
  mysqlErrno?: number;
  sqlState?: string;
}

export interface ActivityLogItem {
  id: string;
  timestamp: string;
  kind: "query" | "mutation" | "connection" | "export" | "error";
  title: string;
  sql?: string;
  durationMs?: number;
  affectedRows?: number;
  success: boolean;
  errorCode?: string;
  errorMessage?: string;
  mysqlErrno?: number;
  sqlState?: string;
}

interface AppState {
  theme: Theme;
  sidebarWidth: number;
  logDrawerHeight: number;
  logDrawerOpen: boolean;
  toasts: ToastItem[];
  activityLogs: ActivityLogItem[];
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setSidebarWidth: (width: number) => void;
  setLogDrawerHeight: (height: number) => void;
  setLogDrawerOpen: (open: boolean) => void;
  toggleLogDrawer: () => void;
  pushToast: (toast: Omit<ToastItem, "id">) => string;
  dismissToast: (id: string) => void;
  addActivity: (item: Omit<ActivityLogItem, "id" | "timestamp">) => void;
  clearActivities: () => void;
}

const THEME_KEY = "opencat.theme";
const SIDEBAR_WIDTH_KEY = "opencat.sidebarWidth";
const LOG_HEIGHT_KEY = "opencat.logDrawerHeight";

function readStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Persistence is best-effort when storage is unavailable.
  }
}

export function getInitialTheme(): Theme {
  const stored = readStorage(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function initialSidebarWidth(): number {
  const stored = Number(readStorage(SIDEBAR_WIDTH_KEY));
  return Number.isFinite(stored) && stored >= 220 && stored <= 520 ? stored : 280;
}

function initialLogHeight(): number {
  const stored = Number(readStorage(LOG_HEIGHT_KEY));
  return Number.isFinite(stored) && stored >= 120 && stored <= 480 ? stored : 184;
}

export const ACTIVITY_SQL_MAX_LENGTH = 2_000;

function truncateActivitySql(sql: string): string {
  return sql.length > ACTIVITY_SQL_MAX_LENGTH
    ? `${sql.slice(0, ACTIVITY_SQL_MAX_LENGTH - 1)}…`
    : sql;
}

let toastCounter = 0;

export const useAppStore = create<AppState>((set, get) => ({
  theme: getInitialTheme(),
  sidebarWidth: initialSidebarWidth(),
  logDrawerHeight: initialLogHeight(),
  logDrawerOpen: false,
  toasts: [],
  activityLogs: [],
  setTheme: (theme) => {
    writeStorage(THEME_KEY, theme);
    if (typeof document !== "undefined") document.documentElement.dataset.theme = theme;
    set({ theme });
  },
  toggleTheme: () => {
    const next: Theme = get().theme === "light" ? "dark" : "light";
    get().setTheme(next);
  },
  setSidebarWidth: (width) => {
    const clamped = Math.max(220, Math.min(520, Math.round(width)));
    writeStorage(SIDEBAR_WIDTH_KEY, String(clamped));
    set({ sidebarWidth: clamped });
  },
  setLogDrawerHeight: (height) => {
    const clamped = Math.max(120, Math.min(480, Math.round(height)));
    writeStorage(LOG_HEIGHT_KEY, String(clamped));
    set({ logDrawerHeight: clamped });
  },
  setLogDrawerOpen: (open) => set({ logDrawerOpen: open }),
  toggleLogDrawer: () => set((state) => ({ logDrawerOpen: !state.logDrawerOpen })),
  pushToast: (toast) => {
    toastCounter += 1;
    const id = `toast-${Date.now()}-${toastCounter}`;
    set((state) => ({ toasts: [...state.toasts.slice(-3), { ...toast, id }] }));
    return id;
  },
  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  addActivity: (item) => {
    const entry: ActivityLogItem = {
      ...item,
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      ...(item.sql !== undefined ? { sql: truncateActivitySql(item.sql) } : {}),
    };
    set((state) => ({ activityLogs: [entry, ...state.activityLogs].slice(0, 200) }));
  },
  clearActivities: () => set({ activityLogs: [] }),
}));

export function syncInitialTheme(): void {
  const theme = getInitialTheme();
  if (typeof document !== "undefined") document.documentElement.dataset.theme = theme;
}

export function reportIpcError(
  error: unknown,
  context: string,
  extra?: { sql?: string; durationMs?: number; affectedRows?: number },
): void {
  const appError =
    typeof error === "object" && error !== null && "code" in error && "message" in error
      ? (error as { code?: string; message?: string; mysqlErrno?: number; sqlState?: string })
      : { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) };
  const code = appError.code ?? "INTERNAL";
  const message = appError.message ?? "Unexpected error";
  useAppStore.getState().pushToast({
    kind: "error",
    title: context,
    message,
    code,
    mysqlErrno: appError.mysqlErrno,
    sqlState: appError.sqlState,
  });
  useAppStore.getState().addActivity({
    kind: "error",
    title: context,
    success: false,
    errorCode: code,
    errorMessage: message,
    mysqlErrno: appError.mysqlErrno,
    sqlState: appError.sqlState,
    ...extra,
  });
}
