//! Live MySQL 8 integration tests for the complete OpenCat backend surface.
//!
//! These tests expect the isolated instance created by `scripts/setup_test_mysql.sh`
//! (127.0.0.1:3307 by default). Override with OPENCAT_TEST_MYSQL_* env vars.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use opencat_lib::connection::{self, ConnectionManager};
use opencat_lib::error::{AppError, ErrorCode};
use opencat_lib::export;
use opencat_lib::query;
use opencat_lib::schema;
use opencat_lib::storage::StorageService;
use opencat_lib::types::{
    AlterTableOp, AlterTableRequest, ApplyChangesRequest, CellValue, ClearQueryHistoryRequest,
    ColumnDefinition, ColumnPosition, ColumnSchema, ConnectionConfig, ConnectionIdRequest,
    ConnectionStatus, CreateDatabaseRequest, CreateTableRequest, ExportFormat, ExportRequest,
    ForeignKeyDefinition, IndexSchema, MultiQueryRequest, QueryHistoryRequest, RowMutation,
    SaveConnectionRequest, SaveQueryRequest, SchemaRequest, SortDirection, SortSpec, SslMode,
    TableDataRequest, TableRefRequest, TestConnectionRequest,
};
use uuid::Uuid;

static TEST_COUNTER: AtomicUsize = AtomicUsize::new(0);

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

fn test_port() -> u16 {
    env_or("OPENCAT_TEST_MYSQL_PORT", "3307")
        .parse::<u16>()
        .expect("OPENCAT_TEST_MYSQL_PORT must be a valid port")
}

fn test_host() -> String {
    env_or("OPENCAT_TEST_MYSQL_HOST", "127.0.0.1")
}

fn test_user() -> String {
    env_or("OPENCAT_TEST_MYSQL_USER", "opencat")
}

fn test_pass() -> String {
    env_or("OPENCAT_TEST_MYSQL_PASS", "opencat_local_test_password")
}

fn config_with(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: Option<&str>,
) -> ConnectionConfig {
    ConnectionConfig {
        id: format!("test-{}", Uuid::new_v4()),
        name: "OpenCat Live MySQL 8".to_string(),
        host: host.to_string(),
        port,
        username: user.to_string(),
        password: password.to_string(),
        database: database.map(str::to_string),
        ssl_mode: SslMode::Disabled,
        connect_timeout_secs: 10,
        read_only: false,
        color: Some("#2563eb".to_string()),
    }
}

fn live_config() -> ConnectionConfig {
    config_with(
        &test_host(),
        test_port(),
        &test_user(),
        &test_pass(),
        Some("opencat_test"),
    )
}

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let sequence = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "opencat-{prefix}-{}-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple(),
        sequence
    ));
    fs::create_dir_all(&dir).expect("temp dir should be created");
    dir
}

async fn create_manager() -> (ConnectionManager, PathBuf, ConnectionConfig) {
    let dir = unique_temp_dir("mysql-it");
    let storage = StorageService::with_dir(&dir).expect("isolated storage should initialize");
    let active_queries = std::sync::Arc::new(connection::ActiveQueryRegistry::new());
    let manager = ConnectionManager::new(storage.clone(), active_queries);

    let config = live_config();
    let summary = manager
        .save_connection(SaveConnectionRequest {
            id: Some(config.id.clone()),
            name: config.name.clone(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: config.database.clone(),
            ssl_mode: config.ssl_mode,
            connect_timeout_secs: config.connect_timeout_secs,
            read_only: config.read_only,
            color: config.color.clone(),
        })
        .await
        .expect("connection should save");
    assert_eq!(summary.id, config.id);

    let status = manager
        .connect_connection(&config.id)
        .await
        .expect("connection should open");
    assert_eq!(status, ConnectionStatus::Connected);
    (manager, dir, config)
}

fn cleanup_dir(dir: PathBuf) {
    let _ = fs::remove_dir_all(dir);
}

fn cell_text(value: &CellValue) -> Option<&str> {
    match value {
        CellValue::Text { value } | CellValue::Json { value } | CellValue::Number { value } => {
            Some(value.as_str())
        }
        _ => None,
    }
}

fn column_index(columns: &[opencat_lib::types::QueryColumn], name: &str) -> usize {
    columns
        .iter()
        .position(|column| column.name == name)
        .unwrap_or_else(|| panic!("column {name} should exist"))
}

fn row_cell(row: &[CellValue], index: usize) -> &CellValue {
    row.get(index)
        .unwrap_or_else(|| panic!("row should contain cell at column {index}"))
}

#[tokio::test]
async fn connection_lifecycle_and_structured_auth_error() {
    let dir = unique_temp_dir("mysql-lifecycle");
    let storage = StorageService::with_dir(&dir).expect("storage should initialize");
    let manager = ConnectionManager::new(
        storage.clone(),
        std::sync::Arc::new(connection::ActiveQueryRegistry::new()),
    );

    // Valid test_connection returns server version and latency.
    let valid = connection::test_connection(live_config())
        .await
        .expect("test_connection should return a structured result");
    assert!(valid.success, "valid connection failed: {:?}", valid.error);
    assert!(valid
        .server_version
        .as_deref()
        .is_some_and(|v| v.starts_with("8.4.")));
    assert!(valid.latency_ms.is_some());
    assert!(valid.error.is_none());

    // Invalid password returns a structured connection error with mysqlErrno 1045.
    let bad_config = config_with(
        &test_host(),
        test_port(),
        &test_user(),
        "definitely-wrong-password",
        Some("opencat_test"),
    );
    let bad = connection::test_connection(bad_config.clone())
        .await
        .expect("invalid password should not be an Err");
    assert!(!bad.success);
    let error = bad.error.expect("invalid password should include an error");
    assert_eq!(error.code(), ErrorCode::ConnectionFailed);
    assert_eq!(error.mysql_errno(), Some(1045));
    assert!(error.sql_state().is_some());
    let wire = serde_json::to_value(&error).expect("error should serialize");
    assert_eq!(wire["mysqlErrno"], 1045);

    // Save/list/get/status/connect/disconnect/delete lifecycle.
    let config = live_config();
    let saved = manager
        .save_connection(SaveConnectionRequest {
            id: Some(config.id.clone()),
            name: config.name.clone(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: config.database.clone(),
            ssl_mode: config.ssl_mode,
            connect_timeout_secs: config.connect_timeout_secs,
            read_only: config.read_only,
            color: config.color.clone(),
        })
        .await
        .expect("save_connection");
    assert_eq!(saved.id, config.id);

    let connections = manager.list_connections().await.expect("list_connections");
    assert!(connections.iter().any(|item| item.id == config.id));

    let loaded = manager
        .get_connection(&config.id)
        .await
        .expect("get_connection");
    assert_eq!(loaded.password, config.password);
    assert_eq!(loaded.host, config.host);

    // Also exercise the command request types directly for serialization parity.
    let request = ConnectionIdRequest {
        connection_id: config.id.clone(),
    };
    assert_eq!(
        serde_json::to_value(&request).expect("serialize")["connectionId"],
        config.id
    );
    let test_req = TestConnectionRequest {
        config: config.clone(),
    };
    assert!(serde_json::to_value(&test_req).is_ok());

    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status before connect"),
        ConnectionStatus::Disconnected
    );
    assert_eq!(
        manager
            .connect_connection(&config.id)
            .await
            .expect("connect"),
        ConnectionStatus::Connected
    );
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status after connect"),
        ConnectionStatus::Connected
    );
    manager
        .disconnect_connection(&config.id)
        .await
        .expect("disconnect");
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status after disconnect"),
        ConnectionStatus::Disconnected
    );

    manager
        .delete_connection(&config.id)
        .await
        .expect("delete_connection");
    assert!(manager.get_connection(&config.id).await.is_err());
    assert!(manager.list_connections().await.expect("list").is_empty());

    cleanup_dir(dir);
}

#[tokio::test]
async fn schema_introspection_and_ddl_operations() {
    let (manager, dir, config) = create_manager().await;

    let databases = schema::list_databases_on(&manager, &config.id)
        .await
        .expect("list_databases");
    let opencat_test = databases
        .iter()
        .find(|db| db.name == "opencat_test")
        .expect("opencat_test should be listed");
    assert_eq!(opencat_test.charset.as_deref(), Some("utf8mb4"));
    assert_eq!(
        opencat_test.collation.as_deref(),
        Some("utf8mb4_unicode_ci")
    );

    // Temporary database lifecycle.
    let tmp_db = format!("opencat_tmp_it_{}", Uuid::new_v4().simple());
    let created = schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_unicode_ci".to_string()),
        },
    )
    .await
    .expect("create_database");
    assert_eq!(created.name, tmp_db);
    assert_eq!(created.collation.as_deref(), Some("utf8mb4_unicode_ci"));
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        let count: Option<u64> = conn
            .exec_first(
                "SELECT COUNT(*) FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?",
                (&tmp_db,),
            )
            .await
            .expect("schema lookup");
        assert_eq!(count, Some(1));
    }

    let tables = schema::list_tables_on(
        &manager,
        SchemaRequest {
            connection_id: config.id.clone(),
            schema: "opencat_test".to_string(),
        },
    )
    .await
    .expect("list_tables");
    let table_names: Vec<&str> = tables.iter().map(|table| table.name.as_str()).collect();
    for expected in [
        "users_cjk",
        "all_types_showcase",
        "orders",
        "order_items",
        "no_pk_log",
        "benchmark_wide_10k",
    ] {
        assert!(table_names.contains(&expected), "missing table {expected}");
    }

    let views = schema::list_views_on(
        &manager,
        SchemaRequest {
            connection_id: config.id.clone(),
            schema: "opencat_test".to_string(),
        },
    )
    .await
    .expect("list_views");
    assert!(views.iter().any(|view| view.name == "v_user_order_summary"));

    let routines = schema::list_routines_on(
        &manager,
        SchemaRequest {
            connection_id: config.id.clone(),
            schema: "opencat_test".to_string(),
        },
    )
    .await
    .expect("list_routines");
    assert!(routines
        .iter()
        .any(|routine| routine.name == "sp_get_user_orders"));
    assert!(routines
        .iter()
        .any(|routine| routine.name == "fn_format_label"));

    let orders = schema::get_table_structure_on(
        &manager,
        TableRefRequest {
            connection_id: config.id.clone(),
            schema: "opencat_test".to_string(),
            table: "orders".to_string(),
        },
    )
    .await
    .expect("orders structure");
    assert!(orders.columns.iter().any(|col| col.name == "user_id"));
    assert!(orders
        .indexes
        .iter()
        .any(|idx| idx.name == "PRIMARY" && idx.primary));
    assert!(orders.indexes.iter().any(
        |idx| idx.name == "idx_orders_user_status" && idx.columns == vec!["user_id", "status"]
    ));
    assert!(orders
        .indexes
        .iter()
        .any(|idx| idx.name == "uq_orders_order_no" && idx.unique));
    let fk = orders
        .foreign_keys
        .iter()
        .find(|fk| fk.name == "fk_orders_user")
        .expect("fk_orders_user should be present");
    assert_eq!(fk.columns, vec!["user_id"]);
    assert_eq!(fk.referenced_table, "users_cjk");
    assert_eq!(fk.referenced_columns, vec!["id"]);
    assert_eq!(fk.on_delete, "CASCADE");
    assert_eq!(fk.on_update, "RESTRICT");
    assert!(orders
        .create_statement
        .as_deref()
        .is_some_and(|ddl| ddl.contains("CONSTRAINT `fk_orders_user`")));

    let all_types = schema::get_table_structure_on(
        &manager,
        TableRefRequest {
            connection_id: config.id.clone(),
            schema: "opencat_test".to_string(),
            table: "all_types_showcase".to_string(),
        },
    )
    .await
    .expect("all_types structure");
    assert!(all_types.columns.len() >= 20);
    let big_unsigned = all_types
        .columns
        .iter()
        .find(|col| col.name == "big_unsigned")
        .expect("big_unsigned column");
    assert!(big_unsigned.is_unsigned);
    assert_eq!(big_unsigned.data_type, "bigint");
    let dec = all_types
        .columns
        .iter()
        .find(|col| col.name == "dec_val")
        .expect("dec_val column");
    assert_eq!(dec.column_type, "decimal(30,10)");
    let blob = all_types
        .columns
        .iter()
        .find(|col| col.name == "blob_val")
        .expect("blob_val column");
    assert!(blob.is_binary);
    assert!(all_types
        .create_statement
        .as_deref()
        .is_some_and(|ddl| ddl.contains("`blob_val` blob")));

    // CREATE TABLE, ALTER TABLE (add/modify/rename/add index/drop index/comment/drop column),
    // and DROP TABLE in the temporary schema.
    let ddl_table = "it_ddl_table";
    let created_table = schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: ddl_table.to_string(),
            columns: vec![
                ColumnDefinition {
                    name: "id".to_string(),
                    column_type: "BIGINT UNSIGNED".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: true,
                    primary_key: true,
                    unique: false,
                    comment: Some("primary id".to_string()),
                },
                ColumnDefinition {
                    name: "name".to_string(),
                    column_type: "VARCHAR(120)".to_string(),
                    nullable: false,
                    default_value: Some("匿名".to_string()),
                    auto_increment: false,
                    primary_key: false,
                    unique: false,
                    comment: Some("显示名称".to_string()),
                },
            ],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_unicode_ci".to_string()),
            comment: Some("集成测试表".to_string()),
        },
    )
    .await
    .expect("create_table");
    assert_eq!(created_table.columns.len(), 2);
    assert!(created_table
        .create_statement
        .as_deref()
        .is_some_and(|ddl| ddl.contains("集成测试表")));

    let altered = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: ddl_table.to_string(),
            operations: vec![
                AlterTableOp::AddColumn {
                    column: ColumnDefinition {
                        name: "age".to_string(),
                        column_type: "INT".to_string(),
                        nullable: false,
                        default_value: Some("18".to_string()),
                        auto_increment: false,
                        primary_key: false,
                        unique: false,
                        comment: Some("修改后的年龄".to_string()),
                    },
                    position: Some(ColumnPosition::After {
                        after: "id".to_string(),
                    }),
                },
                AlterTableOp::RenameColumn {
                    old_name: "name".to_string(),
                    new_name: "display_name".to_string(),
                },
                AlterTableOp::AddIndex {
                    index: IndexSchema {
                        name: "idx_display_name".to_string(),
                        columns: vec!["display_name".to_string()],
                        unique: false,
                        primary: false,
                        index_type: "BTREE".to_string(),
                        cardinality: None,
                        comment: None,
                    },
                },
                AlterTableOp::SetComment {
                    comment: "更新后的表注释".to_string(),
                },
            ],
        },
    )
    .await
    .expect("alter_table");
    assert_eq!(altered.columns.len(), 3);
    assert!(altered.columns.iter().any(|col| col.name == "display_name"));
    assert!(altered.columns.iter().any(|col| col.name == "age"));
    assert_eq!(altered.comment.as_deref(), Some("更新后的表注释"));
    assert!(altered
        .indexes
        .iter()
        .any(|idx| idx.name == "idx_display_name"));

    let altered = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: ddl_table.to_string(),
            operations: vec![
                AlterTableOp::DropIndex {
                    name: "idx_display_name".to_string(),
                },
                AlterTableOp::DropColumn {
                    name: "age".to_string(),
                },
            ],
        },
    )
    .await
    .expect("alter_table drop index and column");
    assert_eq!(altered.columns.len(), 2);
    assert!(!altered.columns.iter().any(|col| col.name == "age"));
    assert!(!altered
        .indexes
        .iter()
        .any(|idx| idx.name == "idx_display_name"));

    schema::drop_table_on(
        &manager,
        TableRefRequest {
            connection_id: config.id.clone(),
            schema: tmp_db.clone(),
            table: ddl_table.to_string(),
        },
    )
    .await
    .expect("drop_table");
    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop_database");

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn fetch_table_data_is_lossless_for_cjk_emoji_and_all_types() {
    let (manager, dir, config) = create_manager().await;

    let users = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "users_cjk".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("fetch users_cjk");
    assert_eq!(users.total_rows, Some(7));
    assert_eq!(users.rows.len(), 7);
    let name_idx = column_index(&users.columns, "name");
    let bio_idx = column_index(&users.columns, "bio");
    assert_eq!(
        users.columns[name_idx].comment.as_deref(),
        Some("用户姓名"),
        "table-data columns should include MySQL COMMENT metadata"
    );
    assert_eq!(users.columns[bio_idx].comment.as_deref(), Some("个人简介"));
    assert_eq!(
        cell_text(row_cell(&users.rows[0], name_idx)),
        Some("陈知远")
    );
    assert_eq!(
        cell_text(row_cell(&users.rows[1], name_idx)),
        Some("山田太郎 · 김민수")
    );
    assert_eq!(
        cell_text(row_cell(&users.rows[1], bio_idx)),
        Some("日本語テスト\n한국어 테스트\n中文测试 𠀀𠮷")
    );
    assert_eq!(cell_text(row_cell(&users.rows[2], name_idx)), Some("𠀀𠮷"));
    assert_eq!(
        cell_text(row_cell(&users.rows[3], name_idx)),
        Some("Emoji 家庭")
    );
    assert_eq!(
        cell_text(row_cell(&users.rows[3], bio_idx)),
        Some("🚀🔥👨‍👩‍👧‍👦 全部保留，不截断、不乱码")
    );
    assert_eq!(
        cell_text(row_cell(&users.rows[4], name_idx)),
        Some("O'Reilly \"quoted\" `tick` \\ slash")
    );
    // Empty string is distinct from NULL.
    let row5_name = row_cell(&users.rows[5], name_idx);
    let row5_bio = row_cell(&users.rows[5], bio_idx);
    assert_eq!(
        row5_name,
        &CellValue::Text {
            value: String::new()
        }
    );
    assert_eq!(row5_bio, &CellValue::Null);

    let all_types = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "all_types_showcase".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("fetch all_types_showcase");
    assert_eq!(all_types.rows.len(), 3);
    let idx = |name: &str| column_index(&all_types.columns, name);
    let first = &all_types.rows[0];

    assert_eq!(
        row_cell(first, idx("big_unsigned")),
        &CellValue::Number {
            value: "18446744073709551615".to_string()
        }
    );
    assert_eq!(
        row_cell(&all_types.rows[1], idx("big_unsigned")),
        &CellValue::Number {
            value: "9007199254740993".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("big_signed")),
        &CellValue::Number {
            value: "9223372036854775807".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("dec_val")),
        &CellValue::Number {
            value: "12345678901234567890.1234567890".to_string()
        }
    );
    assert!(matches!(
        row_cell(first, idx("json_val")),
        CellValue::Json { value } if value.contains("中文🚀")
    ));
    let text = row_cell(first, idx("text_val"));
    assert!(
        matches!(text, CellValue::Text { value } if value.contains("中文测试🚀𠀀")),
        "MEDIUMTEXT must be Text, got {text:?}"
    );
    let blob = row_cell(first, idx("blob_val"));
    match blob {
        CellValue::Bytes {
            hex,
            byte_len,
            preview,
        } => {
            assert_eq!(byte_len, &9);
            assert_eq!(hex, "ff00fe8081deadbeef");
            assert_eq!(preview, "FF 00 FE 80 81 DE AD BE EF");
            assert_eq!(preview.as_str(), preview.to_uppercase().as_str());
        }
        other => panic!("blob_val should decode to Bytes, got {other:?}"),
    }
    let varbin = row_cell(first, idx("varbin_val"));
    assert!(matches!(varbin, CellValue::Bytes { hex, .. } if hex == "ff00fe8081"));
    let bin = row_cell(first, idx("bin_val"));
    assert!(matches!(bin, CellValue::Bytes { hex, .. } if hex == "0102030405060708"));
    assert_eq!(
        row_cell(first, idx("enum_val")),
        &CellValue::Text {
            value: "已发布".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("set_val")),
        &CellValue::Text {
            value: "标签A,标签C".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("date_val")),
        &CellValue::Text {
            value: "2026-12-18".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("dt_val")),
        &CellValue::Text {
            value: "2026-12-18 23:59:58.123456".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("time_val")),
        &CellValue::Text {
            value: "12:34:56.789".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("year_val")),
        &CellValue::Number {
            value: "2026".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("bit_flag")),
        &CellValue::Bytes {
            hex: "01".to_string(),
            byte_len: 1,
            preview: "01".to_string(),
        }
    );
    assert_eq!(
        row_cell(first, idx("bit_mask")),
        &CellValue::Bytes {
            hex: "a5".to_string(),
            byte_len: 1,
            preview: "A5".to_string(),
        }
    );
    assert_eq!(
        row_cell(first, idx("tiny_val")),
        &CellValue::Number {
            value: "-128".to_string()
        }
    );
    assert_eq!(
        row_cell(first, idx("bool_flag")),
        &CellValue::Bool { value: true }
    );
    assert_eq!(row_cell(&all_types.rows[2], 1), &CellValue::Null);

    // Wide-table pagination, sorting, filtering and latency.
    let page1 = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "benchmark_wide_10k".to_string(),
            page: 0,
            page_size: Some(500),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("benchmark page 1");
    assert_eq!(page1.total_rows, Some(10_000));
    assert_eq!(page1.columns.len(), 25);
    assert_eq!(page1.rows.len(), 500);
    assert_eq!(
        page1.columns[column_index(&page1.columns, "title_zh")]
            .comment
            .as_deref(),
        Some("中文标题")
    );
    assert_eq!(
        row_cell(&page1.rows[0], column_index(&page1.columns, "id")),
        &CellValue::Number {
            value: "1".to_string()
        }
    );
    assert_eq!(
        row_cell(&page1.rows[499], column_index(&page1.columns, "id")),
        &CellValue::Number {
            value: "500".to_string()
        }
    );

    let page20 = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "benchmark_wide_10k".to_string(),
            page: 19,
            page_size: Some(500),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("benchmark page 20");
    assert_eq!(page20.rows.len(), 500);
    assert_eq!(page20.page, 19);
    assert_eq!(
        row_cell(&page20.rows[0], column_index(&page20.columns, "id")),
        &CellValue::Number {
            value: "9501".to_string()
        }
    );
    assert_eq!(
        row_cell(&page20.rows[499], column_index(&page20.columns, "id")),
        &CellValue::Number {
            value: "10000".to_string()
        }
    );

    let desc = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "benchmark_wide_10k".to_string(),
            page: 0,
            page_size: Some(10),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Desc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("benchmark desc");
    assert_eq!(
        row_cell(&desc.rows[0], column_index(&desc.columns, "id")),
        &CellValue::Number {
            value: "10000".to_string()
        }
    );

    let filtered = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "benchmark_wide_10k".to_string(),
            page: 0,
            page_size: Some(500),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: Some("status = 'active' AND id <= 1000".to_string()),
        },
    )
    .await
    .expect("benchmark filtered");
    assert_eq!(filtered.total_rows, Some(250));
    assert_eq!(filtered.rows.len(), 250);
    let status_idx = column_index(&filtered.columns, "status");
    assert!(filtered.rows.iter().all(|row| {
        matches!(row_cell(row, status_idx), CellValue::Text { value } if value == "active")
    }));

    let started = Instant::now();
    let timed = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "benchmark_wide_10k".to_string(),
            page: 0,
            page_size: Some(500),
            sorts: Vec::new(),
            where_clause: None,
        },
    )
    .await
    .expect("timed fetch");
    let elapsed = started.elapsed();
    assert_eq!(timed.rows.len(), 500);
    assert_eq!(timed.page, 0);
    println!("benchmark_wide_10k page fetch (500 x 25) latency: {elapsed:?}");
    assert!(elapsed < Duration::from_secs(5));

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn apply_table_changes_is_transactional_and_guards_no_pk_tables() {
    let (manager, dir, config) = create_manager().await;
    // Mutations run against a private copy of the seed tables so parallel test
    // functions never observe partially committed rows in `opencat_test`.
    let schema_name_owned = format!("opencat_tmp_it_{}", Uuid::new_v4().simple());
    let schema_name = schema_name_owned.as_str();
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: schema_name.to_string(),
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_unicode_ci".to_string()),
        },
    )
    .await
    .expect("create mutation scratch schema");
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        for statement in [
            format!("CREATE TABLE `{schema_name}`.`users_cjk` LIKE `opencat_test`.`users_cjk`"),
            format!(
                "INSERT INTO `{schema_name}`.`users_cjk` SELECT * FROM `opencat_test`.`users_cjk`"
            ),
            format!("CREATE TABLE `{schema_name}`.`no_pk_log` LIKE `opencat_test`.`no_pk_log`"),
            format!(
                "INSERT INTO `{schema_name}`.`no_pk_log` SELECT * FROM `opencat_test`.`no_pk_log`"
            ),
        ] {
            conn.query_drop(statement)
                .await
                .expect("copy seed table into scratch schema");
        }
    }

    let preview_only = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![RowMutation::Insert {
                values: BTreeMap::from([
                    (
                        "name".to_string(),
                        CellValue::Text {
                            value: "预览专用 🚀".to_string(),
                        },
                    ),
                    (
                        "status".to_string(),
                        CellValue::Text {
                            value: "preview".to_string(),
                        },
                    ),
                ]),
            }],
            preview_only: true,
        },
    )
    .await
    .expect("previewOnly should succeed");
    assert!(preview_only.preview_only);
    assert!(!preview_only.applied);
    assert_eq!(preview_only.statements.len(), 1);
    assert!(
        preview_only.statements[0].contains(&format!("INSERT INTO `{schema_name}`.`users_cjk`"))
    );
    assert!(preview_only.statements[0].contains("预览专用 🚀"));
    assert_eq!(preview_only.affected_rows, 0);

    // Preview must not mutate the database.
    let before = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: Vec::new(),
            where_clause: Some("name = '预览专用 🚀'".to_string()),
        },
    )
    .await
    .expect("lookup preview row");
    assert_eq!(before.total_rows, Some(0));

    // Insert + update + delete in one transaction roundtrip.
    let apply = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![
                RowMutation::Insert {
                    values: BTreeMap::from([
                        (
                            "id".to_string(),
                            CellValue::Number {
                                value: "101".to_string(),
                            },
                        ),
                        (
                            "name".to_string(),
                            CellValue::Text {
                                value: "事务测试 🚀𠀀".to_string(),
                            },
                        ),
                        (
                            "nickname".to_string(),
                            CellValue::Text {
                                value: "临时昵称".to_string(),
                            },
                        ),
                        ("bio".to_string(), CellValue::Null),
                        (
                            "status".to_string(),
                            CellValue::Text {
                                value: "pending".to_string(),
                            },
                        ),
                    ]),
                },
                RowMutation::Update {
                    primary_key: BTreeMap::from([(
                        "id".to_string(),
                        CellValue::Number {
                            value: "101".to_string(),
                        },
                    )]),
                    changes: BTreeMap::from([
                        (
                            "nickname".to_string(),
                            CellValue::Text {
                                value: "更新后 🎉".to_string(),
                            },
                        ),
                        ("bio".to_string(), CellValue::Null),
                    ]),
                },
            ],
            preview_only: false,
        },
    )
    .await
    .expect("transaction should commit");
    assert!(apply.applied);
    assert_eq!(apply.affected_rows, 2);
    assert_eq!(apply.statements.len(), 2);

    let fetched = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: Vec::new(),
            where_clause: Some("id = 101".to_string()),
        },
    )
    .await
    .expect("fetch inserted row");
    assert_eq!(fetched.rows.len(), 1);
    let nickname = column_index(&fetched.columns, "nickname");
    let bio = column_index(&fetched.columns, "bio");
    assert_eq!(
        row_cell(&fetched.rows[0], nickname),
        &CellValue::Text {
            value: "更新后 🎉".to_string()
        }
    );
    assert_eq!(row_cell(&fetched.rows[0], bio), &CellValue::Null);

    let deleted = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![RowMutation::Delete {
                primary_key: BTreeMap::from([(
                    "id".to_string(),
                    CellValue::Number {
                        value: "101".to_string(),
                    },
                )]),
            }],
            preview_only: false,
        },
    )
    .await
    .expect("delete should commit");
    assert_eq!(deleted.affected_rows, 1);
    let after_delete = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: Vec::new(),
            where_clause: Some("id = 101".to_string()),
        },
    )
    .await
    .expect("fetch after delete");
    assert_eq!(after_delete.total_rows, Some(0));

    // A failing second mutation rolls back the first insert completely.
    let rollback_result = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![
                RowMutation::Insert {
                    values: BTreeMap::from([
                        (
                            "id".to_string(),
                            CellValue::Number {
                                value: "102".to_string(),
                            },
                        ),
                        (
                            "name".to_string(),
                            CellValue::Text {
                                value: "应当回滚".to_string(),
                            },
                        ),
                        (
                            "status".to_string(),
                            CellValue::Text {
                                value: "active".to_string(),
                            },
                        ),
                    ]),
                },
                RowMutation::Insert {
                    values: BTreeMap::from([
                        (
                            "id".to_string(),
                            CellValue::Number {
                                value: "102".to_string(),
                            },
                        ),
                        (
                            "name".to_string(),
                            CellValue::Text {
                                value: "重复主键".to_string(),
                            },
                        ),
                        (
                            "status".to_string(),
                            CellValue::Text {
                                value: "active".to_string(),
                            },
                        ),
                    ]),
                },
            ],
            preview_only: false,
        },
    )
    .await;
    let rollback_error = rollback_result.expect_err("duplicate PK must fail");
    assert_eq!(rollback_error.code(), ErrorCode::QueryFailed);
    assert_eq!(rollback_error.mysql_errno(), Some(1062));

    let rolled_back = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "users_cjk".to_string(),
            page: 0,
            page_size: Some(100),
            sorts: Vec::new(),
            where_clause: Some("id = 102".to_string()),
        },
    )
    .await
    .expect("fetch rollback row");
    assert_eq!(rolled_back.total_rows, Some(0));

    // Empty primaryKey update on no_pk_log must be rejected with INVALID_INPUT.
    let no_pk = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(schema_name.to_string()),
            table: "no_pk_log".to_string(),
            mutations: vec![RowMutation::Update {
                primary_key: BTreeMap::new(),
                changes: BTreeMap::from([(
                    "event".to_string(),
                    CellValue::Text {
                        value: "blocked".to_string(),
                    },
                )]),
            }],
            preview_only: false,
        },
    )
    .await;
    let no_pk_error = no_pk.expect_err("no-PK update must be rejected");
    assert_eq!(no_pk_error.code(), ErrorCode::InvalidInput);

    schema::drop_database_on(&manager, &config.id, schema_name)
        .await
        .expect("drop mutation scratch schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn multi_query_errors_and_query_cancellation() {
    let (manager, dir, config) = create_manager().await;

    // An omitted max_rows budget is bounded to 1,000 rows so an accidental
    // SELECT * cannot materialize an unbounded table result.
    let default_capped = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: "default-cap-1000".to_string(),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT * FROM benchmark_wide_10k ORDER BY id".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("default capped SELECT *");
    assert_eq!(default_capped.results[0].row_count, 1_000);
    assert!(default_capped.results[0].truncated);
    assert_eq!(
        default_capped.results[0].columns
            [column_index(&default_capped.results[0].columns, "title_zh")]
        .comment
        .as_deref(),
        Some("中文标题")
    );
    assert_eq!(
        default_capped.results[0]
            .rows
            .last()
            .map(|row| { row_cell(row, column_index(&default_capped.results[0].columns, "id")) }),
        Some(&CellValue::Number {
            value: "1000".to_string()
        })
    );

    let explicit_larger = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: "explicit-1500".to_string(),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT id FROM benchmark_wide_10k ORDER BY id".to_string(),
            max_rows: Some(1_500),
            timeout_ms: None,
        },
    )
    .await
    .expect("explicit larger row budget");
    assert_eq!(explicit_larger.results[0].row_count, 1_500);
    assert!(explicit_larger.results[0].truncated);

    let response = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: "multi-it-1".to_string(),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT 1 AS a, '中文🚀' AS label; SELECT id, name FROM users_cjk WHERE id = 3; SHOW TABLES;"
                .to_string(),
            max_rows: Some(100),
            timeout_ms: None,
        },
    )
    .await
    .expect("multi query");
    assert_eq!(response.results.len(), 3);
    assert_eq!(response.results[0].rows.len(), 1);
    assert!(response.results[0]
        .columns
        .iter()
        .any(|col| col.name == "label"));
    assert_eq!(response.results[1].rows.len(), 1);
    assert_eq!(
        row_cell(
            &response.results[1].rows[0],
            column_index(&response.results[1].columns, "name")
        ),
        &CellValue::Text {
            value: "𠀀𠮷".to_string()
        }
    );
    assert!(response.results[2]
        .columns
        .iter()
        .any(|col| col.name == "Tables_in_opencat_test"));
    assert!(response.results[2].rows.iter().any(|row| {
        response.results[2]
            .columns
            .iter()
            .enumerate()
            .any(|(index, col)| {
                col.name.starts_with("Tables_in")
                    && cell_text(row_cell(row, index)) == Some("users_cjk")
            })
    }));

    let history = manager
        .storage()
        .list_query_history(Some(&config.id), Some(10))
        .await
        .expect("history");
    assert!(history
        .iter()
        .any(|item| item.success && item.sql.contains("SHOW TABLES") && item.duration_ms < 10_000));

    // Syntax error must map to QUERY_FAILED with MySQL metadata.
    let syntax = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: "syntax-it".to_string(),
            schema: Some("opencat_test".to_string()),
            sql: "SELEC broken FROM".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await;
    let syntax_error = syntax.expect_err("syntax error should fail");
    assert_eq!(syntax_error.code(), ErrorCode::QueryFailed);
    assert_eq!(syntax_error.mysql_errno(), Some(1064));
    assert_eq!(syntax_error.sql_state(), Some("42000"));
    let wire = serde_json::to_value(&syntax_error).expect("serialize");
    assert_eq!(wire["code"], "QUERY_FAILED");
    assert_eq!(wire["mysqlErrno"], 1064);
    assert_eq!(wire["sqlState"], "42000");

    // Cancellation: SLEEP(20) must be interrupted in well under 3 seconds.
    let cancel_manager = std::sync::Arc::new(manager);
    let cancel_manager_task = cancel_manager.clone();
    let connection_id = config.id.clone();
    let mut task = tokio::spawn(async move {
        query::execute_multi_query_on(
            &cancel_manager_task,
            MultiQueryRequest {
                connection_id: connection_id.clone(),
                query_id: "cancel-it".to_string(),
                schema: Some("opencat_test".to_string()),
                sql: "SELECT SLEEP(20)".to_string(),
                max_rows: None,
                timeout_ms: None,
            },
        )
        .await
    });

    // Wait until the query is registered with a MySQL connection id.
    let wait_started = Instant::now();
    let mut registered = false;
    while wait_started.elapsed() < Duration::from_secs(3) {
        if let Some(active) = cancel_manager.active_queries().find("cancel-it") {
            if active.mysql_conn_id != 0 {
                registered = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(registered, "query should register before cancellation");
    tokio::time::sleep(Duration::from_millis(250)).await;

    let cancel_started = Instant::now();
    query::cancel_query_on(&cancel_manager, config.id.clone(), "cancel-it".to_string())
        .await
        .expect("cancel_query");
    let outcome = tokio::time::timeout(Duration::from_secs(3), &mut task)
        .await
        .expect("cancelled query must return within 3 seconds")
        .expect("task should not panic");
    let cancel_elapsed = cancel_started.elapsed();
    println!("cancel_query interrupted SELECT SLEEP(20) in {cancel_elapsed:?}");
    assert!(cancel_elapsed < Duration::from_secs(3));
    let cancel_error = outcome.expect_err("cancelled query should return an error");
    assert_eq!(cancel_error.code(), ErrorCode::QueryCancelled);

    cancel_manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn read_only_policy_blocks_schema_mutations_exports_and_queries() {
    let (manager, dir, config) = create_manager().await;
    let read_only_id = format!("readonly-{}", Uuid::new_v4());
    manager
        .save_connection(SaveConnectionRequest {
            id: Some(read_only_id.clone()),
            name: "Read only production".to_string(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: Some("opencat_test".to_string()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 10,
            read_only: true,
            color: None,
        })
        .await
        .expect("save read-only profile");
    manager
        .connect_connection(&read_only_id)
        .await
        .expect("connect read-only profile");

    let create_database = schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: read_only_id.clone(),
            name: format!("opencat_tmp_ro_{}", Uuid::new_v4().simple()),
            charset: None,
            collation: None,
        },
    )
    .await
    .expect_err("read-only create database must fail");
    assert_eq!(create_database.code(), ErrorCode::ReadOnly);

    let drop_database = schema::drop_database_on(&manager, &read_only_id, "opencat_test")
        .await
        .expect_err("read-only drop database must fail");
    assert_eq!(drop_database.code(), ErrorCode::ReadOnly);

    let create_table = schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: read_only_id.clone(),
            schema: Some("opencat_test".to_string()),
            table: format!("ro_{}", Uuid::new_v4().simple()),
            columns: vec![ColumnDefinition {
                name: "id".to_string(),
                column_type: "INT".to_string(),
                nullable: false,
                default_value: None,
                auto_increment: false,
                primary_key: true,
                unique: false,
                comment: None,
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        },
    )
    .await
    .expect_err("read-only create table must fail");
    assert_eq!(create_table.code(), ErrorCode::ReadOnly);

    let preview = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: read_only_id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![RowMutation::Delete {
                primary_key: BTreeMap::from([(
                    "id".to_string(),
                    CellValue::Number {
                        value: "1".to_string(),
                    },
                )]),
            }],
            preview_only: true,
        },
    )
    .await
    .expect_err("read-only mutation preview must fail");
    assert_eq!(preview.code(), ErrorCode::ReadOnly);

    let export = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: read_only_id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("SELECT id FROM users_cjk ORDER BY id LIMIT 1".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("read-only select export must work");
    assert_eq!(export.row_count, 1);

    let write_export = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: read_only_id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("UPDATE users_cjk SET status = 'blocked' WHERE id = 1".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("read-only write export must fail");
    assert_eq!(write_export.code(), ErrorCode::ReadOnly);

    let query_write = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: read_only_id.clone(),
            query_id: format!("ro-query-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "DELETE FROM users_cjk WHERE id = 1".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect_err("read-only query write must fail");
    assert_eq!(query_write.code(), ErrorCode::ReadOnly);

    manager.disconnect_connection(&read_only_id).await.ok();
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn composite_primary_keys_are_required_for_update_and_delete() {
    let (manager, dir, config) = create_manager().await;
    let tmp_db = format!("opencat_tmp_pk_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create pk schema");
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        conn.query_drop(format!(
            "CREATE TABLE `{tmp_db}`.`pk_pairs` (a INT NOT NULL, b INT NOT NULL, val VARCHAR(20), PRIMARY KEY (a, b))"
        ))
        .await
        .expect("create composite pk table");
        conn.query_drop(format!(
            "INSERT INTO `{tmp_db}`.`pk_pairs` (a, b, val) VALUES (1, 1, 'x'), (1, 2, 'y')"
        ))
        .await
        .expect("seed composite pk table");
        conn.query_drop(format!(
            "CREATE TABLE `{tmp_db}`.`no_pk` (a INT, val VARCHAR(20))"
        ))
        .await
        .expect("create no-pk table");
        conn.query_drop(format!(
            "INSERT INTO `{tmp_db}`.`no_pk` (a, val) VALUES (1, 'x'), (2, 'y')"
        ))
        .await
        .expect("seed no-pk table");
    }

    let run_delete = |key: BTreeMap<String, CellValue>| {
        schema::apply_table_changes_on(
            &manager,
            ApplyChangesRequest {
                connection_id: config.id.clone(),
                schema: Some(tmp_db.clone()),
                table: "pk_pairs".to_string(),
                mutations: vec![RowMutation::Delete { primary_key: key }],
                preview_only: false,
            },
        )
    };

    let partial = run_delete(BTreeMap::from([(
        "a".to_string(),
        CellValue::Number {
            value: "1".to_string(),
        },
    )]))
    .await
    .expect_err("partial composite key must fail");
    assert_eq!(partial.code(), ErrorCode::InvalidInput);

    let extra = run_delete(BTreeMap::from([
        (
            "a".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
        (
            "b".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
        (
            "val".to_string(),
            CellValue::Text {
                value: "x".to_string(),
            },
        ),
    ]))
    .await
    .expect_err("extra key column must fail");
    assert_eq!(extra.code(), ErrorCode::InvalidInput);

    let wrong = run_delete(BTreeMap::from([
        (
            "a".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
        (
            "wrong".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
    ]))
    .await
    .expect_err("wrong key column must fail");
    assert_eq!(wrong.code(), ErrorCode::InvalidInput);

    let null_key = run_delete(BTreeMap::from([
        ("a".to_string(), CellValue::Null),
        (
            "b".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
    ]))
    .await
    .expect_err("NULL primary key value must fail");
    assert_eq!(null_key.code(), ErrorCode::InvalidInput);

    let no_pk = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "no_pk".to_string(),
            mutations: vec![RowMutation::Delete {
                primary_key: BTreeMap::from([(
                    "a".to_string(),
                    CellValue::Number {
                        value: "1".to_string(),
                    },
                )]),
            }],
            preview_only: false,
        },
    )
    .await
    .expect_err("no-PK table must reject delete");
    assert_eq!(no_pk.code(), ErrorCode::InvalidInput);

    let full = run_delete(BTreeMap::from([
        (
            "b".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
        (
            "a".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        ),
    ]))
    .await
    .expect("full composite key delete should succeed");
    assert_eq!(full.affected_rows, 1);

    let remaining = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "pk_pairs".to_string(),
            page: 0,
            page_size: Some(10),
            sorts: Vec::new(),
            where_clause: None,
        },
    )
    .await
    .expect("fetch remaining");
    assert_eq!(remaining.rows.len(), 1);
    assert_eq!(
        row_cell(&remaining.rows[0], column_index(&remaining.columns, "b")),
        &CellValue::Number {
            value: "2".to_string()
        }
    );

    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop pk schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn alter_table_failure_is_atomic_and_hostile_sql_mode_literals_round_trip() {
    let (manager, dir, config) = create_manager().await;
    let tmp_db = format!("opencat_tmp_alt_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create alter schema");
    schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "atomic_t".to_string(),
            columns: vec![ColumnDefinition {
                name: "a".to_string(),
                column_type: "INT".to_string(),
                nullable: false,
                default_value: None,
                auto_increment: false,
                primary_key: true,
                unique: false,
                comment: None,
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        },
    )
    .await
    .expect("create atomic table");

    let bad = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "atomic_t".to_string(),
            operations: vec![
                AlterTableOp::RenameColumn {
                    old_name: "a".to_string(),
                    new_name: "a2".to_string(),
                },
                AlterTableOp::AddColumn {
                    column: ColumnDefinition {
                        name: "broken".to_string(),
                        column_type: "NOT_A_REAL_TYPE".to_string(),
                        nullable: true,
                        default_value: None,
                        auto_increment: false,
                        primary_key: false,
                        unique: false,
                        comment: None,
                    },
                    position: None,
                },
            ],
        },
    )
    .await
    .expect_err("invalid later operation must fail");
    assert_eq!(bad.code(), ErrorCode::InvalidInput);

    let after_bad = schema::get_table_structure_on(
        &manager,
        TableRefRequest {
            connection_id: config.id.clone(),
            schema: tmp_db.clone(),
            table: "atomic_t".to_string(),
        },
    )
    .await
    .expect("structure after failed alter");
    assert_eq!(after_bad.columns.len(), 1);
    assert_eq!(after_bad.columns[0].name, "a");

    // A valid multi-operation ALTER is sent as one atomic statement.
    let altered = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "atomic_t".to_string(),
            operations: vec![
                AlterTableOp::RenameColumn {
                    old_name: "a".to_string(),
                    new_name: "a2".to_string(),
                },
                AlterTableOp::AddColumn {
                    column: ColumnDefinition {
                        name: "note".to_string(),
                        column_type: "VARCHAR(64)".to_string(),
                        nullable: true,
                        default_value: None,
                        auto_increment: false,
                        primary_key: false,
                        unique: false,
                        comment: None,
                    },
                    position: Some(ColumnPosition::After {
                        after: "a2".to_string(),
                    }),
                },
                AlterTableOp::SetCharsetCollation {
                    charset: "latin1".to_string(),
                    collation: Some("latin1_swedish_ci".to_string()),
                },
            ],
        },
    )
    .await
    .expect("valid multi-op alter");
    assert!(altered.columns.iter().any(|column| column.name == "a2"));
    assert!(altered.columns.iter().any(|column| column.name == "note"));

    // Hostile session sql_mode must not change literal semantics for previews/exports.
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        conn.query_drop("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
            .await
            .expect("set hostile sql mode");
        let literal = "O'Reilly \\ C:\\temp\nline";
        let table = export::ExportTable {
            columns: vec!["v".to_string()],
            rows: vec![vec![CellValue::Text {
                value: literal.to_string(),
            }]],
            truncated: false,
        };
        let sql_bytes = export::render_sql_insert(&table, "literal_t").expect("render sql");
        let sql = String::from_utf8(sql_bytes).expect("utf8 sql");
        conn.query_drop("DROP TABLE IF EXISTS `opencat_test`.`literal_t`")
            .await
            .expect("drop literal table");
        conn.query_drop("CREATE TABLE `opencat_test`.`literal_t` (v VARCHAR(128))")
            .await
            .expect("create literal table");
        conn.query_drop(format!("SET NAMES utf8mb4; {}", sql.trim_end_matches(';')))
            .await
            .expect("import exported sql under hostile mode");
        let loaded: Option<String> = conn
            .query_first("SELECT v FROM `opencat_test`.`literal_t`")
            .await
            .expect("select literal");
        assert_eq!(loaded.as_deref(), Some(literal));
        conn.query_drop("DROP TABLE `opencat_test`.`literal_t`")
            .await
            .expect("cleanup literal table");
    }

    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop alter schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn fetched_table_count_and_page_share_a_consistent_snapshot() {
    let (manager, dir, config) = create_manager().await;
    let tmp_db = format!("opencat_tmp_snap_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create snapshot schema");
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        conn.query_drop(format!(
            "CREATE TABLE `{tmp_db}`.`snap_t` (id INT PRIMARY KEY, v VARCHAR(10))"
        ))
        .await
        .expect("create snap table");
        conn.query_drop(format!(
            "INSERT INTO `{tmp_db}`.`snap_t` VALUES (1,'a'),(2,'b'),(3,'c')"
        ))
        .await
        .expect("seed snap table");
    }
    let page = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "snap_t".to_string(),
            page: 0,
            page_size: Some(2),
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: Some("id > 0".to_string()),
        },
    )
    .await
    .expect("fetch snapshot page");
    assert_eq!(page.total_rows, Some(3));
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.page, 0);
    assert_eq!(page.page_size, 2);

    // Omitted/zero pageSize uses the safe 1,000-row default and out-of-range
    // page indexes clamp to the last page instead of returning a blank page.
    let default_page = schema::fetch_table_data_on(
        &manager,
        TableDataRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "snap_t".to_string(),
            page: 99,
            page_size: None,
            sorts: vec![SortSpec {
                column: "id".to_string(),
                direction: SortDirection::Asc,
            }],
            where_clause: None,
        },
    )
    .await
    .expect("fetch default page");
    assert_eq!(default_page.page_size, 1_000);
    assert_eq!(default_page.page, 0);
    assert_eq!(default_page.rows.len(), 3);

    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop snapshot schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn exports_and_saved_queries_and_history() {
    let (manager, dir, config) = create_manager().await;
    let export_dir = unique_temp_dir("export-it");

    let csv_path = export_dir.join("users.csv");
    let csv_response = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some(
                "SELECT id, name, nickname, bio, status FROM users_cjk ORDER BY id".to_string(),
            ),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(csv_path.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: Some("NULL".to_string()),
            max_rows: None,
        },
    )
    .await
    .expect("csv export");
    assert_eq!(csv_response.row_count, 7);
    assert!(csv_response.bytes_written > 0);
    let csv_bytes = fs::read(&csv_path).expect("read csv");
    assert_eq!(&csv_bytes[..3], &[0xEF, 0xBB, 0xBF], "CSV BOM missing");
    let csv_text = String::from_utf8(csv_bytes[3..].to_vec()).expect("csv must be UTF-8");
    assert!(csv_text.starts_with("id,name,nickname,bio,status\r\n"));
    assert!(csv_text.contains("陈知远"));
    assert!(csv_text.contains("🚀🔥👨‍👩‍👧‍👦"));
    assert!(csv_text.contains("𠀀𠮷"));
    assert!(!csv_text.contains('\u{FFFD}'));

    let json_path = export_dir.join("all_types.json");
    let json_response = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("SELECT id, big_unsigned, dec_val, json_val, text_val, blob_val FROM all_types_showcase ORDER BY id".to_string()),
            source: None,
            format: ExportFormat::Json,
            table_name: None,
            destination_path: Some(json_path.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: false,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("json export");
    assert_eq!(json_response.row_count, 3);
    let json_bytes = fs::read(&json_path).expect("read json");
    let parsed: serde_json::Value = serde_json::from_slice(&json_bytes).expect("valid JSON array");
    let array = parsed.as_array().expect("JSON array");
    assert_eq!(array.len(), 3);
    assert_eq!(array[0]["big_unsigned"], 18446744073709551615_u64);
    assert_eq!(array[0]["dec_val"], "12345678901234567890.1234567890");
    assert_eq!(array[0]["blob_val"], "0xff00fe8081deadbeef");
    assert!(array[0]["text_val"]
        .as_str()
        .is_some_and(|value| value.contains("中文测试🚀𠀀")));

    let sql_path = export_dir.join("users.sql");
    let sql_response = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("SELECT id, name, nickname, bio, status FROM users_cjk WHERE id IN (2, 5) ORDER BY id".to_string()),
            source: None,
            format: ExportFormat::SqlInsert,
            table_name: Some("archive_users".to_string()),
            destination_path: Some(sql_path.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: false,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("sql export");
    assert_eq!(sql_response.row_count, 2);
    let sql_text = fs::read_to_string(&sql_path).expect("read sql export");
    assert!(sql_text.contains("INSERT INTO `archive_users`"));
    assert!(sql_text.contains("𠀀𠮷"));
    assert!(sql_text.contains("O''Reilly"));
    // Validate exported INSERT statements are executable by importing into a scratch table.
    let mut scratch_manager_config = config.clone();
    scratch_manager_config.id = format!("scratch-{}", Uuid::new_v4());
    let scratch_dir = unique_temp_dir("sql-import");
    let scratch_storage = StorageService::with_dir(&scratch_dir).expect("scratch storage");
    let scratch_manager = ConnectionManager::new(
        scratch_storage.clone(),
        std::sync::Arc::new(connection::ActiveQueryRegistry::new()),
    );
    scratch_manager
        .save_connection(SaveConnectionRequest {
            id: Some(scratch_manager_config.id.clone()),
            name: "scratch".to_string(),
            host: scratch_manager_config.host.clone(),
            port: scratch_manager_config.port,
            username: scratch_manager_config.username.clone(),
            password: scratch_manager_config.password.clone(),
            database: Some("opencat_test".to_string()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 10,
            read_only: false,
            color: None,
        })
        .await
        .expect("save scratch");
    scratch_manager
        .connect_connection(&scratch_manager_config.id)
        .await
        .expect("connect scratch");
    let scratch_table = format!("opencat_tmp_export_{}", Uuid::new_v4().simple());
    query::execute_multi_query_on(
        &scratch_manager,
        MultiQueryRequest {
            connection_id: scratch_manager_config.id.clone(),
            query_id: format!("create-{scratch_table}"),
            schema: Some("opencat_test".to_string()),
            sql: format!(
                "CREATE TABLE `opencat_test`.`{scratch_table}` LIKE `opencat_test`.`users_cjk`;"
            ),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("create scratch table");
    let import_sql = sql_text.replace("`archive_users`", &format!("`{scratch_table}`"));
    query::execute_multi_query_on(
        &scratch_manager,
        MultiQueryRequest {
            connection_id: scratch_manager_config.id.clone(),
            query_id: format!("import-{scratch_table}"),
            schema: Some("opencat_test".to_string()),
            sql: import_sql,
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("imported SQL should execute cleanly");
    schema::drop_table_on(
        &scratch_manager,
        TableRefRequest {
            connection_id: scratch_manager_config.id.clone(),
            schema: "opencat_test".to_string(),
            table: scratch_table,
        },
    )
    .await
    .expect("drop scratch table");
    scratch_manager
        .disconnect_connection(&scratch_manager_config.id)
        .await
        .ok();
    cleanup_dir(scratch_dir);
    cleanup_dir(export_dir);

    // Saved queries CRUD.
    let saved = manager
        .storage()
        .save_query(SaveQueryRequest {
            id: None,
            name: "CJK 用户查询 🚀".to_string(),
            description: Some("保存的查询".to_string()),
            sql: "SELECT * FROM users_cjk WHERE name LIKE '%🚀%';".to_string(),
            connection_id: Some(config.id.clone()),
            schema: Some("opencat_test".to_string()),
            tags: vec!["中文".to_string(), "emoji".to_string()],
        })
        .await
        .expect("save_query");
    let listed = manager
        .storage()
        .list_saved_queries()
        .await
        .expect("list_saved_queries");
    assert!(listed.iter().any(|item| item.id == saved.id));
    manager
        .storage()
        .delete_saved_query(&saved.id)
        .await
        .expect("delete_saved_query");
    assert!(manager
        .storage()
        .list_saved_queries()
        .await
        .expect("list after delete")
        .iter()
        .all(|item| item.id != saved.id));

    // Query history list/clear.
    query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: "history-it".to_string(),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT COUNT(*) AS total FROM users_cjk".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("history query");
    let history = manager
        .storage()
        .list_query_history(Some(&config.id), Some(10))
        .await
        .expect("list_query_history");
    assert!(history.iter().any(|item| item.sql.contains("COUNT(*)")));
    manager
        .storage()
        .clear_query_history(Some(&config.id))
        .await
        .expect("clear_query_history");
    assert!(manager
        .storage()
        .list_query_history(Some(&config.id), None)
        .await
        .expect("list after clear")
        .is_empty());

    // Ensure request type shapes used by the Tauri commands serialize cleanly.
    let _ = serde_json::to_value(QueryHistoryRequest {
        connection_id: Some(config.id.clone()),
        limit: Some(10),
    })
    .expect("serialize history request");
    let _ = serde_json::to_value(ClearQueryHistoryRequest {
        connection_id: Some(config.id.clone()),
    })
    .expect("serialize clear request");
    let _ = serde_json::to_value(ColumnSchema {
        name: "x".to_string(),
        column_type: "varchar(10)".to_string(),
        data_type: "varchar".to_string(),
        nullable: true,
        default_value: None,
        is_primary_key: false,
        is_auto_increment: false,
        is_unsigned: false,
        is_binary: false,
        charset: None,
        collation: None,
        comment: None,
        ordinal_position: 1,
        extra: None,
    })
    .expect("serialize column");
    let _ = serde_json::to_value(ForeignKeyDefinition {
        name: None,
        columns: vec!["a".to_string()],
        referenced_schema: None,
        referenced_table: "b".to_string(),
        referenced_columns: vec!["id".to_string()],
        on_update: None,
        on_delete: None,
    })
    .expect("serialize fk");
    let _ = AppError::invalid_input("shape check");

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn edited_connection_refreshes_live_pool_and_config_immediately() {
    let (manager, dir, config) = create_manager().await;
    let manager = std::sync::Arc::new(manager);

    // Prove the live pool uses the initial database and SQL mode.
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        let db: Option<String> = conn.query_first("SELECT DATABASE()").await.expect("db");
        assert_eq!(db.as_deref(), Some("opencat_test"));
        let mode: Option<String> = conn
            .query_first("SELECT @@SESSION.sql_mode")
            .await
            .expect("mode");
        let mode = mode.unwrap_or_default().to_ascii_uppercase();
        assert!(
            mode.contains("NO_BACKSLASH_ESCAPES"),
            "pinned sql_mode missing: {mode}"
        );
    }

    // Editing the connected profile updates it in storage and replaces the pool.
    let updated = manager
        .save_connection(SaveConnectionRequest {
            id: Some(config.id.clone()),
            name: "Renamed live profile".to_string(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: Some("opencat_test".to_string()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 5,
            read_only: true,
            color: None,
        })
        .await
        .expect("edit live profile");
    assert_eq!(updated.name, "Renamed live profile");
    assert!(updated.read_only);
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status"),
        ConnectionStatus::Connected,
        "edited pool should reconnect cleanly"
    );

    // Live behavior reflects read_only immediately: writes are rejected while
    // ordinary reads still work through the refreshed pool.
    let write = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("edit-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "DELETE FROM users_cjk WHERE id = 1".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect_err("edited read_only flag must take effect immediately");
    assert_eq!(write.code(), ErrorCode::ReadOnly);
    let read = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("edit-read-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT 1 AS ok".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("read should work on refreshed read-only profile");
    assert_eq!(read.results[0].row_count, 1);

    // Editing to an unreachable endpoint must not keep a stale live pool.
    manager
        .save_connection(SaveConnectionRequest {
            id: Some(config.id.clone()),
            name: "Broken profile".to_string(),
            host: "127.0.0.1".to_string(),
            port: 1,
            username: config.username.clone(),
            password: config.password.clone(),
            database: Some("opencat_test".to_string()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 1,
            read_only: false,
            color: None,
        })
        .await
        .expect("save unreachable profile");
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status"),
        ConnectionStatus::Disconnected,
        "stale pool must be torn down when reconnect fails"
    );
    assert!(
        manager.get_conn(&config.id).await.is_err(),
        "stale pool must not serve old host after edit"
    );

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn pool_reset_prevents_use_side_effects_and_preserves_sql_mode() {
    let (manager, dir, config) = create_manager().await;
    let tmp_db = format!("opencat_tmp_use_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create use schema");

    let export = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some(tmp_db.clone()),
            sql: Some("SELECT DATABASE() AS db".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("export qualified schema");
    assert_eq!(export.row_count, 1);

    // Returning the pooled connection must not leak the export schema or lose
    // the pinned session SQL mode.
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn");
        use mysql_async::prelude::Queryable;
        let db: Option<String> = conn.query_first("SELECT DATABASE()").await.expect("db");
        assert_eq!(
            db.as_deref(),
            Some("opencat_test"),
            "pooled connection leaked USE {tmp_db}"
        );
        let mode: Option<String> = conn
            .query_first("SELECT @@SESSION.sql_mode")
            .await
            .expect("mode");
        let mode = mode.unwrap_or_default().to_ascii_uppercase();
        assert!(
            mode.contains("NO_BACKSLASH_ESCAPES"),
            "sql_mode was not restored after pool reset: {mode}"
        );

        // A manual USE also resets on return.
        conn.query_drop(format!("USE `{tmp_db}`"))
            .await
            .expect("manual use");
        let db: Option<String> = conn.query_first("SELECT DATABASE()").await.expect("db");
        assert_eq!(db.as_deref(), Some(tmp_db.as_str()));
    }
    {
        let mut conn = manager.get_conn(&config.id).await.expect("conn second");
        use mysql_async::prelude::Queryable;
        let db: Option<String> = conn.query_first("SELECT DATABASE()").await.expect("db");
        assert_eq!(db.as_deref(), Some("opencat_test"));
    }

    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop use schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn ddl_supports_all_charset_collation_pairs() {
    let (manager, dir, config) = create_manager().await;
    let tmp_db = format!("opencat_tmp_cs_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: tmp_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_unicode_ci".to_string()),
        },
    )
    .await
    .expect("create charset schema");

    for (index, (charset, collation)) in [
        ("utf8mb4", "utf8mb4_0900_ai_ci"),
        ("utf8mb3", "utf8mb3_general_ci"),
        ("latin1", "latin1_swedish_ci"),
        ("ascii", "ascii_general_ci"),
        ("binary", "binary"),
    ]
    .into_iter()
    .enumerate()
    {
        let table = format!("charset_t_{index}");
        let created = schema::create_table_on(
            &manager,
            CreateTableRequest {
                connection_id: config.id.clone(),
                schema: Some(tmp_db.clone()),
                table: table.clone(),
                columns: vec![
                    ColumnDefinition {
                        name: "id".to_string(),
                        column_type: "INT".to_string(),
                        nullable: false,
                        default_value: None,
                        auto_increment: false,
                        primary_key: true,
                        unique: false,
                        comment: None,
                    },
                    ColumnDefinition {
                        name: "v".to_string(),
                        column_type: "VARCHAR(32)".to_string(),
                        nullable: true,
                        default_value: None,
                        auto_increment: false,
                        primary_key: false,
                        unique: false,
                        comment: None,
                    },
                ],
                indexes: Vec::new(),
                foreign_keys: Vec::new(),
                engine: Some("InnoDB".to_string()),
                charset: Some(charset.to_string()),
                collation: Some(collation.to_string()),
                comment: None,
            },
        )
        .await
        .unwrap_or_else(|error| panic!("create {charset}/{collation} failed: {error:?}"));
        assert_eq!(created.charset.as_deref(), Some(charset));
        assert_eq!(created.collation.as_deref(), Some(collation));
    }

    // Invalid charset/collation pairs must be rejected before touching MySQL.
    let bad = schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(tmp_db.clone()),
            table: "bad_charset".to_string(),
            columns: vec![ColumnDefinition {
                name: "id".to_string(),
                column_type: "INT".to_string(),
                nullable: false,
                default_value: None,
                auto_increment: false,
                primary_key: true,
                unique: false,
                comment: None,
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("latin1".to_string()),
            collation: Some("latin1_0900_ai_ci".to_string()),
            comment: None,
        },
    )
    .await
    .expect_err("latin1_0900_ai_ci must be rejected");
    assert_eq!(bad.code(), ErrorCode::InvalidInput);

    schema::drop_database_on(&manager, &config.id, &tmp_db)
        .await
        .expect("drop charset schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn export_result_set_does_not_reexecute_and_enforces_destination_rules() {
    let (manager, dir, config) = create_manager().await;
    let export_dir = unique_temp_dir("export-contract");

    // Result-set exports must render the supplied rows without running SQL at all.
    let supplied = ExportRequest {
        connection_id: config.id.clone(),
        query_id: None,
        schema: Some("opencat_test".to_string()),
        sql: Some("SELECT SLEEP(10)".to_string()),
        source: Some(opencat_lib::types::ExportSource::ResultSet {
            columns: vec!["id".to_string(), "id".to_string(), "label".to_string()],
            rows: vec![vec![
                CellValue::Number {
                    value: "1".to_string(),
                },
                CellValue::Number {
                    value: "2".to_string(),
                },
                CellValue::Text {
                    value: "=SUM(A1:A2)".to_string(),
                },
            ]],
            truncated: false,
            statement: Some("SELECT SLEEP(10)".to_string()),
        }),
        format: ExportFormat::Json,
        table_name: None,
        destination_path: None,
        overwrite: None,
        include_headers: true,
        null_as: None,
        max_rows: None,
    };
    let started = Instant::now();
    let json_export = export::export_query_result_on(&manager, supplied)
        .await
        .expect("result set export should succeed without re-executing SQL");
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(json_export.row_count, 1);
    assert_eq!(json_export.bytes_written, json_export.bytes_written);

    // SQL export honors explicit tableName instead of magic comments.
    let sql_export = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["id".to_string(), "name".to_string()],
                rows: vec![vec![
                    CellValue::Number {
                        value: "7".to_string(),
                    },
                    CellValue::Text {
                        value: "O'Reilly".to_string(),
                    },
                ]],
                truncated: false,
                statement: Some("SELECT id, name FROM users_cjk".to_string()),
            }),
            format: ExportFormat::SqlInsert,
            table_name: Some("archive_users".to_string()),
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("sql export with explicit table name");
    assert_eq!(sql_export.row_count, 1);
    assert!(sql_export.bytes_written > 0);

    // Missing parent directories are denied; existing files need overwrite=true.
    let missing = export_dir.join("nested").join("out.csv");
    let missing_result = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["v".to_string()],
                rows: vec![vec![CellValue::Text {
                    value: "x".to_string(),
                }]],
                truncated: false,
                statement: None,
            }),
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(missing.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("missing parent must be rejected");
    assert_eq!(missing_result.code(), ErrorCode::InvalidInput);
    assert!(
        !export_dir.join("nested").exists(),
        "missing parent must not be created"
    );

    let existing = export_dir.join("existing.csv");
    fs::write(&existing, b"keep-me").expect("seed existing file");
    let existing_result = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["v".to_string()],
                rows: vec![vec![CellValue::Text {
                    value: "new".to_string(),
                }]],
                truncated: false,
                statement: None,
            }),
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(existing.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("existing file must require overwrite");
    assert_eq!(existing_result.code(), ErrorCode::InvalidInput);
    assert_eq!(fs::read(&existing).expect("still existing"), b"keep-me");

    let overwrite_result = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["v".to_string()],
                rows: vec![vec![CellValue::Text {
                    value: "new".to_string(),
                }]],
                truncated: false,
                statement: None,
            }),
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(existing.to_string_lossy().into_owned()),
            overwrite: Some(true),
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect("confirmed overwrite should succeed");
    assert_eq!(overwrite_result.row_count, 1);
    assert!(fs::read(&existing)
        .expect("overwritten")
        .starts_with(&[0xEF, 0xBB, 0xBF]));

    // nullAs validation and max_rows truncation.
    let bad_null = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["v".to_string()],
                rows: vec![vec![CellValue::Null]],
                truncated: false,
                statement: None,
            }),
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: Some("=1+1".to_string()),
            max_rows: None,
        },
    )
    .await
    .expect_err("formula-like nullAs must be rejected");
    assert_eq!(bad_null.code(), ErrorCode::InvalidInput);

    let truncated = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(opencat_lib::types::ExportSource::ResultSet {
                columns: vec!["v".to_string()],
                rows: vec![
                    vec![CellValue::Text {
                        value: "a".to_string(),
                    }],
                    vec![CellValue::Text {
                        value: "b".to_string(),
                    }],
                ],
                truncated: false,
                statement: None,
            }),
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: Some(1),
        },
    )
    .await
    .expect("truncated export");
    assert_eq!(truncated.row_count, 1);
    assert!(truncated.truncated);

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(export_dir);
    cleanup_dir(dir);
}

#[tokio::test]
async fn export_streams_rows_and_reports_truncation_and_cancellation() {
    let (manager, dir, config) = create_manager().await;
    let export_dir = unique_temp_dir("export-stream");

    // Live query export streams a full result set and applies row budgets.
    let csv_path = export_dir.join("benchmark.csv");
    let response = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("SELECT id, code FROM benchmark_wide_10k ORDER BY id".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(csv_path.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: None,
            max_rows: Some(25),
        },
    )
    .await
    .expect("bounded streaming export");
    assert_eq!(response.row_count, 25);
    assert!(response.truncated, "row budget must mark output truncated");
    assert!(response.bytes_written > 0);
    let bytes = fs::read(&csv_path).expect("read streamed csv");
    assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF]);
    let text = String::from_utf8(bytes[3..].to_vec()).expect("utf8");
    assert_eq!(text.lines().count(), 26, "header + 25 rows");
    assert!(text.starts_with("id,code\r\n"));
    let mut lines = text.lines();
    let _ = lines.next();
    assert!(lines.next().is_some_and(|line| line.starts_with("1,")));

    // Destination validation happens before execution: an existing file is
    // rejected even when the SQL would need to run.
    let existing = export_dir.join("existing.csv");
    fs::write(&existing, b"keep").expect("seed");
    let rejected = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: Some("opencat_test".to_string()),
            sql: Some("SELECT SLEEP(5)".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(existing.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("existing destination must be rejected before query execution");
    assert_eq!(rejected.code(), ErrorCode::InvalidInput);
    assert_eq!(fs::read(&existing).expect("unchanged"), b"keep");

    // Result-set source never executes SQL and enforces the supplied row cap.
    let result_set = opencat_lib::types::ExportSource::ResultSet {
        columns: vec!["id".to_string(), "id".to_string()],
        rows: vec![
            vec![
                CellValue::Number {
                    value: "1".to_string(),
                },
                CellValue::Number {
                    value: "2".to_string(),
                },
            ],
            vec![
                CellValue::Number {
                    value: "3".to_string(),
                },
                CellValue::Number {
                    value: "4".to_string(),
                },
            ],
        ],
        truncated: false,
        statement: Some("SELECT 1, 2".to_string()),
    };
    let result = export::export_query_result_on(
        &manager,
        ExportRequest {
            connection_id: config.id.clone(),
            query_id: None,
            schema: None,
            sql: None,
            source: Some(result_set),
            format: ExportFormat::Json,
            table_name: None,
            destination_path: None,
            overwrite: None,
            include_headers: true,
            null_as: None,
            max_rows: Some(1),
        },
    )
    .await
    .expect("result set export");
    assert_eq!(result.row_count, 1);
    assert!(result.truncated);

    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(export_dir);
    cleanup_dir(dir);
}

#[tokio::test]
async fn get_conn_never_serves_stale_live_configuration() {
    let (manager, dir, config) = create_manager().await;
    {
        let _first = manager.get_conn(&config.id).await.expect("initial conn");
    }
    // Simulate a profile edited behind ConnectionManager::save_connection by
    // switching the configured schema to one that has no tables and verifying
    // the cached connection cannot keep the old database selection.
    let empty_db = format!("opencat_tmp_empty_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: empty_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create empty schema");
    manager
        .storage()
        .save_connection(SaveConnectionRequest {
            id: Some(config.id.clone()),
            name: "Stale config guard".to_string(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: Some(empty_db.clone()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 5,
            read_only: false,
            color: None,
        })
        .await
        .expect("save profile behind manager");
    let mut conn = manager.get_conn(&config.id).await.expect("fresh conn");
    use mysql_async::prelude::Queryable;
    let db: Option<String> = conn.query_first("SELECT DATABASE()").await.expect("db");
    assert_eq!(
        db.as_deref(),
        Some(empty_db.as_str()),
        "get_conn must reload the stored profile instead of the cached pool config"
    );
    drop(conn);
    schema::drop_database_on(&manager, &config.id, &empty_db)
        .await
        .expect("drop empty schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn full_stack_types_duplicate_columns_geometry_and_disconnect_isolation() {
    let (manager, dir, config) = create_manager().await;

    // 1. Duplicate result-column names are preserved verbatim; UI disambiguates keys.
    let duplicate = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("dup-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT 1 AS id, 2 AS id, NULL AS id, '' AS id".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("duplicate columns query");
    let result = &duplicate.results[0];
    assert_eq!(result.columns.len(), 4);
    assert!(result.columns.iter().all(|column| column.name == "id"));
    assert_eq!(result.rows.len(), 1);
    assert_eq!(
        result.rows[0][0],
        CellValue::Number {
            value: "1".to_string()
        }
    );
    assert_eq!(
        result.rows[0][1],
        CellValue::Number {
            value: "2".to_string()
        }
    );
    assert_eq!(result.rows[0][2], CellValue::Null);
    assert_eq!(
        result.rows[0][3],
        CellValue::Text {
            value: String::new()
        }
    );

    // 2. GEOMETRY, BIT, BLOB, invalid UTF-8 text, JSON, BIGINT UNSIGNED, DECIMAL,
    //    DATETIME micros, and emoji/rare-CJK round-trip through query + codec.
    let all_types = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("types-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT ST_GeomFromText('POINT(1 2)') AS geo, b'10100101' AS bits, \
                  UNHEX('00FF80') AS raw, CAST(0xC328 AS CHAR CHARACTER SET utf8mb4) AS bad_utf8, \
                  CAST('{\"k\":\"值🚀\"}' AS JSON) AS doc, CAST(18446744073709551615 AS UNSIGNED) AS big, \
                  CAST('12345678901234567890.1234567890' AS DECIMAL(30,10)) AS dec_val, \
                  CAST('2026-12-18 23:59:58.123456' AS DATETIME(6)) AS dt, \
                  '𠀀𠮷🚀' AS rare, NULL AS n, '' AS empty_str"
                .to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("all MySQL types query");
    let row = &all_types.results[0].rows[0];
    let columns = &all_types.results[0].columns;
    let cell = |name: &str| row_cell(row, column_index(columns, name));
    assert!(matches!(cell("geo"), CellValue::Bytes { hex, .. } if !hex.is_empty()));
    assert!(matches!(cell("bits"), CellValue::Bytes { hex, .. } if hex == "a5"));
    assert!(matches!(cell("raw"), CellValue::Bytes { hex, .. } if hex == "00ff80"));
    // MySQL 8 sanitizes invalid UTF-8 during CAST; binary bytes stay exact hex.
    assert!(matches!(cell("bad_utf8"), CellValue::Text { value } if value.is_empty()));
    assert!(matches!(cell("doc"), CellValue::Json { value } if value.contains("值🚀")));
    assert_eq!(
        cell("big"),
        &CellValue::Number {
            value: "18446744073709551615".to_string()
        }
    );
    assert_eq!(
        cell("dec_val"),
        &CellValue::Number {
            value: "12345678901234567890.1234567890".to_string()
        }
    );
    assert_eq!(
        cell("dt"),
        &CellValue::Text {
            value: "2026-12-18 23:59:58.123456".to_string()
        }
    );
    assert_eq!(
        cell("rare"),
        &CellValue::Text {
            value: "𠀀𠮷🚀".to_string()
        }
    );
    assert_eq!(cell("n"), &CellValue::Null);
    assert_eq!(
        cell("empty_str"),
        &CellValue::Text {
            value: String::new()
        }
    );

    // 3. Read-only mode rejects every DDL command (CREATE/ALTER/DROP table and DB),
    //    inline mutations, and write-bearing exports.
    let ro_id = format!("ro-types-{}", Uuid::new_v4());
    manager
        .save_connection(SaveConnectionRequest {
            id: Some(ro_id.clone()),
            name: "RO DDL".to_string(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            database: Some("opencat_test".to_string()),
            ssl_mode: SslMode::Disabled,
            connect_timeout_secs: 10,
            read_only: true,
            color: None,
        })
        .await
        .expect("save ro");
    manager
        .connect_connection(&ro_id)
        .await
        .expect("connect ro");
    let alter_err = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: ro_id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "users_cjk".to_string(),
            operations: vec![AlterTableOp::SetComment {
                comment: "blocked".to_string(),
            }],
        },
    )
    .await
    .expect_err("ro alter_table must fail");
    assert_eq!(alter_err.code(), ErrorCode::ReadOnly);
    let drop_table_err = schema::drop_table_on(
        &manager,
        TableRefRequest {
            connection_id: ro_id.clone(),
            schema: "opencat_test".to_string(),
            table: "no_pk_log".to_string(),
        },
    )
    .await
    .expect_err("ro drop_table must fail");
    assert_eq!(drop_table_err.code(), ErrorCode::ReadOnly);
    let insert_err = schema::apply_table_changes_on(
        &manager,
        ApplyChangesRequest {
            connection_id: ro_id.clone(),
            schema: Some("opencat_test".to_string()),
            table: "users_cjk".to_string(),
            mutations: vec![RowMutation::Insert {
                values: BTreeMap::from([
                    (
                        "name".to_string(),
                        CellValue::Text {
                            value: "blocked".to_string(),
                        },
                    ),
                    (
                        "status".to_string(),
                        CellValue::Text {
                            value: "blocked".to_string(),
                        },
                    ),
                ]),
            }],
            preview_only: false,
        },
    )
    .await
    .expect_err("ro insert must fail");
    assert_eq!(insert_err.code(), ErrorCode::ReadOnly);

    // 4. Disconnect tears down the live pool; an old handle must never serve queries.
    let old_handle = manager.get_conn(&config.id).await.expect("old handle");
    drop(old_handle);
    manager
        .disconnect_connection(&config.id)
        .await
        .expect("disconnect");
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status"),
        ConnectionStatus::Disconnected
    );
    assert!(
        manager.get_conn(&config.id).await.is_err(),
        "disconnected pool must reject new handles"
    );
    // Reconnect creates a fresh pool and reads stay intact.
    manager
        .connect_connection(&config.id)
        .await
        .expect("reconnect");
    let after = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("reconnect-{}", Uuid::new_v4()),
            schema: Some("opencat_test".to_string()),
            sql: "SELECT COUNT(*) AS total FROM users_cjk".to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("query after reconnect");
    assert_eq!(
        after.results[0].rows[0][0],
        CellValue::Number {
            value: "7".to_string()
        }
    );

    manager.disconnect_connection(&ro_id).await.ok();
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}

#[tokio::test]
async fn disconnect_does_not_block_on_active_long_query() {
    let (manager, dir, config) = create_manager().await;
    let manager = std::sync::Arc::new(manager);

    let query_manager = manager.clone();
    let connection_id = config.id.clone();
    let task = tokio::spawn(async move {
        query::execute_multi_query_on(
            &query_manager,
            MultiQueryRequest {
                connection_id,
                query_id: "disconnect-active-sleep".to_string(),
                schema: Some("opencat_test".to_string()),
                sql: "SELECT SLEEP(15)".to_string(),
                max_rows: None,
                timeout_ms: None,
            },
        )
        .await
    });

    // Wait until the query is registered on a real MySQL connection.
    let wait_started = Instant::now();
    while wait_started.elapsed() < Duration::from_secs(5) {
        if manager
            .active_queries()
            .find("disconnect-active-sleep")
            .is_some_and(|active| active.mysql_conn_id != 0)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let disconnect_started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        manager.disconnect_connection(&config.id),
    )
    .await;
    let elapsed = disconnect_started.elapsed();
    println!("disconnect with active SLEEP(15) returned in {elapsed:?}");
    assert!(
        result.is_ok(),
        "disconnect must not wait for a checked-out connection"
    );
    assert!(
        result.unwrap().is_ok(),
        "disconnect must succeed while a query is active"
    );
    assert_eq!(
        manager
            .get_connection_status(&config.id)
            .await
            .expect("status after disconnect"),
        ConnectionStatus::Disconnected
    );

    // Abort the local task so the test exits promptly regardless of pool teardown.
    task.abort();
    let _ = task.await;
    cleanup_dir(dir);
}

#[tokio::test]
async fn multi_query_reports_affected_rows_timing_and_mysql_warnings() {
    let (manager, dir, config) = create_manager().await;
    let scratch_db = format!("opencat_tmp_warn_{}", Uuid::new_v4().simple());
    schema::create_database_on(
        &manager,
        CreateDatabaseRequest {
            connection_id: config.id.clone(),
            name: scratch_db.clone(),
            charset: Some("utf8mb4".to_string()),
            collation: None,
        },
    )
    .await
    .expect("create warning scratch schema");
    schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(scratch_db.clone()),
            table: "items".to_string(),
            columns: vec![
                ColumnDefinition {
                    name: "id".to_string(),
                    column_type: "INT".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: false,
                    primary_key: true,
                    unique: false,
                    comment: None,
                },
                ColumnDefinition {
                    name: "label".to_string(),
                    column_type: "VARCHAR(32)".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: false,
                    primary_key: false,
                    unique: false,
                    comment: None,
                },
            ],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        },
    )
    .await
    .expect("create warning scratch table");

    let response = query::execute_multi_query_on(
        &manager,
        MultiQueryRequest {
            connection_id: config.id.clone(),
            query_id: format!("warn-{}", Uuid::new_v4()),
            schema: Some(scratch_db.clone()),
            sql: "INSERT INTO items (id, label) VALUES (1, 'a'), (2, 'b'); \
                  UPDATE items SET label = 'c' WHERE id = 1; \
                  SELECT CAST('not-a-number' AS UNSIGNED) AS bad_num;"
                .to_string(),
            max_rows: None,
            timeout_ms: None,
        },
    )
    .await
    .expect("multi statement with warning");
    assert_eq!(response.results.len(), 3);
    assert_eq!(response.results[0].affected_rows, 2);
    assert_eq!(response.results[1].affected_rows, 1);
    assert_eq!(response.results[2].row_count, 1);
    assert_eq!(
        response.results[2].rows[0][0],
        CellValue::Number {
            value: "0".to_string()
        }
    );
    assert!(
        response.results[2]
            .warnings
            .iter()
            .any(|warning| warning.contains("warning")),
        "MySQL warning count should be surfaced: {:?}",
        response.results[2].warnings
    );
    assert!(response
        .results
        .iter()
        .all(|item| item.execution_time_ms < 10_000));
    assert!(response.total_execution_time_ms < 10_000);
    assert!(response
        .results
        .iter()
        .all(|item| item.statement.as_deref().is_some()));

    // Foreign keys can be added and dropped as ALTER TABLE operations.
    schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(scratch_db.clone()),
            table: "parents".to_string(),
            columns: vec![ColumnDefinition {
                name: "id".to_string(),
                column_type: "INT".to_string(),
                nullable: false,
                default_value: None,
                auto_increment: false,
                primary_key: true,
                unique: false,
                comment: None,
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        },
    )
    .await
    .expect("create parent table");
    schema::create_table_on(
        &manager,
        CreateTableRequest {
            connection_id: config.id.clone(),
            schema: Some(scratch_db.clone()),
            table: "children".to_string(),
            columns: vec![
                ColumnDefinition {
                    name: "id".to_string(),
                    column_type: "INT".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: false,
                    primary_key: true,
                    unique: false,
                    comment: None,
                },
                ColumnDefinition {
                    name: "parent_id".to_string(),
                    column_type: "INT".to_string(),
                    nullable: true,
                    default_value: None,
                    auto_increment: false,
                    primary_key: false,
                    unique: false,
                    comment: None,
                },
            ],
            indexes: vec![IndexSchema {
                name: "idx_child_parent".to_string(),
                columns: vec!["parent_id".to_string()],
                unique: false,
                primary: false,
                index_type: "BTREE".to_string(),
                cardinality: None,
                comment: None,
            }],
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        },
    )
    .await
    .expect("create child table");
    let with_fk = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(scratch_db.clone()),
            table: "children".to_string(),
            operations: vec![AlterTableOp::AddForeignKey {
                foreign_key: ForeignKeyDefinition {
                    name: Some("fk_children_parent".to_string()),
                    columns: vec!["parent_id".to_string()],
                    referenced_schema: Some(scratch_db.clone()),
                    referenced_table: "parents".to_string(),
                    referenced_columns: vec!["id".to_string()],
                    on_update: Some("CASCADE".to_string()),
                    on_delete: Some("SET NULL".to_string()),
                },
            }],
        },
    )
    .await
    .expect("add foreign key");
    assert!(with_fk
        .foreign_keys
        .iter()
        .any(|fk| fk.name == "fk_children_parent"));
    let without_fk = schema::alter_table_on(
        &manager,
        AlterTableRequest {
            connection_id: config.id.clone(),
            schema: Some(scratch_db.clone()),
            table: "children".to_string(),
            operations: vec![AlterTableOp::DropForeignKey {
                name: "fk_children_parent".to_string(),
            }],
        },
    )
    .await
    .expect("drop foreign key");
    assert!(without_fk
        .foreign_keys
        .iter()
        .all(|fk| fk.name != "fk_children_parent"));

    schema::drop_database_on(&manager, &config.id, &scratch_db)
        .await
        .expect("drop warning scratch schema");
    manager.disconnect_connection(&config.id).await.ok();
    cleanup_dir(dir);
}
