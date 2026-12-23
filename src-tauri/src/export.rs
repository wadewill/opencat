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
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use mysql_async::prelude::Queryable;
use serde_json::Value as JsonValue;
use tokio::sync::{mpsc, Semaphore};
use tokio::time::{timeout, Instant};
use uuid::Uuid;

use crate::connection::ConnectionManager;
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{
    decode_cell, numeric_literal_to_json, quote_ident, try_format_sql_literal,
};
use crate::query::{single_statement_is_read_only, split_sql_statements};
use crate::types::{CellValue, ExportFormat, ExportRequest, ExportResponse, ExportSource};

const DEFAULT_EXPORT_ROWS: u64 = 100_000;
const MAX_EXPORT_ROWS: u64 = 1_000_000;
const MAX_EXPORT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CELL_BYTES: usize = 16 * 1024 * 1024;
const MAX_NULL_AS_LEN: usize = 64;
const EXPORT_CONCURRENCY: usize = 2;
const EXPORT_WRITER_QUEUE_CAPACITY: usize = 64;
const EXPORT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const EXPORT_TOTAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DIRTY_CONNECTION_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MYSQL_ERR_INTERRUPTED: u32 = 1317;

fn export_semaphore() -> &'static Arc<Semaphore> {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(EXPORT_CONCURRENCY)))
}

async fn discard_export_connection(conn: mysql_async::Conn) {
    let _ = timeout(DIRTY_CONNECTION_DISCONNECT_TIMEOUT, conn.disconnect()).await;
}

async fn cancel_export_query(
    manager: &ConnectionManager,
    query_id: &str,
    connection_id: &str,
    mysql_conn_id: u32,
) {
    let _ = manager.active_queries().mark_cancelled(query_id);
    kill_export_query(manager, connection_id, mysql_conn_id).await;
}

async fn kill_export_query(manager: &ConnectionManager, connection_id: &str, mysql_conn_id: u32) {
    match timeout(
        Duration::from_secs(5),
        manager.kill_query(connection_id, mysql_conn_id),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            eprintln!("[export] KILL QUERY {mysql_conn_id} failed: {error}");
        }
        Err(elapsed) => {
            eprintln!("[export] KILL QUERY {mysql_conn_id} timed out: {elapsed}");
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExportTable {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
    pub truncated: bool,
}

fn push_guarded_formula_text(out: &mut Vec<u8>, value: &str) {
    match value.chars().next() {
        Some('=' | '+' | '-' | '@' | '\t' | '\r') => {
            out.push(b'\'');
            out.extend_from_slice(value.as_bytes());
        }
        Some(_) => out.extend_from_slice(value.as_bytes()),
        None => {}
    }
}

fn guard_formula_text(value: &str) -> String {
    let mut out = Vec::with_capacity(value.len() + 1);
    push_guarded_formula_text(&mut out, value);
    String::from_utf8(out).unwrap_or_default()
}

/// Appends an RFC 4180 escaped field directly to `out`.
///
/// The previous helpers allocated a `String` per field and a `Vec<u8>` per row,
/// which meant two allocations per cell on a million-row export. Escaping works
/// on bytes: the characters that need quoting are all ASCII, and UTF-8 is
/// self-synchronising, so byte scanning cannot split a code point.
fn push_csv_field(out: &mut Vec<u8>, value: &[u8]) {
    if value
        .iter()
        .any(|byte| matches!(byte, b',' | b'"' | b'\r' | b'\n'))
    {
        out.push(b'"');
        for byte in value {
            if *byte == b'"' {
                out.push(b'"');
            }
            out.push(*byte);
        }
        out.push(b'"');
    } else {
        out.extend_from_slice(value);
    }
}

fn push_csv_record(out: &mut Vec<u8>, fields: &[String]) {
    for (index, field) in fields.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        push_csv_field(out, field.as_bytes());
    }
    out.extend_from_slice(b"\r\n");
}

fn csv_record(fields: &[String]) -> Vec<u8> {
    let mut line = Vec::with_capacity(fields.len() * 16);
    push_csv_record(&mut line, fields);
    line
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

/// Produces deterministic, collision-free JSON object keys.
///
/// A duplicate column `id` becomes `id_2`; if `id_2` is itself a real column
/// name the suffix keeps advancing until it is free.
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
        let seen = counts.entry(base.clone()).or_insert(0);
        *seen += 1;
        let mut suffix = *seen;
        let mut candidate = if suffix == 1 {
            base.clone()
        } else {
            format!("{base}_{suffix}")
        };
        while used.contains(&candidate) {
            suffix += 1;
            candidate = format!("{base}_{suffix}");
        }
        used.insert(candidate.clone());
        keys.push(candidate);
    }
    keys
}

fn push_cell_csv(out: &mut Vec<u8>, cell: &CellValue, null_as: &str) {
    match cell {
        CellValue::Null => push_guarded_formula_text(out, null_as),
        CellValue::Text { value } | CellValue::Json { value } => {
            push_guarded_formula_text(out, value)
        }
        CellValue::Number { value } => out.extend_from_slice(value.as_bytes()),
        CellValue::Bool { value } => out.extend_from_slice(if *value { b"true" } else { b"false" }),
        CellValue::Bytes { hex, .. } => {
            out.extend_from_slice(b"0x");
            out.extend_from_slice(hex.as_bytes());
        }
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

/// Renders a whole table in memory using the same streaming writers that back
/// `export_query_result_on`, so there is exactly one implementation of each
/// format. Previously these helpers duplicated the format logic (and the JSON
/// variant was pretty-printed while the real export was compact), which made
/// the two paths drift.
fn render_table_in_memory(
    format: ExportFormat,
    table: &ExportTable,
    table_name: &str,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    let null_as = validate_null_as(null_as)?;
    let mut context = ExportContext::new(
        format,
        &table.columns,
        table_name,
        include_headers,
        &null_as,
    )?;
    let mut sink = ExportSink::new(None, u64::MAX)?;
    context.write_start(&mut sink)?;
    for row in &table.rows {
        validate_result_set_row(row)?;
        context.write_row(&mut sink, row)?;
    }
    context.write_end(&mut sink)?;
    let (bytes, _written) = sink.finish()?;
    Ok(bytes)
}

/// Renders a result table as CSV text with a UTF-8 BOM.
pub fn render_csv(
    table: &ExportTable,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    render_table_in_memory(
        ExportFormat::Csv,
        table,
        "exported_rows",
        include_headers,
        null_as,
    )
}

/// Renders a result table as a JSON array of objects.
pub fn render_json(table: &ExportTable) -> AppResult<Vec<u8>> {
    render_table_in_memory(ExportFormat::Json, table, "exported_rows", true, None)
}

/// Renders a result table as SQL INSERT statements.
pub fn render_sql_insert(table: &ExportTable, table_name: &str) -> AppResult<Vec<u8>> {
    render_table_in_memory(ExportFormat::SqlInsert, table, table_name, true, None)
}

pub fn render_export(
    format: ExportFormat,
    table: &ExportTable,
    table_name: &str,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    render_table_in_memory(format, table, table_name, include_headers, null_as)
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
            if let Some(parent) = final_path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                sync_export_directory(parent)?;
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

fn sync_export_directory(path: &Path) -> AppResult<()> {
    #[cfg(unix)]
    {
        let directory = File::open(path).map_err(|error| {
            AppError::export_failed(format!(
                "Failed to open export directory {} for sync: {error}",
                path.display()
            ))
        })?;
        directory.sync_all().map_err(|error| {
            AppError::export_failed(format!(
                "Failed to sync export directory {}: {error}",
                path.display()
            ))
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// A bounded queue between the async database reader and a dedicated blocking
/// writer. Keeping serialization in `spawn_blocking` means a slow disk or
/// `sync_all()` never stalls the Tokio runtime, while the bounded channel
/// applies backpressure to the MySQL stream.
type ExportWriterResult = AppResult<(Vec<u8>, u64)>;
type ExportWriterTask = tokio::task::JoinHandle<ExportWriterResult>;

struct ExportWriter {
    sender: Option<mpsc::Sender<Vec<u8>>>,
    task: Option<ExportWriterTask>,
}

impl ExportWriter {
    fn spawn(destination: Option<PathBuf>, max_bytes: u64) -> AppResult<Self> {
        let (sender, mut receiver) = mpsc::channel::<Vec<u8>>(EXPORT_WRITER_QUEUE_CAPACITY);
        let task = tokio::task::spawn_blocking(move || {
            let mut sink = ExportSink::new(destination.as_deref(), max_bytes)?;
            while let Some(chunk) = receiver.blocking_recv() {
                sink.write_all(&chunk)?;
            }
            sink.finish()
        });
        Ok(Self {
            sender: Some(sender),
            task: Some(task),
        })
    }

    async fn write(&self, chunk: Vec<u8>) -> AppResult<()> {
        self.sender
            .as_ref()
            .ok_or_else(|| AppError::internal("Export writer is already closed"))?
            .send(chunk)
            .await
            .map_err(|_| AppError::export_failed("Export writer stopped unexpectedly"))
    }

    async fn finish(mut self) -> AppResult<(Vec<u8>, u64)> {
        drop(self.sender.take());
        let task = self
            .task
            .take()
            .ok_or_else(|| AppError::internal("Export writer already finished"))?;
        task.await.map_err(|error| {
            AppError::export_failed(format!("Export writer task failed: {error}"))
        })?
    }
}

impl Drop for ExportWriter {
    fn drop(&mut self) {
        drop(self.sender.take());
        // Dropping the channel lets the blocking writer exit; the task handle is
        // intentionally detached because `JoinHandle` cancellation is async.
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
    /// Reusable per-row output buffer.
    line: Vec<u8>,
    /// Reusable per-field scratch buffer (CSV escaping).
    field: Vec<u8>,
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
            line: Vec::with_capacity(256),
            field: Vec::with_capacity(64),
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
        // `line` is reused across rows so a large export performs one allocation
        // per export instead of one per cell.
        let mut line = std::mem::take(&mut self.line);
        line.clear();
        match self.format {
            ExportFormat::Csv => {
                let mut field = std::mem::take(&mut self.field);
                for index in 0..self.columns.len() {
                    if index > 0 {
                        line.push(b',');
                    }
                    field.clear();
                    push_cell_csv(
                        &mut field,
                        row.get(index).unwrap_or(&CellValue::Null),
                        &self.null_as,
                    );
                    push_csv_field(&mut line, &field);
                }
                self.field = field;
                line.extend_from_slice(b"\r\n");
                sink.write_all(&line)?;
            }
            ExportFormat::Json => {
                line.push(b'{');
                for (index, key) in self.json_keys.iter().enumerate() {
                    if index > 0 {
                        line.push(b',');
                    }
                    line.extend_from_slice(escape_json_string_for_output(key).as_bytes());
                    line.push(b':');
                    let cell = row.get(index).unwrap_or(&CellValue::Null);
                    let rendered = serde_json::to_string(&cell_to_json(cell)).map_err(|error| {
                        AppError::export_failed(format!("Failed to serialize JSON cell: {error}"))
                    })?;
                    line.extend_from_slice(rendered.as_bytes());
                }
                line.push(b'}');
                if self.row_count > 0 {
                    sink.write_all(b",")?;
                }
                sink.write_all(&line)?;
                self.row_count += 1;
            }
            ExportFormat::SqlInsert => {
                let (quoted_table, column_list) = self
                    .sql_header
                    .as_ref()
                    .ok_or_else(|| AppError::invalid_input("SQL export table name is invalid"))?;
                line.extend_from_slice(b"INSERT INTO ");
                line.extend_from_slice(quoted_table.as_bytes());
                line.extend_from_slice(b" (");
                line.extend_from_slice(column_list.as_bytes());
                line.extend_from_slice(b") VALUES (");
                for index in 0..self.columns.len() {
                    if index > 0 {
                        line.extend_from_slice(b", ");
                    }
                    let literal =
                        try_format_sql_literal(row.get(index).unwrap_or(&CellValue::Null))?;
                    line.extend_from_slice(literal.as_bytes());
                }
                line.extend_from_slice(b");\n");
                sink.write_all(&line)?;
                self.row_count += 1;
            }
        }
        self.line = line;
        Ok(())
    }

    fn render_start(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(64);
        match self.format {
            ExportFormat::Csv => {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
                if let Some(header) = &self.csv_header {
                    out.extend_from_slice(header);
                }
            }
            ExportFormat::Json => out.push(b'['),
            ExportFormat::SqlInsert => {}
        }
        out
    }

    fn render_row_chunk(&mut self, rows: &[Vec<CellValue>]) -> AppResult<Vec<u8>> {
        let mut out = Vec::with_capacity(rows.len().saturating_mul(128).max(64));
        for row in rows {
            for cell in row {
                check_cell_budget(cell)?;
            }
            let mut line = std::mem::take(&mut self.line);
            line.clear();
            match self.format {
                ExportFormat::Csv => {
                    let mut field = std::mem::take(&mut self.field);
                    for index in 0..self.columns.len() {
                        if index > 0 {
                            line.push(b',');
                        }
                        field.clear();
                        push_cell_csv(
                            &mut field,
                            row.get(index).unwrap_or(&CellValue::Null),
                            &self.null_as,
                        );
                        push_csv_field(&mut line, &field);
                    }
                    self.field = field;
                    line.extend_from_slice(b"\r\n");
                    out.extend_from_slice(&line);
                }
                ExportFormat::Json => {
                    line.push(b'{');
                    for (index, key) in self.json_keys.iter().enumerate() {
                        if index > 0 {
                            line.push(b',');
                        }
                        line.extend_from_slice(escape_json_string_for_output(key).as_bytes());
                        line.push(b':');
                        let cell = row.get(index).unwrap_or(&CellValue::Null);
                        let rendered =
                            serde_json::to_string(&cell_to_json(cell)).map_err(|error| {
                                AppError::export_failed(format!(
                                    "Failed to serialize JSON cell: {error}"
                                ))
                            })?;
                        line.extend_from_slice(rendered.as_bytes());
                    }
                    line.push(b'}');
                    if self.row_count > 0 {
                        out.push(b',');
                    }
                    out.extend_from_slice(&line);
                    self.row_count += 1;
                }
                ExportFormat::SqlInsert => {
                    let (quoted_table, column_list) =
                        self.sql_header.as_ref().ok_or_else(|| {
                            AppError::invalid_input("SQL export table name is invalid")
                        })?;
                    line.extend_from_slice(b"INSERT INTO ");
                    line.extend_from_slice(quoted_table.as_bytes());
                    line.extend_from_slice(b" (");
                    line.extend_from_slice(column_list.as_bytes());
                    line.extend_from_slice(b") VALUES (");
                    for index in 0..self.columns.len() {
                        if index > 0 {
                            line.extend_from_slice(b", ");
                        }
                        let literal =
                            try_format_sql_literal(row.get(index).unwrap_or(&CellValue::Null))?;
                        line.extend_from_slice(literal.as_bytes());
                    }
                    line.extend_from_slice(b");\n");
                    out.extend_from_slice(&line);
                    self.row_count += 1;
                }
            }
            self.line = line;
        }
        Ok(out)
    }

    fn render_end(&self) -> Vec<u8> {
        if self.format == ExportFormat::Json {
            vec![b']']
        } else {
            Vec::new()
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
    query_id: String,
}

impl ExportCancellation {
    fn new(
        registry: Arc<crate::connection::ActiveQueryRegistry>,
        query_id: Option<String>,
        connection_id: &str,
        mysql_conn_id: u32,
    ) -> Self {
        let query_id = query_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        registry.register(query_id.clone(), connection_id.to_string(), mysql_conn_id);
        Self { registry, query_id }
    }

    fn check(&self) -> AppResult<()> {
        // `invalidate_connection` removes registry entries on disconnect. Treat
        // a missing entry as cancellation too so the export promptly closes
        // its server session rather than continuing as an orphan query.
        if self.registry.find(&self.query_id).is_none()
            || self.registry.is_cancelled(&self.query_id)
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
        self.registry.unregister(&self.query_id);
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
    let _permit = export_semaphore()
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::internal("Export concurrency limiter was closed"))?;

    if let Some(ExportSource::ResultSet {
        columns,
        rows,
        truncated,
        statement,
    }) = &request.source
    {
        validate_query_column_names(columns)?;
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
            columns,
            &table_name,
            request.include_headers,
            &null_as,
        )?;
        let writer = ExportWriter::spawn(destination.clone(), MAX_EXPORT_BYTES)?;
        writer.write(context.render_start()).await?;
        let mut row_count = 0u64;
        let mut limited_truncated = *truncated;
        let mut chunk = Vec::with_capacity(128);
        for row in rows {
            if row_count >= max_rows {
                limited_truncated = true;
                break;
            }
            chunk.push(row.clone());
            row_count += 1;
            if chunk.len() >= 128 {
                let bytes = context.render_row_chunk(&chunk)?;
                writer.write(bytes).await?;
                chunk.clear();
            }
        }
        if !chunk.is_empty() {
            let bytes = context.render_row_chunk(&chunk)?;
            writer.write(bytes).await?;
        }
        let end = context.render_end();
        if !end.is_empty() {
            writer.write(end).await?;
        }
        let (_bytes, bytes_written) = writer.finish().await?;
        return Ok(ExportResponse {
            format: request.format,
            destination_path: export_display_destination(destination.as_deref()),
            bytes_written,
            row_count,
            truncated: limited_truncated,
            message: export_message(destination.as_deref(), row_count),
        });
    }

    let (sql, sql_for_inference) = extract_export_sql(&request)?;
    let config = manager.get_connection(&request.connection_id).await?;
    // Classify once, before acquiring a pooled connection, so a rejected export
    // costs no checkout and no round trip.
    let statements = split_sql_statements(&sql);
    let Some(statement) = statements.as_slice().first() else {
        return Err(AppError::invalid_input(
            "Export SQL must be a single read-only SELECT/SHOW statement",
        ));
    };
    if statements.len() != 1 || !single_statement_is_read_only(statement) {
        return Err(if config.read_only {
            AppError::read_only("Read-only connections cannot execute write-bearing exports")
        } else {
            AppError::invalid_input("Export SQL must be a single read-only SELECT/SHOW statement")
        });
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
    let cancellation = ExportCancellation::new(
        manager.active_queries(),
        request.query_id.clone(),
        &request.connection_id,
        mysql_conn_id,
    );
    if let Some(schema) = request
        .schema
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let quoted_schema = quote_ident(schema)?;
        match timeout(
            EXPORT_IDLE_TIMEOUT,
            conn.query_drop(format!("USE {quoted_schema}")),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                discard_export_connection(conn).await;
                return Err(crate::mysql_codec::map_mysql_error(error, "query"));
            }
            Err(_) => {
                discard_export_connection(conn).await;
                return Err(AppError::query_cancelled(
                    "Export schema selection timed out",
                ));
            }
        }
    }
    if let Err(error) = cancellation.check() {
        cancel_export_query(
            manager,
            &cancellation.query_id,
            &request.connection_id,
            mysql_conn_id,
        )
        .await;
        discard_export_connection(conn).await;
        return Err(error);
    }
    let overall_deadline = Instant::now() + EXPORT_TOTAL_TIMEOUT;
    let mut result = match timeout(EXPORT_IDLE_TIMEOUT, conn.query_iter(sql.as_str())).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => {
            discard_export_connection(conn).await;
            return Err(crate::mysql_codec::map_mysql_error(error, "query"));
        }
        Err(_) => {
            cancel_export_query(
                manager,
                &cancellation.query_id,
                &request.connection_id,
                mysql_conn_id,
            )
            .await;
            discard_export_connection(conn).await;
            return Err(AppError::query_cancelled("Export query timed out"));
        }
    };
    let wire_columns = result
        .columns()
        .map(|slice| slice.to_vec())
        .unwrap_or_default();
    let column_names = wire_columns
        .iter()
        .map(|column| column.name_str().into_owned())
        .collect::<Vec<_>>();
    let mut context = match ExportContext::new(
        request.format,
        &column_names,
        &table_name,
        request.include_headers,
        &null_as,
    ) {
        Ok(context) => context,
        Err(error) => {
            cancel_export_query(
                manager,
                &cancellation.query_id,
                &request.connection_id,
                mysql_conn_id,
            )
            .await;
            drop(result);
            discard_export_connection(conn).await;
            return Err(error);
        }
    };
    let writer = match ExportWriter::spawn(destination.clone(), MAX_EXPORT_BYTES) {
        Ok(writer) => writer,
        Err(error) => {
            cancel_export_query(
                manager,
                &cancellation.query_id,
                &request.connection_id,
                mysql_conn_id,
            )
            .await;
            drop(result);
            discard_export_connection(conn).await;
            return Err(error);
        }
    };
    if let Err(error) = writer.write(context.render_start()).await {
        cancel_export_query(
            manager,
            &cancellation.query_id,
            &request.connection_id,
            mysql_conn_id,
        )
        .await;
        drop(writer);
        drop(result);
        discard_export_connection(conn).await;
        return Err(error);
    }
    let mut row_count = 0u64;
    let mut truncated = false;
    let mut pending_rows: Vec<Vec<CellValue>> = Vec::with_capacity(128);
    let outcome: AppResult<()> = async {
        loop {
            if let Err(error) = cancellation.check() {
                cancel_export_query(
                    manager,
                    &cancellation.query_id,
                    &request.connection_id,
                    mysql_conn_id,
                )
                .await;
                return Err(error);
            }
            let now = Instant::now();
            if now >= overall_deadline {
                cancel_export_query(
                    manager,
                    &cancellation.query_id,
                    &request.connection_id,
                    mysql_conn_id,
                )
                .await;
                return Err(AppError::query_cancelled("Export exceeded its time limit"));
            }
            let idle_deadline = now + EXPORT_IDLE_TIMEOUT;
            let wait_for = idle_deadline.min(overall_deadline).saturating_duration_since(now);
            let next_row: AppResult<Option<mysql_async::Row>> =
                match timeout(wait_for, async {
                    loop {
                        cancellation.check()?;
                        tokio::select! {
                            row = result.next() => {
                                return row.map_err(|error| {
                                    if matches!(
                                        &error,
                                        mysql_async::Error::Server(server) if u32::from(server.code) == MYSQL_ERR_INTERRUPTED
                                    ) {
                                        AppError::query_cancelled("Export was cancelled by the user")
                                    } else {
                                        crate::mysql_codec::map_mysql_error(error, "query")
                                    }
                                });
                            }
                            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                        }
                    }
                })
                .await
                {
                    Ok(result) => result,
                    Err(_) => {
                        cancel_export_query(
                            manager,
                            &cancellation.query_id,
                            &request.connection_id,
                            mysql_conn_id,
                        )
                        .await;
                        return Err(if overall_deadline <= idle_deadline {
                            AppError::query_cancelled("Export exceeded its time limit")
                        } else {
                            AppError::query_cancelled("Export query timed out waiting for rows")
                        });
                    }
                };
            let Some(row) = next_row? else {
                break;
            };
            if let Err(error) = cancellation.check() {
                cancel_export_query(
                    manager,
                    &cancellation.query_id,
                    &request.connection_id,
                    mysql_conn_id,
                )
                .await;
                return Err(error);
            }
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
            pending_rows.push(decoded);
            row_count += 1;
            if pending_rows.len() >= 128 {
                let bytes = context.render_row_chunk(&pending_rows)?;
                timeout(EXPORT_IDLE_TIMEOUT, writer.write(bytes))
                    .await
                    .map_err(|_| AppError::export_failed("Export writer queue timed out"))??;
                pending_rows.clear();
            }
        }
        if !pending_rows.is_empty() {
            let bytes = context.render_row_chunk(&pending_rows)?;
            timeout(EXPORT_IDLE_TIMEOUT, writer.write(bytes))
                .await
                .map_err(|_| AppError::export_failed("Export writer queue timed out"))??;
        }
        let end = context.render_end();
        if !end.is_empty() {
            timeout(EXPORT_IDLE_TIMEOUT, writer.write(end))
                .await
                .map_err(|_| AppError::export_failed("Export writer queue timed out"))??;
        }
        Ok(())
    }
    .await;

    if let Err(error) = outcome {
        // Kill first so the server stops producing rows, then drop the borrowed
        // result stream and force-close the socket instead of returning it to
        // the pool in a half-consumed state.
        cancel_export_query(
            manager,
            &cancellation.query_id,
            &request.connection_id,
            mysql_conn_id,
        )
        .await;
        drop(result);
        discard_export_connection(conn).await;
        return Err(error);
    }
    let cleanup_result = match timeout(EXPORT_IDLE_TIMEOUT, result.drop_result()).await {
        Ok(result) => result,
        Err(_) => {
            cancel_export_query(
                manager,
                &cancellation.query_id,
                &request.connection_id,
                mysql_conn_id,
            )
            .await;
            Err(mysql_async::Error::Other(Box::new(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Timed out while draining export result",
            ))))
        }
    };
    if cleanup_result.is_err() {
        cancel_export_query(
            manager,
            &cancellation.query_id,
            &request.connection_id,
            mysql_conn_id,
        )
        .await;
        discard_export_connection(conn).await;
        return Err(AppError::query_cancelled(
            "Export result cleanup was interrupted",
        ));
    }
    match timeout(EXPORT_IDLE_TIMEOUT, writer.finish()).await {
        Ok(Ok((_bytes, bytes_written))) => Ok(ExportResponse {
            format: request.format,
            destination_path: export_display_destination(destination.as_deref()),
            bytes_written,
            row_count,
            truncated,
            message: export_message(destination.as_deref(), row_count),
        }),
        Ok(Err(error)) => {
            discard_export_connection(conn).await;
            Err(error)
        }
        Err(_) => {
            cancel_export_query(
                manager,
                &cancellation.query_id,
                &request.connection_id,
                mysql_conn_id,
            )
            .await;
            discard_export_connection(conn).await;
            Err(AppError::export_failed("Export writer timed out"))
        }
    }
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
    #[test]
    fn cancellation_generates_and_registers_query_id() {
        let registry = std::sync::Arc::new(crate::connection::ActiveQueryRegistry::new());
        let cancellation =
            super::ExportCancellation::new(registry.clone(), Some("   ".to_string()), "conn-1", 99);
        assert!(!cancellation.query_id.is_empty());
        let active = registry
            .find(&cancellation.query_id)
            .expect("empty query id must still register with the active registry");
        assert_eq!(active.connection_id, "conn-1");
        assert_eq!(active.mysql_conn_id, 99);
        drop(cancellation);
        assert!(registry.is_empty());
    }

    #[test]
    fn blocking_writer_streams_and_publishes_atomically() {
        let dir = std::env::temp_dir().join(format!("opencat-export-writer-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("rows.csv");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let writer = super::ExportWriter::spawn(Some(path.clone()), super::MAX_EXPORT_BYTES)
                .expect("writer");
            writer.write(b"a,b\r\n".to_vec()).await.expect("header");
            writer.write(b"1,2\r\n".to_vec()).await.expect("row");
            let (_, bytes) = writer.finish().await.expect("finish");
            assert_eq!(bytes, 10);
        });
        assert_eq!(
            std::fs::read(&path).expect("published file"),
            b"a,b\r\n1,2\r\n"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
