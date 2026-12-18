import { invoke } from "@tauri-apps/api/core";

import {
  APP_ERROR_CODES,
  type AppError,
  type CommandName,
  type CommandRequest,
  type CommandResponse,
} from "../types/ipc";

export type IpcTransport = <K extends CommandName>(
  command: K,
  request: CommandRequest<K>,
) => Promise<CommandResponse<K>>;

export type MockHandler = (command: CommandName, request: unknown) => unknown;

export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
}

export function isAppError(value: unknown): value is AppError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<AppError>;
  return (
    typeof candidate.code === "string" &&
    (APP_ERROR_CODES as readonly string[]).includes(candidate.code) &&
    typeof candidate.message === "string"
  );
}

export function normalizeAppError(error: unknown): AppError {
  if (isAppError(error)) {
    return error;
  }
  if (typeof error === "string") {
    return { code: "INTERNAL", message: error };
  }
  if (error instanceof Error) {
    return { code: "INTERNAL", message: error.message || "Unexpected application error" };
  }
  return { code: "INTERNAL", message: "Unexpected application error" };
}

export class IpcError extends Error {
  readonly code: AppError["code"];
  readonly mysqlErrno?: number;
  readonly sqlState?: string;

  constructor(error: AppError) {
    super(error.message);
    this.name = "IpcError";
    this.code = error.code;
    this.mysqlErrno = error.mysqlErrno;
    this.sqlState = error.sqlState;
  }

  toAppError(): AppError {
    return {
      code: this.code,
      message: this.message,
      ...(this.mysqlErrno !== undefined ? { mysqlErrno: this.mysqlErrno } : {}),
      ...(this.sqlState !== undefined ? { sqlState: this.sqlState } : {}),
    };
  }
}

export const tauriTransport: IpcTransport = async <K extends CommandName>(
  command: K,
  request: CommandRequest<K>,
): Promise<CommandResponse<K>> => {
  if (!isTauriRuntime()) {
    throw new IpcError({
      code: "INTERNAL",
      message: `Tauri runtime is unavailable while invoking "${command}"`,
    });
  }
  return invoke<CommandResponse<K>>(command, request === undefined ? undefined : { request });
};

let activeTransport: IpcTransport = tauriTransport;
let mockHandler: MockHandler | null = null;

export function setIpcTransport(transport: IpcTransport): void {
  activeTransport = transport;
}

export function resetIpcTransport(): void {
  activeTransport = tauriTransport;
  mockHandler = null;
}

export function setMockIpcHandler(handler: MockHandler | null): void {
  mockHandler = handler;
  activeTransport = handler ? mockTransport : tauriTransport;
}

export const mockTransport: IpcTransport = async <K extends CommandName>(
  command: K,
  request: CommandRequest<K>,
): Promise<CommandResponse<K>> => {
  if (!mockHandler) {
    throw new IpcError({
      code: "NOT_IMPLEMENTED",
      message: `No mock handler installed for "${command}"`,
    });
  }
  const result = await mockHandler(command, request);
  return result as CommandResponse<K>;
};

export async function callCommand<K extends CommandName>(
  command: K,
  request: CommandRequest<K>,
): Promise<CommandResponse<K>> {
  try {
    return await activeTransport(command, request);
  } catch (error) {
    throw new IpcError(normalizeAppError(error));
  }
}

export const ipc = {
  saveConnection: (request: CommandRequest<"save_connection">) =>
    callCommand("save_connection", request),
  listConnections: () => callCommand("list_connections", undefined),
  getConnection: (request: CommandRequest<"get_connection">) =>
    callCommand("get_connection", request),
  deleteConnection: (request: CommandRequest<"delete_connection">) =>
    callCommand("delete_connection", request),
  testConnection: (request: CommandRequest<"test_connection">) =>
    callCommand("test_connection", request),
  connectConnection: (request: CommandRequest<"connect_connection">) =>
    callCommand("connect_connection", request),
  disconnectConnection: (request: CommandRequest<"disconnect_connection">) =>
    callCommand("disconnect_connection", request),
  getConnectionStatus: (request: CommandRequest<"get_connection_status">) =>
    callCommand("get_connection_status", request),
  listDatabases: (request: CommandRequest<"list_databases">) =>
    callCommand("list_databases", request),
  createDatabase: (request: CommandRequest<"create_database">) =>
    callCommand("create_database", request),
  dropDatabase: (request: CommandRequest<"drop_database">) =>
    callCommand("drop_database", request),
  listTables: (request: CommandRequest<"list_tables">) => callCommand("list_tables", request),
  listViews: (request: CommandRequest<"list_views">) => callCommand("list_views", request),
  listRoutines: (request: CommandRequest<"list_routines">) =>
    callCommand("list_routines", request),
  getTableStructure: (request: CommandRequest<"get_table_structure">) =>
    callCommand("get_table_structure", request),
  createTable: (request: CommandRequest<"create_table">) => callCommand("create_table", request),
  alterTable: (request: CommandRequest<"alter_table">) => callCommand("alter_table", request),
  dropTable: (request: CommandRequest<"drop_table">) => callCommand("drop_table", request),
  executeMultiQuery: (request: CommandRequest<"execute_multi_query">) =>
    callCommand("execute_multi_query", request),
  cancelQuery: (request: CommandRequest<"cancel_query">) => callCommand("cancel_query", request),
  fetchTableData: (request: CommandRequest<"fetch_table_data">) =>
    callCommand("fetch_table_data", request),
  applyTableChanges: (request: CommandRequest<"apply_table_changes">) =>
    callCommand("apply_table_changes", request),
  exportQueryResult: (request: CommandRequest<"export_query_result">) =>
    callCommand("export_query_result", request),
  listQueryHistory: (request: CommandRequest<"list_query_history">) =>
    callCommand("list_query_history", request),
  clearQueryHistory: (request: CommandRequest<"clear_query_history">) =>
    callCommand("clear_query_history", request),
  saveQuery: (request: CommandRequest<"save_query">) => callCommand("save_query", request),
  listSavedQueries: () => callCommand("list_saved_queries", undefined),
  deleteSavedQuery: (request: CommandRequest<"delete_saved_query">) =>
    callCommand("delete_saved_query", request),
} as const;
