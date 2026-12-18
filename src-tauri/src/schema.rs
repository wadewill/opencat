//! Schema browser, DDL introspection, table-data access and row mutations.

use std::collections::BTreeMap;
use std::time::Instant;

use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row, Value};
use uuid::Uuid;

use crate::connection::ConnectionManager;
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{
    decode_row, encode_cell, format_sql_literal, is_valid_numeric_literal, map_mysql_error,
    query_column_from_column, quote_ident, row_text, row_u64,
};
use crate::types::{
    AlterTableOp, AlterTableRequest, ApplyChangesRequest, ApplyChangesResponse, CellValue,
    ColumnDefinition, ColumnPosition, ColumnSchema, CreateDatabaseRequest, CreateTableRequest,
    DatabaseInfo, ForeignKeyDefinition, ForeignKeySchema, IndexSchema, RoutineInfo, RoutineKind,
    RowMutation, SchemaRequest, SortDirection, TableDataRequest, TableDataResponse, TableInfo,
    TableRefRequest, TableStructure, ViewInfo,
};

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

fn validate_engine_name(value: &str) -> AppResult<()> {
    if value.is_empty()
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
    {
        return Err(AppError::invalid_input(
            "Storage engine name contains unsupported characters",
        ));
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
    let mut conn = manager.get_conn(connection_id).await?;
    let mut result = conn
        .query_iter(
            "SELECT s.SCHEMA_NAME, s.DEFAULT_CHARACTER_SET_NAME, s.DEFAULT_COLLATION_NAME, \
             (SELECT COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) FROM INFORMATION_SCHEMA.TABLES t \
              WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS SIZE_BYTES, \
             (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME AND t.TABLE_TYPE = 'BASE TABLE') AS TABLE_COUNT \
             FROM INFORMATION_SCHEMA.SCHEMATA s ORDER BY s.SCHEMA_NAME",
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
        databases.push(DatabaseInfo {
            name,
            charset: row_text(&row, "DEFAULT_CHARACTER_SET_NAME"),
            collation: row_text(&row, "DEFAULT_COLLATION_NAME"),
            size_bytes: row_u64(&row, "SIZE_BYTES"),
            table_count: row_u64(&row, "TABLE_COUNT"),
        });
    }
    let _ = result.drop_result().await;
    Ok(databases)
}

pub async fn create_database_on(
    manager: &ConnectionManager,
    request: CreateDatabaseRequest,
) -> AppResult<DatabaseInfo> {
    validate_object_name(&request.name, "Database name")?;
    let mut sql = format!("CREATE DATABASE {}", quote_ident(&request.name)?);
    if let Some(charset) = request.charset.as_deref().filter(|value| !value.is_empty()) {
        validate_charset_name(charset, "Character set")?;
        sql.push_str(&format!(" CHARACTER SET {charset}"));
    }
    if let Some(collation) = request
        .collation
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        validate_charset_name(collation, "Collation")?;
        sql.push_str(&format!(" COLLATE {collation}"));
    }

    let mut conn = manager.get_conn(&request.connection_id).await?;
    conn.query_drop(sql)
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let created = conn
        .exec_first::<Row, _, _>(
            "SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME \
             FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?",
            (request.name.as_str(),),
        )
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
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
    validate_object_name(database, "Database name")?;
    let mut conn = manager.get_conn(connection_id).await?;
    let sql = format!("DROP DATABASE {}", quote_ident(database)?);
    conn.query_drop(sql)
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    Ok(())
}

pub async fn list_tables_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<TableInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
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
            schema: row_text(&row, "TABLE_SCHEMA").unwrap_or_else(|| request.schema.clone()),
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
}

pub async fn list_views_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<ViewInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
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
            schema: row_text(&row, "TABLE_SCHEMA").unwrap_or_else(|| request.schema.clone()),
            name: row_text(&row, "TABLE_NAME").unwrap_or_default(),
            definer: row_text(&row, "DEFINER"),
            security_type: row_text(&row, "SECURITY_TYPE"),
            is_updatable: row_text(&row, "IS_UPDATABLE")
                .is_some_and(|value| value.eq_ignore_ascii_case("YES")),
        });
    }
    let _ = result.drop_result().await;
    Ok(views)
}

pub async fn list_routines_on(
    manager: &ConnectionManager,
    request: SchemaRequest,
) -> AppResult<Vec<RoutineInfo>> {
    validate_object_name(&request.schema, "Schema name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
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
            schema: row_text(&row, "ROUTINE_SCHEMA").unwrap_or_else(|| request.schema.clone()),
            name: row_text(&row, "ROUTINE_NAME").unwrap_or_default(),
            kind,
            return_type: row_text(&row, "DTD_IDENTIFIER"),
            comment: row_text(&row, "ROUTINE_COMMENT").filter(|value| !value.is_empty()),
        });
    }
    let _ = result.drop_result().await;
    Ok(routines)
}

pub async fn get_table_structure_on(
    manager: &ConnectionManager,
    request: TableRefRequest,
) -> AppResult<TableStructure> {
    validate_object_name(&request.schema, "Schema name")?;
    validate_object_name(&request.table, "Table name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
    let structure =
        get_table_structure_with_conn(&mut conn, &request.schema, &request.table).await?;
    Ok(structure)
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

fn render_column_definition(column: &ColumnDefinition) -> AppResult<String> {
    validate_object_name(&column.name, "Column name")?;
    if column.column_type.trim().is_empty() {
        return Err(AppError::invalid_input("Column type cannot be empty"));
    }
    let column_type = column.column_type.trim();
    if column_type.contains(';')
        || column_type.contains('\0')
        || column_type.contains("--")
        || column_type.contains("/*")
        || column_type.contains("*/")
        || column_type.contains('#')
        || column_type.contains('\n')
        || column_type.contains('\r')
    {
        return Err(AppError::invalid_input(
            "Column type contains unsafe SQL characters",
        ));
    }
    if column.primary_key
        && column.auto_increment
        && !column_type
            .to_ascii_lowercase()
            .split(|character: char| !character.is_ascii_alphanumeric())
            .any(|token| {
                matches!(
                    token,
                    "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint"
                )
            })
    {
        return Err(AppError::invalid_input(
            "Auto-increment columns must use an integer type",
        ));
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
                parts.push(format!("DEFAULT {trimmed}"));
            } else if lower == "null" {
                parts.push("DEFAULT NULL".to_string());
            } else if lower == "true" || lower == "false" {
                parts.push(format!("DEFAULT {}", lower.to_ascii_uppercase()));
            } else if is_valid_numeric_literal(trimmed) {
                parts.push(format!("DEFAULT {trimmed}"));
            } else {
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
        validate_engine_name(engine)?;
        sql.push_str(&format!(" ENGINE={engine}"));
    }
    if let Some(charset) = request.charset.as_deref().filter(|value| !value.is_empty()) {
        validate_charset_name(charset, "Character set")?;
        sql.push_str(&format!(" DEFAULT CHARSET={charset}"));
    }
    if let Some(collation) = request
        .collation
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        validate_charset_name(collation, "Collation")?;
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
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "CREATE TABLE",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
    let sql = render_create_table_sql_for_schema(&request, Some(&schema))?;
    use_schema(&mut conn, Some(&schema)).await?;
    conn.query_drop(sql)
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let structure = get_table_structure_with_conn(&mut conn, &schema, &request.table).await?;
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
            validate_charset_name(charset, "Character set")?;
            let mut clause = format!("DEFAULT CHARACTER SET = {charset}");
            if let Some(collation) = collation.as_deref().filter(|value| !value.is_empty()) {
                validate_charset_name(collation, "Collation")?;
                clause.push_str(&format!(" COLLATE = {collation}"));
            }
            Ok(clause)
        }
    }
}

pub async fn alter_table_on(
    manager: &ConnectionManager,
    request: AlterTableRequest,
) -> AppResult<TableStructure> {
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
    let mut conn = manager.get_conn(&request.connection_id).await?;
    use_schema(&mut conn, Some(&schema)).await?;

    let mut current_table = request.table.clone();
    for operation in &request.operations {
        let clause = render_alter_operation(operation)?;
        let sql = format!("ALTER TABLE {} {clause}", quote_ident(&current_table)?);
        conn.query_drop(sql)
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
        if let AlterTableOp::RenameTable { new_name } = operation {
            current_table = new_name.clone();
        }
    }

    let structure = get_table_structure_with_conn(&mut conn, &schema, &current_table).await?;
    Ok(structure)
}

pub async fn drop_table_on(manager: &ConnectionManager, request: TableRefRequest) -> AppResult<()> {
    validate_object_name(&request.schema, "Schema name")?;
    validate_object_name(&request.table, "Table name")?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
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

pub async fn fetch_table_data_on(
    manager: &ConnectionManager,
    request: TableDataRequest,
) -> AppResult<TableDataResponse> {
    validate_object_name(&request.table, "Table name")?;
    let started = Instant::now();
    let mut conn = manager.get_conn(&request.connection_id).await?;
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "table data",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let (columns, primary_key_columns) =
        table_column_info(&mut conn, &schema, &request.table).await?;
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

    // The IPC contract uses zero-based pages (page 0 is the first page), matching
    // the React workbench and mock server.
    let page = request.page;
    let page_size = request.page_size.clamp(1, 5000);
    let offset = u64::from(page).saturating_mul(u64::from(page_size));
    let qualified = format!("{}.{}", quote_ident(&schema)?, quote_ident(&request.table)?);
    let where_clause = request
        .where_clause
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let where_sql = where_clause
        .map(|clause| format!(" WHERE {clause}"))
        .unwrap_or_default();

    let count_sql = format!("SELECT COUNT(*) AS TOTAL FROM {qualified}{where_sql}");
    let total_rows = conn
        .query_first::<u64, _>(count_sql)
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;

    let order_sql = if order_parts.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order_parts.join(", "))
    };
    let select_sql = format!("SELECT * FROM {qualified}{where_sql}{order_sql} LIMIT ? OFFSET ?");

    let mut result = conn
        .exec_iter(select_sql, (page_size as u64, offset))
        .await
        .map_err(|error| map_mysql_error(error, "query"))?;
    let wire_columns = result
        .columns()
        .map(|slice| slice.to_vec())
        .unwrap_or_default();
    let query_columns = wire_columns
        .iter()
        .map(query_column_from_column)
        .collect::<Vec<_>>();
    let mut rows = Vec::new();
    while let Some(row) = result
        .next()
        .await
        .map_err(|error| map_mysql_error(error, "query"))?
    {
        rows.push(decode_row(&row));
    }
    let _ = result.drop_result().await;

    Ok(TableDataResponse {
        columns: query_columns,
        rows,
        primary_key_columns,
        total_rows,
        page,
        page_size,
        execution_time_ms: started.elapsed().as_millis() as u64,
    })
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
    let mut column_names = Vec::with_capacity(values.len());
    let mut placeholders = Vec::with_capacity(values.len());
    let mut preview_values = Vec::with_capacity(values.len());
    let mut params = Vec::with_capacity(values.len());
    for (column, cell) in values {
        column_names.push(quote_ident(column)?);
        placeholders.push("?");
        preview_values.push(format_sql_literal(cell));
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
    context: &str,
) -> AppResult<(String, Vec<Value>, String)> {
    if primary_key.is_empty() {
        return Err(AppError::invalid_input(format!(
            "Cannot {context} row without primary key / key columns"
        )));
    }
    validate_mutation_columns(primary_key, valid_columns, context)?;
    let mut clauses = Vec::with_capacity(primary_key.len());
    let mut preview_clauses = Vec::with_capacity(primary_key.len());
    let mut params = Vec::with_capacity(primary_key.len());
    for (column, cell) in primary_key {
        let quoted = quote_ident(column)?;
        match cell {
            CellValue::Null => {
                clauses.push(format!("{quoted} IS NULL"));
                preview_clauses.push(format!("{quoted} IS NULL"));
            }
            _ => {
                clauses.push(format!("{quoted} = ?"));
                preview_clauses.push(format!("{quoted} = {}", format_sql_literal(cell)));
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
    preview_only: bool,
) -> AppResult<BuiltMutation> {
    if changes.is_empty() {
        return Err(AppError::invalid_input("Update mutation has no changes"));
    }
    validate_mutation_columns(changes, valid_columns, "Update")?;
    let (where_sql, where_params, preview_where) =
        build_key_where(primary_key, valid_columns, "update")?;

    let mut assignments = Vec::with_capacity(changes.len());
    let mut preview_assignments = Vec::with_capacity(changes.len());
    let mut params = Vec::with_capacity(changes.len() + where_params.len());
    for (column, cell) in changes {
        let quoted = quote_ident(column)?;
        assignments.push(format!("{quoted} = ?"));
        preview_assignments.push(format!("{quoted} = {}", format_sql_literal(cell)));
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
    preview_only: bool,
) -> AppResult<BuiltMutation> {
    let (where_sql, params, preview_where) = build_key_where(primary_key, valid_columns, "delete")?;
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
                request.preview_only,
            )?,
            RowMutation::Delete { primary_key } => {
                build_delete_mutation(table_sql, primary_key, valid_columns, request.preview_only)?
            }
        };
        built.push(item);
    }
    Ok(built)
}

pub async fn apply_table_changes_on(
    manager: &ConnectionManager,
    request: ApplyChangesRequest,
) -> AppResult<ApplyChangesResponse> {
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
        let schema = request
            .schema
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("current_schema");
        let table_sql = format!("{}.{}", quote_ident(schema)?, quote_ident(&request.table)?);
        let statements = build_mutation_previews_for_schema(&table_sql, None, &request.mutations)?;
        return Ok(ApplyChangesResponse {
            preview_only: true,
            statements,
            applied: false,
            affected_rows: 0,
            execution_time_ms: 0,
        });
    }

    let mut conn = manager.get_conn(&request.connection_id).await?;
    let schema = resolve_schema_from_storage(
        manager,
        &request.connection_id,
        request.schema.as_deref(),
        "table changes",
    )
    .await?;
    validate_object_name(&schema, "Schema name")?;
    let (columns, _primary_keys) = table_column_info(&mut conn, &schema, &request.table).await?;
    if columns.is_empty() {
        return Err(AppError::not_found(format!(
            "Table '{}.{}' was not found",
            schema, request.table
        )));
    }

    let table_sql = format!("{}.{}", quote_ident(&schema)?, quote_ident(&request.table)?);
    let built = build_mutations(&request, &table_sql, &columns).await?;

    let started = Instant::now();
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
}

// Public preview builders used by unit tests and command wiring.
pub fn build_mutation_previews(
    table_schema: &str,
    table: &str,
    valid_columns: &[String],
    mutations: &[RowMutation],
) -> AppResult<Vec<String>> {
    let table_sql = format!("{}.{}", quote_ident(table_schema)?, quote_ident(table)?);
    build_mutation_previews_for_schema(&table_sql, Some(valid_columns), mutations)
}

fn build_mutation_previews_for_schema(
    table_sql: &str,
    valid_columns: Option<&[String]>,
    mutations: &[RowMutation],
) -> AppResult<Vec<String>> {
    let synthetic_columns = collect_mutation_columns(mutations);
    let allowed_columns = valid_columns.unwrap_or(&synthetic_columns);
    let mut output = Vec::with_capacity(mutations.len());
    for mutation in mutations {
        let built = match mutation {
            RowMutation::Insert { values } => {
                build_insert_mutation(table_sql, values, allowed_columns, true)?
            }
            RowMutation::Update {
                primary_key,
                changes,
            } => build_update_mutation(table_sql, primary_key, changes, allowed_columns, true)?,
            RowMutation::Delete { primary_key } => {
                build_delete_mutation(table_sql, primary_key, allowed_columns, true)?
            }
        };
        output.push(match built {
            BuiltMutation::Preview { sql } => sql,
            BuiltMutation::Execute { sql, .. } => sql,
        });
    }
    Ok(output)
}

fn collect_mutation_columns(mutations: &[RowMutation]) -> Vec<String> {
    let mut columns = Vec::new();
    let mut push = |name: &String| {
        if !columns.iter().any(|existing| existing == name) {
            columns.push(name.clone());
        }
    };
    for mutation in mutations {
        match mutation {
            RowMutation::Insert { values } => {
                for name in values.keys() {
                    push(name);
                }
            }
            RowMutation::Update {
                primary_key,
                changes,
            } => {
                for name in primary_key.keys().chain(changes.keys()) {
                    push(name);
                }
            }
            RowMutation::Delete { primary_key } => {
                for name in primary_key.keys() {
                    push(name);
                }
            }
        }
    }
    columns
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
    fn renders_null_in_where_clauses_as_is_null() {
        let mut key = BTreeMap::new();
        key.insert("id".to_string(), CellValue::Null);
        let previews = build_mutation_previews(
            "app",
            "users",
            &cols(),
            &[RowMutation::Delete { primary_key: key }],
        )
        .expect("preview should build");
        assert_eq!(previews[0], "DELETE FROM `app`.`users` WHERE `id` IS NULL");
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
        let built = build_update_mutation("`app`.`users`", &key, &changes, &cols(), false)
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
    fn preview_only_mutations_validate_without_database_access() {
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
        let response = runtime
            .block_on(apply_table_changes_on(&manager, request))
            .expect("preview should not need a connection");
        assert_eq!(response.statements.len(), 2);
        assert!(response.preview_only);

        let mut changes = BTreeMap::new();
        changes.insert("name".to_string(), cell("Bob"));
        let invalid_request = ApplyChangesRequest {
            connection_id: "missing-connection".to_string(),
            schema: Some("app".to_string()),
            table: "users".to_string(),
            mutations: vec![RowMutation::Update {
                primary_key: BTreeMap::new(),
                changes,
            }],
            preview_only: true,
        };
        let error = runtime
            .block_on(apply_table_changes_on(&manager, invalid_request))
            .expect_err("empty primary key must be rejected");
        assert!(error.message().contains("primary key"));
    }

    #[test]
    fn rejects_empty_primary_key_for_update_and_delete() {
        let mut changes = BTreeMap::new();
        changes.insert("name".to_string(), cell("x"));
        let update = build_mutation_previews(
            "app",
            "users",
            &cols(),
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
        assert!(rendered.contains("DEFAULT 'O\\'Reilly'"));
        assert!(rendered.contains("COMMENT 'it\\'s a \\'comment\\''"));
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
}
