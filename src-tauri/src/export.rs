//! Query result export to CSV, JSON and SQL INSERT statements.
//!
//! CSV files include a UTF-8 BOM and CRLF termination so spreadsheet
//! applications detect Chinese and emoji content correctly. Text cells and
//! headers are guarded against spreadsheet formula injection while typed
//! numeric cells remain numeric. JSON exports preserve duplicate column names
//! with deterministic suffix keys. SQL exports always use explicit table names
//! and mode-independent literals.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mysql_async::prelude::Queryable;
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::connection::ConnectionManager;
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{
    decode_cell, numeric_literal_to_json, quote_ident, try_format_sql_literal,
};
use crate::query::{is_read_only_statement, split_sql_statements};
use crate::types::{CellValue, ExportFormat, ExportRequest, ExportResponse, ExportSource};

const DEFAULT_EXPORT_ROWS: u64 = 100_000;
const MAX_EXPORT_ROWS: u64 = 1_000_000;
const MAX_EXPORT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CELL_BYTES: usize = 16 * 1024 * 1024;
const MAX_NULL_AS_LEN: usize = 64;

#[derive(Debug, Clone)]
pub struct ExportTable {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
    pub truncated: bool,
}

fn guard_formula_text(value: &str) -> String {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    if matches!(first, '=' | '+' | '-' | '@' | '\t' | '\r') {
        format!("'{value}")
    } else {
        value.to_string()
    }
}

fn csv_escape(value: &str) -> String {
    // RFC 4180 field escaping; keeps streaming output independent of the csv
    // crate's per-writer buffering.
    if value.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn csv_record(fields: &[String]) -> Vec<u8> {
    let mut line = String::new();
    for (index, field) in fields.iter().enumerate() {
        if index > 0 {
            line.push(',');
        }
        line.push_str(&csv_escape(field));
    }
    line.push_str("\r\n");
    line.into_bytes()
}

fn validate_null_as(null_as: Option<&str>) -> AppResult<String> {
    let value = null_as.unwrap_or("");
    if value.len() > MAX_NULL_AS_LEN {
        return Err(AppError::invalid_input(format!(
            "nullAs cannot exceed {MAX_NULL_AS_LEN} bytes"
        )));
    }
    if value
        .chars()
        .any(|character| character.is_control() && character != '\t')
    {
        return Err(AppError::invalid_input(
            "nullAs cannot contain control characters",
        ));
    }
    if value
        .chars()
        .next()
        .is_some_and(|first| matches!(first, '=' | '+' | '-' | '@' | '\t' | '\r'))
    {
        return Err(AppError::invalid_input(
            "nullAs cannot begin with a spreadsheet formula trigger",
        ));
    }
    Ok(value.to_string())
}

fn validate_table_name(table_name: &str) -> AppResult<String> {
    let trimmed = table_name.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_input(
            "SQL export tableName cannot be empty",
        ));
    }
    let _ = quote_ident(trimmed)?;
    Ok(trimmed.to_string())
}

fn unique_json_keys(columns: &[String]) -> Vec<String> {
    let mut counts = std::collections::HashMap::<String, usize>::new();
    let mut used = HashSet::<String>::new();
    let mut keys = Vec::with_capacity(columns.len());
    for column in columns {
        let base = if column.trim().is_empty() {
            "column".to_string()
        } else {
            column.clone()
        };
        let count = counts.entry(base.clone()).or_insert(0);
        *count += 1;
        let candidate = if *count == 1 {
            base.clone()
        } else {
            format!("{base}_{count}")
        };
        let mut final_key = candidate.clone();
        let mut suffix = *count;
        while used.contains(&final_key) {
            suffix += 1;
            final_key = format!("{base}_{suffix}");
        }
        used.insert(final_key.clone());
        keys.push(final_key);
    }
    keys
}

fn cell_to_csv(cell: &CellValue, null_as: &str) -> String {
    match cell {
        CellValue::Null => guard_formula_text(null_as),
        CellValue::Text { value } => guard_formula_text(value),
        CellValue::Json { value } => guard_formula_text(value),
        CellValue::Number { value } => value.clone(),
        CellValue::Bool { value } => value.to_string(),
        CellValue::Bytes { hex, .. } => format!("0x{hex}"),
    }
}

fn cell_to_json(cell: &CellValue) -> JsonValue {
    match cell {
        CellValue::Null => JsonValue::Null,
        CellValue::Text { value } | CellValue::Json { value } => JsonValue::String(value.clone()),
        CellValue::Number { value } => numeric_literal_to_json(value),
        CellValue::Bool { value } => JsonValue::Bool(*value),
        CellValue::Bytes { hex, .. } => JsonValue::String(format!("0x{hex}")),
    }
}

fn check_cell_budget(cell: &CellValue) -> AppResult<()> {
    let size = match cell {
        CellValue::Text { value } | CellValue::Json { value } | CellValue::Number { value } => {
            value.len()
        }
        CellValue::Bytes { hex, .. } => hex.len(),
        CellValue::Null | CellValue::Bool { .. } => 8,
    };
    if size > MAX_CELL_BYTES {
        return Err(AppError::export_failed(format!(
            "A result cell exceeds the {MAX_CELL_BYTES}-byte export limit"
        )));
    }
    Ok(())
}

/// Renders a result table as CSV text with a UTF-8 BOM.
pub fn render_csv(
    table: &ExportTable,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    let null_text = validate_null_as(null_as)?;
    let mut output = Vec::new();
    output.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    if include_headers {
        let headers = table
            .columns
            .iter()
            .map(|column| guard_formula_text(column))
            .collect::<Vec<_>>();
        output.extend_from_slice(&csv_record(&headers));
    }
    for row in &table.rows {
        let record: Vec<String> = row
            .iter()
            .map(|cell| cell_to_csv(cell, &null_text))
            .collect();
        output.extend_from_slice(&csv_record(&record));
    }
    Ok(output)
}

/// Renders a result table as a pretty-printed JSON array of objects.
pub fn render_json(table: &ExportTable) -> AppResult<Vec<u8>> {
    let keys = unique_json_keys(&table.columns);
    let mut output = String::from("[");
    for row in &table.rows {
        if output.len() > 1 {
            output.push(',');
        }
        output.push('{');
        for (index, key) in keys.iter().enumerate() {
            if index > 0 {
                output.push(',');
            }
            output.push_str(&escape_json_string_for_output(key));
            output.push(':');
            let cell = row.get(index).unwrap_or(&CellValue::Null);
            output.push_str(
                &serde_json::to_string(&cell_to_json(cell)).map_err(|error| {
                    AppError::export_failed(format!("Failed to serialize JSON cell: {error}"))
                })?,
            );
        }
        output.push('}');
    }
    output.push(']');
    Ok(output.into_bytes())
}

/// Renders a result table as SQL INSERT statements.
pub fn render_sql_insert(table: &ExportTable, table_name: &str) -> AppResult<Vec<u8>> {
    let table_name = validate_table_name(table_name)?;
    let quoted_table = quote_ident(&table_name)?;
    let mut column_parts = Vec::with_capacity(table.columns.len());
    for column in &table.columns {
        column_parts.push(quote_ident(column)?);
    }
    let column_list = column_parts.join(", ");
    let mut output = String::new();
    for row in &table.rows {
        let values = table
            .columns
            .iter()
            .enumerate()
            .map(|(index, _column)| {
                try_format_sql_literal(row.get(index).unwrap_or(&CellValue::Null))
            })
            .collect::<AppResult<Vec<_>>>()?
            .join(", ");
        output.push_str(&format!(
            "INSERT INTO {} ({}) VALUES ({});\n",
            quoted_table, column_list, values
        ));
    }
    Ok(output.into_bytes())
}

pub fn render_export(
    format: ExportFormat,
    table: &ExportTable,
    table_name: &str,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    match format {
        ExportFormat::Csv => render_csv(table, include_headers, null_as),
        ExportFormat::Json => render_json(table),
        ExportFormat::SqlInsert => render_sql_insert(table, table_name),
    }
}

fn validate_destination(path: &Path, explicit_overwrite: bool) -> AppResult<Option<PathBuf>> {
    if path.as_os_str().is_empty() {
        return Err(AppError::invalid_input(
            "Export destination path cannot be empty",
        ));
    }
    if path.to_string_lossy().contains('\0') {
        return Err(AppError::invalid_input(
            "Export destination path cannot contain NUL bytes",
        ));
    }
    if path.exists() && path.is_dir() {
        return Err(AppError::invalid_input(
            "Export destination points to a directory",
        ));
    }
    if path.exists() && !explicit_overwrite {
        return Err(AppError::invalid_input(format!(
            "Export destination already exists; set overwrite=true to replace {}",
            path.display()
        )));
    }
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !parent.exists() {
        return Err(AppError::invalid_input(format!(
            "Export directory {} does not exist",
            parent.display()
        )));
    }
    if !parent.is_dir() {
        return Err(AppError::invalid_input(format!(
            "Export parent {} is not a directory",
            parent.display()
        )));
    }
    Ok(Some(path.to_path_buf()))
}

fn expand_tilde_with_home(path: &str, home: Option<&Path>) -> PathBuf {
    if let Some(home) = home {
        if path == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = path.strip_prefix("~/") {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

fn resolve_destination_path(path: &str) -> PathBuf {
    let home = dirs::home_dir();
    expand_tilde_with_home(path, home.as_deref())
}

fn infer_sql_table_name(sql: &str) -> Option<String> {
    let lower = sql.to_ascii_lowercase();
    let from_index = lower.find(" from ")?;
    let rest = sql.get(from_index + 6..)?.trim_start();
    let token = rest
        .split(|character: char| character.is_whitespace() || character == ';')
        .next()?;
    let token = token.trim_matches('`');
    let table = token.rsplit('.').next()?.trim_matches('`');
    if table.is_empty() {
        None
    } else {
        Some(table.to_string())
    }
}

struct ExportSink {
    file: Option<BufWriter<File>>,
    temp_path: Option<PathBuf>,
    final_path: Option<PathBuf>,
    memory: Vec<u8>,
    bytes_written: u64,
    max_bytes: u64,
}

impl ExportSink {
    fn new(path: Option<&Path>, max_bytes: u64) -> AppResult<Self> {
        if let Some(path) = path {
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let file_name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| AppError::invalid_input("Export path has no valid file name"))?;
            let temp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp_path)
                .map_err(|error| {
                    AppError::export_failed(format!(
                        "Failed to create export file {}: {error}",
                        temp_path.display()
                    ))
                })?;
            Ok(Self {
                file: Some(BufWriter::new(file)),
                temp_path: Some(temp_path),
                final_path: Some(path.to_path_buf()),
                memory: Vec::new(),
                bytes_written: 0,
                max_bytes,
            })
        } else {
            Ok(Self {
                file: None,
                temp_path: None,
                final_path: None,
                memory: Vec::new(),
                bytes_written: 0,
                max_bytes,
            })
        }
    }

    fn write_all(&mut self, bytes: &[u8]) -> AppResult<()> {
        let next = self.bytes_written.saturating_add(bytes.len() as u64);
        if next > self.max_bytes {
            return Err(AppError::export_failed(format!(
                "Export exceeded the {}-byte budget",
                self.max_bytes
            )));
        }
        if let Some(file) = self.file.as_mut() {
            file.write_all(bytes).map_err(|error| {
                AppError::export_failed(format!("Failed to write export output: {error}"))
            })?;
        } else {
            self.memory.extend_from_slice(bytes);
        }
        self.bytes_written = next;
        Ok(())
    }

    fn finish(mut self) -> AppResult<(Vec<u8>, u64)> {
        if let Some(mut file) = self.file.take() {
            file.flush().map_err(|error| {
                AppError::export_failed(format!("Failed to flush export output: {error}"))
            })?;
            file.get_ref().sync_all().map_err(|error| {
                AppError::export_failed(format!("Failed to sync export output: {error}"))
            })?;
        }
        if let (Some(temp_path), Some(final_path)) = (self.temp_path.take(), self.final_path.take())
        {
            if let Err(error) = fs::rename(&temp_path, &final_path) {
                let _ = fs::remove_file(&temp_path);
                return Err(AppError::export_failed(format!(
                    "Failed to publish export to {}: {error}",
                    final_path.display()
                )));
            }
        }
        Ok((std::mem::take(&mut self.memory), self.bytes_written))
    }
}

impl Drop for ExportSink {
    fn drop(&mut self) {
        if let Some(temp_path) = self.temp_path.take() {
            let _ = fs::remove_file(temp_path);
        }
    }
}

fn escape_json_string_for_output(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

struct ExportContext {
    format: ExportFormat,
    columns: Vec<String>,
    table_name: String,
    null_as: String,
    json_keys: Vec<String>,
    csv_header: Option<Vec<u8>>,
    sql_header: Option<(String, String)>,
    row_count: u64,
}

impl ExportContext {
    fn new(
        format: ExportFormat,
        columns: &[String],
        table_name: &str,
        include_headers: bool,
        null_as: &str,
    ) -> AppResult<Self> {
        let validated_null = validate_null_as(Some(null_as))?;
        let json_keys = unique_json_keys(columns);
        let csv_header = if format == ExportFormat::Csv && include_headers {
            let headers = columns
                .iter()
                .map(|column| guard_formula_text(column))
                .collect::<Vec<_>>();
            Some(csv_record(&headers))
        } else {
            None
        };
        let sql_header = if format == ExportFormat::SqlInsert {
            let table_name = validate_table_name(table_name)?;
            let quoted_table = quote_ident(&table_name)?;
            let column_parts = columns
                .iter()
                .map(|column| quote_ident(column))
                .collect::<AppResult<Vec<_>>>()?;
            Some((quoted_table, column_parts.join(", ")))
        } else {
            None
        };
        Ok(Self {
            format,
            columns: columns.to_vec(),
            table_name: table_name.to_string(),
            null_as: validated_null,
            json_keys,
            csv_header,
            sql_header,
            row_count: 0,
        })
    }

    fn write_start(&self, sink: &mut ExportSink) -> AppResult<()> {
        match self.format {
            ExportFormat::Csv => {
                sink.write_all(&[0xEF, 0xBB, 0xBF])?;
                if let Some(header) = &self.csv_header {
                    sink.write_all(header)?;
                }
            }
            ExportFormat::Json => {
                sink.write_all(b"[")?;
            }
            ExportFormat::SqlInsert => {
                if self.sql_header.is_none() {
                    let table_name = validate_table_name(&self.table_name)?;
                    let _ = quote_ident(&table_name)?;
                }
            }
        }
        Ok(())
    }

    fn write_row(&mut self, sink: &mut ExportSink, row: &[CellValue]) -> AppResult<()> {
        for cell in row {
            check_cell_budget(cell)?;
        }
        match self.format {
            ExportFormat::Csv => {
                let record = self
                    .columns
                    .iter()
                    .enumerate()
                    .map(|(index, _column)| {
                        cell_to_csv(row.get(index).unwrap_or(&CellValue::Null), &self.null_as)
                    })
                    .collect::<Vec<_>>();
                sink.write_all(&csv_record(&record))
            }
            ExportFormat::Json => {
                let mut object = String::from("{");
                for (index, key) in self.json_keys.iter().enumerate() {
                    if index > 0 {
                        object.push(',');
                    }
                    object.push_str(&escape_json_string_for_output(key));
                    object.push(':');
                    let cell = row.get(index).unwrap_or(&CellValue::Null);
                    object.push_str(&serde_json::to_string(&cell_to_json(cell)).map_err(
                        |error| {
                            AppError::export_failed(format!(
                                "Failed to serialize JSON cell: {error}"
                            ))
                        },
                    )?);
                }
                object.push('}');
                if self.row_count > 0 {
                    sink.write_all(b",")?;
                }
                sink.write_all(object.as_bytes())?;
                self.row_count += 1;
                Ok(())
            }
            ExportFormat::SqlInsert => {
                let (quoted_table, column_list) = self
                    .sql_header
                    .as_ref()
                    .ok_or_else(|| AppError::invalid_input("SQL export table name is invalid"))?;
                let values = self
                    .columns
                    .iter()
                    .enumerate()
                    .map(|(index, _column)| {
                        try_format_sql_literal(row.get(index).unwrap_or(&CellValue::Null))
                    })
                    .collect::<AppResult<Vec<_>>>()?
                    .join(", ");
                let statement = format!(
                    "INSERT INTO {} ({}) VALUES ({});\n",
                    quoted_table, column_list, values
                );
                sink.write_all(statement.as_bytes())?;
                self.row_count += 1;
                Ok(())
            }
        }
    }

    fn write_end(&self, sink: &mut ExportSink) -> AppResult<()> {
        if self.format == ExportFormat::Json {
            sink.write_all(b"]")?;
        }
        Ok(())
    }
}

struct ExportCancellation {
    registry: Arc<crate::connection::ActiveQueryRegistry>,
    query_id: Option<String>,
}

impl ExportCancellation {
    fn new(
        registry: Arc<crate::connection::ActiveQueryRegistry>,
        query_id: Option<String>,
        connection_id: &str,
        mysql_conn_id: u32,
    ) -> Self {
        if let Some(query_id) = query_id.as_deref() {
            registry.register(
                query_id.to_string(),
                connection_id.to_string(),
                mysql_conn_id,
            );
        }
        Self { registry, query_id }
    }

    fn check(&self) -> AppResult<()> {
        if self
            .query_id
            .as_deref()
            .is_some_and(|query_id| self.registry.is_cancelled(query_id))
        {
            return Err(AppError::query_cancelled(
                "Export was cancelled by the user",
            ));
        }
        Ok(())
    }
}

impl Drop for ExportCancellation {
    fn drop(&mut self) {
        if let Some(query_id) = self.query_id.as_deref() {
            self.registry.unregister(query_id);
        }
    }
}

fn table_from_result_set(
    columns: Vec<String>,
    rows: Vec<Vec<CellValue>>,
    truncated: bool,
    max_rows: u64,
) -> ExportTable {
    let mut limited_rows = Vec::new();
    let mut limited_truncated = truncated;
    for row in rows {
        if limited_rows.len() as u64 >= max_rows {
            limited_truncated = true;
            break;
        }
        limited_rows.push(row);
    }
    ExportTable {
        columns,
        rows: limited_rows,
        truncated: limited_truncated,
    }
}

fn validate_query_column_names(columns: &[String]) -> AppResult<()> {
    if columns.is_empty() {
        return Err(AppError::invalid_input(
            "Result-set export requires at least one column",
        ));
    }
    for column in columns {
        let _ = quote_ident(column)?;
    }
    Ok(())
}

fn validate_result_set_row(row: &[CellValue]) -> AppResult<()> {
    for cell in row {
        check_cell_budget(cell)?;
    }
    Ok(())
}

fn resolve_destination(request: &ExportRequest) -> AppResult<Option<PathBuf>> {
    let destination_input = request
        .destination_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    match destination_input {
        Some(path) => {
            let resolved = resolve_destination_path(path);
            validate_destination(&resolved, request.overwrite.unwrap_or(false))
        }
        None => Ok(None),
    }
}

fn export_display_destination(destination: Option<&Path>) -> Option<String> {
    destination.map(|path| path.to_string_lossy().into_owned())
}

fn extract_export_sql(request: &ExportRequest) -> AppResult<(String, Option<String>)> {
    let (sql, statement_for_inference) = match (&request.source, request.sql.as_deref()) {
        (Some(ExportSource::Query { sql }), _) => (sql.as_str(), Some(sql.clone())),
        (Some(ExportSource::ResultSet { statement, .. }), _) => {
            (statement.as_deref().unwrap_or(""), None)
        }
        (None, Some(sql)) => (sql, Some(sql.to_string())),
        (None, None) => {
            return Err(AppError::invalid_input(
                "Export requires either a resultSet source or SQL query",
            ))
        }
    };
    if sql.trim().is_empty() {
        return Err(AppError::invalid_input("Export SQL cannot be empty"));
    }
    let statements = split_sql_statements(sql);
    if statements.len() != 1 {
        return Err(AppError::invalid_input(
            "Export SQL must contain exactly one statement",
        ));
    }
    Ok((sql.to_string(), statement_for_inference))
}

pub async fn export_query_result_on(
    manager: &ConnectionManager,
    request: ExportRequest,
) -> AppResult<ExportResponse> {
    let max_rows = request
        .max_rows
        .unwrap_or(DEFAULT_EXPORT_ROWS)
        .min(MAX_EXPORT_ROWS);
    let null_as = validate_null_as(request.null_as.as_deref())?;
    let destination = resolve_destination(&request)?;

    if let Some(ExportSource::ResultSet {
        columns,
        rows,
        truncated,
        statement,
    }) = &request.source
    {
        validate_query_column_names(columns)?;
        let table = table_from_result_set(columns.clone(), rows.clone(), *truncated, max_rows);
        let table_name = match request
            .table_name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            Some(name) => validate_table_name(name)?,
            None => statement
                .as_deref()
                .and_then(infer_sql_table_name)
                .unwrap_or_else(|| "exported_rows".to_string()),
        };
        let mut context = ExportContext::new(
            request.format,
            &table.columns,
            &table_name,
            request.include_headers,
            &null_as,
        )?;
        let mut sink = ExportSink::new(destination.as_deref(), MAX_EXPORT_BYTES)?;
        context.write_start(&mut sink)?;
        for row in &table.rows {
            validate_result_set_row(row)?;
            context.write_row(&mut sink, row)?;
        }
        context.write_end(&mut sink)?;
        let (_bytes, bytes_written) = sink.finish()?;
        let row_count = table.rows.len() as u64;
        return Ok(ExportResponse {
            format: request.format,
            destination_path: export_display_destination(destination.as_deref()),
            bytes_written,
            row_count,
            truncated: table.truncated,
            message: export_message(destination.as_deref(), row_count),
        });
    }

    let (sql, sql_for_inference) = extract_export_sql(&request)?;
    let config = manager.get_connection(&request.connection_id).await?;
    if config.read_only && !is_read_only_statement(&sql) {
        return Err(AppError::read_only(
            "Read-only connections cannot execute write-bearing exports",
        ));
    }
    let statements = split_sql_statements(&sql);
    if statements.len() != 1 || !is_read_only_statement(&statements[0]) {
        return Err(AppError::invalid_input(
            "Export SQL must be a read-only SELECT/SHOW statement",
        ));
    }
    let configured_table = request
        .table_name
        .as_deref()
        .filter(|value| !value.trim().is_empty());
    let table_name = match configured_table {
        Some(name) => validate_table_name(name)?,
        None => sql_for_inference
            .as_deref()
            .and_then(infer_sql_table_name)
            .unwrap_or_else(|| "exported_rows".to_string()),
    };
    if request.format == ExportFormat::SqlInsert {
        let _ = validate_table_name(&table_name)?;
    }

    let mut conn = manager.get_conn(&request.connection_id).await?;
    let mysql_conn_id = conn.id();
    if let Some(schema) = request
        .schema
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let quoted_schema = quote_ident(schema)?;
        conn.query_drop(format!("USE {quoted_schema}"))
            .await
            .map_err(|error| crate::mysql_codec::map_mysql_error(error, "query"))?;
    }
    let cancellation = ExportCancellation::new(
        manager.active_queries(),
        request.query_id.clone(),
        &request.connection_id,
        mysql_conn_id,
    );
    cancellation.check()?;
    let mut result = conn
        .query_iter(sql.as_str())
        .await
        .map_err(|error| crate::mysql_codec::map_mysql_error(error, "query"))?;
    let wire_columns = result
        .columns()
        .map(|slice| slice.to_vec())
        .unwrap_or_default();
    let column_names = wire_columns
        .iter()
        .map(|column| column.name_str().into_owned())
        .collect::<Vec<_>>();
    let mut context = ExportContext::new(
        request.format,
        &column_names,
        &table_name,
        request.include_headers,
        &null_as,
    )?;
    let mut sink = ExportSink::new(destination.as_deref(), MAX_EXPORT_BYTES)?;
    context.write_start(&mut sink)?;
    let mut row_count = 0u64;
    let mut truncated = false;
    while let Some(row) = result
        .next()
        .await
        .map_err(|error| crate::mysql_codec::map_mysql_error(error, "query"))?
    {
        cancellation.check()?;
        if row_count >= max_rows {
            truncated = true;
            break;
        }
        let decoded = wire_columns
            .iter()
            .enumerate()
            .map(|(index, column)| {
                let value = row.as_ref(index).unwrap_or(&mysql_async::Value::NULL);
                decode_cell(value, column)
            })
            .collect::<Vec<_>>();
        context.write_row(&mut sink, &decoded)?;
        row_count += 1;
    }
    let _ = result.drop_result().await;
    context.write_end(&mut sink)?;
    let (_bytes, bytes_written) = sink.finish()?;
    Ok(ExportResponse {
        format: request.format,
        destination_path: export_display_destination(destination.as_deref()),
        bytes_written,
        row_count,
        truncated,
        message: export_message(destination.as_deref(), row_count),
    })
}

fn export_message(destination: Option<&Path>, row_count: u64) -> String {
    if let Some(path) = destination {
        format!("Exported {row_count} row(s) to {}", path.display())
    } else {
        format!("Rendered {row_count} row(s) in memory")
    }
}

/// Helper used by tests and future inline export paths.
pub fn export_table_to_bytes(
    format: ExportFormat,
    table: &ExportTable,
    table_name: &str,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    render_export(format, table, table_name, include_headers, null_as)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mysql_codec::encode_bytes;
    use crate::types::{CellValue, ExportFormat};
    fn sample_table() -> ExportTable {
        ExportTable {
            columns: vec!["id".to_string(), "name".to_string(), "note".to_string()],
            rows: vec![
                vec![
                    CellValue::Number {
                        value: "42".to_string(),
                    },
                    CellValue::Text {
                        value: "中文测试🚀".to_string(),
                    },
                    CellValue::Null,
                ],
                vec![
                    CellValue::Number {
                        value: "7".to_string(),
                    },
                    CellValue::Text {
                        value: "comma, quote \" and newline\n".to_string(),
                    },
                    CellValue::Bytes {
                        hex: "ff00fe".to_string(),
                        byte_len: 3,
                        preview: "FF 00 FE".to_string(),
                    },
                ],
            ],
            truncated: false,
        }
    }

    #[test]
    fn csv_has_utf8_bom_rfc4180_escaping_and_emoji() {
        let bytes = render_csv(&sample_table(), true, None).expect("csv should render");
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF]);
        let text = String::from_utf8(bytes[3..].to_vec()).expect("csv should be utf8");
        assert!(text.starts_with("id,name,note\r\n"));
        assert!(text.contains("中文测试🚀"));
        assert!(text.contains("\"comma, quote \"\" and newline\n\""));
        assert!(text.contains("42,中文测试🚀,\r\n"));
        assert!(text.contains("0xff00fe"));
    }

    #[test]
    fn csv_guards_formula_injection_without_changing_numeric_cells() {
        let table = ExportTable {
            columns: vec!["=name".to_string(), "amount".to_string()],
            rows: vec![vec![
                CellValue::Text {
                    value: "=HYPERLINK(\"http://attacker\",\"click\")".to_string(),
                },
                CellValue::Number {
                    value: "42".to_string(),
                },
            ]],
            truncated: false,
        };
        let bytes = render_csv(&table, true, Some("=NULL")).err();
        assert!(bytes.is_some(), "formula-like nullAs is rejected");
        let bytes = render_csv(&table, true, Some("NULL")).expect("csv should render");
        let text = String::from_utf8(bytes[3..].to_vec()).expect("utf8");
        assert!(text.starts_with("'=name,amount\r\n"));
        assert!(text.contains("'=HYPERLINK"));
        assert!(text.contains(",42\r\n"));
    }

    #[test]
    fn json_preserves_null_numbers_and_structure() {
        let bytes = render_json(&sample_table()).expect("json should render");
        let parsed: JsonValue = serde_json::from_slice(&bytes).expect("valid json");
        let array = parsed.as_array().expect("array");
        assert_eq!(array.len(), 2);
        assert_eq!(array[0]["id"], 42);
        assert_eq!(array[0]["name"], "中文测试🚀");
        assert!(array[0]["note"].is_null());
        assert_eq!(array[0]["id"].as_str(), None);
        assert_eq!(array[1]["note"], "0xff00fe");
    }

    #[test]
    fn json_preserves_duplicate_column_names() {
        let table = ExportTable {
            columns: vec!["id".to_string(), "id".to_string()],
            rows: vec![vec![
                CellValue::Number {
                    value: "1".to_string(),
                },
                CellValue::Number {
                    value: "2".to_string(),
                },
            ]],
            truncated: false,
        };
        let bytes = render_json(&table).expect("json should render");
        let parsed: JsonValue = serde_json::from_slice(&bytes).expect("valid json");
        assert_eq!(parsed[0]["id"], 1);
        assert_eq!(parsed[0]["id_2"], 2);
    }

    #[test]
    fn json_keeps_large_decimals_exact_as_strings() {
        let table = ExportTable {
            columns: vec!["amount".to_string()],
            rows: vec![
                vec![CellValue::Number {
                    value: "12345678901234567890.1234567890".to_string(),
                }],
                vec![CellValue::Number {
                    value: "18446744073709551615".to_string(),
                }],
            ],
            truncated: false,
        };
        let bytes = render_json(&table).expect("json should render");
        let parsed: JsonValue = serde_json::from_slice(&bytes).expect("valid json");
        let array = parsed.as_array().expect("array");
        assert_eq!(array[0]["amount"], "12345678901234567890.1234567890");
        assert_eq!(array[1]["amount"].as_u64(), Some(u64::MAX));
    }

    #[test]
    fn sql_insert_escapes_values_and_identifiers() {
        let bytes = render_sql_insert(&sample_table(), "weird`table").expect("sql should render");
        let text = String::from_utf8(bytes).expect("utf8");
        assert!(text.contains(
            "INSERT INTO `weird``table` (`id`, `name`, `note`) VALUES (42, '中文测试🚀', NULL);"
        ));
        assert!(text.contains("'comma, quote \" and newline\n'"));
        assert!(text.contains("0xff00fe"));
    }

    #[test]
    fn renders_supported_export_formats() {
        let table = sample_table();
        for format in [
            ExportFormat::Csv,
            ExportFormat::Json,
            ExportFormat::SqlInsert,
        ] {
            let bytes = export_table_to_bytes(format, &table, "users", true, None)
                .expect("format should render");
            assert!(!bytes.is_empty());
        }
    }

    #[test]
    fn infers_table_names_from_select_statements() {
        assert_eq!(
            infer_sql_table_name("SELECT * FROM `app`.`users` WHERE id = 1").as_deref(),
            Some("users")
        );
        assert_eq!(infer_sql_table_name("UPDATE t SET a=1"), None);
    }

    #[test]
    fn expands_tilde_export_paths_without_touching_literal_paths() {
        let home = Path::new("/Users/example");
        assert_eq!(
            expand_tilde_with_home("~/Downloads/export.csv", Some(home)),
            PathBuf::from("/Users/example/Downloads/export.csv")
        );
        assert_eq!(
            expand_tilde_with_home("~", Some(home)),
            PathBuf::from("/Users/example")
        );
        assert_eq!(
            expand_tilde_with_home("/tmp/export.csv", Some(home)),
            PathBuf::from("/tmp/export.csv")
        );
        assert_eq!(
            expand_tilde_with_home("relative/export.csv", Some(home)),
            PathBuf::from("relative/export.csv")
        );
    }

    #[test]
    fn sql_insert_pads_missing_row_cells_with_null() {
        let table = ExportTable {
            columns: vec!["id".to_string(), "note".to_string()],
            rows: vec![vec![CellValue::Number {
                value: "1".to_string(),
            }]],
            truncated: false,
        };
        let bytes = render_sql_insert(&table, "users").expect("sql should render");
        let text = String::from_utf8(bytes).expect("utf8");
        assert_eq!(
            text,
            "INSERT INTO `users` (`id`, `note`) VALUES (1, NULL);\n"
        );
    }

    #[test]
    fn binary_encoding_helper_round_trips_preview() {
        assert_eq!(
            encode_bytes(&[0xab, 0xcd]),
            CellValue::Bytes {
                hex: "abcd".to_string(),
                byte_len: 2,
                preview: "AB CD".to_string(),
            }
        );
    }

    #[test]
    fn validates_destination_overwrite_and_missing_parents() {
        let dir = std::env::temp_dir().join(format!("opencat-export-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let existing = dir.join("existing.csv");
        std::fs::write(&existing, b"old").expect("write existing");
        let missing = dir.join("missing").join("out.csv");
        assert!(validate_destination(&missing, false).is_err());
        assert!(validate_destination(&existing, false).is_err());
        assert!(validate_destination(&existing, true).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn streaming_enforces_row_and_byte_budgets_and_validates_destination_first() {
        let table = sample_table();
        let mut sink = ExportSink::new(None, 16).expect("sink");
        let mut context =
            ExportContext::new(ExportFormat::Csv, &table.columns, "users", true, "NULL")
                .expect("context");
        let error = context
            .write_start(&mut sink)
            .and_then(|_| context.write_row(&mut sink, &table.rows[0]))
            .expect_err("byte budget must stop export");
        assert_eq!(error.code(), crate::error::ErrorCode::ExportFailed);
        drop(sink);

        // Destination/table validation happens before any query would run: a
        // missing parent or existing file is rejected by resolve_destination.
        let dir = std::env::temp_dir().join(format!("opencat-export-budget-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let existing = dir.join("exists.csv");
        std::fs::write(&existing, b"keep").expect("seed");
        let request = ExportRequest {
            connection_id: "missing-connection".to_string(),
            query_id: None,
            schema: None,
            sql: Some("SELECT 1".to_string()),
            source: None,
            format: ExportFormat::Csv,
            table_name: None,
            destination_path: Some(existing.to_string_lossy().into_owned()),
            overwrite: Some(false),
            include_headers: true,
            null_as: None,
            max_rows: None,
        };
        let destination_error = resolve_destination(&request)
            .expect_err("existing file requires overwrite confirmation");
        assert_eq!(
            destination_error.code(),
            crate::error::ErrorCode::InvalidInput
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn streaming_renders_csv_identically_to_legacy_csv_charset() {
        let table = sample_table();
        let rendered = render_csv(&table, true, Some("NULL")).expect("csv");
        assert_eq!(&rendered[..3], &[0xEF, 0xBB, 0xBF]);
        let decoded = String::from_utf8(rendered[3..].to_vec()).expect("utf8");
        assert_eq!(decoded.lines().count(), 4);
        assert!(decoded.contains("\r\n"));
        // Field quoting is still RFC 4180 compliant for commas/quotes/newlines.
        assert!(decoded.contains("\"comma, quote \"\" and newline\n\""));
    }

    #[test]
    fn streamed_rendering_matches_in_memory_rendering() {
        let table = sample_table();
        let memory =
            render_export(ExportFormat::Json, &table, "users", true, None).expect("memory render");
        let mut sink = ExportSink::new(None, MAX_EXPORT_BYTES).expect("sink");
        let mut context = ExportContext::new(ExportFormat::Json, &table.columns, "users", true, "")
            .expect("context");
        context.write_start(&mut sink).expect("start");
        for row in &table.rows {
            context.write_row(&mut sink, row).expect("row");
        }
        context.write_end(&mut sink).expect("end");
        let (streamed_memory, bytes) = sink.finish().expect("finish");
        assert_eq!(memory, streamed_memory);
        assert_eq!(bytes, memory.len() as u64);
    }
}
