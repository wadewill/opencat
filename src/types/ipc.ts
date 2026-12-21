export type ErrorCode =
  | "NOT_IMPLEMENTED"
  | "INVALID_INPUT"
  | "READ_ONLY"
  | "CONNECTION_FAILED"
  | "QUERY_FAILED"
  | "QUERY_CANCELLED"
  | "NOT_FOUND"
  | "STORAGE_FAILED"
  | "EXPORT_FAILED"
  | "INTERNAL";

export interface AppError {
  code: ErrorCode;
  message: string;
  mysqlErrno?: number;
  sqlState?: string;
}

export type SslMode = "disabled" | "preferred" | "required" | "verifyCa" | "verifyIdentity";

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export interface ConnectionConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database?: string | null;
  sslMode: SslMode;
  connectTimeoutSecs: number;
  readOnly: boolean;
  color?: string | null;
}

export interface ConnectionSummary {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  database?: string | null;
  sslMode: SslMode;
  readOnly: boolean;
  color?: string | null;
}

export interface SaveConnectionRequest {
  id?: string | null;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database?: string | null;
  sslMode: SslMode;
  connectTimeoutSecs: number;
  readOnly: boolean;
  color?: string | null;
}

export interface ConnectionTestResult {
  success: boolean;
  message: string;
  serverVersion?: string | null;
  latencyMs?: number | null;
  error?: AppError | null;
}

export interface ConnectionIdRequest {
  connectionId: string;
}

export interface IdRequest {
  id: string;
}

export interface TestConnectionRequest {
  config: ConnectionConfig;
}

export interface DatabaseInfo {
  name: string;
  charset?: string | null;
  collation?: string | null;
  sizeBytes?: number | null;
  tableCount?: number | null;
}

export interface TableInfo {
  schema: string;
  name: string;
  engine?: string | null;
  rowCount?: number | null;
  sizeBytes?: number | null;
  comment?: string | null;
  updatedAt?: string | null;
}

export interface ViewInfo {
  schema: string;
  name: string;
  definer?: string | null;
  securityType?: string | null;
  isUpdatable: boolean;
}

export type RoutineKind = "procedure" | "function";

export interface RoutineInfo {
  schema: string;
  name: string;
  kind: RoutineKind;
  returnType?: string | null;
  comment?: string | null;
}

export interface ColumnSchema {
  name: string;
  columnType: string;
  dataType: string;
  nullable: boolean;
  defaultValue?: string | null;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  isUnsigned: boolean;
  isBinary: boolean;
  charset?: string | null;
  collation?: string | null;
  comment?: string | null;
  ordinalPosition: number;
  extra?: string | null;
}

export interface IndexSchema {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  indexType: string;
  cardinality?: number | null;
  comment?: string | null;
}

export interface ForeignKeySchema {
  name: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface TableStructure {
  schema: string;
  table: string;
  columns: ColumnSchema[];
  indexes: IndexSchema[];
  foreignKeys: ForeignKeySchema[];
  engine?: string | null;
  charset?: string | null;
  collation?: string | null;
  comment?: string | null;
  createStatement?: string | null;
}

export interface SchemaRequest {
  connectionId: string;
  schema: string;
}

export interface TableRefRequest {
  connectionId: string;
  schema: string;
  table: string;
}

export interface DropDatabaseRequest {
  connectionId: string;
  database: string;
}

export interface CreateDatabaseRequest {
  connectionId: string;
  name: string;
  charset?: string | null;
  collation?: string | null;
}

export interface ColumnDefinition {
  name: string;
  columnType: string;
  nullable: boolean;
  defaultValue?: string | null;
  autoIncrement: boolean;
  primaryKey: boolean;
  unique: boolean;
  comment?: string | null;
}

export type ColumnPosition =
  | { kind: "first" }
  | { kind: "after"; after: string };

export interface ForeignKeyDefinition {
  name?: string | null;
  columns: string[];
  referencedSchema?: string | null;
  referencedTable: string;
  referencedColumns: string[];
  onUpdate?: string | null;
  onDelete?: string | null;
}

export interface CreateTableRequest {
  connectionId: string;
  schema?: string | null;
  table: string;
  columns: ColumnDefinition[];
  indexes: IndexSchema[];
  foreignKeys: ForeignKeyDefinition[];
  engine?: string | null;
  charset?: string | null;
  collation?: string | null;
  comment?: string | null;
}

export type AlterTableOp =
  | { kind: "renameTable"; newName: string }
  | { kind: "addColumn"; column: ColumnDefinition; position?: ColumnPosition | null }
  | { kind: "modifyColumn"; column: ColumnDefinition }
  | { kind: "dropColumn"; name: string }
  | { kind: "renameColumn"; oldName: string; newName: string }
  | { kind: "addIndex"; index: IndexSchema }
  | { kind: "dropIndex"; name: string }
  | { kind: "addForeignKey"; foreignKey: ForeignKeyDefinition }
  | { kind: "dropForeignKey"; name: string }
  | { kind: "setComment"; comment: string }
  | { kind: "setEngine"; engine: string }
  | { kind: "setCharsetCollation"; charset: string; collation?: string | null };

export interface AlterTableRequest {
  connectionId: string;
  schema?: string | null;
  table: string;
  operations: AlterTableOp[];
}

export type CellValue =
  | { kind: "null" }
  | { kind: "text"; value: string }
  | { kind: "number"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "json"; value: string }
  | { kind: "bytes"; hex: string; byteLen: number; preview: string };

export interface QueryColumn {
  name: string;
  columnType: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnsigned: boolean;
  isBinary: boolean;
  /** Optional MySQL column comment shown as a hint beside the column name. */
  comment?: string | null;
  table?: string | null;
  schema?: string | null;
}

export interface QueryResultSet {
  columns: QueryColumn[];
  rows: CellValue[][];
  rowCount: number;
  affectedRows: number;
  lastInsertId?: string | null;
  executionTimeMs: number;
  warnings: string[];
  statement?: string | null;
  truncated: boolean;
}

export interface MultiQueryRequest {
  connectionId: string;
  queryId: string;
  schema?: string | null;
  sql: string;
  maxRows?: number | null;
  timeoutMs?: number | null;
}

export interface MultiQueryResponse {
  queryId: string;
  results: QueryResultSet[];
  totalExecutionTimeMs: number;
}

export interface CancelQueryRequest {
  connectionId: string;
  queryId: string;
}

export type SortDirection = "asc" | "desc";

export interface SortSpec {
  column: string;
  direction: SortDirection;
}

export interface TableDataRequest {
  connectionId: string;
  schema?: string | null;
  table: string;
  page: number;
  pageSize?: number | null;
  sorts: SortSpec[];
  whereClause?: string | null;
}

export interface TableDataResponse {
  columns: QueryColumn[];
  rows: CellValue[][];
  primaryKeyColumns: string[];
  totalRows?: number | null;
  /** `false` when `totalRows` is an INFORMATION_SCHEMA estimate, not a COUNT(*). */
  totalRowsExact?: boolean;
  page: number;
  pageSize: number;
  executionTimeMs: number;
}

export type RowMutation =
  | { kind: "insert"; values: Record<string, CellValue> }
  | {
      kind: "update";
      primaryKey: Record<string, CellValue>;
      changes: Record<string, CellValue>;
    }
  | { kind: "delete"; primaryKey: Record<string, CellValue> };

export interface ApplyChangesRequest {
  connectionId: string;
  schema?: string | null;
  table: string;
  mutations: RowMutation[];
  previewOnly: boolean;
}

export interface ApplyChangesResponse {
  previewOnly: boolean;
  statements: string[];
  applied: boolean;
  affectedRows: number;
  executionTimeMs: number;
}

export type ExportFormat = "csv" | "json" | "sqlInsert";

export type ExportSource =
  | { kind: "query"; sql: string }
  | {
      kind: "resultSet";
      columns: string[];
      rows: CellValue[][];
      truncated: boolean;
      statement?: string | null;
    };

export interface ExportRequest {
  connectionId: string;
  queryId?: string | null;
  schema?: string | null;
  sql?: string | null;
  source?: ExportSource | null;
  format: ExportFormat;
  tableName?: string | null;
  destinationPath?: string | null;
  overwrite?: boolean | null;
  includeHeaders: boolean;
  nullAs?: string | null;
  maxRows?: number | null;
}

export interface ExportResponse {
  format: ExportFormat;
  destinationPath?: string | null;
  bytesWritten: number;
  rowCount: number;
  truncated: boolean;
  message: string;
}

export interface QueryHistoryItem {
  id: string;
  connectionId: string;
  schema?: string | null;
  sql: string;
  executedAt: string;
  durationMs: number;
  rowCount: number;
  success: boolean;
  errorMessage?: string | null;
}

export interface QueryHistoryRequest {
  connectionId?: string | null;
  limit?: number | null;
}

export interface ClearQueryHistoryRequest {
  connectionId?: string | null;
}

export interface SavedQueryItem {
  id: string;
  name: string;
  description?: string | null;
  sql: string;
  connectionId?: string | null;
  schema?: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveQueryRequest {
  id?: string | null;
  name: string;
  description?: string | null;
  sql: string;
  connectionId?: string | null;
  schema?: string | null;
  tags: string[];
}

export interface IpcContract {
  save_connection: {
    request: SaveConnectionRequest;
    response: ConnectionSummary;
  };
  list_connections: {
    request: undefined;
    response: ConnectionSummary[];
  };
  get_connection: {
    request: ConnectionIdRequest;
    response: ConnectionConfig;
  };
  delete_connection: {
    request: IdRequest;
    response: null;
  };
  test_connection: {
    request: TestConnectionRequest;
    response: ConnectionTestResult;
  };
  connect_connection: {
    request: ConnectionIdRequest;
    response: ConnectionStatus;
  };
  disconnect_connection: {
    request: ConnectionIdRequest;
    response: null;
  };
  get_connection_status: {
    request: ConnectionIdRequest;
    response: ConnectionStatus;
  };
  list_databases: {
    request: ConnectionIdRequest;
    response: DatabaseInfo[];
  };
  create_database: {
    request: CreateDatabaseRequest;
    response: DatabaseInfo;
  };
  drop_database: {
    request: DropDatabaseRequest;
    response: null;
  };
  list_tables: {
    request: SchemaRequest;
    response: TableInfo[];
  };
  list_views: {
    request: SchemaRequest;
    response: ViewInfo[];
  };
  list_routines: {
    request: SchemaRequest;
    response: RoutineInfo[];
  };
  get_table_structure: {
    request: TableRefRequest;
    response: TableStructure;
  };
  create_table: {
    request: CreateTableRequest;
    response: TableStructure;
  };
  alter_table: {
    request: AlterTableRequest;
    response: TableStructure;
  };
  drop_table: {
    request: TableRefRequest;
    response: null;
  };
  execute_multi_query: {
    request: MultiQueryRequest;
    response: MultiQueryResponse;
  };
  cancel_query: {
    request: CancelQueryRequest;
    response: null;
  };
  fetch_table_data: {
    request: TableDataRequest;
    response: TableDataResponse;
  };
  apply_table_changes: {
    request: ApplyChangesRequest;
    response: ApplyChangesResponse;
  };
  export_query_result: {
    request: ExportRequest;
    response: ExportResponse;
  };
  list_query_history: {
    request: QueryHistoryRequest;
    response: QueryHistoryItem[];
  };
  clear_query_history: {
    request: ClearQueryHistoryRequest;
    response: null;
  };
  save_query: {
    request: SaveQueryRequest;
    response: SavedQueryItem;
  };
  list_saved_queries: {
    request: undefined;
    response: SavedQueryItem[];
  };
  delete_saved_query: {
    request: IdRequest;
    response: null;
  };
}

export type CommandName = keyof IpcContract;
export type CommandRequest<K extends CommandName> = IpcContract[K]["request"];
export type CommandResponse<K extends CommandName> = IpcContract[K]["response"];

export const APP_ERROR_CODES: readonly ErrorCode[] = [
  "NOT_IMPLEMENTED",
  "INVALID_INPUT",
  "READ_ONLY",
  "CONNECTION_FAILED",
  "QUERY_FAILED",
  "QUERY_CANCELLED",
  "NOT_FOUND",
  "STORAGE_FAILED",
  "EXPORT_FAILED",
  "INTERNAL",
] as const;
