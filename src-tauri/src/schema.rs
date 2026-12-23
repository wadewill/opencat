//! Schema browser, DDL introspection, table-data access and row mutations.

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row, Value};
use tokio::sync::Semaphore;
use tokio::time::timeout;
use uuid::Uuid;

use crate::connection::ConnectionManager;
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{
    attach_column_comments_for_connection, decode_row, encode_cell, format_sql_literal,
    invalidate_column_comment_cache, is_valid_numeric_literal, map_mysql_error,
    query_column_from_column, quote_ident, row_text, row_u64, try_format_sql_literal,
};
use crate::query::validate_where_predicate;
use crate::types::{
    AlterTableOp, AlterTableRequest, ApplyChangesRequest, ApplyChangesResponse, CellValue,
    ColumnDefinition, ColumnPosition, ColumnSchema, CreateDatabaseRequest, CreateTableRequest,
    DatabaseInfo, ForeignKeyDefinition, ForeignKeySchema, IndexSchema, RoutineInfo, RoutineKind,
    RowMutation, SchemaRequest, SortDirection, TableDataRequest, TableDataResponse, TableInfo,
    TableRefRequest, TableStructure, ViewInfo,
};

const METADATA_QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const TABLE_DATA_QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const DDL_OPERATION_TIMEOUT: Duration = Duration::from_secs(60);
const COUNT_QUERY_TIMEOUT: Duration = Duration::from_secs(3);
const COUNT_OPERATION_TIMEOUT: Duration = Duration::from_secs(4);
const DIRTY_CONNECTION_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const METADATA_QUERY_CONCURRENCY: usize = 4;

fn metadata_query_semaphore() -> &'static Arc<Semaphore> {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(METADATA_QUERY_CONCURRENCY)))
}

fn query_timeout_error(operation: &str, duration: Duration) -> AppError {
    AppError::query_failed(
        format!(
            "{operation} timed out after {} second(s)",
            duration.as_secs()
        ),
        None,
        None,
    )
}

async fn discard_connection(conn: Conn) {
    let _ = timeout(DIRTY_CONNECTION_DISCONNECT_TIMEOUT, conn.disconnect()).await;
}

/// Runs an operation against a connection with a hard deadline. The connection
/// is returned on success; on error or timeout it is explicitly disconnected
/// and discarded so a half-consumed result stream never returns to the pool.
type BoxedConnFuture<'a, T> = std::pin::Pin<Box<dyn Future<Output = AppResult<T>> + Send + 'a>>;

async fn run_body_with_timeout<T, Body>(
    mut conn: Conn,
    operation: &'static str,
    duration: Duration,
    body: Body,
) -> AppResult<(T, Conn)>
where
    Body: for<'a> FnOnce(&'a mut Conn) -> BoxedConnFuture<'a, T>,
{
    let mut future = body(&mut conn);
    match timeout(duration, &mut future).await {
        Ok(Ok(value)) => {
            drop(future);
            Ok((value, conn))
        }
        Ok(Err(error)) => {
            drop(future);
            discard_connection(conn).await;
            Err(error)
        }
        Err(_) => {
            drop(future);
            discard_connection(conn).await;
            Err(query_timeout_error(operation, duration))
        }
    }
}

async fn with_metadata_limit<T, F>(future: F) -> AppResult<T>
where
    F: Future<Output = AppResult<T>>,
{
    let permit = metadata_query_semaphore()
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::internal("Metadata query limiter was closed"))?;
    let result = future.await;
    drop(permit);
    result
}

async fn use_schema_timed(conn: &mut Conn, schema: Option<&str>) -> AppResult<()> {
    match timeout(METADATA_QUERY_TIMEOUT, use_schema(conn, schema)).await {
        Ok(result) => result,
        Err(_) => Err(query_timeout_error("USE schema", METADATA_QUERY_TIMEOUT)),
    }
}

fn validate_object_name(value: &str, label: &str) -> AppResult<()> {
    let _ = quote_ident(value)?;
    if value.contains('\0') {
        return Err(AppError::invalid_input(format!(
            "{label} cannot contain NUL bytes"
        )));
    }
    if value.chars().all(char::is_whitespace) {
        return Err(AppError::invalid_input(format!("{label} cannot be blank")));
    }
    Ok(())
}

fn validate_charset_name(value: &str, label: &str) -> AppResult<()> {
    if value.is_empty()
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
    {
        return Err(AppError::invalid_input(format!(
            "{label} contains unsupported characters"
        )));
    }
    Ok(())
}

/// Returns the canonical MySQL 8 default collation for a supported character
/// set. UI and DDL paths must never blindly append `_0900_ai_ci`, which only
/// exists for a subset of collations (for example `latin1` and `utf8mb3`).
pub fn default_collation_for_charset(charset: &str) -> Option<&'static str> {
    match charset.trim().to_ascii_lowercase().as_str() {
        "utf8mb4" => Some("utf8mb4_0900_ai_ci"),
        "utf8mb3" | "utf8" => Some("utf8mb3_general_ci"),
        "latin1" => Some("latin1_swedish_ci"),
        "ascii" => Some("ascii_general_ci"),
        "binary" => Some("binary"),
        "ucs2" => Some("ucs2_general_ci"),
        "utf16" => Some("utf16_general_ci"),
        "utf16le" => Some("utf16le_general_ci"),
        "utf32" => Some("utf32_general_ci"),
        "cp1250" => Some("cp1250_general_ci"),
        "cp1251" => Some("cp1251_general_ci"),
        "cp1256" => Some("cp1256_general_ci"),
        "cp1257" => Some("cp1257_general_ci"),
        _ => None,
    }
}

fn canonical_charset(charset: &str) -> String {
    let lower = charset.trim().to_ascii_lowercase();
    if lower == "utf8" {
        "utf8mb3".to_string()
    } else {
        lower
    }
}

fn supported_collations_for_charset(charset: &str) -> &'static [&'static str] {
    match charset {
        "ascii" => &["ascii_bin", "ascii_general_ci"],
        "binary" => &["binary"],
        "cp1250" => &[
            "cp1250_bin",
            "cp1250_croatian_ci",
            "cp1250_czech_cs",
            "cp1250_general_ci",
            "cp1250_polish_ci",
        ],
        "cp1251" => &[
            "cp1251_bin",
            "cp1251_bulgarian_ci",
            "cp1251_general_ci",
            "cp1251_general_cs",
            "cp1251_ukrainian_ci",
        ],
        "cp1256" => &["cp1256_bin", "cp1256_general_ci"],
        "cp1257" => &["cp1257_bin", "cp1257_general_ci", "cp1257_lithuanian_ci"],
        "latin1" => &[
            "latin1_bin",
            "latin1_danish_ci",
            "latin1_general_ci",
            "latin1_general_cs",
            "latin1_german1_ci",
            "latin1_german2_ci",
            "latin1_spanish_ci",
            "latin1_swedish_ci",
        ],
        "ucs2" => &[
            "ucs2_bin",
            "ucs2_croatian_ci",
            "ucs2_czech_ci",
            "ucs2_danish_ci",
            "ucs2_esperanto_ci",
            "ucs2_estonian_ci",
            "ucs2_general_ci",
            "ucs2_general_mysql500_ci",
            "ucs2_german2_ci",
            "ucs2_hungarian_ci",
            "ucs2_icelandic_ci",
            "ucs2_latvian_ci",
            "ucs2_lithuanian_ci",
            "ucs2_persian_ci",
            "ucs2_polish_ci",
            "ucs2_romanian_ci",
            "ucs2_roman_ci",
            "ucs2_sinhala_ci",
            "ucs2_slovak_ci",
            "ucs2_slovenian_ci",
            "ucs2_spanish2_ci",
            "ucs2_spanish_ci",
            "ucs2_swedish_ci",
            "ucs2_turkish_ci",
            "ucs2_unicode_520_ci",
            "ucs2_unicode_ci",
            "ucs2_vietnamese_ci",
        ],
        "utf16" => &[
            "utf16_bin",
            "utf16_croatian_ci",
            "utf16_czech_ci",
            "utf16_danish_ci",
            "utf16_esperanto_ci",
            "utf16_estonian_ci",
            "utf16_general_ci",
            "utf16_german2_ci",
            "utf16_hungarian_ci",
            "utf16_icelandic_ci",
            "utf16_latvian_ci",
            "utf16_lithuanian_ci",
            "utf16_persian_ci",
            "utf16_polish_ci",
            "utf16_romanian_ci",
            "utf16_roman_ci",
            "utf16_sinhala_ci",
            "utf16_slovak_ci",
            "utf16_slovenian_ci",
            "utf16_spanish2_ci",
            "utf16_spanish_ci",
            "utf16_swedish_ci",
            "utf16_turkish_ci",
            "utf16_unicode_520_ci",
            "utf16_unicode_ci",
            "utf16_vietnamese_ci",
        ],
        "utf16le" => &["utf16le_bin", "utf16le_general_ci"],
        "utf32" => &[
            "utf32_bin",
            "utf32_croatian_ci",
            "utf32_czech_ci",
            "utf32_danish_ci",
            "utf32_esperanto_ci",
            "utf32_estonian_ci",
            "utf32_general_ci",
            "utf32_german2_ci",
            "utf32_hungarian_ci",
            "utf32_icelandic_ci",
            "utf32_latvian_ci",
            "utf32_lithuanian_ci",
            "utf32_persian_ci",
            "utf32_polish_ci",
            "utf32_romanian_ci",
            "utf32_roman_ci",
            "utf32_sinhala_ci",
            "utf32_slovak_ci",
            "utf32_slovenian_ci",
            "utf32_spanish2_ci",
            "utf32_spanish_ci",
            "utf32_swedish_ci",
            "utf32_turkish_ci",
            "utf32_unicode_520_ci",
            "utf32_unicode_ci",
            "utf32_vietnamese_ci",
        ],
        "utf8mb3" => &[
            "utf8mb3_bin",
            "utf8mb3_croatian_ci",
            "utf8mb3_czech_ci",
            "utf8mb3_danish_ci",
            "utf8mb3_esperanto_ci",
            "utf8mb3_estonian_ci",
            "utf8mb3_general_ci",
            "utf8mb3_general_mysql500_ci",
            "utf8mb3_german2_ci",
            "utf8mb3_hungarian_ci",
            "utf8mb3_icelandic_ci",
            "utf8mb3_latvian_ci",
            "utf8mb3_lithuanian_ci",
            "utf8mb3_persian_ci",
            "utf8mb3_polish_ci",
            "utf8mb3_romanian_ci",
            "utf8mb3_roman_ci",
            "utf8mb3_sinhala_ci",
            "utf8mb3_slovak_ci",
            "utf8mb3_slovenian_ci",
            "utf8mb3_spanish2_ci",
            "utf8mb3_spanish_ci",
            "utf8mb3_swedish_ci",
            "utf8mb3_tolower_ci",
            "utf8mb3_turkish_ci",
            "utf8mb3_unicode_520_ci",
            "utf8mb3_unicode_ci",
            "utf8mb3_vietnamese_ci",
        ],
        "utf8mb4" => &[
            "utf8mb4_0900_ai_ci",
            "utf8mb4_0900_as_ci",
            "utf8mb4_0900_as_cs",
            "utf8mb4_0900_bin",
            "utf8mb4_bg_0900_ai_ci",
            "utf8mb4_bg_0900_as_cs",
            "utf8mb4_bin",
            "utf8mb4_bs_0900_ai_ci",
            "utf8mb4_bs_0900_as_cs",
            "utf8mb4_croatian_ci",
            "utf8mb4_cs_0900_ai_ci",
            "utf8mb4_cs_0900_as_cs",
            "utf8mb4_czech_ci",
            "utf8mb4_danish_ci",
            "utf8mb4_da_0900_ai_ci",
            "utf8mb4_da_0900_as_cs",
            "utf8mb4_de_pb_0900_ai_ci",
            "utf8mb4_de_pb_0900_as_cs",
            "utf8mb4_eo_0900_ai_ci",
            "utf8mb4_eo_0900_as_cs",
            "utf8mb4_esperanto_ci",
            "utf8mb4_estonian_ci",
            "utf8mb4_es_0900_ai_ci",
            "utf8mb4_es_0900_as_cs",
            "utf8mb4_es_trad_0900_ai_ci",
            "utf8mb4_es_trad_0900_as_cs",
            "utf8mb4_et_0900_ai_ci",
            "utf8mb4_et_0900_as_cs",
            "utf8mb4_general_ci",
            "utf8mb4_german2_ci",
            "utf8mb4_gl_0900_ai_ci",
            "utf8mb4_gl_0900_as_cs",
            "utf8mb4_hr_0900_ai_ci",
            "utf8mb4_hr_0900_as_cs",
            "utf8mb4_hungarian_ci",
            "utf8mb4_hu_0900_ai_ci",
            "utf8mb4_hu_0900_as_cs",
            "utf8mb4_icelandic_ci",
            "utf8mb4_is_0900_ai_ci",
            "utf8mb4_is_0900_as_cs",
            "utf8mb4_ja_0900_as_cs",
            "utf8mb4_ja_0900_as_cs_ks",
            "utf8mb4_latvian_ci",
            "utf8mb4_la_0900_ai_ci",
            "utf8mb4_la_0900_as_cs",
            "utf8mb4_lithuanian_ci",
            "utf8mb4_lt_0900_ai_ci",
            "utf8mb4_lt_0900_as_cs",
            "utf8mb4_lv_0900_ai_ci",
            "utf8mb4_lv_0900_as_cs",
            "utf8mb4_mn_cyrl_0900_ai_ci",
            "utf8mb4_mn_cyrl_0900_as_cs",
            "utf8mb4_nb_0900_ai_ci",
            "utf8mb4_nb_0900_as_cs",
            "utf8mb4_nn_0900_ai_ci",
            "utf8mb4_nn_0900_as_cs",
            "utf8mb4_persian_ci",
            "utf8mb4_pl_0900_ai_ci",
            "utf8mb4_pl_0900_as_cs",
            "utf8mb4_polish_ci",
            "utf8mb4_romanian_ci",
            "utf8mb4_roman_ci",
            "utf8mb4_ro_0900_ai_ci",
            "utf8mb4_ro_0900_as_cs",
            "utf8mb4_ru_0900_ai_ci",
            "utf8mb4_ru_0900_as_cs",
            "utf8mb4_sinhala_ci",
            "utf8mb4_sk_0900_ai_ci",
            "utf8mb4_sk_0900_as_cs",
            "utf8mb4_slovak_ci",
            "utf8mb4_slovenian_ci",
            "utf8mb4_sl_0900_ai_ci",
            "utf8mb4_sl_0900_as_cs",
            "utf8mb4_spanish2_ci",
            "utf8mb4_spanish_ci",
            "utf8mb4_sr_latn_0900_ai_ci",
            "utf8mb4_sr_latn_0900_as_cs",
            "utf8mb4_sv_0900_ai_ci",
            "utf8mb4_sv_0900_as_cs",
            "utf8mb4_swedish_ci",
            "utf8mb4_tr_0900_ai_ci",
            "utf8mb4_tr_0900_as_cs",
            "utf8mb4_turkish_ci",
            "utf8mb4_unicode_520_ci",
            "utf8mb4_unicode_ci",
            "utf8mb4_vietnamese_ci",
            "utf8mb4_vi_0900_ai_ci",
            "utf8mb4_vi_0900_as_cs",
            "utf8mb4_zh_0900_as_cs",
        ],
        _ => &[],
    }
}

fn collation_matches_charset(charset: &str, collation: &str) -> bool {
    let charset = canonical_charset(charset);
    let collation = collation.trim().to_ascii_lowercase();
    let supported = supported_collations_for_charset(&charset);
    if supported.contains(&collation.as_str()) {
        return true;
    }
    // MySQL 8 keeps the historical `utf8_` aliases for utf8mb3 collations.
    if charset == "utf8mb3" {
        if let Some(suffix) = collation.strip_prefix("utf8_") {
            let utf8mb3_name = format!("utf8mb3_{suffix}");
            return supported.contains(&utf8mb3_name.as_str());
        }
    }
    false
}

fn validate_charset_collation(
    charset: Option<&str>,
    collation: Option<&str>,
) -> AppResult<(Option<String>, Option<String>)> {
    let charset = charset
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            validate_charset_name(value, "Character set")?;
            if default_collation_for_charset(value).is_none() {
                return Err(AppError::invalid_input(format!(
                    "Unsupported character set '{value}'"
                )));
            }
            Ok(canonical_charset(value))
        })
        .transpose()?;
    let collation = collation
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            validate_charset_name(value, "Collation")?;
            Ok::<String, AppError>(value.to_ascii_lowercase())
        })
        .transpose()?;

    let effective_charset = if let Some(charset) = charset.as_deref() {
        if let Some(collation) = collation.as_deref() {
            if !collation_matches_charset(charset, collation) {
                return Err(AppError::invalid_input(format!(
                    "Collation '{collation}' does not belong to character set '{charset}'"
                )));
            }
        }
        Some(charset.to_string())
    } else if let Some(collation) = collation.as_deref() {
        let prefix = collation.split('_').next().unwrap_or_default();
        let inferred = if prefix == "utf8" && canonical_charset(prefix) == "utf8mb3" {
            "utf8mb3".to_string()
        } else {
            canonical_charset(prefix)
        };
        if default_collation_for_charset(&inferred).is_some()
            && collation_matches_charset(&inferred, collation)
        {
            Some(inferred)
        } else {
            return Err(AppError::invalid_input(format!(
                "Unsupported collation '{collation}'"
            )));
        }
    } else {
        None
    };
    Ok((effective_charset, collation))
}

fn validate_engine_name(value: &str) -> AppResult<()> {
    let normalized = value.trim().to_ascii_uppercase();
    let supported = [
        "INNODB",
        "MYISAM",
        "MEMORY",
        "CSV",
        "ARCHIVE",
        "BLACKHOLE",
        "FEDERATED",
        "NDB",
        "NDBCLUSTER",
        "MERGE",
        "MRG_MYISAM",
        "EXAMPLE",
        "PERFORMANCE_SCHEMA",
    ];
    if !supported.contains(&normalized.as_str()) {
        return Err(AppError::invalid_input(format!(
            "Unsupported storage engine '{value}'"
        )));
    }
    Ok(())
}

fn validate_referential_action(value: &str) -> AppResult<String> {
    let normalized = value.trim().to_ascii_uppercase().replace('_', " ");
    match normalized.as_str() {
        "RESTRICT" | "CASCADE" | "SET NULL" | "NO ACTION" | "SET DEFAULT" => Ok(normalized),
        _ => Err(AppError::invalid_input(format!(
            "Unsupported foreign key action '{value}'"
        ))),
    }
}

async fn use_schema(conn: &mut Conn, schema: Option<&str>) -> AppResult<()> {
    if let Some(schema) = schema.filter(|value| !value.trim().is_empty()) {
        let quoted = quote_ident(schema)?;
        conn.query_drop(format!("USE {quoted}"))
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
    }
    Ok(())
}

async fn resolve_schema_from_storage(
    manager: &ConnectionManager,
    connection_id: &str,
    schema: Option<&str>,
    context: &str,
) -> AppResult<String> {
    if let Some(schema) = schema.map(str::trim).filter(|value| !value.is_empty()) {
        return Ok(schema.to_string());
    }
    manager
        .get_connection(connection_id)
        .await?
        .database
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            AppError::invalid_input(format!(
                "A schema must be supplied or selected for {context}"
            ))
        })
}

pub async fn list_databases_on(
    manager: &ConnectionManager,
    connection_id: &str,
) -> AppResult<Vec<DatabaseInfo>> {
    let conn = manager.get_conn(connection_id).await?;
    with_metadata_limit(async move {
        let (databases, _conn) = run_body_with_timeout(
            conn,
            "list databases",
            METADATA_QUERY_TIMEOUT,
            |conn| Box::pin(async move {
                // One grouped join instead of two correlated subqueries per schema: the old
                // form re-scanned INFORMATION_SCHEMA.TABLES once for every database.
                let mut result = conn
                    .query_iter(
                        "SELECT s.SCHEMA_NAME, s.DEFAULT_CHARACTER_SET_NAME, s.DEFAULT_COLLATION_NAME, \
                         agg.SIZE_BYTES, agg.TABLE_COUNT \
                         FROM INFORMATION_SCHEMA.SCHEMATA s \
                         LEFT JOIN ( \
                           SELECT TABLE_SCHEMA, \
                                  COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS SIZE_BYTES, \
                                  SUM(CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 1 ELSE 0 END) AS TABLE_COUNT \
                           FROM INFORMATION_SCHEMA.TABLES GROUP BY TABLE_SCHEMA \
                         ) agg ON agg.TABLE_SCHEMA = s.SCHEMA_NAME \
                         ORDER BY s.SCHEMA_NAME",
                    )
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                let mut databases = Vec::new();
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?
                {
                    let name = row_text(&row, "SCHEMA_NAME").unwrap_or_default();
                    let table_count = row_u64(&row, "TABLE_COUNT").unwrap_or(0);
                    databases.push(DatabaseInfo {
                        name,
                        charset: row_text(&row, "DEFAULT_CHARACTER_SET_NAME"),
                        collation: row_text(&row, "DEFAULT_COLLATION_NAME"),
                        size_bytes: row_u64(&row, "SIZE_BYTES"),
                        // `SUM(CASE ...)` yields NULL for schemas without tables.
                        table_count: Some(table_count),
                    });
                }
                let _ = result.drop_result().await;
                Ok(databases)
            }),
        )
        .await?;
        Ok(databases)
    })
    .await
}

pub async fn create_database_on(
    manager: &ConnectionManager,
    request: CreateDatabaseRequest,
) -> AppResult<DatabaseInfo> {
    manager
        .ensure_writable(&request.connection_id, "CREATE DATABASE")
        .await?;
    validate_object_name(&request.name, "Database name")?;
    let mut sql = format!("CREATE DATABASE {}", quote_ident(&request.name)?);
    let (charset, collation) =
        validate_charset_collation(request.charset.as_deref(), request.collation.as_deref())?;
    if let Some(charset) = charset {
        sql.push_str(&format!(" CHARACTER SET {charset}"));
    }
    if let Some(collation) = collation {
        sql.push_str(&format!(" COLLATE {collation}"));
    }

    let name_for_lookup = request.name.clone();
    let conn = manager.get_conn(&request.connection_id).await?;
    let (created, _conn) =
        run_body_with_timeout(conn, "create database", DDL_OPERATION_TIMEOUT, |conn| {
            let sql = sql.clone();
            let name_for_lookup = name_for_lookup.clone();
            Box::pin(async move {
                conn.query_drop(&sql)
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                conn.exec_first::<Row, _, _>(
                    "SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME \
                     FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?",
                    (name_for_lookup.as_str(),),
                )
                .await
                .map_err(|error| map_mysql_error(error, "query"))
            })
        })
        .await?;
    let (charset, collation) = match created {
        Some(row) => (
            row_text(&row, "DEFAULT_CHARACTER_SET_NAME").or(request.charset),
            row_text(&row, "DEFAULT_COLLATION_NAME").or(request.collation),
        ),
        None => (request.charset, request.collation),
    };
    Ok(DatabaseInfo {
        name: request.name,
        charset,
        collation,
        size_bytes: Some(0),
        table_count: Some(0),
    })
}

pub async fn drop_database_on(
    manager: &ConnectionManager,
    connection_id: &str,
    database: &str,
) -> AppResult<()> {
    manager
        .ensure_writable(connection_id, "DROP DATABASE")
        .await?;
    validate_object_name(database, "Database name")?;
    let conn = manager.get_conn(connection_id).await?;
    let sql = format!("DROP DATABASE {}", quote_ident(database)?);
    let (_, _conn) = run_body_with_timeout(conn, "drop database", DDL_OPERATION_TIMEOUT, |conn| {
        Box::pin(async move {
            conn.query_drop(&sql)
                .await
                .map_err(|error| map_mysql_error(error, "query"))
        })
    })
    .await?;
    Ok(())
}

pub async fn list_tables_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<TableInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let conn = manager.get_conn(&request.connection_id).await?;
    with_metadata_limit(async move {
        let (tables, _conn) = run_body_with_timeout(conn, "list tables", METADATA_QUERY_TIMEOUT, |conn| Box::pin(async move {
                let mut result = conn
                    .exec_iter(
                        "SELECT TABLE_SCHEMA, TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH AS SIZE_BYTES, \
                         TABLE_COMMENT, UPDATE_TIME FROM INFORMATION_SCHEMA.TABLES \
                         WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
                        (request.schema.as_str(),),
                    )
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                let mut tables = Vec::new();
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?
                {
                    tables.push(TableInfo {
                        schema: row_text(&row, "TABLE_SCHEMA")
                            .unwrap_or_else(|| request.schema.clone()),
                        name: row_text(&row, "TABLE_NAME").unwrap_or_default(),
                        engine: row_text(&row, "ENGINE"),
                        row_count: row_u64(&row, "TABLE_ROWS"),
                        size_bytes: row_u64(&row, "SIZE_BYTES"),
                        comment: row_text(&row, "TABLE_COMMENT").filter(|value| !value.is_empty()),
                        updated_at: row_text(&row, "UPDATE_TIME"),
                    });
                }
                let _ = result.drop_result().await;
                Ok(tables)
            })).await?;
        Ok(tables)
    })
    .await
}

pub async fn list_views_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<ViewInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let conn = manager.get_conn(&request.connection_id).await?;
    with_metadata_limit(async move {
        let (views, _conn) = run_body_with_timeout(conn, "list views", METADATA_QUERY_TIMEOUT, |conn| Box::pin(async move {
                let mut result = conn
                    .exec_iter(
                        "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, v.DEFINER, v.SECURITY_TYPE, v.IS_UPDATABLE \
                         FROM INFORMATION_SCHEMA.TABLES t LEFT JOIN INFORMATION_SCHEMA.VIEWS v \
                         ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME \
                         WHERE t.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'VIEW' ORDER BY t.TABLE_NAME",
                        (request.schema.as_str(),),
                    )
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                let mut views = Vec::new();
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?
                {
                    views.push(ViewInfo {
                        schema: row_text(&row, "TABLE_SCHEMA")
                            .unwrap_or_else(|| request.schema.clone()),
                        name: row_text(&row, "TABLE_NAME").unwrap_or_default(),
                        definer: row_text(&row, "DEFINER"),
                        security_type: row_text(&row, "SECURITY_TYPE"),
                        is_updatable: row_text(&row, "IS_UPDATABLE")
                            .is_some_and(|value| value.eq_ignore_ascii_case("YES")),
                    });
                }
                let _ = result.drop_result().await;
                Ok(views)
            })).await?;
        Ok(views)
    })
    .await
}

pub async fn list_routines_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<RoutineInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let conn = manager.get_conn(&request.connection_id).await?;
    with_metadata_limit(async move {
        let (routines, _conn) = run_body_with_timeout(conn, "list routines", METADATA_QUERY_TIMEOUT, |conn| Box::pin(async move {
                let mut result = conn
                    .exec_iter(
                        "SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE, DTD_IDENTIFIER, ROUTINE_COMMENT \
                         FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME",
                        (request.schema.as_str(),),
                    )
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                let mut routines = Vec::new();
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?
                {
                    let routine_type = row_text(&row, "ROUTINE_TYPE").unwrap_or_default();
                    let kind = if routine_type.eq_ignore_ascii_case("FUNCTION") {
                        RoutineKind::Function
                    } else {
                        RoutineKind::Procedure
                    };
                    routines.push(RoutineInfo {
                        schema: row_text(&row, "ROUTINE_SCHEMA")
                            .unwrap_or_else(|| request.schema.clone()),
                        name: row_text(&row, "ROUTINE_NAME").unwrap_or_default(),
                        kind,
                        return_type: row_text(&row, "DTD_IDENTIFIER"),
                        comment: row_text(&row, "ROUTINE_COMMENT")
                            .filter(|value| !value.is_empty()),
                    });
                }
                let _ = result.drop_result().await;
                Ok(routines)
            })).await?;
        Ok(routines)
    })
    .await
}

pub async fn get_table_structure_on(
    manager: &ConnectionManager,
    request: TableRefRequest,
) -> AppResult<TableStructure> {
    validate_object_name(&request.schema, "Schema name")?;
    validate_object_name(&request.table, "Table name")?;
    let conn = manager.get_conn(&request.connection_id).await?;
    with_metadata_limit(async move {
        let (structure, _conn) = run_body_with_timeout(
            conn,
            "get table structure",
            METADATA_QUERY_TIMEOUT,
            |conn| {
                Box::pin(async move {
                    get_table_structure_with_conn(conn, &request.schema, &request.table).await
                })
            },
        )
        .await?;
        Ok(structure)
    })
    .await
}

async fn get_table_structure_with_conn(
    conn: &mut Conn,
    schema: &str,
    table: &str,
) -> AppResult<TableStructure> {
    let mut columns_result = conn
        .exec_iter(
            "SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, \
             EXTRA, CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_COMMENT, ORDINAL_POSITION \
             FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY ORDINAL_POSITION",
            (schema, table),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let column_rows = columns_result
        .collect::<Row>()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let _ = columns_result.drop_result().await;

    let mut columns = Vec::with_capacity(column_rows.len());
    for row in &column_rows {
        let column_type = row_text(row, "COLUMN_TYPE").unwrap_or_default();
        let extra = row_text(row, "EXTRA");
        let charset_name = row_text(row, "CHARACTER_SET_NAME");
        let collation_name = row_text(row, "COLLATION_NAME");
        let is_binary = charset_name.as_deref() == Some("binary")
            || column_type.to_ascii_lowercase().contains("binary")
            || column_type.to_ascii_lowercase().contains("blob");
        columns.push(ColumnSchema {
            name: row_text(row, "COLUMN_NAME").unwrap_or_default(),
            column_type: column_type.clone(),
            data_type: row_text(row, "DATA_TYPE").unwrap_or_default(),
            nullable: row_text(row, "IS_NULLABLE").as_deref() == Some("YES"),
            default_value: row_text(row, "COLUMN_DEFAULT"),
            is_primary_key: row_text(row, "COLUMN_KEY").as_deref() == Some("PRI"),
            is_auto_increment: extra
                .as_deref()
                .is_some_and(|value| value.to_ascii_lowercase().contains("auto_increment")),
            is_unsigned: column_type.to_ascii_lowercase().contains("unsigned"),
            is_binary,
            charset: charset_name,
            collation: collation_name,
            comment: row_text(row, "COLUMN_COMMENT").filter(|value| !value.is_empty()),
            ordinal_position: row_u64(row, "ORDINAL_POSITION").unwrap_or(0) as u32,
            extra,
        });
    }

    let mut index_result = conn
        .exec_iter(
            "SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE, CARDINALITY, INDEX_COMMENT, SEQ_IN_INDEX \
             FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY INDEX_NAME, SEQ_IN_INDEX",
            (schema, table),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let index_rows = index_result
        .collect::<Row>()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let _ = index_result.drop_result().await;

    let mut index_map: BTreeMap<String, IndexSchema> = BTreeMap::new();
    for row in &index_rows {
        let name = row_text(row, "INDEX_NAME").unwrap_or_default();
        let column_name = row_text(row, "COLUMN_NAME").unwrap_or_default();
        let entry = index_map.entry(name.clone()).or_insert_with(|| {
            let primary = name == "PRIMARY";
            IndexSchema {
                name,
                columns: Vec::new(),
                unique: primary || row_u64(row, "NON_UNIQUE").unwrap_or(1) == 0,
                primary,
                index_type: row_text(row, "INDEX_TYPE").unwrap_or_else(|| "BTREE".to_string()),
                cardinality: row_u64(row, "CARDINALITY"),
                comment: row_text(row, "INDEX_COMMENT").filter(|value| !value.is_empty()),
            }
        });
        entry.columns.push(column_name);
    }
    let indexes = index_map.into_values().collect::<Vec<_>>();

    let mut fk_result = conn
        .exec_iter(
            "SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, \
             k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, rc.UPDATE_RULE, rc.DELETE_RULE, \
             k.ORDINAL_POSITION FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k \
             INNER JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc \
             ON rc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = k.CONSTRAINT_NAME \
             WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL \
             ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION",
            (schema, table),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let fk_rows = fk_result
        .collect::<Row>()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let _ = fk_result.drop_result().await;

    let mut fk_map: BTreeMap<String, ForeignKeySchema> = BTreeMap::new();
    for row in &fk_rows {
        let name = row_text(row, "CONSTRAINT_NAME").unwrap_or_default();
        let entry = fk_map
            .entry(name.clone())
            .or_insert_with(|| ForeignKeySchema {
                name,
                columns: Vec::new(),
                referenced_schema: row_text(row, "REFERENCED_TABLE_SCHEMA").unwrap_or_default(),
                referenced_table: row_text(row, "REFERENCED_TABLE_NAME").unwrap_or_default(),
                referenced_columns: Vec::new(),
                on_update: row_text(row, "UPDATE_RULE").unwrap_or_else(|| "RESTRICT".to_string()),
                on_delete: row_text(row, "DELETE_RULE").unwrap_or_else(|| "RESTRICT".to_string()),
            });
        entry
            .columns
            .push(row_text(row, "COLUMN_NAME").unwrap_or_default());
        entry
            .referenced_columns
            .push(row_text(row, "REFERENCED_COLUMN_NAME").unwrap_or_default());
    }
    let foreign_keys = fk_map.into_values().collect::<Vec<_>>();

    let mut meta_result = conn
        .exec_iter(
            "SELECT ENGINE, TABLE_COLLATION, TABLE_COMMENT FROM INFORMATION_SCHEMA.TABLES \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
            (schema, table),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let meta_row = meta_result
        .next()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let _ = meta_result.drop_result().await;
    let engine = meta_row.as_ref().and_then(|row| row_text(row, "ENGINE"));
    let collation = meta_row
        .as_ref()
        .and_then(|row| row_text(row, "TABLE_COLLATION"));
    let comment = meta_row
        .as_ref()
        .and_then(|row| row_text(row, "TABLE_COMMENT"))
        .filter(|value| !value.is_empty());
    let charset = collation
        .as_deref()
        .and_then(|value| value.split('_').next())
        .map(|value| value.to_string());

    let create_statement = conn
        .query_first::<Row, _>(format!(
            "SHOW CREATE TABLE {}.{}",
            quote_ident(schema)?,
            quote_ident(table)?
        ))
        .await
        .map_err(|error| map_mysql_error(error, "query"))?
        .and_then(|row| row_text(&row, "Create Table"));

    Ok(TableStructure {
        schema: schema.to_string(),
        table: table.to_string(),
        columns,
        indexes,
        foreign_keys,
        engine,
        charset,
        collation,
        comment,
        create_statement,
    })
}

fn validate_mysql_column_type(column_type: &str) -> AppResult<String> {
    let trimmed = column_type.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_input("Column type cannot be empty"));
    }
    if trimmed.len() > 160 {
        return Err(AppError::invalid_input("Column type is too long"));
    }
    if trimmed
        .chars()
        .any(|character| character == ';' || character == '\0' || character.is_control())
    {
        return Err(AppError::invalid_input(
            "Column type contains unsafe control characters",
        ));
    }
    let lower = trimmed.to_ascii_lowercase();

    // Split the base type from an optional balanced parameter list and any
    // trailing modifiers (for example `BIGINT(20) UNSIGNED`).
    let (base_owned, args_owned): (String, Option<String>) = match lower.find('(') {
        Some(index) => {
            let Some(close_index) = lower.rfind(')') else {
                return Err(AppError::invalid_input(
                    "Column type has an invalid parameter list",
                ));
            };
            if close_index < index {
                return Err(AppError::invalid_input(
                    "Column type has an invalid parameter list",
                ));
            }
            let args = lower[index + 1..close_index].trim();
            if args.is_empty() || args.contains('(') || args.contains(')') {
                return Err(AppError::invalid_input(
                    "Column type has an invalid parameter list",
                ));
            }
            let suffix = lower[close_index + 1..].trim();
            let base = if suffix.is_empty() {
                lower[..index].trim().to_string()
            } else {
                format!("{} {}", lower[..index].trim(), suffix)
            };
            (base, Some(args.to_string()))
        }
        None => (lower.clone(), None),
    };
    let base = base_owned.as_str();
    let args = args_owned.as_deref();
    let base_words = base.split_whitespace().collect::<Vec<_>>();
    if base_words.is_empty() {
        return Err(AppError::invalid_input(format!(
            "Unsupported MySQL column type '{column_type}'"
        )));
    }
    let type_name = base_words[0];
    let normalized_words: Vec<&str> = match base_words.as_slice() {
        ["double", "precision"] => vec!["double"],
        ["character", "varying"] => vec!["varchar"],
        ["national", "char"] => vec!["char"],
        ["national", "varchar"] => vec!["varchar"],
        ["national", "character"] => vec!["char"],
        _ => base_words.clone(),
    };
    if normalized_words.is_empty() || normalized_words.len() > 3 {
        return Err(AppError::invalid_input(format!(
            "Unsupported MySQL column type '{column_type}'"
        )));
    }
    let type_name = if matches!(base_words.as_slice(), ["double", "precision"]) {
        "double"
    } else if matches!(
        base_words.as_slice(),
        ["character", "varying"] | ["national", "varchar"] | ["national", "character", "varying"]
    ) {
        "varchar"
    } else if matches!(
        base_words.as_slice(),
        ["national", "char"] | ["national", "character"]
    ) {
        "char"
    } else {
        type_name
    };
    let enum_like = matches!(type_name, "enum" | "set");
    let allowed_chars = lower.chars().all(|character| {
        character.is_ascii_alphanumeric()
            || matches!(character, ' ' | '(' | ')' | ',' | '_')
            || (enum_like && matches!(character, '\'' | '\\' | '"'))
    });
    if !allowed_chars {
        return Err(AppError::invalid_input(
            "Column type contains unsupported characters",
        ));
    }
    let mut modifiers: &[&str] = match normalized_words.as_slice() {
        [_, rest @ ..] => rest,
        [] => &[],
    };
    if matches!(base_words.as_slice(), ["national", "character", "varying"]) {
        modifiers = &["varying"];
    }
    let mut unsigned = false;
    let mut varying = false;
    for extra in modifiers {
        match *extra {
            "unsigned" => {
                if unsigned {
                    return Err(AppError::invalid_input(
                        "Column type repeats the UNSIGNED modifier",
                    ));
                }
                unsigned = true;
            }
            "signed" => {
                if unsigned {
                    return Err(AppError::invalid_input(
                        "Column type cannot combine SIGNED and UNSIGNED",
                    ));
                }
            }
            "zerofill" => {}
            "varying" => {
                if varying {
                    return Err(AppError::invalid_input(
                        "Column type repeats the VARYING modifier",
                    ));
                }
                varying = true;
            }
            other => {
                return Err(AppError::invalid_input(format!(
                    "Unsupported MySQL column type modifier '{other}'"
                )));
            }
        }
    }
    let unsigned_or_variant = if varying {
        Some("varying")
    } else if unsigned {
        Some("unsigned")
    } else {
        normalized_words.get(1).copied()
    };
    let integer_types = [
        "tinyint",
        "smallint",
        "mediumint",
        "int",
        "integer",
        "bigint",
        "year",
    ];
    let string_types = ["char", "varchar", "binary", "varbinary"];
    let blob_types = ["tinyblob", "blob", "mediumblob", "longblob"];
    let text_types = ["tinytext", "text", "mediumtext", "longtext"];
    let temporal_types = ["date", "datetime", "timestamp", "time", "year"];
    let decimal_types = ["decimal", "dec", "numeric", "fixed"];
    let float_types = ["float", "double", "real"];
    let fixed_types = [
        "bit",
        "bool",
        "boolean",
        "json",
        "geometry",
        "point",
        "linestring",
        "polygon",
        "multipoint",
        "multilinestring",
        "multipolygon",
        "geometrycollection",
        "enum",
        "set",
    ];

    let validate_integer_args = |args: Option<&str>| -> AppResult<()> {
        let Some(args) = args else {
            return Ok(());
        };
        let value = args.parse::<u32>().map_err(|_| {
            AppError::invalid_input("Integer display width must be a positive integer")
        })?;
        if value == 0 || value > 255 {
            return Err(AppError::invalid_input(
                "Integer display width must be between 1 and 255",
            ));
        }
        Ok(())
    };
    let validate_decimal_args = |args: Option<&str>| -> AppResult<()> {
        let Some(args) = args else {
            return Ok(());
        };
        let parts = args.split(',').map(str::trim).collect::<Vec<_>>();
        if parts.is_empty() || parts.len() > 2 {
            return Err(AppError::invalid_input(
                "Decimal type expects precision and optional scale",
            ));
        }
        let precision = parts[0]
            .parse::<u32>()
            .map_err(|_| AppError::invalid_input("Decimal precision must be a positive integer"))?;
        if precision == 0 || precision > 65 {
            return Err(AppError::invalid_input(
                "Decimal precision must be between 1 and 65",
            ));
        }
        if let Some(scale) = parts.get(1) {
            let scale = scale.parse::<u32>().map_err(|_| {
                AppError::invalid_input("Decimal scale must be a non-negative integer")
            })?;
            if scale > precision || scale > 30 {
                return Err(AppError::invalid_input(
                    "Decimal scale must not exceed precision or 30",
                ));
            }
        }
        Ok(())
    };

    if integer_types.contains(&type_name) {
        validate_integer_args(args)?;
        if type_name == "year" && args.is_some() {
            return Err(AppError::invalid_input(
                "YEAR does not accept a length parameter",
            ));
        }
    } else if string_types.contains(&type_name) {
        let Some(args) = args else {
            return Err(AppError::invalid_input(format!(
                "{type_name} requires a length parameter"
            )));
        };
        let length = args.parse::<u32>().map_err(|_| {
            AppError::invalid_input("String/binary length must be a positive integer")
        })?;
        if length == 0 || length > 65_535 {
            return Err(AppError::invalid_input(
                "String/binary length must be between 1 and 65535",
            ));
        }
        if type_name == "varchar" && unsigned_or_variant == Some("varying") {
            return Err(AppError::invalid_input(
                "VARCHAR cannot use the VARYING modifier",
            ));
        }
    } else if blob_types.contains(&type_name) || text_types.contains(&type_name) {
        if args.is_some() {
            return Err(AppError::invalid_input(format!(
                "{type_name} does not accept parameters"
            )));
        }
    } else if temporal_types.contains(&type_name) {
        if let Some(args) = args {
            let fractional = args.parse::<u32>().map_err(|_| {
                AppError::invalid_input("Fractional seconds precision must be 0..6")
            })?;
            if fractional > 6 || type_name == "date" || type_name == "year" {
                return Err(AppError::invalid_input("Unsupported temporal precision"));
            }
        }
    } else if decimal_types.contains(&type_name) {
        validate_decimal_args(args)?;
    } else if float_types.contains(&type_name) {
        if let Some(args) = args {
            let parts = args.split(',').map(str::trim).collect::<Vec<_>>();
            if parts.len() > 2 {
                return Err(AppError::invalid_input(
                    "Floating-point type accepts at most two parameters",
                ));
            }
            for part in parts {
                let value = part
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_input("Invalid floating-point precision"))?;
                if value > 255 {
                    return Err(AppError::invalid_input(
                        "Floating-point precision is out of range",
                    ));
                }
            }
        }
    } else if type_name == "bit" {
        if let Some(args) = args {
            let width = args
                .parse::<u32>()
                .map_err(|_| AppError::invalid_input("BIT width must be 1..64"))?;
            if width == 0 || width > 64 {
                return Err(AppError::invalid_input("BIT width must be 1..64"));
            }
        }
    } else if matches!(type_name, "enum" | "set") {
        let Some(args) = args else {
            return Err(AppError::invalid_input(format!(
                "{type_name} requires at least one member"
            )));
        };
        let members = split_type_enum_members(args)?;
        if members.is_empty() {
            return Err(AppError::invalid_input(format!(
                "{type_name} requires at least one member"
            )));
        }
        for member in members {
            let unquoted = member.trim();
            if !(unquoted.starts_with('\'') && unquoted.ends_with('\'') && unquoted.len() >= 2) {
                return Err(AppError::invalid_input(format!(
                    "{type_name} members must be quoted strings"
                )));
            }
        }
    } else if fixed_types.contains(&type_name) {
        if args.is_some() && !matches!(type_name, "enum" | "set") {
            return Err(AppError::invalid_input(format!(
                "{type_name} does not accept parameters"
            )));
        }
    } else {
        return Err(AppError::invalid_input(format!(
            "Unsupported MySQL column type '{column_type}'"
        )));
    }
    Ok(trimmed.to_string())
}

fn split_type_enum_members(args: &str) -> AppResult<Vec<String>> {
    let mut members = Vec::new();
    let mut current = String::new();
    let mut in_quote = false;
    let mut escaped = false;
    for character in args.chars() {
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }
        if in_quote {
            current.push(character);
            if character == '\\' {
                escaped = true;
            } else if character == '\'' {
                in_quote = false;
            }
        } else if character == '\'' {
            in_quote = true;
            current.push(character);
        } else if character == ',' {
            let value = current.trim();
            if value.is_empty() {
                return Err(AppError::invalid_input("Enum/set contains an empty member"));
            }
            members.push(value.to_string());
            current.clear();
        } else {
            current.push(character);
        }
    }
    if in_quote {
        return Err(AppError::invalid_input(
            "Enum/set member has an unterminated quote",
        ));
    }
    let value = current.trim();
    if !value.is_empty() {
        members.push(value.to_string());
    }
    Ok(members)
}

fn base_mysql_type(column_type: &str) -> String {
    column_type
        .trim()
        .split(|character: char| character.is_whitespace() || character == '(')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn render_column_definition(column: &ColumnDefinition) -> AppResult<String> {
    validate_object_name(&column.name, "Column name")?;
    let column_type = validate_mysql_column_type(&column.column_type)?;
    let base_type = base_mysql_type(&column_type);
    if column.primary_key && column.nullable {
        return Err(AppError::invalid_input(format!(
            "Primary key column '{}' cannot be nullable",
            column.name
        )));
    }
    if column.primary_key
        && column.auto_increment
        && !matches!(
            base_type.as_str(),
            "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint"
        )
    {
        return Err(AppError::invalid_input(
            "Auto-increment columns must use an integer type",
        ));
    }
    if column.auto_increment && !column.primary_key && !column.unique {
        return Err(AppError::invalid_input(format!(
            "Auto-increment column '{}' must be a key",
            column.name
        )));
    }
    let mut parts = vec![quote_ident(&column.name)?, column_type.to_string()];
    if !column.nullable || column.primary_key {
        parts.push("NOT NULL".to_string());
    } else {
        parts.push("NULL".to_string());
    }
    if column.auto_increment {
        parts.push("AUTO_INCREMENT".to_string());
    }
    if let Some(default_value) = column.default_value.as_deref() {
        let trimmed = default_value.trim();
        if !trimmed.is_empty() {
            let lower = trimmed.to_ascii_lowercase();
            if is_valid_current_timestamp(&lower) {
                if !matches!(
                    base_type.as_str(),
                    "datetime" | "timestamp" | "date" | "time"
                ) {
                    return Err(AppError::invalid_input(format!(
                        "Default CURRENT_TIMESTAMP is incompatible with column type '{base_type}'"
                    )));
                }
                parts.push(format!("DEFAULT {trimmed}"));
            } else if lower == "null" {
                if !column.nullable {
                    return Err(AppError::invalid_input(format!(
                        "NOT NULL column '{}' cannot have a NULL default",
                        column.name
                    )));
                }
                parts.push("DEFAULT NULL".to_string());
            } else if lower == "true" || lower == "false" {
                if !matches!(base_type.as_str(), "bool" | "boolean" | "tinyint" | "bit") {
                    return Err(AppError::invalid_input(format!(
                        "Boolean default is incompatible with column type '{base_type}'"
                    )));
                }
                parts.push(format!("DEFAULT {}", lower.to_ascii_uppercase()));
            } else if matches!(base_type.as_str(), "enum" | "set") {
                parts.push(format!("DEFAULT {}", render_literal_string(trimmed)));
            } else if is_valid_numeric_literal(trimmed) {
                if matches!(
                    base_type.as_str(),
                    "char"
                        | "varchar"
                        | "tinytext"
                        | "text"
                        | "mediumtext"
                        | "longtext"
                        | "binary"
                        | "varbinary"
                        | "tinyblob"
                        | "blob"
                        | "mediumblob"
                        | "longblob"
                        | "date"
                        | "datetime"
                        | "timestamp"
                        | "time"
                        | "json"
                        | "enum"
                        | "set"
                        | "geometry"
                        | "point"
                        | "linestring"
                        | "polygon"
                ) {
                    return Err(AppError::invalid_input(format!(
                        "Numeric default is incompatible with column type '{base_type}'"
                    )));
                }
                parts.push(format!("DEFAULT {trimmed}"));
            } else {
                if matches!(
                    base_type.as_str(),
                    "tinyint"
                        | "smallint"
                        | "mediumint"
                        | "int"
                        | "integer"
                        | "bigint"
                        | "decimal"
                        | "dec"
                        | "numeric"
                        | "fixed"
                        | "float"
                        | "double"
                        | "real"
                        | "bit"
                        | "json"
                ) {
                    return Err(AppError::invalid_input(format!(
                        "String default is incompatible with column type '{base_type}'"
                    )));
                }
                parts.push(format!("DEFAULT {}", render_literal_string(trimmed)));
            }
        }
    }
    if column.unique && !column.primary_key {
        parts.push("UNIQUE".to_string());
    }
    if let Some(comment) = column.comment.as_deref().filter(|value| !value.is_empty()) {
        parts.push(format!("COMMENT {}", render_literal_string(comment)));
    }
    Ok(parts.join(" "))
}

fn is_valid_current_timestamp(lowercase: &str) -> bool {
    if lowercase == "current_timestamp" || lowercase == "current_timestamp()" {
        return true;
    }
    let Some(rest) = lowercase.strip_prefix("current_timestamp(") else {
        return false;
    };
    let Some(precision) = rest.strip_suffix(')') else {
        return false;
    };
    let precision = precision.trim();
    precision.len() == 1
        && precision.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && precision
            .as_bytes()
            .first()
            .is_some_and(|byte| *byte <= b'6')
}

fn render_literal_string(value: &str) -> String {
    format_sql_literal(&CellValue::Text {
        value: value.to_string(),
    })
}

fn render_index_definition(index: &IndexSchema) -> AppResult<String> {
    validate_object_name(&index.name, "Index name")?;
    if index.columns.is_empty() {
        return Err(AppError::invalid_input(
            "Index must contain at least one column",
        ));
    }
    let mut column_parts = Vec::with_capacity(index.columns.len());
    for column in &index.columns {
        column_parts.push(quote_ident(column)?);
    }
    let index_type = index.index_type.trim().to_ascii_uppercase();
    let fulltext_or_spatial = matches!(index_type.as_str(), "FULLTEXT" | "SPATIAL");
    if fulltext_or_spatial && (index.primary || index.unique) {
        return Err(AppError::invalid_input(
            "FULLTEXT and SPATIAL indexes cannot be primary or unique",
        ));
    }
    let prefix = if fulltext_or_spatial {
        format!("{index_type} KEY {}", quote_ident(&index.name)?)
    } else if index.primary || index.name.eq_ignore_ascii_case("PRIMARY") {
        "PRIMARY KEY".to_string()
    } else if index.unique {
        format!("UNIQUE KEY {}", quote_ident(&index.name)?)
    } else {
        format!("KEY {}", quote_ident(&index.name)?)
    };
    let using = match index_type.as_str() {
        "" | "BTREE" | "FULLTEXT" | "SPATIAL" => String::new(),
        "HASH" => " USING HASH".to_string(),
        _ => {
            return Err(AppError::invalid_input(format!(
                "Unsupported index type '{index_type}'"
            )))
        }
    };
    Ok(format!("{prefix} ({}){using}", column_parts.join(", ")))
}

fn render_foreign_key_definition(fk: &ForeignKeyDefinition) -> AppResult<String> {
    if fk.columns.is_empty() || fk.referenced_columns.is_empty() {
        return Err(AppError::invalid_input(
            "Foreign key must contain local and referenced columns",
        ));
    }
    if fk.columns.len() != fk.referenced_columns.len() {
        return Err(AppError::invalid_input(
            "Foreign key columns and referenced columns must have the same length",
        ));
    }
    validate_object_name(&fk.referenced_table, "Referenced table name")?;
    let mut sql = String::from("CONSTRAINT ");
    if let Some(name) = fk.name.as_deref().filter(|value| !value.is_empty()) {
        validate_object_name(name, "Foreign key name")?;
        sql.push_str(&quote_ident(name)?);
    } else {
        sql.push_str(&quote_ident(&format!("fk_{}", Uuid::new_v4().simple()))?);
    }
    let local_columns = fk
        .columns
        .iter()
        .map(|column| quote_ident(column))
        .collect::<AppResult<Vec<_>>>()?
        .join(", ");
    let referenced_columns = fk
        .referenced_columns
        .iter()
        .map(|column| quote_ident(column))
        .collect::<AppResult<Vec<_>>>()?
        .join(", ");
    sql.push_str(&format!(" FOREIGN KEY ({local_columns}) REFERENCES "));
    if let Some(schema) = fk
        .referenced_schema
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        validate_object_name(schema, "Referenced schema name")?;
        sql.push_str(&format!("{}.", quote_ident(schema)?));
    }
    sql.push_str(&format!(
        "{} ({referenced_columns})",
        quote_ident(&fk.referenced_table)?
    ));
    if let Some(action) = fk.on_delete.as_deref().filter(|value| !value.is_empty()) {
        sql.push_str(&format!(
            " ON DELETE {}",
            validate_referential_action(action)?
        ));
    }
    if let Some(action) = fk.on_update.as_deref().filter(|value| !value.is_empty()) {
        sql.push_str(&format!(
            " ON UPDATE {}",
            validate_referential_action(action)?
        ));
    }
    Ok(sql)
}

#[cfg(test)]
fn render_create_table_sql(request: &CreateTableRequest) -> AppResult<String> {
    render_create_table_sql_for_schema(request, request.schema.as_deref())
}

fn render_create_table_sql_for_schema(
    request: &CreateTableRequest,
    schema: Option<&str>,
) -> AppResult<String> {
    validate_object_name(&request.table, "Table name")?;
    if request.columns.is_empty() {
        return Err(AppError::invalid_input(
            "Table must contain at least one column",
        ));
    }

    let mut column_names = HashSet::with_capacity(request.columns.len());
    for column in &request.columns {
        validate_object_name(&column.name, "Column name")?;
        if !column_names.insert(column.name.clone()) {
            return Err(AppError::invalid_input(format!(
                "Duplicate column name '{}'",
                column.name
            )));
        }
    }
    let mut index_names = HashSet::new();
    let mut primary_keys = Vec::new();
    for column in &request.columns {
        if column.primary_key {
            primary_keys.push(column.name.clone());
        }
    }
    for index in &request.indexes {
        validate_object_name(&index.name, "Index name")?;
        if index.primary || index.name.eq_ignore_ascii_case("PRIMARY") {
            if !primary_keys.is_empty() {
                return Err(AppError::invalid_input(
                    "Primary key is defined both inline and as an index",
                ));
            }
            primary_keys.extend(index.columns.iter().cloned());
        } else if !index_names.insert(index.name.to_ascii_lowercase()) {
            return Err(AppError::invalid_input(format!(
                "Duplicate index name '{}'",
                index.name
            )));
        }
        if index.columns.is_empty() {
            return Err(AppError::invalid_input(
                "Index must contain at least one column",
            ));
        }
        for column in &index.columns {
            if !column_names.contains(column) {
                return Err(AppError::invalid_input(format!(
                    "Index '{}' references unknown column '{}'",
                    index.name, column
                )));
            }
        }
    }
    if !primary_keys.is_empty() {
        let client_explicit_primary = primary_keys.len()
            > request
                .columns
                .iter()
                .filter(|column| column.primary_key)
                .count();
        if client_explicit_primary {
            for column in &request.columns {
                if primary_keys.contains(&column.name) && column.nullable {
                    return Err(AppError::invalid_input(format!(
                        "Primary key column '{}' cannot be nullable",
                        column.name
                    )));
                }
            }
        }
    }
    for fk in &request.foreign_keys {
        if fk.columns.is_empty() || fk.columns.len() != fk.referenced_columns.len() {
            return Err(AppError::invalid_input(
                "Foreign key local and referenced columns must be non-empty and match in length",
            ));
        }
        for column in &fk.columns {
            if !column_names.contains(column) {
                return Err(AppError::invalid_input(format!(
                    "Foreign key references unknown local column '{}'",
                    column
                )));
            }
        }
    }
    let (charset, collation) =
        validate_charset_collation(request.charset.as_deref(), request.collation.as_deref())?;
    if let Some(engine) = request.engine.as_deref().filter(|value| !value.is_empty()) {
        validate_engine_name(engine)?;
    }

    let mut definitions = Vec::with_capacity(
        request.columns.len() + request.indexes.len() + request.foreign_keys.len() + 1,
    );
    let mut inline_primary_columns = Vec::new();
    for column in &request.columns {
        definitions.push(render_column_definition(column)?);
        if column.primary_key {
            inline_primary_columns.push(column.name.clone());
        }
    }

    let mut has_primary_index = false;
    for index in &request.indexes {
        if index.primary || index.name.eq_ignore_ascii_case("PRIMARY") {
            has_primary_index = true;
        }
        definitions.push(render_index_definition(index)?);
    }
    if !inline_primary_columns.is_empty() && !has_primary_index {
        let cols = inline_primary_columns
            .iter()
            .map(|column| quote_ident(column))
            .collect::<AppResult<Vec<_>>>()?
            .join(", ");
        definitions.push(format!("PRIMARY KEY ({cols})"));
    }
    for fk in &request.foreign_keys {
        definitions.push(render_foreign_key_definition(fk)?);
    }

    let mut sql = format!("CREATE TABLE {}", quote_ident(&request.table)?);
    if let Some(schema) = schema.filter(|value| !value.is_empty()) {
        validate_object_name(schema, "Schema name")?;
        sql = format!(
            "CREATE TABLE {}.{}",
            quote_ident(schema)?,
            quote_ident(&request.table)?
        );
    }
    sql.push_str(" (\n  ");
    sql.push_str(&definitions.join(",\n  "));
    sql.push_str("\n)");
    if let Some(engine) = request.engine.as_deref().filter(|value| !value.is_empty()) {
        sql.push_str(&format!(" ENGINE={engine}"));
    }
    if let Some(charset) = charset {
        sql.push_str(&format!(" DEFAULT CHARSET={charset}"));
    }
    if let Some(collation) = collation {
        sql.push_str(&format!(" COLLATE={collation}"));
    }
    if let Some(comment) = request.comment.as_deref().filter(|value| !value.is_empty()) {
        sql.push_str(&format!(" COMMENT={}", render_literal_string(comment)));
    }
    Ok(sql)
}

pub async fn create_table_on(
    manager: &ConnectionManager,
    request: CreateTableRequest,
) -> AppResult<TableStructure> {
    manager
        .ensure_writable(&request.connection_id, "CREATE TABLE")
        .await?;
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "CREATE TABLE",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let sql = render_create_table_sql_for_schema(&request, Some(&schema))?;
    let conn = manager.get_conn(&request.connection_id).await?;
    let (structure, _conn) =
        run_body_with_timeout(conn, "create table", DDL_OPERATION_TIMEOUT, |conn| {
            Box::pin(async move {
                use_schema_timed(conn, Some(&schema)).await?;
                conn.query_drop(&sql)
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                invalidate_column_comment_cache(&schema, &request.table);
                get_table_structure_with_conn(conn, &schema, &request.table).await
            })
        })
        .await?;
    Ok(structure)
}

fn render_alter_operation(operation: &AlterTableOp) -> AppResult<String> {
    match operation {
        AlterTableOp::RenameTable { new_name } => {
            validate_object_name(new_name, "New table name")?;
            Ok(format!("RENAME TO {}", quote_ident(new_name)?))
        }
        AlterTableOp::AddColumn { column, position } => {
            let mut clause = format!("ADD COLUMN {}", render_column_definition(column)?);
            match position {
                Some(ColumnPosition::First) => clause.push_str(" FIRST"),
                Some(ColumnPosition::After { after }) => {
                    validate_object_name(after, "Position column name")?;
                    clause.push_str(&format!(" AFTER {}", quote_ident(after)?));
                }
                None => {}
            }
            Ok(clause)
        }
        AlterTableOp::ModifyColumn { column } => Ok(format!(
            "MODIFY COLUMN {}",
            render_column_definition(column)?
        )),
        AlterTableOp::DropColumn { name } => {
            validate_object_name(name, "Column name")?;
            Ok(format!("DROP COLUMN {}", quote_ident(name)?))
        }
        AlterTableOp::RenameColumn { old_name, new_name } => {
            validate_object_name(old_name, "Old column name")?;
            validate_object_name(new_name, "New column name")?;
            Ok(format!(
                "RENAME COLUMN {} TO {}",
                quote_ident(old_name)?,
                quote_ident(new_name)?
            ))
        }
        AlterTableOp::AddIndex { index } => Ok(format!("ADD {}", render_index_definition(index)?)),
        AlterTableOp::DropIndex { name } => {
            validate_object_name(name, "Index name")?;
            Ok(format!("DROP INDEX {}", quote_ident(name)?))
        }
        AlterTableOp::AddForeignKey { foreign_key } => Ok(format!(
            "ADD {}",
            render_foreign_key_definition(foreign_key)?
        )),
        AlterTableOp::DropForeignKey { name } => {
            validate_object_name(name, "Foreign key name")?;
            Ok(format!("DROP FOREIGN KEY {}", quote_ident(name)?))
        }
        AlterTableOp::SetComment { comment } => {
            Ok(format!("COMMENT = {}", render_literal_string(comment)))
        }
        AlterTableOp::SetEngine { engine } => {
            validate_engine_name(engine)?;
            Ok(format!("ENGINE = {engine}"))
        }
        AlterTableOp::SetCharsetCollation { charset, collation } => {
            let (charset, collation) =
                validate_charset_collation(Some(charset.as_str()), collation.as_deref())?;
            let charset = charset.ok_or_else(|| {
                AppError::invalid_input("SetCharsetCollation requires a character set")
            })?;
            let mut clause = format!("DEFAULT CHARACTER SET = {charset}");
            if let Some(collation) = collation {
                clause.push_str(&format!(" COLLATE = {collation}"));
            }
            Ok(clause)
        }
    }
}

fn validate_alter_operations(
    current_columns: &HashSet<String>,
    operations: &[AlterTableOp],
) -> AppResult<()> {
    let mut columns = current_columns.clone();
    let mut rename_table_count = 0usize;
    for operation in operations {
        match operation {
            AlterTableOp::RenameTable { new_name } => {
                validate_object_name(new_name, "New table name")?;
                rename_table_count += 1;
                if rename_table_count > 1 {
                    return Err(AppError::invalid_input(
                        "ALTER TABLE supports at most one table rename per request",
                    ));
                }
            }
            AlterTableOp::AddColumn { column, position } => {
                validate_object_name(&column.name, "Column name")?;
                if columns.contains(&column.name) {
                    return Err(AppError::invalid_input(format!(
                        "Column '{}' already exists",
                        column.name
                    )));
                }
                if let Some(ColumnPosition::After { after }) = position {
                    validate_object_name(after, "Position column name")?;
                    if after == &column.name || !columns.contains(after) {
                        return Err(AppError::invalid_input(format!(
                            "Position column '{after}' does not exist"
                        )));
                    }
                }
                columns.insert(column.name.clone());
            }
            AlterTableOp::ModifyColumn { column } => {
                validate_object_name(&column.name, "Column name")?;
                if !columns.contains(&column.name) {
                    return Err(AppError::invalid_input(format!(
                        "Column '{}' does not exist",
                        column.name
                    )));
                }
            }
            AlterTableOp::DropColumn { name } => {
                validate_object_name(name, "Column name")?;
                if !columns.remove(name) {
                    return Err(AppError::invalid_input(format!(
                        "Column '{name}' does not exist"
                    )));
                }
            }
            AlterTableOp::RenameColumn { old_name, new_name } => {
                validate_object_name(old_name, "Old column name")?;
                validate_object_name(new_name, "New column name")?;
                if !columns.remove(old_name) {
                    return Err(AppError::invalid_input(format!(
                        "Column '{old_name}' does not exist"
                    )));
                }
                if columns.contains(new_name) {
                    return Err(AppError::invalid_input(format!(
                        "Column '{new_name}' already exists"
                    )));
                }
                columns.insert(new_name.clone());
            }
            AlterTableOp::AddIndex { index } => {
                if index.columns.is_empty() {
                    return Err(AppError::invalid_input(
                        "Index must contain at least one column",
                    ));
                }
                for column in &index.columns {
                    if !columns.contains(column) {
                        return Err(AppError::invalid_input(format!(
                            "Index '{}' references unknown column '{}'",
                            index.name, column
                        )));
                    }
                }
            }
            AlterTableOp::AddForeignKey { foreign_key } => {
                if foreign_key.columns.is_empty()
                    || foreign_key.columns.len() != foreign_key.referenced_columns.len()
                {
                    return Err(AppError::invalid_input(
                        "Foreign key local and referenced columns must match in length",
                    ));
                }
                for column in &foreign_key.columns {
                    if !columns.contains(column) {
                        return Err(AppError::invalid_input(format!(
                            "Foreign key references unknown local column '{}'",
                            column
                        )));
                    }
                }
            }
            AlterTableOp::DropIndex { name } | AlterTableOp::DropForeignKey { name } => {
                validate_object_name(name, "Constraint name")?;
            }
            AlterTableOp::SetComment { .. } => {}
            AlterTableOp::SetEngine { engine } => validate_engine_name(engine)?,
            AlterTableOp::SetCharsetCollation { charset, collation } => {
                let _ = validate_charset_collation(Some(charset.as_str()), collation.as_deref())?;
            }
        }
    }
    Ok(())
}

pub async fn alter_table_on(
    manager: &ConnectionManager,
    request: AlterTableRequest,
) -> AppResult<TableStructure> {
    manager
        .ensure_writable(&request.connection_id, "ALTER TABLE")
        .await?;
    validate_object_name(&request.table, "Table name")?;
    if request.operations.is_empty() {
        return Err(AppError::invalid_input(
            "Alter table requires at least one operation",
        ));
    }
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "ALTER TABLE",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let mut clauses = Vec::with_capacity(request.operations.len());
    for operation in &request.operations {
        clauses.push(render_alter_operation(operation)?);
    }
    let conn = manager.get_conn(&request.connection_id).await?;
    let current_table = request
        .operations
        .iter()
        .rev()
        .find_map(|operation| match operation {
            AlterTableOp::RenameTable { new_name } => Some(new_name.clone()),
            _ => None,
        })
        .unwrap_or_else(|| request.table.clone());
    let sql = format!(
        "ALTER TABLE {}.{} {}",
        quote_ident(&schema)?,
        quote_ident(&request.table)?,
        clauses.join(", ")
    );
    let (structure, _conn) =
        run_body_with_timeout(conn, "alter table", DDL_OPERATION_TIMEOUT, |conn| {
            Box::pin(async move {
                let existing_columns = table_column_info(conn, &schema, &request.table).await?.0;
                if existing_columns.is_empty() {
                    return Err(AppError::not_found(format!(
                        "Table '{}.{}' was not found",
                        schema, request.table
                    )));
                }
                validate_alter_operations(
                    &existing_columns.into_iter().collect(),
                    &request.operations,
                )?;
                use_schema_timed(conn, Some(&schema)).await?;
                conn.query_drop(&sql)
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                // DDL can change `COLUMN_COMMENT`; drop both the old and the new table name
                // from the comment cache so the next result set is not stale.
                invalidate_column_comment_cache(&schema, &request.table);
                invalidate_column_comment_cache(&schema, &current_table);
                get_table_structure_with_conn(conn, &schema, &current_table).await
            })
        })
        .await?;
    Ok(structure)
}

pub async fn drop_table_on(manager: &ConnectionManager, request: TableRefRequest) -> AppResult<()> {
    manager
        .ensure_writable(&request.connection_id, "DROP TABLE")
        .await?;
    validate_object_name(&request.schema, "Schema name")?;
    validate_object_name(&request.table, "Table name")?;
    let conn = manager.get_conn(&request.connection_id).await?;
    let (_, _conn) = run_body_with_timeout(conn, "drop table", DDL_OPERATION_TIMEOUT, |conn| Box::pin(async move {
            let object_type = conn
                .exec_first::<String, _, _>(
                    "SELECT TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                    (&request.schema, &request.table),
                )
                .await
                .map_err(|error| map_mysql_error(error, "query"))?
                .ok_or_else(|| {
                    AppError::not_found(format!(
                        "Table or view '{}.{}' was not found",
                        request.schema, request.table
                    ))
                })?;
            let keyword = if object_type.eq_ignore_ascii_case("VIEW") {
                "DROP VIEW"
            } else {
                "DROP TABLE"
            };
            let sql = format!(
                "{keyword} {}.{}",
                quote_ident(&request.schema)?,
                quote_ident(&request.table)?
            );
            conn.query_drop(sql)
                .await
                .map_err(|error| map_mysql_error(error, "query"))?;
            invalidate_column_comment_cache(&request.schema, &request.table);
            Ok(())
        })).await?;
    Ok(())
}

async fn table_column_info(
    conn: &mut Conn,
    schema: &str,
    table: &str,
) -> AppResult<(Vec<String>, Vec<String>)> {
    let mut result = conn
        .exec_iter(
            "SELECT COLUMN_NAME, COLUMN_KEY FROM INFORMATION_SCHEMA.COLUMNS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            (schema, table),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let rows = result
        .collect::<Row>()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let _ = result.drop_result().await;

    let mut columns = Vec::with_capacity(rows.len());
    let mut primary_key = Vec::new();
    for row in rows {
        let name = row_text(&row, "COLUMN_NAME").unwrap_or_default();
        if row_text(&row, "COLUMN_KEY").is_some_and(|value| value.eq_ignore_ascii_case("PRI")) {
            primary_key.push(name.clone());
        }
        columns.push(name);
    }
    Ok((columns, primary_key))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TableDataCount {
    total_rows: Option<u64>,
    exact: bool,
}

fn resolve_table_page(requested_page: u32, page_size: u32, total_rows: Option<u64>) -> u32 {
    let Some(total_rows) = total_rows else {
        return requested_page;
    };
    let total_pages = if total_rows == 0 {
        1
    } else {
        total_rows.div_ceil(u64::from(page_size))
    };
    u64::from(requested_page)
        .min(total_pages.saturating_sub(1))
        .min(u64::from(u32::MAX)) as u32
}

fn infer_table_total(
    exact_count: Option<u64>,
    estimate: Option<u64>,
    page_offset: u64,
    rows_on_page: u64,
    page_size: u32,
) -> TableDataCount {
    if let Some(total_rows) = exact_count {
        return TableDataCount {
            total_rows: Some(total_rows),
            exact: true,
        };
    }
    if let Some(total_rows) = estimate.filter(|value| *value > 0) {
        return TableDataCount {
            total_rows: Some(total_rows),
            exact: false,
        };
    }
    let has_more = rows_on_page >= u64::from(page_size);
    TableDataCount {
        total_rows: Some(
            page_offset
                .saturating_add(rows_on_page)
                .saturating_add(if has_more { u64::from(page_size) } else { 0 }),
        ),
        exact: false,
    }
}

enum TableDataCountAttempt {
    Value(TableDataCount),
    TimedOut,
}

async fn attempt_table_data_count(
    conn: &mut Conn,
    schema: &str,
    table: &str,
    where_sql: &str,
) -> AppResult<TableDataCountAttempt> {
    let qualified = format!("{}.{}", quote_ident(schema)?, quote_ident(table)?);
    let has_filter = !where_sql.is_empty();
    let estimate_sql = "SELECT TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES \
                        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?";
    let count_sql = format!("SELECT COUNT(*) FROM {qualified}{where_sql}");

    if !has_filter {
        // For an unfiltered page the optimizer estimate is cheap and preferred.
        match conn
            .exec_first::<u64, _, _>(estimate_sql, (schema, table))
            .await
        {
            Ok(Some(rows)) if rows > 0 => {
                return Ok(TableDataCountAttempt::Value(TableDataCount {
                    total_rows: Some(rows),
                    exact: false,
                }));
            }
            Ok(_) | Err(_) => {}
        }
        // INFORMATION_SCHEMA returned 0/null for a small/new table: protect the
        // fallback exact count with a short deadline.
        match timeout(
            COUNT_QUERY_TIMEOUT,
            conn.query_first::<u64, _>(count_sql.as_str()),
        )
        .await
        {
            Ok(Ok(total)) => {
                return Ok(TableDataCountAttempt::Value(TableDataCount {
                    total_rows: Some(total.unwrap_or(0)),
                    exact: true,
                }));
            }
            Ok(Err(_)) => {}
            Err(_) => return Ok(TableDataCountAttempt::TimedOut),
        }
        return Ok(TableDataCountAttempt::Value(TableDataCount {
            total_rows: Some(0),
            exact: false,
        }));
    }

    // Filtered pages must never wait indefinitely for an exact table count.
    match timeout(
        COUNT_QUERY_TIMEOUT,
        conn.query_first::<u64, _>(count_sql.as_str()),
    )
    .await
    {
        Ok(Ok(total)) => {
            return Ok(TableDataCountAttempt::Value(TableDataCount {
                total_rows: Some(total.unwrap_or(0)),
                exact: true,
            }));
        }
        Ok(Err(_)) => {}
        Err(_) => return Ok(TableDataCountAttempt::TimedOut),
    }

    // Exact counting failed or timed out on a huge filtered table: run a tiny
    // cheap estimate query and mark the result non-exact.
    match conn
        .exec_first::<u64, _, _>(estimate_sql, (schema, table))
        .await
    {
        Ok(Some(rows)) => Ok(TableDataCountAttempt::Value(TableDataCount {
            total_rows: Some(rows).filter(|value| *value > 0),
            exact: false,
        })),
        Ok(None) | Err(_) => Ok(TableDataCountAttempt::Value(TableDataCount {
            total_rows: None,
            exact: false,
        })),
    }
}

struct TablePageRequest<'a> {
    schema: &'a str,
    table: &'a str,
    order_parts: &'a [String],
    page_size: u32,
    page: u32,
    where_sql: &'a str,
    use_snapshot: bool,
}

async fn fetch_table_data_page(
    conn: &mut Conn,
    request: &TablePageRequest<'_>,
) -> AppResult<(Vec<mysql_async::Column>, Vec<Vec<CellValue>>)> {
    let TablePageRequest {
        schema,
        table,
        order_parts,
        page_size,
        page,
        where_sql,
        use_snapshot,
    } = request;
    let schema = *schema;
    let table = *table;
    let page_size = *page_size;
    let page = *page;
    let where_sql = *where_sql;
    let use_snapshot = *use_snapshot;
    let qualified = format!("{}.{}", quote_ident(schema)?, quote_ident(table)?);
    let order_sql = if order_parts.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order_parts.join(", "))
    };
    let select_sql = format!("SELECT * FROM {qualified}{where_sql}{order_sql} LIMIT ? OFFSET ?");
    let offset = u64::from(page).saturating_mul(u64::from(page_size));

    if use_snapshot {
        conn.query_drop("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
    }

    let page_result: AppResult<(Vec<mysql_async::Column>, Vec<Vec<CellValue>>)> = async {
        let mut result = conn
            .exec_iter(select_sql, (u64::from(page_size), offset))
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
        let wire_columns = result
            .columns()
            .map(|slice| slice.to_vec())
            .unwrap_or_default();
        let mut rows = Vec::new();
        while let Some(row) = result
            .next()
            .await
            .map_err(|error| map_mysql_error(error, "query"))?
        {
            rows.push(decode_row(&row));
        }
        let _ = result.drop_result().await;
        Ok((wire_columns, rows))
    }
    .await;

    match page_result {
        Ok(values) => {
            if use_snapshot
                && timeout(Duration::from_secs(2), conn.query_drop("COMMIT"))
                    .await
                    .is_err()
            {
                // The outer deadline reports timeout and discards this socket.
                return Err(query_timeout_error(
                    "commit table data snapshot",
                    Duration::from_secs(2),
                ));
            }
            Ok(values)
        }
        Err(error) => {
            if use_snapshot {
                let _ = timeout(Duration::from_secs(2), conn.query_drop("ROLLBACK")).await;
            }
            // The caller's with_conn_timeout wrapper discards the connection on
            // any error, so a partially consumed result is never pooled.
            Err(error)
        }
    }
}

pub async fn fetch_table_data_on(
    manager: &ConnectionManager,
    request: TableDataRequest,
) -> AppResult<TableDataResponse> {
    validate_object_name(&request.table, "Table name")?;
    let started = Instant::now();
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "table data",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;

    let requested_page_size = request.page_size.unwrap_or(1_000);
    let page_size = if requested_page_size == 0 {
        1_000
    } else {
        requested_page_size.clamp(1, 5_000)
    };
    let where_clause = request
        .where_clause
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(clause) = where_clause {
        validate_where_predicate(clause)?;
    }
    let where_sql = where_clause
        .map(|clause| format!(" WHERE {clause}"))
        .unwrap_or_default();

    let conn = manager.get_conn(&request.connection_id).await?;
    let (columns, primary_key_columns, order_parts, conn) = {
        let columns_schema = schema.clone();
        let columns_table = request.table.clone();
        let ((columns, primary_key_columns), conn) = run_body_with_timeout(
            conn,
            "fetch table columns",
            METADATA_QUERY_TIMEOUT,
            |conn| {
                Box::pin(
                    async move { table_column_info(conn, &columns_schema, &columns_table).await },
                )
            },
        )
        .await?;
        if columns.is_empty() {
            return Err(AppError::not_found(format!(
                "Table '{}.{}' was not found",
                schema, request.table
            )));
        }
        let mut order_parts = Vec::new();
        for sort in &request.sorts {
            if !columns.iter().any(|column| column == &sort.column) {
                return Err(AppError::invalid_input(format!(
                    "Sort column '{}' does not exist in table '{}'",
                    sort.column, request.table
                )));
            }
            let direction = match sort.direction {
                SortDirection::Asc => "ASC",
                SortDirection::Desc => "DESC",
            };
            order_parts.push(format!("{} {direction}", quote_ident(&sort.column)?));
        }
        if order_parts.is_empty() && !primary_key_columns.is_empty() {
            for column in &primary_key_columns {
                order_parts.push(format!("{} ASC", quote_ident(column)?));
            }
        }
        (columns, primary_key_columns, order_parts, conn)
    };

    let count_schema = schema.clone();
    let count_table = request.table.clone();
    let count_where = where_sql.clone();
    let count_outcome =
        run_body_with_timeout(conn, "count table rows", COUNT_OPERATION_TIMEOUT, |conn| {
            Box::pin(async move {
                attempt_table_data_count(conn, &count_schema, &count_table, &count_where).await
            })
        })
        .await;
    let count_timed_out = count_outcome.is_err();
    let (count_after_refresh, conn) = match count_outcome {
        Ok((TableDataCountAttempt::Value(count), conn)) => (count, conn),
        Ok((TableDataCountAttempt::TimedOut, timed_out_conn)) => {
            // A COUNT(*) inner timeout leaves the socket with a possible
            // in-flight command. Never return it to the pool.
            discard_connection(timed_out_conn).await;
            let fresh = manager.get_conn(&request.connection_id).await?;
            (TableDataCount::default_placeholder(), fresh)
        }
        Err(_) => {
            // A timed-out COUNT(*) leaves the socket with an in-flight command.
            // Drop it and acquire a fresh clean connection for the actual page.
            let fresh = manager.get_conn(&request.connection_id).await?;
            (TableDataCount::default_placeholder(), fresh)
        }
    };
    let use_snapshot = count_after_refresh.exact;
    let page = resolve_table_page(request.page, page_size, count_after_refresh.total_rows);

    let (response, _conn) =
        run_body_with_timeout(conn, "fetch table data", TABLE_DATA_QUERY_TIMEOUT, |conn| {
            Box::pin(async move {
                let (wire_columns, rows) = fetch_table_data_page(
                    conn,
                    &TablePageRequest {
                        schema: &schema,
                        table: &request.table,
                        order_parts: &order_parts,
                        page_size,
                        page,
                        where_sql: &where_sql,
                        use_snapshot,
                    },
                )
                .await?;
                let offset = u64::from(page).saturating_mul(u64::from(page_size));
                let count = if count_timed_out {
                    infer_table_total(
                        None,
                        count_after_refresh.total_rows,
                        offset,
                        rows.len() as u64,
                        page_size,
                    )
                } else {
                    count_after_refresh
                };
                let mut query_columns = wire_columns
                    .iter()
                    .map(query_column_from_column)
                    .collect::<Vec<_>>();
                attach_column_comments_for_connection(
                    &request.connection_id,
                    conn,
                    &wire_columns,
                    &mut query_columns,
                )
                .await?;
                let _ = &columns;
                Ok(TableDataResponse {
                    columns: query_columns,
                    rows,
                    primary_key_columns,
                    total_rows: count.total_rows,
                    total_rows_exact: count.exact,
                    page,
                    page_size,
                    execution_time_ms: started.elapsed().as_millis() as u64,
                })
            })
        })
        .await?;
    Ok(response)
}

impl TableDataCount {
    fn default_placeholder() -> Self {
        Self {
            total_rows: None,
            exact: false,
        }
    }
}

#[derive(Debug)]
enum BuiltMutation {
    Execute {
        sql: String,
        preview: String,
        params: Vec<Value>,
    },
    Preview {
        sql: String,
    },
}

fn validate_mutation_columns(
    map: &BTreeMap<String, CellValue>,
    valid_columns: &[String],
    context: &str,
) -> AppResult<()> {
    for column in map.keys() {
        if !valid_columns.iter().any(|valid| valid == column) {
            return Err(AppError::invalid_input(format!(
                "{context} references unknown column '{column}'"
            )));
        }
    }
    Ok(())
}

fn validate_preview_cells(values: &BTreeMap<String, CellValue>) -> AppResult<()> {
    for cell in values.values() {
        let _ = try_format_sql_literal(cell)?;
    }
    Ok(())
}

fn build_insert_mutation(
    table_sql: &str,
    values: &BTreeMap<String, CellValue>,
    valid_columns: &[String],
    preview_only: bool,
) -> AppResult<BuiltMutation> {
    if values.is_empty() {
        return Err(AppError::invalid_input("Insert mutation cannot be empty"));
    }
    validate_mutation_columns(values, valid_columns, "Insert")?;
    validate_preview_cells(values)?;
    let mut column_names = Vec::with_capacity(values.len());
    let mut placeholders = Vec::with_capacity(values.len());
    let mut preview_values = Vec::with_capacity(values.len());
    let mut params = Vec::with_capacity(values.len());
    for (column, cell) in values {
        column_names.push(quote_ident(column)?);
        placeholders.push("?");
        preview_values.push(try_format_sql_literal(cell)?);
        params.push(encode_cell(cell)?);
    }
    let sql = format!(
        "INSERT INTO {table_sql} ({}) VALUES ({})",
        column_names.join(", "),
        placeholders.join(", ")
    );
    let preview = format!(
        "INSERT INTO {table_sql} ({}) VALUES ({})",
        column_names.join(", "),
        preview_values.join(", ")
    );
    if preview_only {
        Ok(BuiltMutation::Preview { sql: preview })
    } else {
        Ok(BuiltMutation::Execute {
            sql,
            preview,
            params,
        })
    }
}

fn build_key_where(
    primary_key: &BTreeMap<String, CellValue>,
    valid_columns: &[String],
    required_primary_key: &[String],
    context: &str,
) -> AppResult<(String, Vec<Value>, String)> {
    if primary_key.is_empty() {
        return Err(AppError::invalid_input(format!(
            "Cannot {context} row without primary key / key columns"
        )));
    }
    validate_mutation_columns(primary_key, valid_columns, context)?;
    if required_primary_key.is_empty() {
        return Err(AppError::invalid_input(format!(
            "Cannot {context} row: table has no primary key"
        )));
    }
    if primary_key.len() != required_primary_key.len()
        || required_primary_key
            .iter()
            .any(|column| !primary_key.contains_key(column))
    {
        let expected = required_primary_key.join(", ");
        return Err(AppError::invalid_input(format!(
            "Cannot {context} row: primaryKey must contain exactly the table primary key columns ({expected})"
        )));
    }
    let mut clauses = Vec::with_capacity(primary_key.len());
    let mut preview_clauses = Vec::with_capacity(primary_key.len());
    let mut params = Vec::with_capacity(primary_key.len());
    for column in required_primary_key {
        let cell = primary_key
            .get(column)
            .ok_or_else(|| AppError::invalid_input("Missing primary key column"))?;
        let quoted = quote_ident(column)?;
        match cell {
            CellValue::Null => {
                return Err(AppError::invalid_input(format!(
                    "Cannot {context} row: primary key column '{column}' cannot be NULL"
                )));
            }
            _ => {
                clauses.push(format!("{quoted} = ?"));
                preview_clauses.push(format!("{quoted} = {}", try_format_sql_literal(cell)?));
                params.push(encode_cell(cell)?);
            }
        }
    }
    Ok((clauses.join(" AND "), params, preview_clauses.join(" AND ")))
}

fn build_update_mutation(
    table_sql: &str,
    primary_key: &BTreeMap<String, CellValue>,
    changes: &BTreeMap<String, CellValue>,
    valid_columns: &[String],
    required_primary_key: &[String],
    preview_only: bool,
) -> AppResult<BuiltMutation> {
    if changes.is_empty() {
        return Err(AppError::invalid_input("Update mutation has no changes"));
    }
    validate_mutation_columns(changes, valid_columns, "Update")?;
    validate_preview_cells(changes)?;
    if changes
        .iter()
        .all(|(column, value)| primary_key.get(column) == Some(value))
        && changes
            .keys()
            .all(|column| required_primary_key.contains(column))
    {
        return Err(AppError::invalid_input(
            "Update mutation does not change any values",
        ));
    }
    let (where_sql, where_params, preview_where) =
        build_key_where(primary_key, valid_columns, required_primary_key, "update")?;

    let mut assignments = Vec::with_capacity(changes.len());
    let mut preview_assignments = Vec::with_capacity(changes.len());
    let mut params = Vec::with_capacity(changes.len() + where_params.len());
    for (column, cell) in changes {
        let quoted = quote_ident(column)?;
        assignments.push(format!("{quoted} = ?"));
        preview_assignments.push(format!("{quoted} = {}", try_format_sql_literal(cell)?));
        params.push(encode_cell(cell)?);
    }
    params.extend(where_params);
    if preview_only {
        Ok(BuiltMutation::Preview {
            sql: format!(
                "UPDATE {table_sql} SET {} WHERE {preview_where}",
                preview_assignments.join(", ")
            ),
        })
    } else {
        Ok(BuiltMutation::Execute {
            sql: format!(
                "UPDATE {table_sql} SET {} WHERE {where_sql}",
                assignments.join(", ")
            ),
            preview: format!(
                "UPDATE {table_sql} SET {} WHERE {preview_where}",
                preview_assignments.join(", ")
            ),
            params,
        })
    }
}

fn build_delete_mutation(
    table_sql: &str,
    primary_key: &BTreeMap<String, CellValue>,
    valid_columns: &[String],
    required_primary_key: &[String],
    preview_only: bool,
) -> AppResult<BuiltMutation> {
    let (where_sql, params, preview_where) =
        build_key_where(primary_key, valid_columns, required_primary_key, "delete")?;
    if preview_only {
        Ok(BuiltMutation::Preview {
            sql: format!("DELETE FROM {table_sql} WHERE {preview_where}"),
        })
    } else {
        Ok(BuiltMutation::Execute {
            sql: format!("DELETE FROM {table_sql} WHERE {where_sql}"),
            preview: format!("DELETE FROM {table_sql} WHERE {preview_where}"),
            params,
        })
    }
}

async fn build_mutations(
    request: &ApplyChangesRequest,
    table_sql: &str,
    valid_columns: &[String],
    required_primary_key: &[String],
) -> AppResult<Vec<BuiltMutation>> {
    if request.mutations.is_empty() {
        return Err(AppError::invalid_input(
            "At least one row mutation is required",
        ));
    }
    let mut built = Vec::with_capacity(request.mutations.len());
    for mutation in &request.mutations {
        let item = match mutation {
            RowMutation::Insert { values } => {
                build_insert_mutation(table_sql, values, valid_columns, request.preview_only)?
            }
            RowMutation::Update {
                primary_key,
                changes,
            } => build_update_mutation(
                table_sql,
                primary_key,
                changes,
                valid_columns,
                required_primary_key,
                request.preview_only,
            )?,
            RowMutation::Delete { primary_key } => build_delete_mutation(
                table_sql,
                primary_key,
                valid_columns,
                required_primary_key,
                request.preview_only,
            )?,
        };
        built.push(item);
    }
    Ok(built)
}

pub async fn apply_table_changes_on(
    manager: &ConnectionManager,
    request: ApplyChangesRequest,
) -> AppResult<ApplyChangesResponse> {
    manager
        .ensure_writable(&request.connection_id, "Table changes")
        .await?;
    validate_object_name(&request.table, "Table name")?;
    if let Some(schema) = request
        .schema
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        validate_object_name(schema, "Schema name")?;
    }
    if request.mutations.is_empty() {
        return Ok(ApplyChangesResponse {
            preview_only: request.preview_only,
            statements: Vec::new(),
            applied: false,
            affected_rows: 0,
            execution_time_ms: 0,
        });
    }
    if request.preview_only {
        let conn = manager.get_conn(&request.connection_id).await?;
        let schema = resolve_schema_from_storage(
            manager,
            &request.connection_id,
            request.schema.as_deref(),
            "table changes",
        )
        .await?;
        validate_object_name(&schema, "Schema name")?;
        let preview_schema = schema.clone();
        let preview_table = request.table.clone();
        let (columns, primary_keys) = run_body_with_timeout(
            conn,
            "preview table changes",
            METADATA_QUERY_TIMEOUT,
            |conn| {
                Box::pin(
                    async move { table_column_info(conn, &preview_schema, &preview_table).await },
                )
            },
        )
        .await?
        .0;
        if columns.is_empty() {
            return Err(AppError::not_found(format!(
                "Table '{}.{}' was not found",
                schema, request.table
            )));
        }
        let table_sql = format!("{}.{}", quote_ident(&schema)?, quote_ident(&request.table)?);
        let built = build_mutations(&request, &table_sql, &columns, &primary_keys).await?;
        return Ok(ApplyChangesResponse {
            preview_only: true,
            statements: built
                .into_iter()
                .map(|item| match item {
                    BuiltMutation::Preview { sql }
                    | BuiltMutation::Execute { preview: sql, .. } => sql,
                })
                .collect(),
            applied: false,
            affected_rows: 0,
            execution_time_ms: 0,
        });
    }

    let conn = manager.get_conn(&request.connection_id).await?;
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "table changes",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let started = Instant::now();
    let (response, _conn) =
        run_body_with_timeout(conn, "apply table changes", DDL_OPERATION_TIMEOUT, |conn| {
            Box::pin(async move {
                let (columns, primary_keys) =
                    table_column_info(conn, &schema, &request.table).await?;
                if columns.is_empty() {
                    return Err(AppError::not_found(format!(
                        "Table '{}.{}' was not found",
                        schema, request.table
                    )));
                }
                let table_sql =
                    format!("{}.{}", quote_ident(&schema)?, quote_ident(&request.table)?);
                let built = build_mutations(&request, &table_sql, &columns, &primary_keys).await?;
                conn.query_drop("START TRANSACTION")
                    .await
                    .map_err(|error| map_mysql_error(error, "query"))?;
                let mut statements = Vec::with_capacity(built.len());
                let mut affected_rows = 0u64;
                for item in built {
                    let (sql, preview, params) = match item {
                        BuiltMutation::Execute {
                            sql,
                            preview,
                            params,
                        } => (sql, preview, params),
                        BuiltMutation::Preview { sql } => (sql.clone(), sql, Vec::new()),
                    };
                    let execution = if params.is_empty() {
                        conn.query_drop(&sql).await.map(|_| conn.affected_rows())
                    } else {
                        conn.exec_drop(&sql, params)
                            .await
                            .map(|_| conn.affected_rows())
                    };
                    match execution {
                        Ok(rows) => {
                            affected_rows = affected_rows.saturating_add(rows);
                            statements.push(preview);
                        }
                        Err(error) => {
                            let _ = conn.query_drop("ROLLBACK").await;
                            return Err(map_mysql_error(error, "query"));
                        }
                    }
                }
                if let Err(error) = conn.query_drop("COMMIT").await {
                    let _ = conn.query_drop("ROLLBACK").await;
                    return Err(map_mysql_error(error, "query"));
                }
                Ok(ApplyChangesResponse {
                    preview_only: false,
                    statements,
                    applied: true,
                    affected_rows,
                    execution_time_ms: started.elapsed().as_millis() as u64,
                })
            })
        })
        .await?;
    Ok(response)
}

// Public preview builders used by unit tests and command wiring.
pub fn build_mutation_previews(
    table_schema: &str,
    table: &str,
    valid_columns: &[String],
    primary_key_columns: &[String],
    mutations: &[RowMutation],
) -> AppResult<Vec<String>> {
    let table_sql = format!("{}.{}", quote_ident(table_schema)?, quote_ident(table)?);
    build_mutation_previews_with_primary_key(
        &table_sql,
        valid_columns,
        primary_key_columns,
        mutations,
    )
}

fn build_mutation_previews_with_primary_key(
    table_sql: &str,
    valid_columns: &[String],
    primary_key_columns: &[String],
    mutations: &[RowMutation],
) -> AppResult<Vec<String>> {
    let mut output = Vec::with_capacity(mutations.len());
    for mutation in mutations {
        let built = match mutation {
            RowMutation::Insert { values } => {
                build_insert_mutation(table_sql, values, valid_columns, true)?
            }
            RowMutation::Update {
                primary_key,
                changes,
            } => build_update_mutation(
                table_sql,
                primary_key,
                changes,
                valid_columns,
                primary_key_columns,
                true,
            )?,
            RowMutation::Delete { primary_key } => build_delete_mutation(
                table_sql,
                primary_key,
                valid_columns,
                primary_key_columns,
                true,
            )?,
        };
        output.push(match built {
            BuiltMutation::Preview { sql } => sql,
            BuiltMutation::Execute { sql, .. } => sql,
        });
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::CellValue;

    fn cols() -> Vec<String> {
        vec!["id".to_string(), "name".to_string(), "note".to_string()]
    }

    fn cell(value: &str) -> CellValue {
        CellValue::Text {
            value: value.to_string(),
        }
    }

    #[test]
    fn builds_insert_update_delete_preview_sql() {
        let mut insert = BTreeMap::new();
        insert.insert(
            "id".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        );
        insert.insert("name".to_string(), cell("中文测试🚀"));
        let mut update_key = BTreeMap::new();
        update_key.insert(
            "id".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        );
        let mut changes = BTreeMap::new();
        changes.insert("name".to_string(), cell("updated"));
        let mut delete_key = BTreeMap::new();
        delete_key.insert(
            "id".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        );

        let statements = build_mutation_previews(
            "app",
            "users",
            &cols(),
            &["id".to_string()],
            &[
                RowMutation::Insert { values: insert },
                RowMutation::Update {
                    primary_key: update_key,
                    changes,
                },
                RowMutation::Delete {
                    primary_key: delete_key,
                },
            ],
        )
        .expect("previews should build");
        assert_eq!(statements.len(), 3);
        assert_eq!(
            statements[0],
            "INSERT INTO `app`.`users` (`id`, `name`) VALUES (1, '中文测试🚀')"
        );
        assert_eq!(
            statements[1],
            "UPDATE `app`.`users` SET `name` = 'updated' WHERE `id` = 1"
        );
        assert_eq!(statements[2], "DELETE FROM `app`.`users` WHERE `id` = 1");
    }

    #[test]
    fn rejects_null_as_primary_key_value() {
        let mut key = BTreeMap::new();
        key.insert("id".to_string(), CellValue::Null);
        let error = build_mutation_previews(
            "app",
            "users",
            &cols(),
            &["id".to_string()],
            &[RowMutation::Delete { primary_key: key }],
        )
        .expect_err("NULL primary key must be rejected");
        assert!(error.message().contains("cannot be NULL"));
    }

    #[test]
    fn update_binds_set_parameters_before_where_parameters() {
        let mut key = BTreeMap::new();
        key.insert(
            "id".to_string(),
            CellValue::Number {
                value: "7".to_string(),
            },
        );
        let mut changes = BTreeMap::new();
        changes.insert("name".to_string(), cell("new name"));
        let built = build_update_mutation(
            "`app`.`users`",
            &key,
            &changes,
            &cols(),
            &["id".to_string()],
            false,
        )
        .expect("mutation should build");
        match built {
            BuiltMutation::Execute {
                sql,
                preview,
                params,
            } => {
                assert_eq!(sql, "UPDATE `app`.`users` SET `name` = ? WHERE `id` = ?");
                assert_eq!(
                    preview,
                    "UPDATE `app`.`users` SET `name` = 'new name' WHERE `id` = 7"
                );
                assert_eq!(params.len(), 2);
                assert_eq!(params[0], Value::Bytes(b"new name".to_vec()));
                assert_eq!(params[1], Value::UInt(7));
            }
            BuiltMutation::Preview { .. } => {}
        }
    }

    #[test]
    fn preview_only_mutations_require_a_live_table_primary_key() {
        let mut key = BTreeMap::new();
        key.insert(
            "id".to_string(),
            CellValue::Number {
                value: "1".to_string(),
            },
        );
        let mut values = BTreeMap::new();
        values.insert("name".to_string(), cell("Alice"));
        let request = ApplyChangesRequest {
            connection_id: "missing-connection".to_string(),
            schema: Some("app".to_string()),
            table: "users".to_string(),
            mutations: vec![
                RowMutation::Insert { values },
                RowMutation::Delete { primary_key: key },
            ],
            preview_only: true,
        };
        let runtime = tokio::runtime::Runtime::new().expect("runtime");
        let manager = ConnectionManager::new(
            crate::storage::StorageService::with_dir(
                std::env::temp_dir().join(format!("opencat-preview-{}", Uuid::new_v4())),
            )
            .expect("storage"),
            std::sync::Arc::new(crate::connection::ActiveQueryRegistry::new()),
        );
        let error = runtime
            .block_on(apply_table_changes_on(&manager, request))
            .expect_err("preview must validate against the live table primary key");
        assert!(matches!(error, AppError::NotFound(_)));
    }

    #[test]
    fn rejects_empty_primary_key_for_update_and_delete() {
        let mut changes = BTreeMap::new();
        changes.insert("name".to_string(), cell("x"));
        let update = build_mutation_previews(
            "app",
            "users",
            &cols(),
            &["id".to_string()],
            &[RowMutation::Update {
                primary_key: BTreeMap::new(),
                changes,
            }],
        );
        assert!(update.is_err());
        let delete = build_mutation_previews(
            "app",
            "users",
            &cols(),
            &["id".to_string()],
            &[RowMutation::Delete {
                primary_key: BTreeMap::new(),
            }],
        );
        assert!(delete.is_err());
    }

    #[test]
    fn rejects_unknown_columns_and_bad_identifiers() {
        let mut insert = BTreeMap::new();
        insert.insert("unknown".to_string(), cell("x"));
        assert!(build_mutation_previews(
            "app",
            "users",
            &cols(),
            &["id".to_string()],
            &[RowMutation::Insert { values: insert }]
        )
        .is_err());
        assert!(render_create_table_sql(&CreateTableRequest {
            connection_id: "c".to_string(),
            schema: None,
            table: "bad\0table".to_string(),
            columns: Vec::new(),
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
        })
        .is_err());
    }

    #[test]
    fn renders_fulltext_and_rejects_unsafe_column_types() {
        let index = IndexSchema {
            name: "idx_body".to_string(),
            columns: vec!["body".to_string()],
            unique: false,
            primary: false,
            index_type: "FULLTEXT".to_string(),
            cardinality: None,
            comment: None,
        };
        assert_eq!(
            render_index_definition(&index).ok().as_deref(),
            Some("FULLTEXT KEY `idx_body` (`body`)")
        );

        let mut column = ColumnDefinition {
            name: "body".to_string(),
            column_type: "TEXT; DROP TABLE users".to_string(),
            nullable: true,
            default_value: None,
            auto_increment: false,
            primary_key: false,
            unique: false,
            comment: None,
        };
        assert!(render_column_definition(&column).is_err());
        column.column_type = "VARCHAR(64)".to_string();
        column.default_value = Some("O'Reilly".to_string());
        column.comment = Some("it's a 'comment'".to_string());
        let rendered = render_column_definition(&column).expect("valid column");
        assert!(rendered.contains("DEFAULT 'O''Reilly'"));
        assert!(rendered.contains("COMMENT 'it''s a ''comment'''"));
    }

    #[test]
    fn generates_create_table_ddl_safely() {
        let request = CreateTableRequest {
            connection_id: "c".to_string(),
            schema: Some("app".to_string()),
            table: "users".to_string(),
            columns: vec![
                ColumnDefinition {
                    name: "id".to_string(),
                    column_type: "BIGINT UNSIGNED".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: true,
                    primary_key: true,
                    unique: false,
                    comment: Some("User id".to_string()),
                },
                ColumnDefinition {
                    name: "name".to_string(),
                    column_type: "VARCHAR(120)".to_string(),
                    nullable: false,
                    default_value: Some("anonymous".to_string()),
                    auto_increment: false,
                    primary_key: false,
                    unique: true,
                    comment: None,
                },
            ],
            indexes: vec![IndexSchema {
                name: "idx_name".to_string(),
                columns: vec!["name".to_string()],
                unique: false,
                primary: false,
                index_type: "BTREE".to_string(),
                cardinality: None,
                comment: None,
            }],
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: Some("utf8mb4_0900_ai_ci".to_string()),
            comment: Some("用户表".to_string()),
        };
        let sql = render_create_table_sql(&request).expect("ddl should render");
        assert!(sql.starts_with("CREATE TABLE `app`.`users`"));
        assert!(sql.contains("`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT"));
        assert!(sql.contains("PRIMARY KEY (`id`)"));
        assert!(sql.contains("`name` VARCHAR(120) NOT NULL DEFAULT 'anonymous' UNIQUE"));
        assert!(sql.contains("KEY `idx_name` (`name`)"));
        assert!(sql.contains("ENGINE=InnoDB"));
        assert!(sql.contains("DEFAULT CHARSET=utf8mb4"));
        assert!(sql.contains("COLLATE=utf8mb4_0900_ai_ci"));
        assert!(sql.contains("COMMENT='用户表'"));
    }

    #[test]
    fn generates_alter_table_clauses_for_all_variants() {
        let ops = vec![
            AlterTableOp::RenameTable {
                new_name: "users_v2".to_string(),
            },
            AlterTableOp::AddColumn {
                column: ColumnDefinition {
                    name: "age".to_string(),
                    column_type: "INT".to_string(),
                    nullable: true,
                    default_value: Some("0".to_string()),
                    auto_increment: false,
                    primary_key: false,
                    unique: false,
                    comment: None,
                },
                position: Some(ColumnPosition::After {
                    after: "id".to_string(),
                }),
            },
            AlterTableOp::ModifyColumn {
                column: ColumnDefinition {
                    name: "age".to_string(),
                    column_type: "BIGINT".to_string(),
                    nullable: false,
                    default_value: None,
                    auto_increment: false,
                    primary_key: false,
                    unique: false,
                    comment: None,
                },
            },
            AlterTableOp::DropColumn {
                name: "age".to_string(),
            },
            AlterTableOp::RenameColumn {
                old_name: "name".to_string(),
                new_name: "full_name".to_string(),
            },
            AlterTableOp::AddIndex {
                index: IndexSchema {
                    name: "idx_age".to_string(),
                    columns: vec!["full_name".to_string()],
                    unique: false,
                    primary: false,
                    index_type: "BTREE".to_string(),
                    cardinality: None,
                    comment: None,
                },
            },
            AlterTableOp::DropIndex {
                name: "idx_age".to_string(),
            },
            AlterTableOp::AddForeignKey {
                foreign_key: ForeignKeyDefinition {
                    name: Some("fk_user".to_string()),
                    columns: vec!["id".to_string()],
                    referenced_schema: Some("app".to_string()),
                    referenced_table: "parents".to_string(),
                    referenced_columns: vec!["id".to_string()],
                    on_update: Some("CASCADE".to_string()),
                    on_delete: Some("SET NULL".to_string()),
                },
            },
            AlterTableOp::DropForeignKey {
                name: "fk_user".to_string(),
            },
            AlterTableOp::SetComment {
                comment: "new comment".to_string(),
            },
            AlterTableOp::SetEngine {
                engine: "InnoDB".to_string(),
            },
            AlterTableOp::SetCharsetCollation {
                charset: "utf8mb4".to_string(),
                collation: Some("utf8mb4_unicode_ci".to_string()),
            },
        ];
        let rendered = ops
            .iter()
            .map(render_alter_operation)
            .collect::<AppResult<Vec<_>>>()
            .expect("all clauses should render");
        assert_eq!(rendered.len(), 12);
        assert!(rendered[0].contains("RENAME TO `users_v2`"));
        assert!(rendered[1].contains("AFTER `id`"));
        assert!(rendered
            .iter()
            .any(|sql| sql.contains("FOREIGN KEY (`id`) REFERENCES `app`.`parents` (`id`)")));
    }

    #[test]
    fn generates_charset_specific_collations_and_validates_pairings() {
        assert_eq!(
            default_collation_for_charset("utf8mb4"),
            Some("utf8mb4_0900_ai_ci")
        );
        assert_eq!(
            default_collation_for_charset("utf8mb3"),
            Some("utf8mb3_general_ci")
        );
        assert_eq!(
            default_collation_for_charset("utf8"),
            Some("utf8mb3_general_ci")
        );
        assert_eq!(
            default_collation_for_charset("latin1"),
            Some("latin1_swedish_ci")
        );
        assert_eq!(
            default_collation_for_charset("ascii"),
            Some("ascii_general_ci")
        );

        assert_eq!(
            validate_charset_collation(Some("utf8mb3"), Some("utf8mb3_general_ci")).ok(),
            Some((
                Some("utf8mb3".to_string()),
                Some("utf8mb3_general_ci".to_string())
            ))
        );
        assert_eq!(
            validate_charset_collation(Some("utf8"), Some("utf8_general_ci")).ok(),
            Some((
                Some("utf8mb3".to_string()),
                Some("utf8_general_ci".to_string())
            ))
        );
        assert_eq!(
            validate_charset_collation(Some("latin1"), Some("latin1_swedish_ci")).ok(),
            Some((
                Some("latin1".to_string()),
                Some("latin1_swedish_ci".to_string())
            ))
        );
        assert_eq!(
            validate_charset_collation(Some("ascii"), Some("ascii_general_ci")).ok(),
            Some((
                Some("ascii".to_string()),
                Some("ascii_general_ci".to_string())
            ))
        );
        // Mismatched charsets/collations are rejected before DDL is sent.
        assert!(validate_charset_collation(Some("latin1"), Some("utf8mb4_0900_ai_ci")).is_err());
        assert!(validate_charset_collation(Some("utf8mb4"), Some("latin1_swedish_ci")).is_err());
        assert!(
            validate_charset_collation(Some("utf8mb4"), Some("utf8mb4_not_a_collation_0900"))
                .is_err()
        );
        assert!(validate_charset_collation(Some("utf8mb4"), Some("utf8mb4_unicode_ci")).is_ok());
        assert!(validate_charset_collation(Some("utf8mb3"), Some("utf8_general_ci")).is_ok());
        assert!(validate_charset_collation(Some("unknown_charset"), None).is_err());
        assert!(validate_charset_collation(None, Some("latin1_swedish_ci")).is_ok());
    }

    #[test]
    fn accepts_legitimate_mysql8_type_grammar_and_rejects_bad_params() {
        for valid in [
            "TINYINT",
            "INT UNSIGNED",
            "BIGINT UNSIGNED ZEROFILL",
            "BIGINT(20) UNSIGNED",
            "SMALLINT SIGNED",
            "MEDIUMINT",
            "DECIMAL(65,30)",
            "DECIMAL(10,0)",
            "NUMERIC(12,4)",
            "FLOAT(24)",
            "DOUBLE PRECISION",
            "DOUBLE(10,2)",
            "REAL",
            "BIT(64)",
            "BIT",
            "BOOL",
            "BOOLEAN",
            "CHARACTER VARYING(32)",
            "CHAR(1)",
            "NATIONAL CHAR(4)",
            "NATIONAL VARCHAR(16)",
            "VARCHAR(255)",
            "BINARY(16)",
            "VARBINARY(64)",
            "TINYBLOB",
            "BLOB",
            "MEDIUMBLOB",
            "LONGBLOB",
            "TINYTEXT",
            "TEXT",
            "MEDIUMTEXT",
            "LONGTEXT",
            "ENUM('a','b')",
            "ENUM('it''s','x')",
            "SET('a','b','c')",
            "DATE",
            "DATETIME(6)",
            "TIMESTAMP",
            "TIMESTAMP(3)",
            "TIME(6)",
            "YEAR",
            "JSON",
            "GEOMETRY",
            "POINT",
            "LINESTRING",
            "POLYGON",
            "MULTIPOINT",
            "MULTILINESTRING",
            "MULTIPOLYGON",
            "GEOMETRYCOLLECTION",
        ] {
            assert!(
                validate_mysql_column_type(valid).is_ok(),
                "expected valid MySQL 8 type: {valid}"
            );
        }
        for invalid in [
            "",
            "NOT_A_TYPE",
            "VARCHAR",
            "VARCHAR(0)",
            "VARCHAR(70000)",
            "CHAR(-1)",
            "DECIMAL(0,0)",
            "DECIMAL(10,11)",
            "DECIMAL(66,0)",
            "BIT(65)",
            "BIT(0)",
            "DATETIME(7)",
            "DATE(2)",
            "YEAR(4)",
            "ENUM",
            "ENUM(a,b)",
            "SET()",
            "INT(256)",
            "INT UNSIGNED SIGNED",
            "INT UNSIGNED UNSIGNED",
            "TEXT(10)",
            "JSON(10)",
            "VARCHAR(10) COLLATE utf8mb4_bin",
            "VARCHAR(10); DROP TABLE users",
            "FLOAT(256)",
            "TINYINT UNSAFE",
        ] {
            assert!(
                validate_mysql_column_type(invalid).is_err(),
                "expected invalid MySQL type: {invalid}"
            );
        }
    }

    #[test]
    fn validates_column_definition_cross_field_invariants() {
        let base = ColumnDefinition {
            name: "col".to_string(),
            column_type: "INT".to_string(),
            nullable: true,
            default_value: None,
            auto_increment: false,
            primary_key: false,
            unique: false,
            comment: None,
        };
        let mut nullable_pk = base.clone();
        nullable_pk.primary_key = true;
        nullable_pk.nullable = true;
        assert!(render_column_definition(&nullable_pk).is_err());

        let mut auto_inc_non_integer = base.clone();
        auto_inc_non_integer.column_type = "VARCHAR(20)".to_string();
        auto_inc_non_integer.primary_key = true;
        auto_inc_non_integer.nullable = false;
        auto_inc_non_integer.auto_increment = true;
        assert!(render_column_definition(&auto_inc_non_integer).is_err());

        let mut auto_inc_not_key = base.clone();
        auto_inc_not_key.auto_increment = true;
        assert!(render_column_definition(&auto_inc_not_key).is_err());

        let mut bad_default = base.clone();
        bad_default.column_type = "INT".to_string();
        bad_default.default_value = Some("not-a-number".to_string());
        assert!(render_column_definition(&bad_default).is_err());

        let mut bad_timestamp_default = base.clone();
        bad_timestamp_default.column_type = "VARCHAR(20)".to_string();
        bad_timestamp_default.default_value = Some("CURRENT_TIMESTAMP".to_string());
        assert!(render_column_definition(&bad_timestamp_default).is_err());

        let mut null_default_not_null = base.clone();
        null_default_not_null.nullable = false;
        null_default_not_null.default_value = Some("NULL".to_string());
        assert!(render_column_definition(&null_default_not_null).is_err());

        // Valid combinations render.
        let mut valid = base.clone();
        valid.nullable = false;
        valid.primary_key = true;
        valid.auto_increment = true;
        valid.column_type = "BIGINT UNSIGNED".to_string();
        let rendered = render_column_definition(&valid).expect("valid identity column");
        assert!(rendered.contains("BIGINT UNSIGNED NOT NULL AUTO_INCREMENT"));
    }

    #[test]
    fn create_table_rejects_duplicate_columns_unknown_index_columns_and_duplicate_indexes() {
        let columns = vec![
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
                name: "name".to_string(),
                column_type: "VARCHAR(20)".to_string(),
                nullable: true,
                default_value: None,
                auto_increment: false,
                primary_key: false,
                unique: false,
                comment: None,
            },
        ];
        let base = CreateTableRequest {
            connection_id: "c".to_string(),
            schema: Some("app".to_string()),
            table: "t".to_string(),
            columns: columns.clone(),
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            engine: Some("InnoDB".to_string()),
            charset: Some("utf8mb4".to_string()),
            collation: None,
            comment: None,
        };
        assert!(render_create_table_sql(&base).is_ok());

        let mut duplicate_columns = base.clone();
        duplicate_columns.columns.push(columns[0].clone());
        assert!(render_create_table_sql(&duplicate_columns).is_err());

        let mut unknown_index = base.clone();
        unknown_index.indexes.push(IndexSchema {
            name: "idx_missing".to_string(),
            columns: vec!["missing".to_string()],
            unique: false,
            primary: false,
            index_type: "BTREE".to_string(),
            cardinality: None,
            comment: None,
        });
        assert!(render_create_table_sql(&unknown_index).is_err());

        let mut duplicate_indexes = base.clone();
        let index = IndexSchema {
            name: "idx_name".to_string(),
            columns: vec!["name".to_string()],
            unique: false,
            primary: false,
            index_type: "BTREE".to_string(),
            cardinality: None,
            comment: None,
        };
        duplicate_indexes.indexes = vec![index.clone(), index];
        assert!(render_create_table_sql(&duplicate_indexes).is_err());

        let mut bad_collation = base.clone();
        bad_collation.collation = Some("latin1_swedish_ci".to_string());
        assert!(render_create_table_sql(&bad_collation).is_err());

        let mut unknown_fk_column = base.clone();
        unknown_fk_column.foreign_keys.push(ForeignKeyDefinition {
            name: Some("fk_x".to_string()),
            columns: vec!["missing".to_string()],
            referenced_schema: Some("app".to_string()),
            referenced_table: "other".to_string(),
            referenced_columns: vec!["id".to_string()],
            on_update: Some("CASCADE".to_string()),
            on_delete: Some("RESTRICT".to_string()),
        });
        assert!(render_create_table_sql(&unknown_fk_column).is_err());
    }

    #[test]
    fn primary_key_unit_validation_covers_composite_and_no_pk_tables() {
        let columns = vec!["a".to_string(), "b".to_string(), "val".to_string()];
        let pk = vec!["a".to_string(), "b".to_string()];
        let key = |pairs: &[(&str, &str)]| -> BTreeMap<String, CellValue> {
            pairs
                .iter()
                .map(|(column, value)| {
                    (
                        (*column).to_string(),
                        CellValue::Number {
                            value: (*value).to_string(),
                        },
                    )
                })
                .collect()
        };
        let delete = |primary_key: BTreeMap<String, CellValue>| {
            build_mutation_previews(
                "app",
                "pairs",
                &columns,
                &pk,
                &[RowMutation::Delete { primary_key }],
            )
        };
        assert!(delete(BTreeMap::new()).is_err(), "empty key rejected");
        assert!(delete(key(&[("a", "1")])).is_err(), "partial key rejected");
        assert!(
            delete(key(&[("a", "1"), ("b", "1"), ("val", "x")])).is_err(),
            "extra key rejected"
        );
        assert!(
            delete(key(&[("a", "1"), ("wrong", "1")])).is_err(),
            "wrong key rejected"
        );
        let mut null_key = key(&[("a", "1"), ("b", "1")]);
        null_key.insert("b".to_string(), CellValue::Null);
        assert!(delete(null_key).is_err(), "NULL key rejected");

        let full = delete(key(&[("b", "2"), ("a", "1")])).expect("full key allowed");
        assert_eq!(
            full[0],
            "DELETE FROM `app`.`pairs` WHERE `a` = 1 AND `b` = 2"
        );

        // Table without a primary key rejects every update/delete.
        let no_pk_delete = build_mutation_previews(
            "app",
            "no_pk",
            &columns,
            &[],
            &[RowMutation::Delete {
                primary_key: key(&[("a", "1")]),
            }],
        );
        assert!(no_pk_delete.is_err());
    }

    #[test]
    fn prevalidates_all_alter_operations_before_any_ddl_runs() {
        let existing = HashSet::from(["a".to_string(), "b".to_string()]);
        let bad = vec![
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
        ];
        // Rendering the second clause fails before any SQL is executed.
        assert!(bad
            .iter()
            .map(render_alter_operation)
            .collect::<AppResult<Vec<_>>>()
            .is_err());

        let index_on_dropped = vec![
            AlterTableOp::DropColumn {
                name: "b".to_string(),
            },
            AlterTableOp::AddIndex {
                index: IndexSchema {
                    name: "idx_b".to_string(),
                    columns: vec!["b".to_string()],
                    unique: false,
                    primary: false,
                    index_type: "BTREE".to_string(),
                    cardinality: None,
                    comment: None,
                },
            },
        ];
        assert!(validate_alter_operations(&existing, &index_on_dropped).is_err());

        let two_renames = vec![
            AlterTableOp::RenameTable {
                new_name: "one".to_string(),
            },
            AlterTableOp::RenameTable {
                new_name: "two".to_string(),
            },
        ];
        assert!(validate_alter_operations(&existing, &two_renames).is_err());
    }
    #[test]
    fn pagination_clamps_page_and_infers_non_exact_totals() {
        assert_eq!(super::resolve_table_page(8, 1_000, Some(1_201)), 1);
        assert_eq!(super::resolve_table_page(0, 1_000, Some(0)), 0);
        assert_eq!(super::resolve_table_page(4, 1_000, None), 4);

        let inferred = super::infer_table_total(None, None, 2_000, 1_000, 1_000);
        assert_eq!(inferred.total_rows, Some(4_000));
        assert!(!inferred.exact);

        let filtered_fallback = super::infer_table_total(None, Some(42), 0, 10, 100);
        assert_eq!(filtered_fallback.total_rows, Some(42));
        assert!(!filtered_fallback.exact);
    }

    #[test]
    fn metadata_query_limiter_is_shared_and_capped() {
        let semaphore = super::metadata_query_semaphore();
        assert_eq!(
            semaphore.available_permits(),
            super::METADATA_QUERY_CONCURRENCY
        );
        assert!(std::ptr::eq(semaphore, super::metadata_query_semaphore()));
    }
}
