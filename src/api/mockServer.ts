import type {
  AlterTableOp,
  ApplyChangesRequest,
  ApplyChangesResponse,
  CellValue,
  ColumnDefinition,
  ColumnSchema,
  ConnectionConfig,
  ConnectionStatus,
  ConnectionSummary,
  CreateDatabaseRequest,
  CreateTableRequest,
  DatabaseInfo,
  ExportRequest,
  ExportResponse,
  ForeignKeySchema,
  IndexSchema,
  MultiQueryRequest,
  MultiQueryResponse,
  QueryColumn,
  QueryHistoryItem,
  QueryResultSet,
  RowMutation,
  SavedQueryItem,
  TableDataRequest,
  TableDataResponse,
  TableInfo,
  TableStructure,
  ViewInfo,
} from "../types/ipc";
import {
  DEFAULT_QUERY_ROW_LIMIT,
  DEFAULT_TABLE_PAGE_SIZE,
  MAX_TABLE_PAGE_SIZE,
  cellKey,
  defaultCollationForCharset,
  quoteIdent,
  sqlLiteral,
  validateHexInput,
} from "../lib/utils";
import { isReadOnlySql, splitSqlStatements } from "../lib/sql";

type MockRow = Record<string, CellValue>;

interface MockTable {
  schema: string;
  name: string;
  columns: ColumnSchema[];
  rows: MockRow[];
  indexes: IndexSchema[];
  foreignKeys: ForeignKeySchema[];
  engine: string;
  charset: string;
  collation: string;
  comment: string;
}

interface MockView {
  schema: string;
  name: string;
  columns: QueryColumn[];
  rows: CellValue[][];
  definer: string;
  securityType: string;
  isUpdatable: boolean;
}

interface MockDatabase {
  info: DatabaseInfo;
  tables: Map<string, MockTable>;
  views: Map<string, MockView>;
  routines: { schema: string; name: string; kind: "procedure" | "function"; returnType?: string | null; comment?: string | null }[];
}

const mockFileSystem = new Map<string, string>();

export function resetMockFileSystem(): void {
  mockFileSystem.clear();
}

export function mockFileContent(path: string): string | undefined {
  return mockFileSystem.get(path);
}

const text = (value: string): CellValue => ({ kind: "text", value });
const num = (value: string): CellValue => ({ kind: "number", value });
const bool = (value: boolean): CellValue => ({ kind: "bool", value });
const json = (value: unknown): CellValue => ({ kind: "json", value: JSON.stringify(value) });
const nul: CellValue = { kind: "null" };
const bytes = (hex: string): CellValue => ({
  kind: "bytes",
  hex,
  byteLen: Math.floor(hex.length / 2),
  preview: hex
    .toUpperCase()
    .slice(0, 24)
    .replace(/(..)/g, "$1 ")
    .trim(),
});

function queryColumn(column: ColumnSchema, table?: string, schema?: string): QueryColumn {
  return {
    name: column.name,
    columnType: column.columnType,
    dataType: column.dataType,
    nullable: column.nullable,
    isPrimaryKey: column.isPrimaryKey,
    isUnsigned: column.isUnsigned,
    isBinary: column.isBinary,
    comment: column.comment ?? null,
    table: table ?? null,
    schema: schema ?? null,
  };
}

function col(
  name: string,
  columnType: string,
  dataType: string,
  ordinalPosition: number,
  options: Partial<ColumnSchema> = {},
): ColumnSchema {
  return {
    name,
    columnType,
    dataType,
    nullable: options.nullable ?? true,
    defaultValue: options.defaultValue ?? null,
    isPrimaryKey: options.isPrimaryKey ?? false,
    isAutoIncrement: options.isAutoIncrement ?? false,
    isUnsigned: options.isUnsigned ?? false,
    isBinary: options.isBinary ?? false,
    charset: options.charset ?? null,
    collation: options.collation ?? null,
    comment: options.comment ?? null,
    ordinalPosition,
    extra: options.extra ?? null,
  };
}

function index(name: string, columns: string[], unique = false, primary = false, indexType = "BTREE"): IndexSchema {
  return { name, columns, unique, primary, indexType, cardinality: 1024, comment: null };
}

function defToColumn(definition: ColumnDefinition, ordinal: number): ColumnSchema {
  const lower = definition.columnType.toLowerCase();
  const dataType = lower.split("(")[0]?.trim() ?? lower;
  return col(definition.name, definition.columnType, dataType, ordinal, {
    nullable: definition.nullable,
    defaultValue: definition.defaultValue ?? null,
    isPrimaryKey: definition.primaryKey,
    isAutoIncrement: definition.autoIncrement,
    isUnsigned: lower.includes("unsigned"),
    isBinary: lower.includes("binary") || lower.includes("blob"),
    comment: definition.comment ?? null,
    charset: "utf8mb4",
    collation: "utf8mb4_0900_ai_ci",
  });
}

function buildCreateStatement(table: MockTable): string {
  const defs: string[] = [];
  for (const column of table.columns) {
    let line = `  ${quoteIdent(column.name)} ${column.columnType}`;
    if (!column.nullable) line += " NOT NULL";
    if (column.isAutoIncrement) line += " AUTO_INCREMENT";
    if (column.defaultValue !== null && column.defaultValue !== undefined) {
      line += ` DEFAULT ${sqlLiteral(text(column.defaultValue))}`;
    }
    if (column.comment) line += ` COMMENT ${sqlLiteral(text(column.comment))}`;
    defs.push(line);
  }
  for (const idx of table.indexes) {
    if (idx.primary) {
      defs.push(`  PRIMARY KEY (${idx.columns.map(quoteIdent).join(", ")})`);
    } else if (idx.unique) {
      defs.push(`  UNIQUE KEY ${quoteIdent(idx.name)} (${idx.columns.map(quoteIdent).join(", ")})`);
    } else {
      defs.push(`  KEY ${quoteIdent(idx.name)} (${idx.columns.map(quoteIdent).join(", ")})`);
    }
  }
  for (const fk of table.foreignKeys) {
    defs.push(
      `  CONSTRAINT ${quoteIdent(fk.name)} FOREIGN KEY (${fk.columns.map(quoteIdent).join(", ")}) REFERENCES ${quoteIdent(fk.referencedTable)} (${fk.referencedColumns.map(quoteIdent).join(", ")}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
    );
  }
  return `CREATE TABLE ${quoteIdent(table.name)} (\n${defs.join(",\n")}\n) ENGINE=${table.engine} DEFAULT CHARSET=${table.charset} COLLATE=${table.collation} COMMENT=${sqlLiteral(text(table.comment))};`;
}

function buildStructure(table: MockTable): TableStructure {
  return {
    schema: table.schema,
    table: table.name,
    columns: table.columns,
    indexes: table.indexes,
    foreignKeys: table.foreignKeys,
    engine: table.engine,
    charset: table.charset,
    collation: table.collation,
    comment: table.comment,
    createStatement: buildCreateStatement(table),
  };
}

function genUsersRows(): MockRow[] {
  const rows: MockRow[] = [
    {
      id: num("9007199254740993"),
      name: text("陈知远 · 开发负责人"),
      email: text("user1@example.invalid"),
      status: text("active"),
      balance: num("128900.50"),
      is_vip: bool(true),
      profile: json({ timezone: "Asia/Shanghai", locale: "zh-CN", tags: ["创始人", "VIP", "MySQL 极客"], theme: "dark" }),
      avatar: bytes("89504E470D0A1A0A0000000D49484452FFFE00"),
      bio: text("喜欢研究数据库内核 🚀 与分布式系统。\n第二行：UTF-8 完整保留，不截断、不乱码。𠮷野家"),
      created_at: text("2025-01-12 09:30:00"),
    },
    {
      id: num("9007199254740994"),
      name: text("林晚晴"),
      email: text("user2@example.invalid"),
      status: text("active"),
      balance: num("0.00"),
      is_vip: bool(false),
      profile: json({ timezone: "Asia/Tokyo", locale: "ja-JP", tags: ["设计师"], theme: "light" }),
      avatar: nul,
      bio: text(""),
      created_at: text("2025-02-03 14:22:18"),
    },
    {
      id: num("1024"),
      name: text("Alex Rivera"),
      email: text("user3@example.invalid"),
      status: text("pending"),
      balance: num("2599.99"),
      is_vip: bool(false),
      profile: json({ timezone: "America/Los_Angeles", locale: "en-US", tags: ["trial"], notifications: { email: true, sms: false } }),
      avatar: bytes("FFD8FFE000104A46494600010100000100010000"),
      bio: nul,
      created_at: text("2025-02-14 08:05:44"),
    },
    {
      id: num("1025"),
      name: text("佐藤 花子 🌸"),
      email: text("user4@example.invalid"),
      status: text("active"),
      balance: num("18446744073709551615.999999"),
      is_vip: bool(true),
      profile: json({ timezone: "Asia/Tokyo", locale: "ja-JP", vipLevel: 9, note: "高精度 DECIMAL 示例" }),
      avatar: bytes("47494638396101000100"),
      bio: text("こんにちは世界！数据库测试安全。"),
      created_at: text("2025-03-01 11:20:00"),
    },
    {
      id: num("1026"),
      name: text("赵一鸣"),
      email: text("user5@example.invalid"),
      status: text("inactive"),
      balance: num("88.80"),
      is_vip: bool(false),
      profile: json({ timezone: "Asia/Shanghai", locale: "zh-CN", tags: [] }),
      avatar: nul,
      bio: text("已停用用户"),
      created_at: text("2025-03-08 17:45:09"),
    },
  ];
  for (let i = 0; i < 45; i += 1) {
    rows.push({
      id: num(String(2000 + i)),
      name: text(i % 4 === 0 ? `测试用户 ${i} 🧪` : `用户 ${i}`),
      email: text(`user${2000 + i}@example.invalid`),
      status: text(i % 3 === 0 ? "pending" : "active"),
      balance: num(`${(i * 137.25).toFixed(2)}`),
      is_vip: bool(i % 7 === 0),
      profile: json({ tier: i % 3, region: i % 2 === 0 ? "cn" : "global" }),
      avatar: i % 5 === 0 ? bytes("0102030405060708090A") : nul,
      bio: text(i % 3 === 0 ? `第 ${i} 位用户，支持 Emoji 🎉 与中文` : ""),
      created_at: text(`2025-03-${String((i % 28) + 1).padStart(2, "0")} 10:00:00`),
    });
  }
  return rows;
}

function genOrdersRows(): MockRow[] {
  const rows: MockRow[] = [];
  for (let i = 1; i <= 60; i += 1) {
    rows.push({
      id: num(String(50000 + i)),
      user_id: num(String(i % 5 === 0 ? 1024 : 9007199254740993)),
      order_no: text(`OC-2025-${String(10000 + i).padStart(5, "0")}`),
      amount: num(`${(99.9 * i + i / 10).toFixed(2)}`),
      status: text(i % 4 === 0 ? "cancelled" : i % 3 === 0 ? "pending" : "paid"),
      metadata: json({ channel: i % 2 === 0 ? "desktop" : "web", coupons: i % 5 === 0 ? ["WELCOME20", "VIP"] : [] }),
      created_at: text(`2025-04-${String((i % 28) + 1).padStart(2, "0")} 12:${String(i % 60).padStart(2, "0")}:00`),
      updated_at: nul,
    });
  }
  return rows;
}

function genProductsRows(): MockRow[] {
  const names = ["OpenCat Pro 许可证", "专业版 💼", "云端备份 100GB", "机器学习助手", "旗舰企业版"];
  return names.map((name, i) => ({
    id: num(String(i + 1)),
    sku: text(`SKU-${String(100 + i)}`),
    name: text(name),
    price: num(`${(199 + i * 150).toFixed(2)}`),
    stock: num(String(20 + i * 13)),
    attributes: json({ color: ["#0e7490", "#6366f1", "#f59e0b"][i % 3], downloadable: i !== 2 }),
    thumbnail: bytes("FFD8FFE000104A46494600010101006000600000"),
    active: bool(i !== 4),
  }));
}

function genAuditRows(): MockRow[] {
  return Array.from({ length: 30 }, (_, i) => ({
    occurred_at: text(`2025-05-${String((i % 28) + 1).padStart(2, "0")} 09:${String(i).padStart(2, "0")}:12`),
    actor: text(i % 2 === 0 ? "root@127.0.0.1" : "system"),
    action: text(["LOGIN", "UPDATE", "INSERT", "EXPORT"][i % 4] ?? "LOGIN"),
    target: text(`users:${1000 + i}`),
    payload: json({ rows: i % 7, ok: true }),
  }));
}

function genBenchmarkRows(): MockRow[] {
  const rows: MockRow[] = [];
  for (let i = 0; i < 10000; i += 1) {
    const row: MockRow = {
      id: num(String(i + 1)),
      code: text(`BENCH-${String(i + 1).padStart(6, "0")}`),
      name: text(`压测记录 #${i + 1} 🚀`),
      category: text(["alpha", "beta", "gamma", "delta", "中文分类"][i % 5] ?? "alpha"),
      status: text(i % 2 === 0 ? "active" : "archived"),
      amount: num(`${(i * 1.37).toFixed(2)}`),
      score: num(String((i * 7919) % 100000)),
      flag: bool(i % 2 === 0),
    };
    for (let c = 8; c <= 25; c += 1) {
      row[`metric_${c}`] = num(String(((i + 1) * c * 17) % 100000));
    }
    rows.push(row);
  }
  return rows;
}

function cloneCell(value: CellValue): CellValue {
  return value.kind === "null" ? { kind: "null" } : { ...value };
}

function createTable(
  schema: string,
  name: string,
  columns: ColumnSchema[],
  rows: MockRow[],
  options: Partial<Pick<MockTable, "indexes" | "foreignKeys" | "engine" | "charset" | "collation" | "comment">> = {},
): MockTable {
  return {
    schema,
    name,
    columns,
    rows,
    indexes: options.indexes ?? [],
    foreignKeys: options.foreignKeys ?? [],
    engine: options.engine ?? "InnoDB",
    charset: options.charset ?? "utf8mb4",
    collation: options.collation ?? "utf8mb4_0900_ai_ci",
    comment: options.comment ?? "",
  };
}

function seedDatabases(): Map<string, MockDatabase> {
  const usersColumns: ColumnSchema[] = [
    col("id", "bigint unsigned", "bigint", 1, { nullable: false, isPrimaryKey: true, isAutoIncrement: true, isUnsigned: true, comment: "用户 ID（精确 64 位整数）" }),
    col("name", "varchar(120)", "varchar", 2, { nullable: false, charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", comment: "姓名，支持中文与 Emoji" }),
    col("email", "varchar(190)", "varchar", 3, { nullable: false, charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", comment: "登录邮箱" }),
    col("status", "enum('active','pending','inactive')", "enum", 4, { nullable: false, defaultValue: "active", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", comment: "账户状态" }),
    col("balance", "decimal(28,6)", "decimal", 5, { nullable: false, defaultValue: "0.000000", comment: "账户余额（精确十进制）" }),
    col("is_vip", "tinyint(1)", "tinyint", 6, { nullable: false, defaultValue: "0", comment: "是否 VIP" }),
    col("profile", "json", "json", 7, { comment: "扩展资料 JSON" }),
    col("avatar", "blob", "blob", 8, { isBinary: true, comment: "二进制头像（BLOB）" }),
    col("bio", "text", "text", 9, { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", comment: "个人简介" }),
    col("created_at", "datetime", "datetime", 10, { nullable: false, defaultValue: "CURRENT_TIMESTAMP", comment: "创建时间" }),
  ];
  const users = createTable("opencat_demo", "users", usersColumns, genUsersRows(), {
    indexes: [index("PRIMARY", ["id"], true, true), index("idx_users_email", ["email"], true), index("idx_users_status", ["status"])],
    comment: "演示用户表：包含中文、Emoji、BLOB、JSON 与 64 位整数",
  });

  const orderColumns: ColumnSchema[] = [
    col("id", "bigint unsigned", "bigint", 1, { nullable: false, isPrimaryKey: true, isAutoIncrement: true, isUnsigned: true }),
    col("user_id", "bigint unsigned", "bigint", 2, { nullable: false, isUnsigned: true }),
    col("order_no", "varchar(32)", "varchar", 3, { nullable: false, charset: "utf8mb4" }),
    col("amount", "decimal(16,2)", "decimal", 4, { nullable: false, defaultValue: "0.00" }),
    col("status", "varchar(20)", "varchar", 5, { nullable: false, defaultValue: "pending", charset: "utf8mb4" }),
    col("metadata", "json", "json", 6),
    col("created_at", "datetime", "datetime", 7, { nullable: false }),
    col("updated_at", "datetime", "datetime", 8),
  ];
  const orders = createTable("opencat_demo", "orders", orderColumns, genOrdersRows(), {
    indexes: [index("PRIMARY", ["id"], true, true), index("idx_orders_user", ["user_id"]), index("idx_orders_status", ["status"])],
    foreignKeys: [
      { name: "fk_orders_user", columns: ["user_id"], referencedSchema: "opencat_demo", referencedTable: "users", referencedColumns: ["id"], onUpdate: "CASCADE", onDelete: "RESTRICT" },
    ],
    comment: "订单表",
  });

  const productColumns: ColumnSchema[] = [
    col("id", "int", "int", 1, { nullable: false, isPrimaryKey: true, isAutoIncrement: true }),
    col("sku", "varchar(32)", "varchar", 2, { nullable: false }),
    col("name", "varchar(160)", "varchar", 3, { nullable: false }),
    col("price", "decimal(12,2)", "decimal", 4, { nullable: false }),
    col("stock", "int", "int", 5, { nullable: false, defaultValue: "0" }),
    col("attributes", "json", "json", 6),
    col("thumbnail", "blob", "blob", 7, { isBinary: true }),
    col("active", "tinyint(1)", "tinyint", 8, { nullable: false, defaultValue: "1" }),
  ];
  const products = createTable("opencat_demo", "products", productColumns, genProductsRows(), {
    indexes: [index("PRIMARY", ["id"], true, true), index("uniq_products_sku", ["sku"], true)],
    comment: "商品表",
  });

  const auditColumns: ColumnSchema[] = [
    col("occurred_at", "datetime", "datetime", 1, { nullable: false }),
    col("actor", "varchar(64)", "varchar", 2, { nullable: false }),
    col("action", "varchar(24)", "varchar", 3, { nullable: false }),
    col("target", "varchar(120)", "varchar", 4),
    col("payload", "json", "json", 5),
  ];
  const audit = createTable("opencat_demo", "audit_logs", auditColumns, genAuditRows(), {
    engine: "InnoDB",
    comment: "无主键审计日志表（演示只读保护）",
  });

  const benchmarkColumns: ColumnSchema[] = [
    col("id", "int", "int", 1, { nullable: false, isPrimaryKey: true, isAutoIncrement: true }),
    col("code", "varchar(24)", "varchar", 2, { nullable: false }),
    col("name", "varchar(120)", "varchar", 3, { nullable: false }),
    col("category", "varchar(32)", "varchar", 4, { nullable: false }),
    col("status", "varchar(16)", "varchar", 5, { nullable: false }),
    col("amount", "decimal(14,2)", "decimal", 6, { nullable: false }),
    col("score", "int", "int", 7, { nullable: false }),
    col("flag", "tinyint(1)", "tinyint", 8, { nullable: false }),
    ...Array.from({ length: 17 }, (_, i) => col(`metric_${i + 8}`, "int", "int", 9 + i, { nullable: false })),
  ];
  const benchmark = createTable("opencat_demo", "benchmark_10000", benchmarkColumns, [], {
    indexes: [index("PRIMARY", ["id"], true, true), index("idx_bench_category", ["category"])],
    comment: "10,000 行 × 25 列虚拟滚动性能基准表",
  });

  const demo: MockDatabase = {
    info: { name: "opencat_demo", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", sizeBytes: 48_234_496, tableCount: 5 },
    tables: new Map([
      ["users", users],
      ["orders", orders],
      ["products", products],
      ["audit_logs", audit],
      ["benchmark_10000", benchmark],
    ]),
    views: new Map([
      [
        "active_users",
        {
          schema: "opencat_demo",
          name: "active_users",
          columns: usersColumns.slice(0, 6).map((column) => queryColumn(column, "active_users", "opencat_demo")),
          rows: users.rows
            .filter((row) => row.status?.kind === "text" && row.status.value === "active")
            .slice(0, 25)
            .map((row) => usersColumns.slice(0, 6).map((column) => row[column.name] ?? nul)),
          definer: "root@localhost",
          securityType: "DEFINER",
          isUpdatable: true,
        },
      ],
      [
        "order_summary",
        {
          schema: "opencat_demo",
          name: "order_summary",
          columns: [
            { name: "status", columnType: "varchar(20)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false, table: "order_summary", schema: "opencat_demo" },
            { name: "order_count", columnType: "bigint", dataType: "bigint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
            { name: "total_amount", columnType: "decimal(24,2)", dataType: "decimal", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
          ],
          rows: [
            [text("paid"), num("30"), num("54321.00")],
            [text("pending"), num("20"), num("31890.50")],
            [text("cancelled"), num("10"), num("12600.00")],
          ],
          definer: "root@localhost",
          securityType: "INVOKER",
          isUpdatable: false,
        },
      ],
    ]),
    routines: [
      { schema: "opencat_demo", name: "sp_refresh_user_stats", kind: "procedure", comment: "刷新用户订单统计" },
      { schema: "opencat_demo", name: "fn_order_total", kind: "function", returnType: "decimal(18,2)", comment: "计算用户订单总额" },
      { schema: "opencat_demo", name: "fn_mask_email", kind: "function", returnType: "varchar(190)", comment: "邮箱脱敏" },
    ],
  };

  const analytics: MockDatabase = {
    info: { name: "analytics", charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", sizeBytes: 12_582_912, tableCount: 2 },
    tables: new Map([
      [
        "events",
        createTable(
          "analytics",
          "events",
          [
            col("id", "bigint unsigned", "bigint", 1, { nullable: false, isPrimaryKey: true, isAutoIncrement: true, isUnsigned: true }),
            col("event_name", "varchar(80)", "varchar", 2, { nullable: false }),
            col("payload", "json", "json", 3),
            col("occurred_at", "datetime", "datetime", 4, { nullable: false }),
          ],
          Array.from({ length: 120 }, (_, i) => ({
            id: num(String(i + 1)),
            event_name: text(["app_open", "query_run", "export_csv", "theme_toggle"][i % 4] ?? "app_open"),
            payload: json({ session: `s-${i % 17}`, platform: i % 2 === 0 ? "macOS" : "Windows", 中文: "事件流" }),
            occurred_at: text(`2025-05-${String((i % 28) + 1).padStart(2, "0")} 15:${String(i % 60).padStart(2, "0")}:00`),
          })),
          { indexes: [index("PRIMARY", ["id"], true, true), index("idx_events_name", ["event_name"])], comment: "埋点事件" },
        ),
      ],
      [
        "daily_metrics",
        createTable(
          "analytics",
          "daily_metrics",
          [
            col("day", "date", "date", 1, { nullable: false, isPrimaryKey: true }),
            col("active_users", "int", "int", 2, { nullable: false }),
            col("queries", "bigint", "bigint", 3, { nullable: false }),
            col("p95_ms", "decimal(8,2)", "decimal", 4, { nullable: false }),
          ],
          Array.from({ length: 30 }, (_, i) => ({
            day: text(`2025-05-${String(i + 1).padStart(2, "0")}`),
            active_users: num(String(120 + i * 7)),
            queries: num(String(BigInt("9007199254740993") + BigInt(i))),
            p95_ms: num(`${(16.5 + i * 0.2).toFixed(2)}`),
          })),
          { indexes: [index("PRIMARY", ["day"], true, true)], comment: "每日指标" },
        ),
      ],
    ]),
    views: new Map(),
    routines: [{ schema: "analytics", name: "sp_rollup_daily", kind: "procedure", comment: "汇总每日指标" }],
  };

  const system: MockDatabase = {
    info: { name: "information_schema", charset: "utf8mb3", collation: "utf8mb3_general_ci", sizeBytes: null, tableCount: 0 },
    tables: new Map(),
    views: new Map(),
    routines: [],
  };

  return new Map([
    ["opencat_demo", demo],
    ["analytics", analytics],
    ["information_schema", system],
  ]);
}

// Browser-only sample profiles. These hosts are intentionally reserved example
// domains and must never be replaced with real infrastructure.
const EXAMPLE_HOST = "db.example.invalid";

const DEFAULT_CONNECTIONS: ConnectionSummary[] = [
  { id: "conn-local", name: "本地开发 MySQL", host: "127.0.0.1", port: 3306, username: "root", database: "opencat_demo", sslMode: "preferred", readOnly: false, color: "#0e7490" },
  { id: "conn-staging", name: "只读示例 A", host: EXAMPLE_HOST, port: 3306, username: "readonly_demo", database: "analytics", sslMode: "required", readOnly: true, color: "#d97706" },
  { id: "conn-prod", name: "只读示例 B", host: `replica.${EXAMPLE_HOST}`, port: 3306, username: "readonly_demo", database: null, sslMode: "verifyIdentity", readOnly: true, color: "#7c3aed" },
];

const DEFAULT_CONFIGS: Record<string, ConnectionConfig> = {
  "conn-local": { id: "conn-local", name: "本地开发 MySQL", host: "127.0.0.1", port: 3306, username: "root", password: "", database: "opencat_demo", sslMode: "preferred", connectTimeoutSecs: 10, readOnly: false, color: "#0e7490" },
  "conn-staging": { id: "conn-staging", name: "只读示例 A", host: EXAMPLE_HOST, port: 3306, username: "readonly_demo", password: "", database: "analytics", sslMode: "required", connectTimeoutSecs: 10, readOnly: true, color: "#d97706" },
  "conn-prod": { id: "conn-prod", name: "只读示例 B", host: `replica.${EXAMPLE_HOST}`, port: 3306, username: "readonly_demo", password: "", database: null, sslMode: "verifyIdentity", connectTimeoutSecs: 15, readOnly: true, color: "#7c3aed" },
};

export interface MockServerState {
  connections: Map<string, ConnectionSummary>;
  configs: Map<string, ConnectionConfig>;
  statuses: Map<string, ConnectionStatus>;
  databases: Map<string, MockDatabase>;
  history: QueryHistoryItem[];
  savedQueries: SavedQueryItem[];
  cancelledQueries: Set<string>;
  benchmarkRows: MockRow[] | null;
}

function cloneStateValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createMockState(): MockServerState {
  return {
    connections: new Map(DEFAULT_CONNECTIONS.map((item) => [item.id, { ...item }])),
    configs: new Map(Object.entries(DEFAULT_CONFIGS).map(([id, item]) => [id, { ...item }])),
    statuses: new Map([
      ["conn-local", "connected"],
      ["conn-staging", "disconnected"],
      ["conn-prod", "disconnected"],
    ]),
    databases: seedDatabases(),
    history: [
      {
        id: "hist-1",
        connectionId: "conn-local",
        schema: "opencat_demo",
        sql: "SELECT id, name, status, balance\nFROM users\nORDER BY id DESC\nLIMIT 20;",
        executedAt: new Date(Date.now() - 1000 * 60 * 12).toISOString(),
        durationMs: 12,
        rowCount: 20,
        success: true,
      },
      {
        id: "hist-2",
        connectionId: "conn-local",
        schema: "opencat_demo",
        sql: "SELECT status, COUNT(*) AS total\nFROM orders\nGROUP BY status;",
        executedAt: new Date(Date.now() - 1000 * 60 * 48).toISOString(),
        durationMs: 24,
        rowCount: 3,
        success: true,
      },
    ],
    savedQueries: [
      {
        id: "saved-1",
        name: "活跃用户 Top 20",
        description: "最近活跃的 VIP 用户与余额",
        sql: "SELECT id, name, email, balance, is_vip\nFROM users\nWHERE status = 'active'\nORDER BY balance DESC\nLIMIT 20;",
        connectionId: "conn-local",
        schema: "opencat_demo",
        tags: ["用户", "常用"],
        createdAt: new Date(Date.now() - 86400000 * 5).toISOString(),
        updatedAt: new Date(Date.now() - 86400000 * 2).toISOString(),
      },
      {
        id: "saved-2",
        name: "订单状态汇总",
        description: null,
        sql: "SELECT status, COUNT(*) AS order_count, SUM(amount) AS total_amount\nFROM orders\nGROUP BY status;",
        connectionId: "conn-local",
        schema: "opencat_demo",
        tags: ["订单", "报表"],
        createdAt: new Date(Date.now() - 86400000 * 3).toISOString(),
        updatedAt: new Date(Date.now() - 86400000).toISOString(),
      },
    ],
    cancelledQueries: new Set<string>(),
    benchmarkRows: null,
  };
}

let state = createMockState();

export function resetMockServerState(): void {
  state = createMockState();
}

function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function error(code: string, message: string, extra: { mysqlErrno?: number; sqlState?: string } = {}): never {
  throw { code, message, ...extra };
}

function findBySchema(schema: string): MockDatabase {
  const database = state.databases.get(schema);
  if (!database) error("NOT_FOUND", `Unknown database '${schema}'`);
  return database;
}

function findTable(schema: string, tableName: string): MockTable {
  const database = findBySchema(schema);
  const table = database.tables.get(tableName);
  if (table) return table;
  const view = database.views.get(tableName);
  if (view) {
    return createTable(view.schema, view.name, view.columns.map((column, i) => col(column.name, column.columnType, column.dataType, i + 1)), view.rows.map((row) => Object.fromEntries(view.columns.map((column, i) => [column.name, row[i] ?? nul]))), { comment: "VIEW" });
  }
  error("NOT_FOUND", `Table '${schema}.${tableName}' doesn't exist`);
}

function tableColumns(table: MockTable): QueryColumn[] {
  return table.columns.map((column) => queryColumn(column, table.name, table.schema));
}

function primaryKeyColumns(table: MockTable): string[] {
  const fromIndexes = table.indexes.filter((item) => item.primary).flatMap((item) => item.columns);
  if (fromIndexes.length > 0) return fromIndexes;
  return table.columns.filter((column) => column.isPrimaryKey).map((column) => column.name);
}

function compareCellValues(left: CellValue | undefined, right: CellValue | undefined): number {
  if (!left || !right) return 0;
  if (left.kind === "number" && right.kind === "number") {
    try {
      const a = BigInt(left.value.split(".")[0] ?? "0");
      const b = BigInt(right.value.split(".")[0] ?? "0");
      if (a !== b) return a < b ? -1 : 1;
      const af = Number.parseFloat(left.value);
      const bf = Number.parseFloat(right.value);
      if (Number.isFinite(af) && Number.isFinite(bf)) return af === bf ? 0 : af < bf ? -1 : 1;
      return 0;
    } catch {
      return left.value.localeCompare(right.value);
    }
  }
  if (left.kind === "bool" && right.kind === "bool") return Number(left.value) - Number(right.value);
  const textOf = (value: CellValue): string => {
    switch (value.kind) {
      case "text": return value.value;
      case "number": return value.value;
      case "bool": return value.value ? "1" : "0";
      case "json": return value.value;
      case "bytes": return value.hex;
      case "null": return "";
    }
  };
  return textOf(left).localeCompare(textOf(right));
}

function matchesWhere(row: MockRow, whereClause: string | null | undefined): boolean {
  if (!whereClause || !whereClause.trim()) return true;
  const parts = whereClause.split(/\s+AND\s+/i).map((part) => part.trim()).filter(Boolean);
  return parts.every((condition) => {
    const isNull = condition.match(/^`?(\w+)`?\s+IS\s+NULL$/i);
    if (isNull?.[1]) return (row[isNull[1]] ?? nul).kind === "null";
    const notNull = condition.match(/^`?(\w+)`?\s+IS\s+NOT\s+NULL$/i);
    if (notNull?.[1]) return (row[notNull[1]] ?? nul).kind !== "null";
    const operator = condition.match(/^`?(\w+)`?\s*(=|!=|<>|>=|<=|>|<|LIKE)\s*(.+)$/i);
    if (!operator) return true;
    const [, columnName, rawOp, rawValue] = operator;
    if (!columnName || !rawOp || rawValue === undefined) return true;
    const cell = row[columnName] ?? nul;
    if (cell.kind === "null") return false;
    const value = rawValue.trim();
    const unquoted = value.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
    const op = rawOp.toUpperCase();
    if (op === "LIKE") {
      const pattern = unquoted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
      return new RegExp(`^${pattern}$`, "i").test(cell.kind === "text" ? cell.value : cell.kind === "number" ? cell.value : "");
    }
    let right: CellValue;
    if (/^-?\d+(\.\d+)?$/.test(value)) right = num(value);
    else if (/^true$/i.test(value)) right = bool(true);
    else if (/^false$/i.test(value)) right = bool(false);
    else right = text(unquoted);
    const cmp = compareCellValues(cell, right);
    switch (op) {
      case "=": return cmp === 0;
      case "!=":
      case "<>": return cmp !== 0;
      case ">": return cmp > 0;
      case "<": return cmp < 0;
      case ">=": return cmp >= 0;
      case "<=": return cmp <= 0;
      default: return true;
    }
  });
}

function fetchTableData(request: TableDataRequest): TableDataResponse {
  const started = performance.now();
  const table = findTable(request.schema ?? "opencat_demo", request.table);
  const filters = request.whereClause?.trim();
  if (filters && /;|--|\/\*|\*\/|\binto\s+(?:outfile|dumpfile)\b|\b(?:insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|call|load_file)\b/i.test(filters)) {
    error("INVALID_INPUT", "WHERE 条件包含不安全的片段");
  }
  let rows = table.rows.filter((row) => matchesWhere(row, filters));
  const sorts = request.sorts ?? [];
  if (sorts.length > 0) {
    rows = [...rows].sort((a, b) => {
      for (const sort of sorts) {
        const cmp = compareCellValues(a[sort.column], b[sort.column]);
        if (cmp !== 0) return sort.direction === "asc" ? cmp : -cmp;
      }
      return 0;
    });
  }
  const totalRows = rows.length;
  const maxPageSize = MAX_TABLE_PAGE_SIZE;
  const requestedPageSize = typeof request.pageSize === "number" && Number.isFinite(request.pageSize) && request.pageSize > 0
    ? request.pageSize
    : DEFAULT_TABLE_PAGE_SIZE;
  const safePageSize = Math.max(1, Math.min(maxPageSize, Math.trunc(requestedPageSize)));
  const safePage = Math.max(0, Math.min(request.page || 0, Math.max(0, Math.ceil(totalRows / safePageSize) - 1)));
  const start = safePage * safePageSize;
  const pageRows = rows.slice(start, start + safePageSize).map((row) => table.columns.map((column) => cloneCell(row[column.name] ?? nul)));
  return {
    columns: tableColumns(table),
    rows: pageRows,
    primaryKeyColumns: primaryKeyColumns(table),
    totalRows,
    page: safePage,
    pageSize: safePageSize,
    executionTimeMs: Math.max(1, Math.round(performance.now() - started)),
  };
}

function ensureBenchmarkRows(table: MockTable): void {
  if (table.rows.length === 0 && table.name === "benchmark_10000") {
    if (!state.benchmarkRows) state.benchmarkRows = genBenchmarkRows();
    table.rows = state.benchmarkRows;
  }
}

function mutationStatements(table: MockTable, mutations: RowMutation[]): string[] {
  const statements: string[] = [];
  const qualified = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
  const pkColumns = primaryKeyColumns(table);
  const columnNames = new Set(table.columns.map((column) => column.name));
  const validateValues = (values: Record<string, CellValue>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (!columnNames.has(key)) error("INVALID_INPUT", `未知字段：${key}`);
      if (value.kind === "bytes") {
        const check = validateHexInput(value.hex);
        if (!check.valid) error("INVALID_INPUT", check.message ?? "无效的十六进制输入");
      }
      if (value.kind === "number" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value.trim())) {
        error("INVALID_INPUT", `数值字段 ${key} 的值无效`);
      }
    }
  };
  const validatePrimaryKey = (primaryKey: Record<string, CellValue>): void => {
    if (pkColumns.length === 0) error("INVALID_INPUT", "该表没有主键，无法安全修改");
    const submitted = Object.keys(primaryKey);
    if (submitted.length !== pkColumns.length || pkColumns.some((column) => !(column in primaryKey))) {
      error("INVALID_INPUT", "必须提供完整的主键列");
    }
    for (const column of pkColumns) {
      const value = primaryKey[column];
      if (!value || value.kind === "null") error("INVALID_INPUT", `主键列 ${column} 不能为 NULL`);
    }
    validateValues(primaryKey);
  };
  for (const mutation of mutations) {
    if (mutation.kind === "insert") {
      if (Object.keys(mutation.values).length === 0) error("INVALID_INPUT", "INSERT 值不能为空");
      validateValues(mutation.values);
      const keys = Object.keys(mutation.values);
      const values = keys.map((key) => sqlLiteral(mutation.values[key] ?? nul));
      statements.push(`INSERT INTO ${qualified} (${keys.map(quoteIdent).join(", ")}) VALUES (${values.join(", ")});`);
    } else if (mutation.kind === "update") {
      validatePrimaryKey(mutation.primaryKey);
      validateValues(mutation.changes);
      const changes = Object.entries(mutation.changes);
      if (changes.length === 0) continue;
      const where = Object.entries(mutation.primaryKey)
        .map(([key, value]) => `${quoteIdent(key)} ${value.kind === "null" ? "IS NULL" : `= ${sqlLiteral(value)}`}`)
        .join(" AND ");
      statements.push(
        `UPDATE ${qualified} SET ${changes.map(([key, value]) => `${quoteIdent(key)} = ${sqlLiteral(value)}`).join(", ")} WHERE ${where};`,
      );
    } else {
      validatePrimaryKey(mutation.primaryKey);
      const where = Object.entries(mutation.primaryKey)
        .map(([key, value]) => `${quoteIdent(key)} ${value.kind === "null" ? "IS NULL" : `= ${sqlLiteral(value)}`}`)
        .join(" AND ");
      statements.push(`DELETE FROM ${qualified} WHERE ${where} LIMIT 1;`);
    }
  }
  return statements;
}

function applyMutations(table: MockTable, mutations: RowMutation[]): number {
  const changedKey = (row: MockRow, key: Record<string, CellValue>): boolean =>
    Object.entries(key).every(([column, value]) => {
      const current = row[column];
      return current !== undefined && cellKey(current) === cellKey(value);
    });
  let affected = 0;
  for (const mutation of mutations) {
    if (mutation.kind === "insert") {
      const row: MockRow = {};
      for (const column of table.columns) row[column.name] = cloneCell(mutation.values[column.name] ?? nul);
      if (table.name === "users") {
        const maxId: bigint = table.rows.reduce<bigint>((max, rowItem) => {
          const raw = rowItem.id;
          if (raw?.kind !== "number") return max;
          try {
            const value = BigInt(raw.value);
            return value > max ? value : max;
          } catch {
            return max;
          }
        }, BigInt("9007199254740994"));
        if (row.id?.kind === "null") row.id = num((maxId + 1n).toString());
      }
      table.rows.unshift(row);
      affected += 1;
    } else if (mutation.kind === "update") {
      for (const row of table.rows) {
        if (changedKey(row, mutation.primaryKey)) {
          for (const [column, value] of Object.entries(mutation.changes)) row[column] = cloneCell(value);
          affected += 1;
          break;
        }
      }
    } else {
      const before = table.rows.length;
      table.rows = table.rows.filter((row) => !changedKey(row, mutation.primaryKey));
      affected += before - table.rows.length;
    }
  }
  return affected;
}

function buildResultSet(
  columns: QueryColumn[],
  rows: CellValue[][],
  options: Partial<QueryResultSet> = {},
): QueryResultSet {
  return {
    columns,
    rows,
    rowCount: rows.length,
    affectedRows: options.affectedRows ?? 0,
    lastInsertId: options.lastInsertId ?? null,
    executionTimeMs: options.executionTimeMs ?? 2,
    warnings: options.warnings ?? [],
    statement: options.statement ?? null,
    truncated: options.truncated ?? false,
  };
}

function parseLimit(sql: string): number | undefined {
  const match = sql.match(/\bLIMIT\s+(\d+)(?:\s*,\s*(\d+))?/i);
  if (!match) return undefined;
  return match[2] ? Number(match[2]) : Number(match[1]);
}

function findTopLevelKeyword(sql: string, keyword: string): number {
  const target = keyword.toUpperCase();
  let quote: "'" | '"' | "`" | null = null;
  let depth = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    if (quote) {
      if (char === quote) {
        if (sql[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (depth !== 0) continue;
    if (sql.slice(index, index + target.length).toUpperCase() !== target) continue;
    const before = index === 0 ? " " : sql[index - 1] ?? " ";
    const after = sql[index + target.length] ?? " ";
    if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after)) return index;
  }
  return -1;
}

function splitTopLevelList(input: string): string[] {
  const parts: string[] = [];
  let quote: "'" | '"' | "`" | null = null;
  let depth = 0;
  let start = 0;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) {
        if (input[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) {
      parts.push(input.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseLiteralSelectItem(item: string): { name: string; columnType: string; dataType: string; value: CellValue } | null {
  const trimmed = item.trim();
  if (!trimmed) return null;
  const asIndex = findTopLevelKeyword(trimmed, "as");
  let expression = trimmed;
  let alias: string | null = null;
  if (asIndex >= 0) {
    expression = trimmed.slice(0, asIndex).trim();
    alias = trimmed.slice(asIndex + 2).trim().replace(/^`|`$/g, "");
  }
  const name = alias || expression;
  if (/^null$/i.test(expression)) {
    return { name, columnType: "varchar(255)", dataType: "varchar", value: nul };
  }
  if (/^(?:true|false)$/i.test(expression)) {
    return { name, columnType: "tinyint(1)", dataType: "tinyint", value: bool(/^true$/i.test(expression)) };
  }
  const numeric = expression.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/);
  if (numeric?.[1]) {
    const isDecimal = /[.eE]/.test(numeric[1]);
    return {
      name,
      columnType: isDecimal ? "decimal(24,6)" : "bigint",
      dataType: isDecimal ? "decimal" : "bigint",
      value: num(numeric[1]),
    };
  }
  const quoted = expression.match(/^'((?:''|[^'])*)'$/s) ?? expression.match(/^"((?:""|[^"])*)"$/s);
  if (quoted) {
    const quoteChar = expression[0];
    const raw = quoted[1] ?? "";
    const value = quoteChar === "'" ? raw.replace(/''/g, "'") : raw.replace(/""/g, '"');
    return { name, columnType: "varchar(255)", dataType: "varchar", value: text(value) };
  }
  return null;
}

function executeSingleStatement(_connectionId: string, schema: string | null, statement: string, maxRows?: number): QueryResultSet {
  const trimmed = statement.trim().replace(/;\s*$/, "");
  const lower = trimmed.toLowerCase();
  const started = performance.now();
  if (!trimmed) return buildResultSet([], [], { statement: trimmed });
  if (/^select\s+sleep\s*\(/i.test(trimmed)) {
    return buildResultSet(
      [{ name: "SLEEP()", columnType: "bigint", dataType: "bigint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
      [[num("0")]],
      { statement: trimmed },
    );
  }
  if (lower.startsWith("syntax_error") || /\bfrom\s+([a-z_]\w*)\s+where\s+$/i.test(trimmed)) {
    error("QUERY_FAILED", "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version", { mysqlErrno: 1064, sqlState: "42000" });
  }
  if (lower.startsWith("select")) {
    const fromIndex = findTopLevelKeyword(trimmed, "from");
    if (fromIndex < 0) {
      const selectList = trimmed.slice(/^select\s+/i.exec(trimmed)?.[0].length ?? 0).trim();
      const parsedItems = splitTopLevelList(selectList).map(parseLiteralSelectItem);
      if (parsedItems.length > 0 && parsedItems.every((item) => item !== null)) {
        const items = parsedItems as Array<{ name: string; columnType: string; dataType: string; value: CellValue }>;
        const columns: QueryColumn[] = items.map((item) => ({
          name: item.name,
          columnType: item.columnType,
          dataType: item.dataType,
          nullable: item.value.kind === "null",
          isPrimaryKey: false,
          isUnsigned: false,
          isBinary: false,
        }));
        return buildResultSet(columns, [items.map((item) => item.value)], {
          statement: trimmed,
          executionTimeMs: Math.max(1, Math.round(performance.now() - started)),
        });
      }
    }
    if (/select\s+version\s*\(/i.test(trimmed)) {
      return buildResultSet(
        [{ name: "VERSION()", columnType: "varchar(255)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
        [[text("8.4.2-mock-opencat")]],
        { statement: trimmed, executionTimeMs: 1 },
      );
    }
    if (/select\s+1\s*\+\s*1/i.test(trimmed)) {
      return buildResultSet(
        [{ name: "1 + 1", columnType: "bigint", dataType: "bigint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
        [[num("2")]],
        { statement: trimmed },
      );
    }
    if (/select\s+now\s*\(/i.test(trimmed)) {
      return buildResultSet(
        [{ name: "NOW()", columnType: "datetime", dataType: "datetime", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
        [[text(new Date().toISOString().slice(0, 19).replace("T", " "))]],
        { statement: trimmed },
      );
    }
    if (/show\s+databases/i.test(trimmed)) {
      return buildResultSet(
        [
          { name: "Database", columnType: "varchar(64)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
          { name: "Charset", columnType: "varchar(32)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
        ],
        Array.from(state.databases.values()).map((database) => [text(database.info.name), text(database.info.charset ?? "utf8mb4")]),
        { statement: trimmed },
      );
    }
    const showTables = trimmed.match(/^show\s+(?:full\s+)?tables(?:\s+from\s+`?(\w+)`?)?/i);
    if (showTables) {
      const database = findBySchema(showTables[1] ?? schema ?? "opencat_demo");
      const rows = [
        ...Array.from(database.tables.values()).map((table) => [text(table.name), text("BASE TABLE")]),
        ...Array.from(database.views.values()).map((view) => [text(view.name), text("VIEW")]),
      ];
      return buildResultSet(
        [
          { name: "Tables_in_" + database.info.name, columnType: "varchar(64)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
          { name: "Table_type", columnType: "varchar(16)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
        ],
        rows,
        { statement: trimmed },
      );
    }
    const showCreate = trimmed.match(/^show\s+create\s+table\s+(?:`?(\w+)`?\.)?`?(\w+)`?/i);
    if (showCreate) {
      const schemaName = showCreate[1] ?? schema ?? "opencat_demo";
      const tableName = showCreate[2] ?? "";
      const table = findTable(schemaName, tableName);
      return buildResultSet(
        [
          { name: "Table", columnType: "varchar(64)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
          { name: "Create Table", columnType: "longtext", dataType: "longtext", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
        ],
        [[text(table.name), text(buildCreateStatement(table))]],
        { statement: trimmed },
      );
    }
    const fromMatch = trimmed.match(/\bfrom\s+(?:`?(\w+)`?\.)?`?(\w+)`?/i);
    if (fromMatch) {
      const schemaName = fromMatch[1] ?? schema ?? "opencat_demo";
      const tableName = fromMatch[2] ?? "";
      const table = findTable(schemaName, tableName);
      const whereMatch = trimmed.match(/\bwhere\s+(.+?)(?:\bgroup\s+by\b|\border\s+by\b|\blimit\b|$)/i);
      let rows = table.rows.filter((row) => matchesWhere(row, whereMatch?.[1]));
      const orderMatch = trimmed.match(/\border\s+by\s+`?(\w+)`?\s*(asc|desc)?/i);
      const isGrouped = /\bgroup\s+by\b/i.test(trimmed);
      if (!isGrouped && orderMatch?.[1]) {
        const columnName = orderMatch[1];
        const direction = orderMatch[2]?.toLowerCase() === "desc" ? -1 : 1;
        rows = [...rows].sort((a, b) => compareCellValues(a[columnName], b[columnName]) * direction);
      }
      if (/\bcount\s*\(\s*\*\s*\)/i.test(trimmed)) {
        const alias = trimmed.match(/count\s*\(\s*\*\s*\)\s+(?:as\s+)?`?(\w+)`?/i)?.[1] ?? "COUNT(*)";
        return buildResultSet(
          [{ name: alias, columnType: "bigint", dataType: "bigint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
          [[num(String(rows.length))]],
          { statement: trimmed, executionTimeMs: Math.max(1, Math.round(performance.now() - started)) },
        );
      }
      if (/\bgroup\s+by\s+`?(\w+)`?/i.test(trimmed)) {
        const groupColumn = trimmed.match(/\bgroup\s+by\s+`?(\w+)`?/i)?.[1] ?? "status";
        const groups = new Map<string, { label: CellValue; count: number; sum: number }>();
        for (const row of rows) {
          const cell = row[groupColumn] ?? nul;
          const key = cell.kind === "text" || cell.kind === "number" ? cell.value : cellKey(cell);
          const amountCell = row.amount;
          const amount = amountCell?.kind === "number" ? Number.parseFloat(amountCell.value) : 1;
          const current = groups.get(key);
          if (current) {
            current.count += 1;
            current.sum += amount;
          } else {
            groups.set(key, { label: cell, count: 1, sum: amount });
          }
        }
        const columns: QueryColumn[] = [
          { name: groupColumn, columnType: "varchar(64)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
          { name: "total", columnType: "bigint", dataType: "bigint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
        ];
        if (/\bsum\s*\(/i.test(trimmed)) columns.push({ name: "total_amount", columnType: "decimal(24,2)", dataType: "decimal", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false });
        const resultRows = Array.from(groups.values()).map((group) => {
          const row: CellValue[] = [cloneCell(group.label), num(String(group.count))];
          if (columns.length > 2) row.push(num(group.sum.toFixed(2)));
          return row;
        });
        return buildResultSet(columns, resultRows, { statement: trimmed });
      }
      const limit = parseLimit(trimmed);
      const effectiveLimit = limit !== undefined ? Math.min(limit, maxRows ?? limit) : (maxRows ?? 1_000_000);
      const sliced = rows.slice(0, effectiveLimit);
      const selected = trimmed.match(/^select\s+(.+?)\s+from\s/i)?.[1]?.trim();
      let columns = table.columns;
      if (selected && selected !== "*" && !selected.includes("(")) {
        const names = selected.split(",").map((item) => item.trim().replace(/^`|`$/g, "").split(/\s+as\s+/i)[0]?.trim() ?? "");
        const picked = names.map((name) => table.columns.find((column) => column.name === name)).filter((column): column is ColumnSchema => Boolean(column));
        if (picked.length > 0) columns = picked;
      }
      const resultRows = sliced.map((row) => columns.map((column) => cloneCell(row[column.name] ?? nul)));
      return buildResultSet(tableColumns({ ...table, columns }), resultRows, {
        statement: trimmed,
        truncated: rows.length > effectiveLimit,
        executionTimeMs: Math.max(1, Math.round(performance.now() - started)),
      });
    }
    return buildResultSet(
      [{ name: "result", columnType: "varchar(255)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
      [[text("OK")]],
      { statement: trimmed },
    );
  }
  if (lower.startsWith("show")) {
    return buildResultSet(
      [{ name: "Variable_name", columnType: "varchar(64)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }, { name: "Value", columnType: "varchar(255)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false }],
      [[text("character_set_client"), text("utf8mb4")], [text("sql_mode"), text("STRICT_TRANS_TABLES")]],
      { statement: trimmed },
    );
  }
  if (lower.startsWith("insert")) {
    return buildResultSet([], [], { affectedRows: 1, lastInsertId: "9007199254740995", statement: trimmed, executionTimeMs: Math.max(1, Math.round(performance.now() - started)) });
  }
  if (lower.startsWith("update") || lower.startsWith("delete")) {
    return buildResultSet([], [], { affectedRows: 1, statement: trimmed, executionTimeMs: Math.max(1, Math.round(performance.now() - started)) });
  }
  if (lower.startsWith("set") || lower.startsWith("use") || lower.startsWith("create") || lower.startsWith("alter") || lower.startsWith("drop")) {
    return buildResultSet([], [], { affectedRows: 0, statement: trimmed, warnings: lower.startsWith("drop") ? ["DROP 操作已在 Mock 环境中安全模拟"] : [] });
  }
  error("QUERY_FAILED", `You have an error in your SQL syntax near '${trimmed.slice(0, 24)}'`, { mysqlErrno: 1064, sqlState: "42000" });
}

function handleMultiQuery(request: MultiQueryRequest): MultiQueryResponse {
  const started = performance.now();
  if (state.cancelledQueries.has(request.queryId)) {
    error("QUERY_CANCELLED", "Query was cancelled by user");
  }
  const statements = splitSqlStatements(request.sql);
  if (statements.length === 0) error("INVALID_INPUT", "SQL 语句不能为空");
  const explicitMax = request.maxRows !== null && request.maxRows !== undefined && request.maxRows > 0
    ? Math.min(1_000_000, Math.trunc(request.maxRows))
    : null;
  const results = statements.map((statement) => {
    const hasExplicitLimit = findTopLevelKeyword(statement.text, "limit") >= 0;
    const maxRows = explicitMax ?? (hasExplicitLimit ? 1_000_000 : DEFAULT_QUERY_ROW_LIMIT);
    return executeSingleStatement(request.connectionId, request.schema ?? null, statement.text, maxRows);
  });
  const totalExecutionTimeMs = Math.max(1, Math.round(performance.now() - started));
  state.history.unshift({
    id: nextId("hist"),
    connectionId: request.connectionId,
    schema: request.schema ?? null,
    sql: request.sql,
    executedAt: new Date().toISOString(),
    durationMs: totalExecutionTimeMs,
    rowCount: results.reduce((sum, result) => sum + result.rowCount, 0),
    success: true,
  });
  state.history = state.history.slice(0, 100);
  return { queryId: request.queryId, results, totalExecutionTimeMs };
}

function connectionReadOnly(connectionId: string): boolean {
  return state.configs.get(connectionId)?.readOnly ?? false;
}

function ensureWritable(connectionId: string, operation: string): void {
  if (connectionReadOnly(connectionId)) {
    error("READ_ONLY", `只读连接禁止执行${operation}`);
  }
}

function csvCell(value: CellValue, nullAs: string): string {
  if (value.kind === "null") return nullAs;
  let textValue: string;
  if (value.kind === "text") textValue = value.value;
  else if (value.kind === "number") textValue = value.value;
  else if (value.kind === "bool") textValue = value.value ? "1" : "0";
  else if (value.kind === "json") textValue = value.value;
  else textValue = `0x${value.hex.toUpperCase()}`;
  const formulaDanger = (value.kind === "text" || value.kind === "json") && /^[=+\-@\t\r]/.test(textValue);
  if (formulaDanger) textValue = `'${textValue}`;
  return /[",\r\n]/.test(textValue) ? `"${textValue.replace(/"/g, '""')}"` : textValue;
}

function csvHeader(name: string): string {
  const safe = /^[=+\-@\t\r]/.test(name) ? `'${name}` : name;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function jsonRows(columns: string[], rows: CellValue[][]): unknown[] {
  const keyCounts = new Map<string, number>();
  const uniqueKeys = columns.map((name) => {
    const count = (keyCounts.get(name) ?? 0) + 1;
    keyCounts.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  });
  return rows.map((row) => {
    const record: Record<string, unknown> = {};
    uniqueKeys.forEach((key, index) => {
      const cell = row[index] ?? nul;
      if (cell.kind === "null") record[key] = null;
      else if (cell.kind === "text" || cell.kind === "number") record[key] = cell.value;
      else if (cell.kind === "bool") record[key] = cell.value;
      else if (cell.kind === "json") {
        try { record[key] = JSON.parse(cell.value); } catch { record[key] = cell.value; }
      } else record[key] = `0x${cell.hex.toUpperCase()}`;
    });
    return record;
  });
}

function sqlInsertRows(tableName: string, columns: string[], rows: CellValue[][]): string {
  if (rows.length === 0) return "";
  const columnSql = columns.map(quoteIdent).join(", ");
  return rows
    .map((row) => `INSERT INTO ${quoteIdent(tableName)} (${columnSql}) VALUES (${row.map((cell) => sqlLiteral(cell ?? nul)).join(", ")});`)
    .join("\n") + "\n";
}

function handleExport(request: ExportRequest): ExportResponse {
  if (!request.source && !request.sql) error("INVALID_INPUT", "导出需要 resultSet 或 SQL 查询");
  const nullAs = request.nullAs ?? "NULL";
  if (nullAs.length > 64 || /[\x00-\x1f\x7f]/.test(nullAs) || /^[=+\-@\t\r]/.test(nullAs)) {
    error("INVALID_INPUT", "nullAs 无效");
  }
  const destinationInput = request.destinationPath?.trim() ?? "";
  if (destinationInput.includes("\0")) error("INVALID_INPUT", "目标路径包含无效字符");
  const destinationPath = destinationInput || `~/Downloads/opencat-export-${Date.now()}.${request.format === "sqlInsert" ? "sql" : request.format}`;
  if (mockFileSystem.has(destinationPath) && !request.overwrite) {
    error("INVALID_INPUT", `目标文件已存在：${destinationPath}，请确认覆盖`);
  }
  if (destinationInput && /\/[^/]+\/[^/]+$/.test(destinationInput)) {
    const parent = destinationInput.slice(0, destinationInput.lastIndexOf("/"));
    if (!parent.endsWith("/Downloads") && !parent.endsWith("/tmp") && parent !== "." && parent !== "~" && parent !== "~/" && parent !== "") {
      if (!mockFileSystem.has(`${parent}/.dir`)) error("INVALID_INPUT", `导出目录不存在：${parent}`);
    }
  }
  const readOnly = connectionReadOnly(request.connectionId);
  let columns: string[] = [];
  let rows: CellValue[][] = [];
  let truncated = false;
  let sourceSql: string | null = null;
  if (request.source?.kind === "resultSet") {
    columns = request.source.columns;
    rows = request.source.rows;
    truncated = request.source.truncated;
    sourceSql = request.source.statement ?? null;
    if (columns.length === 0) error("INVALID_INPUT", "结果集导出至少需要一列");
  } else {
    const sql = request.source?.kind === "query" ? request.source.sql : request.sql ?? "";
    if (!sql.trim()) error("INVALID_INPUT", "导出 SQL 不能为空");
    const statements = splitSqlStatements(sql);
    if (!isReadOnlySql(sql)) {
      if (readOnly) error("READ_ONLY", "只读连接禁止执行写入型导出 SQL");
      error("INVALID_INPUT", "导出 SQL 必须是只读查询");
    }
    if (statements.length !== 1) error("INVALID_INPUT", "导出 SQL 只能包含一条只读语句");
    sourceSql = sql;
    const schema = request.schema ?? state.configs.get(request.connectionId)?.database ?? "opencat_demo";
    const first = statements[0]?.text ?? sql;
    const result = executeSingleStatement(request.connectionId, schema, first);
    columns = result.columns.map((column) => column.name);
    rows = result.rows;
    truncated = result.truncated;
  }
  if (request.maxRows !== null && request.maxRows !== undefined && rows.length > request.maxRows) {
    rows = rows.slice(0, Math.max(0, request.maxRows));
    truncated = true;
  }
  const tableName = request.tableName?.trim() || "exported_rows";
  if (request.format === "sqlInsert" && !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(tableName)) {
    error("INVALID_INPUT", "表名无效");
  }
  let content: string;
  if (request.format === "csv") {
    const lines: string[] = [];
    if (request.includeHeaders) lines.push(columns.map(csvHeader).join(","));
    for (const row of rows) lines.push(row.map((cell) => csvCell(cell, nullAs)).join(","));
    content = "\uFEFF" + lines.join("\r\n") + (lines.length > 0 ? "\r\n" : "");
  } else if (request.format === "json") {
    content = JSON.stringify(jsonRows(columns, rows), null, 2) + "\n";
  } else {
    content = sqlInsertRows(tableName, columns, rows);
  }
  mockFileSystem.set(destinationPath, content);
  const encoded = new TextEncoder().encode(content);
  void sourceSql;
  return {
    format: request.format,
    destinationPath,
    bytesWritten: encoded.length,
    rowCount: rows.length,
    truncated,
    message: `已导出到 ${destinationPath}`,
  };
}

function handleAlterTable(request: { connectionId: string; schema?: string | null; table: string; operations: AlterTableOp[] }): TableStructure {
  const schema = request.schema ?? "opencat_demo";
  const database = findBySchema(schema);
  let table = findTable(schema, request.table);
  if (!database.tables.has(table.name)) error("QUERY_FAILED", `Cannot ALTER view '${table.name}'`);
  for (const operation of request.operations) {
    switch (operation.kind) {
      case "renameTable": {
        database.tables.delete(table.name);
        table = { ...table, name: operation.newName };
        database.tables.set(table.name, table);
        break;
      }
      case "addColumn": {
        const nextOrdinal = table.columns.length + 1;
        const newColumn = defToColumn(operation.column, nextOrdinal);
        table.columns.push(newColumn);
        for (const row of table.rows) row[newColumn.name] = nul;
        if (operation.column.primaryKey) table.indexes.push(index("PRIMARY", [newColumn.name], true, true));
        break;
      }
      case "modifyColumn": {
        const existing = table.columns.find((column) => column.name === operation.column.name);
        if (existing) {
          const updated = defToColumn(operation.column, existing.ordinalPosition);
          table.columns = table.columns.map((column) => (column.name === existing.name ? updated : column));
        }
        break;
      }
      case "dropColumn": {
        table.columns = table.columns.filter((column) => column.name !== operation.name);
        for (const row of table.rows) delete row[operation.name];
        break;
      }
      case "renameColumn": {
        table.columns = table.columns.map((column) => (column.name === operation.oldName ? { ...column, name: operation.newName } : column));
        for (const row of table.rows) {
          row[operation.newName] = row[operation.oldName] ?? nul;
          delete row[operation.oldName];
        }
        break;
      }
      case "addIndex":
        table.indexes.push(operation.index);
        break;
      case "dropIndex":
        table.indexes = table.indexes.filter((item) => item.name !== operation.name);
        break;
      case "addForeignKey":
        table.foreignKeys.push({
          name: operation.foreignKey.name ?? `fk_${table.name}_${table.foreignKeys.length + 1}`,
          columns: operation.foreignKey.columns,
          referencedSchema: operation.foreignKey.referencedSchema ?? schema,
          referencedTable: operation.foreignKey.referencedTable,
          referencedColumns: operation.foreignKey.referencedColumns,
          onUpdate: operation.foreignKey.onUpdate ?? "RESTRICT",
          onDelete: operation.foreignKey.onDelete ?? "RESTRICT",
        });
        break;
      case "dropForeignKey":
        table.foreignKeys = table.foreignKeys.filter((item) => item.name !== operation.name);
        break;
      case "setComment":
        table.comment = operation.comment;
        break;
      case "setEngine":
        table.engine = operation.engine;
        break;
      case "setCharsetCollation":
        table.charset = operation.charset;
        table.collation = operation.collation ?? table.collation;
        break;
    }
  }
  return buildStructure(table);
}

function createTableFromRequest(request: CreateTableRequest): TableStructure {
  const schema = request.schema ?? "opencat_demo";
  const database = findBySchema(schema);
  if (database.tables.has(request.table)) {
    error("QUERY_FAILED", `Table '${request.table}' already exists`, { mysqlErrno: 1050, sqlState: "42S01" });
  }
  const columns = request.columns.map((column, i) => defToColumn(column, i + 1));
  const indexes = [...(request.indexes ?? [])];
  const pkColumns = request.columns.filter((column) => column.primaryKey).map((column) => column.name);
  if (pkColumns.length > 0 && !indexes.some((item) => item.primary)) {
    indexes.unshift(index("PRIMARY", pkColumns, true, true));
  }
  for (const column of request.columns) {
    if (column.unique) indexes.push(index(`uniq_${request.table}_${column.name}`, [column.name], true));
  }
  const table = createTable(schema, request.table, columns, [], {
    indexes,
    foreignKeys: request.foreignKeys.map((fk) => ({
      name: fk.name ?? `fk_${request.table}_${fk.columns.join("_")}`,
      columns: fk.columns,
      referencedSchema: fk.referencedSchema ?? schema,
      referencedTable: fk.referencedTable,
      referencedColumns: fk.referencedColumns,
      onUpdate: fk.onUpdate ?? "RESTRICT",
      onDelete: fk.onDelete ?? "RESTRICT",
    })),
    engine: request.engine ?? "InnoDB",
    charset: request.charset ?? "utf8mb4",
    collation: request.collation ?? defaultCollationForCharset(request.charset ?? "utf8mb4"),
    comment: request.comment ?? "",
  });
  database.tables.set(table.name, table);
  database.info.tableCount = database.tables.size;
  return buildStructure(table);
}

export function createMockServer(): (command: string, request: unknown) => Promise<unknown> {
  return async (command: string, rawRequest: unknown): Promise<unknown> => {
    const request = rawRequest as never;
    switch (command) {
      case "save_connection": {
        const req = request as {
          id?: string | null;
          name: string;
          host: string;
          port: number;
          username: string;
          password: string;
          database?: string | null;
          sslMode: ConnectionSummary["sslMode"];
          connectTimeoutSecs: number;
          readOnly: boolean;
          color?: string | null;
        };
        const id = req.id ?? nextId("conn");
        const existing = state.configs.get(id);
        const summary: ConnectionSummary = {
          id,
          name: req.name,
          host: req.host,
          port: req.port,
          username: req.username,
          database: req.database ?? null,
          sslMode: req.sslMode,
          readOnly: req.readOnly,
          color: req.color ?? null,
        };
        const config: ConnectionConfig = {
          ...summary,
          password: req.password ?? existing?.password ?? "",
          connectTimeoutSecs: req.connectTimeoutSecs,
        };
        state.connections.set(id, summary);
        state.configs.set(id, config);
        if (existing) {
          state.statuses.set(id, "disconnected");
          state.cancelledQueries.clear();
        }
        if (!state.statuses.has(id)) state.statuses.set(id, "disconnected");
        return cloneStateValue(summary);
      }
      case "list_connections":
        return cloneStateValue(Array.from(state.connections.values()));
      case "get_connection": {
        const req = request as { connectionId: string };
        const config = state.configs.get(req.connectionId);
        if (!config) error("NOT_FOUND", `Connection '${req.connectionId}' not found`);
        return cloneStateValue(config);
      }
      case "delete_connection": {
        const req = request as { id: string };
        state.connections.delete(req.id);
        state.configs.delete(req.id);
        state.statuses.delete(req.id);
        return null;
      }
      case "test_connection": {
        const req = request as { config: ConnectionConfig };
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (!req.config.host || req.config.host.includes("invalid") || req.config.host.includes("unreachable") || req.config.password === "wrong") {
          return {
            success: false,
            message: "无法连接到 MySQL 服务器",
            error: {
              code: "CONNECTION_FAILED",
              message: `Can't connect to MySQL server on '${req.config.host}:${req.config.port}' (Connection refused)`,
              mysqlErrno: 2003,
              sqlState: "HY000",
            },
          };
        }
        return { success: true, message: "Connection successful", serverVersion: "8.4.2", latencyMs: 8 };
      }
      case "connect_connection": {
        const req = request as { connectionId: string };
        const config = state.configs.get(req.connectionId);
        if (!config) error("NOT_FOUND", `Connection '${req.connectionId}' not found`);
        state.statuses.set(req.connectionId, "connecting");
        state.statuses.set(req.connectionId, "connected");
        return "connected";
      }
      case "disconnect_connection": {
        const req = request as { connectionId: string };
        state.statuses.set(req.connectionId, "disconnected");
        return null;
      }
      case "get_connection_status": {
        const req = request as { connectionId: string };
        return state.statuses.get(req.connectionId) ?? "disconnected";
      }
      case "list_databases": {
        return Array.from(state.databases.values()).map((database) => ({ ...database.info }));
      }
      case "create_database": {
        const req = request as CreateDatabaseRequest;
        ensureWritable(req.connectionId, "创建数据库");
        if (!req.name.trim()) error("INVALID_INPUT", "数据库名不能为空");
        if (state.databases.has(req.name)) error("QUERY_FAILED", `Can't create database '${req.name}'; database exists`, { mysqlErrno: 1007, sqlState: "HY000" });
        const info: DatabaseInfo = {
          name: req.name,
          charset: req.charset ?? "utf8mb4",
          collation: req.collation ?? defaultCollationForCharset(req.charset ?? "utf8mb4"),
          sizeBytes: 0,
          tableCount: 0,
        };
        state.databases.set(req.name, { info, tables: new Map(), views: new Map(), routines: [] });
        return { ...info };
      }
      case "drop_database": {
        const req = request as { connectionId: string; database: string };
        ensureWritable(req.connectionId, "删除数据库");
        if (!state.databases.has(req.database)) error("NOT_FOUND", `Unknown database '${req.database}'`);
        state.databases.delete(req.database);
        return null;
      }
      case "list_tables": {
        const req = request as { connectionId: string; schema: string };
        const database = findBySchema(req.schema);
        for (const table of database.tables.values()) ensureBenchmarkRows(table);
        return Array.from(database.tables.values()).map<TableInfo>((table) => ({
          schema: table.schema,
          name: table.name,
          engine: table.engine,
          rowCount: table.rows.length,
          sizeBytes: table.rows.length * 128,
          comment: table.comment,
          updatedAt: new Date(Date.now() - 3600000).toISOString(),
        }));
      }
      case "list_views": {
        const req = request as { connectionId: string; schema: string };
        const database = findBySchema(req.schema);
        return Array.from(database.views.values()).map<ViewInfo>((view) => ({
          schema: view.schema,
          name: view.name,
          definer: view.definer,
          securityType: view.securityType,
          isUpdatable: view.isUpdatable,
        }));
      }
      case "list_routines": {
        const req = request as { connectionId: string; schema: string };
        const database = findBySchema(req.schema);
        return cloneStateValue(database.routines);
      }
      case "get_table_structure": {
        const req = request as { connectionId: string; schema: string; table: string };
        const table = findTable(req.schema, req.table);
        return cloneStateValue(buildStructure(table));
      }
      case "create_table": {
        const req = request as CreateTableRequest;
        ensureWritable(req.connectionId, "创建表");
        return cloneStateValue(createTableFromRequest(req));
      }
      case "alter_table": {
        const req = request as { connectionId: string; schema?: string | null; table: string; operations: AlterTableOp[] };
        ensureWritable(req.connectionId, "修改表结构");
        return cloneStateValue(handleAlterTable(req));
      }
      case "drop_table": {
        const req = request as { connectionId: string; schema: string; table: string };
        ensureWritable(req.connectionId, "删除表");
        const database = findBySchema(req.schema);
        if (database.tables.has(req.table)) database.tables.delete(req.table);
        else if (database.views.has(req.table)) database.views.delete(req.table);
        else error("NOT_FOUND", `Unknown table '${req.schema}.${req.table}'`);
        database.info.tableCount = database.tables.size;
        return null;
      }
      case "execute_multi_query": {
        const req = request as MultiQueryRequest;
        if (connectionReadOnly(req.connectionId) && !isReadOnlySql(req.sql)) {
          error("READ_ONLY", "只读连接禁止执行写操作");
        }
        if (state.cancelledQueries.has(req.queryId)) {
          state.cancelledQueries.delete(req.queryId);
          error("QUERY_CANCELLED", "Query was cancelled by user");
        }
        const fromMatch = req.sql.match(/\bfrom\s+(?:`?(\w+)`?\.)?`?(\w+)`?/i);
        if (fromMatch) {
          const schemaName = fromMatch[1] ?? req.schema ?? "opencat_demo";
          const tableName = fromMatch[2] ?? "";
          const database = state.databases.get(schemaName);
          const table = database?.tables.get(tableName);
          if (table) ensureBenchmarkRows(table);
        }
        const sleepMatch = req.sql.match(/\bsleep\s*\(\s*(\d+(?:\.\d+)?)\s*\)/i);
        if (sleepMatch?.[1]) {
          const durationMs = Math.min(15000, Number.parseFloat(sleepMatch[1]) * 1000);
          const startedWait = performance.now();
          const timeoutMs = req.timeoutMs && req.timeoutMs > 0 ? req.timeoutMs : 30000;
          while (performance.now() - startedWait < durationMs) {
            if (performance.now() - startedWait >= timeoutMs) {
              state.cancelledQueries.delete(req.queryId);
              error("QUERY_CANCELLED", "查询超时");
            }
            if (state.cancelledQueries.has(req.queryId)) {
              state.cancelledQueries.delete(req.queryId);
              const elapsed = Math.round(performance.now() - startedWait);
              state.history.unshift({
                id: nextId("hist"),
                connectionId: req.connectionId,
                schema: req.schema ?? null,
                sql: req.sql,
                executedAt: new Date().toISOString(),
                durationMs: elapsed,
                rowCount: 0,
                success: false,
                errorMessage: "Query was cancelled by user",
              });
              error("QUERY_CANCELLED", "Query was cancelled by user");
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        try {
          return handleMultiQuery(req);
        } catch (err) {
          const appErr = err as { message?: string };
          state.history.unshift({
            id: nextId("hist"),
            connectionId: req.connectionId,
            schema: req.schema ?? null,
            sql: req.sql,
            executedAt: new Date().toISOString(),
            durationMs: 1,
            rowCount: 0,
            success: false,
            errorMessage: appErr.message ?? "Query failed",
          });
          state.history = state.history.slice(0, 100);
          throw err;
        }
      }
      case "cancel_query": {
        const req = request as { connectionId: string; queryId: string };
        state.cancelledQueries.add(req.queryId);
        return null;
      }
      case "fetch_table_data": {
        const req = request as TableDataRequest;
        const table = findTable(req.schema ?? "opencat_demo", req.table);
        ensureBenchmarkRows(table);
        return fetchTableData(req);
      }
      case "apply_table_changes": {
        const req = request as ApplyChangesRequest;
        ensureWritable(req.connectionId, "修改表数据");
        const table = findTable(req.schema ?? "opencat_demo", req.table);
        const statements = mutationStatements(table, req.mutations);
        if (req.previewOnly) {
          return { previewOnly: true, statements, applied: false, affectedRows: 0, executionTimeMs: 1 } satisfies ApplyChangesResponse;
        }
        const affected = applyMutations(table, req.mutations);
        return { previewOnly: false, statements, applied: true, affectedRows: affected, executionTimeMs: 2 } satisfies ApplyChangesResponse;
      }
      case "export_query_result":
        return handleExport(request as ExportRequest);
      case "list_query_history": {
        const req = request as { connectionId?: string | null; limit?: number | null } | undefined;
        let history = state.history;
        if (req?.connectionId) history = history.filter((item) => item.connectionId === req.connectionId);
        return cloneStateValue(history.slice(0, req?.limit ?? 50));
      }
      case "clear_query_history": {
        const req = request as { connectionId?: string | null } | undefined;
        state.history = req?.connectionId ? state.history.filter((item) => item.connectionId !== req.connectionId) : [];
        return null;
      }
      case "save_query": {
        const req = request as { id?: string | null; name: string; description?: string | null; sql: string; connectionId?: string | null; schema?: string | null; tags: string[] };
        if (!req.name.trim()) error("INVALID_INPUT", "保存名称不能为空");
        const existing = req.id ? state.savedQueries.find((item) => item.id === req.id) : undefined;
        const item: SavedQueryItem = {
          id: existing?.id ?? nextId("saved"),
          name: req.name,
          description: req.description ?? null,
          sql: req.sql,
          connectionId: req.connectionId ?? null,
          schema: req.schema ?? null,
          tags: req.tags ?? [],
          createdAt: existing?.createdAt ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (existing) state.savedQueries = state.savedQueries.map((entry) => (entry.id === existing.id ? item : entry));
        else state.savedQueries.unshift(item);
        return cloneStateValue(item);
      }
      case "list_saved_queries":
        return cloneStateValue(state.savedQueries);
      case "delete_saved_query": {
        const req = request as { id: string };
        state.savedQueries = state.savedQueries.filter((item) => item.id !== req.id);
        return null;
      }
      default:
        error("NOT_IMPLEMENTED", `Unsupported mock command "${command}"`);
    }
  };
}

export const mockServer = createMockServer();
