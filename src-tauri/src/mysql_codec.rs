//! Lossless conversion between MySQL wire values and IPC `CellValue` values.
//!
//! Numeric values are always carried as exact strings, binary payloads are
//! emitted as bounded uppercase hex previews, and JSON/date values retain their
//! textual representation.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Row, Value};

use crate::error::{AppError, AppResult};
use crate::types::{CellValue, QueryColumn};

/// Truncates raw bytes to a bounded hexadecimal preview without interpreting
/// them as UTF-8, so legacy non-UTF8 payloads never panic or render as mojibake.
pub fn bytes_preview(bytes: &[u8], max_bytes: usize) -> String {
    let limit = bytes.len().min(max_bytes);
    let mut preview = Vec::with_capacity(limit * 3 + 4);
    for (index, byte) in bytes.iter().take(limit).enumerate() {
        if index > 0 {
            preview.push(b' ');
        }
        preview.push(HEX_UPPER[(byte >> 4) as usize]);
        preview.push(HEX_UPPER[(byte & 0x0f) as usize]);
    }
    if bytes.len() > limit {
        preview.extend_from_slice(" …".as_bytes());
    }
    String::from_utf8(preview).unwrap_or_default()
}

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";
const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn hex_encode_with(bytes: &[u8], table: &[u8; 16]) -> String {
    // Table-driven instead of per-byte `write!`: BLOB-heavy result sets used to
    // pay a formatting call for every single byte.
    let mut output = Vec::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(table[(byte >> 4) as usize]);
        output.push(table[(byte & 0x0f) as usize]);
    }
    // Only ASCII bytes were pushed, so this cannot fail.
    String::from_utf8(output).unwrap_or_default()
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    hex_encode_with(bytes, HEX_LOWER)
}

/// Maximum raw bytes expanded into hexadecimal for one binary cell. Larger
/// payloads are truncated in the preview/hex field to keep a single BLOB from
/// multiplying memory by two (and then again through IPC/WebView storage).
pub const MAX_ENCODED_BINARY_BYTES: usize = 256 * 1024;

/// Builds the locked binary cell representation for arbitrary bytes with a
/// bounded hex payload. `byte_len` remains the original wire length so UI can
/// distinguish a truncated preview from the true field size.
pub fn encode_bytes(bytes: &[u8]) -> CellValue {
    let encoded_len = bytes.len().min(MAX_ENCODED_BINARY_BYTES);
    let mut hex = hex_encode_lower(&bytes[..encoded_len]);
    if bytes.len() > encoded_len {
        hex.push_str("…[truncated]");
    }
    CellValue::Bytes {
        hex,
        byte_len: bytes.len(),
        preview: if bytes.len() > encoded_len {
            format!("{}…[truncated]", bytes_preview(&bytes[..encoded_len], 32))
        } else {
            bytes_preview(bytes, 32)
        },
    }
}

pub fn is_binary_column(column: &Column) -> bool {
    let column_type = column.column_type();
    if matches!(
        column_type,
        ColumnType::MYSQL_TYPE_GEOMETRY | ColumnType::MYSQL_TYPE_BIT
    ) {
        return true;
    }
    if column_type.is_numeric_type()
        || matches!(
            column_type,
            ColumnType::MYSQL_TYPE_DATE
                | ColumnType::MYSQL_TYPE_NEWDATE
                | ColumnType::MYSQL_TYPE_DATETIME
                | ColumnType::MYSQL_TYPE_DATETIME2
                | ColumnType::MYSQL_TYPE_TIMESTAMP
                | ColumnType::MYSQL_TYPE_TIMESTAMP2
                | ColumnType::MYSQL_TYPE_TIME
                | ColumnType::MYSQL_TYPE_TIME2
                | ColumnType::MYSQL_TYPE_YEAR
                | ColumnType::MYSQL_TYPE_NULL
        )
    {
        return false;
    }
    column.character_set() == 63
}

fn is_decimal_type(column: &Column) -> bool {
    matches!(
        column.column_type(),
        ColumnType::MYSQL_TYPE_DECIMAL | ColumnType::MYSQL_TYPE_NEWDECIMAL
    )
}

fn is_year_type(column: &Column) -> bool {
    matches!(column.column_type(), ColumnType::MYSQL_TYPE_YEAR)
}

fn is_boolean_column(column: &Column) -> bool {
    matches!(column.column_type(), ColumnType::MYSQL_TYPE_TINY)
        && column.column_length() == 1
        && !column.flags().contains(ColumnFlags::UNSIGNED_FLAG)
}

fn decode_integer_cell(column: &Column, value: i64) -> CellValue {
    if is_boolean_column(column) && (value == 0 || value == 1) {
        return CellValue::Bool { value: value == 1 };
    }
    CellValue::Number {
        value: value.to_string(),
    }
}

/// Decodes one wire value using MySQL column metadata.
pub fn decode_cell(value: &Value, column: &Column) -> CellValue {
    match value {
        Value::NULL => CellValue::Null,
        Value::Int(number) => decode_integer_cell(column, *number),
        Value::UInt(number) => {
            if is_boolean_column(column) && *number <= 1 {
                return CellValue::Bool {
                    value: *number == 1,
                };
            }
            CellValue::Number {
                value: number.to_string(),
            }
        }
        Value::Float(number) => CellValue::Number {
            value: format_float32(*number),
        },
        Value::Double(number) => CellValue::Number {
            value: format_float(*number),
        },
        Value::Date(year, month, day, hour, minute, second, micros) => {
            let parts = DateParts {
                year: *year,
                month: *month,
                day: *day,
                hour: *hour,
                minute: *minute,
                second: *second,
                micros: *micros,
            };
            CellValue::Text {
                value: format_date_parts(column, parts),
            }
        }
        Value::Time(negative, days, hours, minutes, seconds, micros) => {
            let total_hours = days.saturating_mul(24).saturating_add(u32::from(*hours));
            let sign = if *negative { "-" } else { "" };
            let fraction = format_fraction(*micros, column.decimals());
            let value = format!("{sign}{total_hours:02}:{minutes:02}:{seconds:02}{fraction}");
            CellValue::Text { value }
        }
        Value::Bytes(bytes) => decode_bytes(bytes, column),
    }
}

fn format_float(number: f64) -> String {
    if number.is_nan() {
        return "NaN".to_string();
    }
    if number.is_infinite() {
        return if number.is_sign_negative() {
            "-Infinity".to_string()
        } else {
            "Infinity".to_string()
        };
    }
    number.to_string()
}

fn format_float32(number: f32) -> String {
    if number.is_nan() {
        return "NaN".to_string();
    }
    if number.is_infinite() {
        return if number.is_sign_negative() {
            "-Infinity".to_string()
        } else {
            "Infinity".to_string()
        };
    }
    number.to_string()
}

struct DateParts {
    year: u16,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
    micros: u32,
}

fn format_date_parts(column: &Column, parts: DateParts) -> String {
    let DateParts {
        year,
        month,
        day,
        hour,
        minute,
        second,
        micros,
    } = parts;
    let is_date_only = matches!(
        column.column_type(),
        ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE
    );
    if is_date_only {
        format!("{year:04}-{month:02}-{day:02}")
    } else {
        let fraction = format_fraction(micros, column.decimals());
        format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}{fraction}")
    }
}

fn format_fraction(micros: u32, decimals: u8) -> String {
    if micros == 0 {
        return String::new();
    }
    let digits = format!("{micros:06}");
    let precision = usize::from(decimals.min(6));
    if precision == 0 || precision >= digits.len() {
        format!(".{digits}")
    } else {
        format!(".{}", &digits[..precision])
    }
}

fn decode_bytes(bytes: &[u8], column: &Column) -> CellValue {
    if matches!(column.column_type(), ColumnType::MYSQL_TYPE_JSON) {
        return match std::str::from_utf8(bytes) {
            Ok(text) => CellValue::Json {
                value: text.to_string(),
            },
            Err(_) => encode_bytes(bytes),
        };
    }

    if matches!(
        column.column_type(),
        ColumnType::MYSQL_TYPE_GEOMETRY | ColumnType::MYSQL_TYPE_BIT
    ) {
        return encode_bytes(bytes);
    }

    if is_decimal_type(column) || is_year_type(column) || column.column_type().is_numeric_type() {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if is_boolean_column(column) && (text == "0" || text == "1") {
                return CellValue::Bool { value: text == "1" };
            }
            return CellValue::Number {
                value: text.to_string(),
            };
        }
        return encode_bytes(bytes);
    }

    if is_binary_column(column) {
        return encode_bytes(bytes);
    }

    match std::str::from_utf8(bytes) {
        Ok(text) => CellValue::Text {
            value: text.to_string(),
        },
        Err(_) => encode_bytes(bytes),
    }
}

fn parse_bytes_hex(hex: &str) -> AppResult<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return Err(AppError::invalid_input(
            "Binary cell hex payload must have an even number of digits",
        ));
    }
    let bytes = hex.as_bytes();
    let mut output = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let (high_byte, low_byte) = match pair {
            [high, low] => (*high, *low),
            _ => {
                return Err(AppError::invalid_input(
                    "Binary cell hex payload has an invalid length",
                ))
            }
        };
        let high = hex_nibble(high_byte)?;
        let low = hex_nibble(low_byte)?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

fn hex_nibble(byte: u8) -> AppResult<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(AppError::invalid_input(
            "Binary cell hex payload contains a non-hex character",
        )),
    }
}

pub(crate) fn is_valid_numeric_literal(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut remaining = bytes;
    let Some(first) = remaining.first() else {
        return false;
    };
    if *first == b'-' {
        remaining = match remaining.get(1..) {
            Some(rest) if !rest.is_empty() => rest,
            _ => return false,
        };
    }
    let mut digits_before = 0usize;
    while let Some(byte) = remaining.first() {
        if !byte.is_ascii_digit() {
            break;
        }
        digits_before += 1;
        remaining = remaining.get(1..).unwrap_or_default();
    }
    let mut digits_after = 0usize;
    if remaining.first() == Some(&b'.') {
        remaining = remaining.get(1..).unwrap_or_default();
        while let Some(byte) = remaining.first() {
            if !byte.is_ascii_digit() {
                break;
            }
            digits_after += 1;
            remaining = remaining.get(1..).unwrap_or_default();
        }
    }
    if digits_before == 0 && digits_after == 0 {
        return false;
    }
    if matches!(remaining.first(), Some(b'e') | Some(b'E')) {
        remaining = remaining.get(1..).unwrap_or_default();
        if matches!(remaining.first(), Some(b'+') | Some(b'-')) {
            remaining = remaining.get(1..).unwrap_or_default();
        }
        let mut exponent_digits = 0usize;
        while let Some(byte) = remaining.first() {
            if !byte.is_ascii_digit() {
                break;
            }
            exponent_digits += 1;
            remaining = remaining.get(1..).unwrap_or_default();
        }
        if exponent_digits == 0 {
            return false;
        }
    }
    remaining.is_empty()
}

fn encode_numeric(value: &str) -> AppResult<Value> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_input(
            "Numeric cell value cannot be empty",
        ));
    }
    if !is_valid_numeric_literal(trimmed) {
        return Err(AppError::invalid_input(
            "Numeric cell value contains invalid characters",
        ));
    }
    if trimmed.starts_with('-') {
        if let Ok(number) = trimmed.parse::<i64>() {
            return Ok(Value::Int(number));
        }
    } else if let Ok(number) = trimmed.parse::<u64>() {
        return Ok(Value::UInt(number));
    }
    // Preserve exact DECIMAL precision by binding the lexical text instead of
    // round-tripping through binary floating point.
    Ok(Value::Bytes(trimmed.as_bytes().to_vec()))
}

/// Encodes a `CellValue` into a MySQL bind parameter.
pub fn encode_cell(cell: &CellValue) -> AppResult<Value> {
    match cell {
        CellValue::Null => Ok(Value::NULL),
        CellValue::Text { value } | CellValue::Json { value } => {
            Ok(Value::Bytes(value.as_bytes().to_vec()))
        }
        CellValue::Number { value } => encode_numeric(value),
        CellValue::Bool { value } => Ok(Value::Int(if *value { 1 } else { 0 })),
        CellValue::Bytes { hex, .. } => Ok(Value::Bytes(parse_bytes_hex(hex)?)),
    }
}

fn escape_sql_string(value: &str) -> String {
    if value.contains('\0') {
        let bytes = value.as_bytes();
        let mut output = String::with_capacity(bytes.len() * 2 + 3);
        output.push_str("CONVERT(0x");
        for byte in bytes {
            output.push_str(&format!("{byte:02x}"));
        }
        output.push_str(" USING utf8mb4)");
        return output;
    }
    let mut output = String::with_capacity(value.len() + 2);
    output.push('\'');
    for character in value.chars() {
        if character == '\'' {
            output.push_str("''");
        } else if character == '\\' {
            // With the pinned NO_BACKSLASH_ESCAPES session mode a backslash is
            // an ordinary character. Keep it literal so quotes/backslashes
            // round-trip identically in DDL previews and SQL exports.
            output.push('\\');
        } else {
            output.push(character);
        }
    }
    output.push('\'');
    output
}

/// Formats a cell as a safe SQL literal for previews and SQL exports. Returns
/// a structured error instead of silently rendering invalid payloads as NULL or
/// an empty binary literal.
pub fn try_format_sql_literal(cell: &CellValue) -> AppResult<String> {
    match cell {
        CellValue::Null => Ok("NULL".to_string()),
        CellValue::Text { value } | CellValue::Json { value } => Ok(escape_sql_string(value)),
        CellValue::Number { value } => {
            let trimmed = value.trim();
            if trimmed.is_empty() || !is_valid_numeric_literal(trimmed) {
                Err(AppError::invalid_input(
                    "Numeric cell value contains invalid characters",
                ))
            } else {
                Ok(trimmed.to_string())
            }
        }
        CellValue::Bool { value } => {
            if *value {
                Ok("1".to_string())
            } else {
                Ok("0".to_string())
            }
        }
        CellValue::Bytes { hex, .. } => match parse_bytes_hex(hex) {
            Ok(bytes) => Ok(format!("0x{}", hex_encode_lower(&bytes))),
            Err(error) => Err(error),
        },
    }
}

/// Formats a cell as a safe SQL literal for previews and SQL exports.
pub fn format_sql_literal(cell: &CellValue) -> String {
    try_format_sql_literal(cell).unwrap_or_else(|_| "NULL".to_string())
}

/// Validates and backtick-quotes a MySQL identifier.
pub fn quote_ident(name: &str) -> AppResult<String> {
    if name.is_empty() {
        return Err(AppError::invalid_input("MySQL identifier cannot be empty"));
    }
    if name.contains('\0') {
        return Err(AppError::invalid_input(
            "MySQL identifier cannot contain NUL bytes",
        ));
    }
    Ok(format!("`{}`", name.replace('`', "``")))
}

/// Maps a driver error to a stable IPC error while preserving MySQL metadata.
pub fn map_mysql_error(error: mysql_async::Error, default_kind: &'static str) -> AppError {
    match error {
        mysql_async::Error::Server(server) => match default_kind {
            "connection" => AppError::connection_failed(
                server.message.clone(),
                Some(u32::from(server.code)),
                Some(server.state),
            ),
            _ => AppError::query_failed(
                server.message.clone(),
                Some(u32::from(server.code)),
                Some(server.state),
            ),
        },
        other => {
            let message = other.to_string();
            if default_kind == "connection" {
                AppError::connection_failed(message, None, None)
            } else {
                AppError::query_failed(message, None, None)
            }
        }
    }
}

/// Converts a wire column into the IPC `QueryColumn` shape.
pub fn query_column_from_column(column: &Column) -> QueryColumn {
    let name = column.name_str().into_owned();
    let table = column.table_str().into_owned();
    let schema = column.schema_str().into_owned();
    let flags = column.flags();
    QueryColumn {
        column_type: column_type_name(column).to_string(),
        data_type: raw_data_type(column),
        nullable: !flags.contains(ColumnFlags::NOT_NULL_FLAG),
        is_primary_key: flags.contains(ColumnFlags::PRI_KEY_FLAG),
        is_unsigned: flags.contains(ColumnFlags::UNSIGNED_FLAG),
        is_binary: is_binary_column(column),
        comment: None,
        table: if table.is_empty() { None } else { Some(table) },
        schema: if schema.is_empty() {
            None
        } else {
            Some(schema)
        },
        name,
    }
}

/// Column comments change only through DDL, so they are cached briefly. Without
/// the cache every result set paid one extra round trip per referenced table
/// (a five-table join meant five extra queries, repeated for every statement of
/// a script).
const COMMENT_CACHE_TTL: Duration = Duration::from_secs(300);
const COMMENT_CACHE_CAPACITY: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CommentKey {
    connection_id: String,
    schema: String,
    table: String,
}

struct CachedComments {
    fetched_at: Instant,
    comments: Arc<HashMap<String, String>>,
}

fn comment_cache() -> &'static StdMutex<HashMap<CommentKey, CachedComments>> {
    static CACHE: OnceLock<StdMutex<HashMap<CommentKey, CachedComments>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn with_comment_cache<T>(
    operation: impl FnOnce(&mut HashMap<CommentKey, CachedComments>) -> T,
) -> T {
    let mut cache = match comment_cache().lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            eprintln!("OpenCat: column-comment cache lock was poisoned; clearing cache state");
            let mut guard = poisoned.into_inner();
            guard.clear();
            comment_cache().clear_poison();
            guard
        }
    };
    operation(&mut cache)
}

fn cached_comments(key: &CommentKey) -> Option<Arc<HashMap<String, String>>> {
    with_comment_cache(|cache| {
        cache
            .get(key)
            .filter(|entry| entry.fetched_at.elapsed() < COMMENT_CACHE_TTL)
            .map(|entry| Arc::clone(&entry.comments))
    })
}

fn store_comments(key: CommentKey, comments: HashMap<String, String>) {
    with_comment_cache(|cache| {
        let now = Instant::now();
        if cache.len() >= COMMENT_CACHE_CAPACITY {
            cache.retain(|_, entry| now.duration_since(entry.fetched_at) < COMMENT_CACHE_TTL);
        }
        while !cache.contains_key(&key) && cache.len() >= COMMENT_CACHE_CAPACITY {
            let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.fetched_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            cache.remove(&oldest);
        }
        cache.insert(
            key,
            CachedComments {
                fetched_at: now,
                comments: Arc::new(comments),
            },
        );
        while cache.len() > COMMENT_CACHE_CAPACITY {
            let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.fetched_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            cache.remove(&oldest);
        }
        debug_assert!(cache.len() <= COMMENT_CACHE_CAPACITY);
    });
}

/// Drops all cached column comments belonging to one connection scope. Called
/// when a connection is disconnected/edited/deleted so stale metadata cannot
/// survive a profile replacement.
pub fn clear_column_comment_cache_for_connection(connection_id: &str) {
    with_comment_cache(|cache| {
        cache.retain(|key, _| key.connection_id != connection_id);
    });
}

/// Drops cached comments for one table. Must be called after DDL that can
/// change `COLUMN_COMMENT` so the next result set reflects the new value.
/// The compatibility API invalidates this table across all connections because
/// older callers do not have a connection dimension.
pub fn invalidate_column_comment_cache(schema: &str, table: &str) {
    with_comment_cache(|cache| {
        cache.retain(|key, _| !(key.schema == schema && key.table == table));
    });
}

/// Enriches result columns with optional column comments from
/// `INFORMATION_SCHEMA.COLUMNS`. Expressions/aliases without a backing table
/// are left untouched, and empty comments are normalized to `None`.
///
/// All uncached tables are resolved with a single round trip instead of one
/// query per table.
pub async fn attach_column_comments(
    conn: &mut mysql_async::Conn,
    wire_columns: &[Column],
    query_columns: &mut [QueryColumn],
) -> AppResult<()> {
    const LEGACY_CONNECTION_SCOPE: &str = "__legacy_unscoped__";
    attach_column_comments_for_connection(
        LEGACY_CONNECTION_SCOPE,
        conn,
        wire_columns,
        query_columns,
    )
    .await
}

/// Connection-scoped variant: production query execution passes the manager's
/// `connection_id` so two profiles pointing at different MySQL instances can
/// never share same-named schema/table comments.
pub async fn attach_column_comments_for_connection(
    connection_id: &str,
    conn: &mut mysql_async::Conn,
    wire_columns: &[Column],
    query_columns: &mut [QueryColumn],
) -> AppResult<()> {
    if wire_columns.is_empty() || query_columns.is_empty() {
        return Ok(());
    }

    let mut targets = Vec::with_capacity(wire_columns.len());
    for column in wire_columns {
        let schema = column.schema_str().into_owned();
        let table = column.table_str().into_owned();
        if schema.trim().is_empty() || table.trim().is_empty() {
            targets.push(None);
            continue;
        }
        let original = column.org_name_str().into_owned();
        let name = if original.trim().is_empty() {
            column.name_str().into_owned()
        } else {
            original
        };
        targets.push(Some((schema, table, name)));
    }

    let table_names = targets
        .iter()
        .filter_map(|target| {
            target
                .as_ref()
                .map(|(schema, table, _)| (schema.clone(), table.clone()))
        })
        .collect::<std::collections::BTreeSet<_>>();

    let mut comments: BTreeMap<(String, String, String), String> = BTreeMap::new();
    let mut missing: Vec<CommentKey> = Vec::new();
    for (schema, table) in table_names {
        let key = CommentKey {
            connection_id: connection_id.to_string(),
            schema,
            table,
        };
        match cached_comments(&key) {
            Some(entry) => {
                let table = key.table.clone();
                for (name, comment) in entry.iter() {
                    comments.insert(
                        (key.schema.clone(), table.clone(), name.clone()),
                        comment.clone(),
                    );
                }
            }
            None => missing.push(key),
        }
    }

    if !missing.is_empty() {
        // One statement for every uncached table: `WHERE (a AND b) OR (c AND d)`.
        let predicate = missing
            .iter()
            .map(|_| "(TABLE_SCHEMA = ? AND TABLE_NAME = ?)")
            .collect::<Vec<_>>()
            .join(" OR ");
        let sql = format!(
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_COMMENT \
             FROM INFORMATION_SCHEMA.COLUMNS WHERE {predicate}"
        );
        let params = missing
            .iter()
            .flat_map(|key| {
                [
                    Value::from(key.schema.as_str()),
                    Value::from(key.table.as_str()),
                ]
            })
            .collect::<Vec<Value>>();

        let mut fetched: HashMap<CommentKey, HashMap<String, String>> = HashMap::new();
        let mut result = conn
            .exec_iter(sql, params)
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
        while let Some(row) = result
            .next()
            .await
            .map_err(|error| map_mysql_error(error, "query"))?
        {
            let Some(comment) = row_text(&row, "COLUMN_COMMENT").filter(|value| !value.is_empty())
            else {
                continue;
            };
            let (Some(schema), Some(table), Some(name)) = (
                row_text(&row, "TABLE_SCHEMA"),
                row_text(&row, "TABLE_NAME"),
                row_text(&row, "COLUMN_NAME"),
            ) else {
                continue;
            };
            let key = CommentKey {
                connection_id: connection_id.to_string(),
                schema: schema.clone(),
                table: table.clone(),
            };
            comments.insert((schema, table, name.clone()), comment.clone());
            fetched.entry(key).or_default().insert(name, comment);
        }
        let _ = result.drop_result().await;

        // Cache every requested table, including ones that have no comments, so
        // a comment-less table does not trigger a query on every result set.
        for key in missing {
            let entry = fetched.remove(&key).unwrap_or_default();
            store_comments(key, entry);
        }
    }

    for (index, target) in targets.into_iter().enumerate() {
        let Some((schema, table, name)) = target else {
            continue;
        };
        let Some(column) = query_columns.get_mut(index) else {
            continue;
        };
        if let Some(comment) = comments.get(&(schema, table, name)) {
            column.comment = Some(comment.clone());
        }
    }
    Ok(())
}

pub fn column_type_name(column: &Column) -> &'static str {
    match column.column_type() {
        ColumnType::MYSQL_TYPE_DECIMAL => "decimal",
        ColumnType::MYSQL_TYPE_TINY => "tinyint",
        ColumnType::MYSQL_TYPE_SHORT => "smallint",
        ColumnType::MYSQL_TYPE_LONG => "int",
        ColumnType::MYSQL_TYPE_FLOAT => "float",
        ColumnType::MYSQL_TYPE_DOUBLE => "double",
        ColumnType::MYSQL_TYPE_NULL => "null",
        ColumnType::MYSQL_TYPE_TIMESTAMP => "timestamp",
        ColumnType::MYSQL_TYPE_LONGLONG => "bigint",
        ColumnType::MYSQL_TYPE_INT24 => "mediumint",
        ColumnType::MYSQL_TYPE_DATE => "date",
        ColumnType::MYSQL_TYPE_TIME => "time",
        ColumnType::MYSQL_TYPE_DATETIME => "datetime",
        ColumnType::MYSQL_TYPE_YEAR => "year",
        ColumnType::MYSQL_TYPE_NEWDATE => "date",
        ColumnType::MYSQL_TYPE_VARCHAR => "varchar",
        ColumnType::MYSQL_TYPE_BIT => "bit",
        ColumnType::MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        ColumnType::MYSQL_TYPE_DATETIME2 => "datetime",
        ColumnType::MYSQL_TYPE_TIME2 => "time",
        ColumnType::MYSQL_TYPE_TYPED_ARRAY => "typed_array",
        ColumnType::MYSQL_TYPE_VECTOR => "vector",
        ColumnType::MYSQL_TYPE_UNKNOWN => "unknown",
        ColumnType::MYSQL_TYPE_JSON => "json",
        ColumnType::MYSQL_TYPE_NEWDECIMAL => "decimal",
        ColumnType::MYSQL_TYPE_ENUM => "enum",
        ColumnType::MYSQL_TYPE_SET => "set",
        ColumnType::MYSQL_TYPE_TINY_BLOB => "tinyblob",
        ColumnType::MYSQL_TYPE_MEDIUM_BLOB => "mediumblob",
        ColumnType::MYSQL_TYPE_LONG_BLOB => "longblob",
        ColumnType::MYSQL_TYPE_BLOB => "blob",
        ColumnType::MYSQL_TYPE_VAR_STRING => "varchar",
        ColumnType::MYSQL_TYPE_STRING => "char",
        ColumnType::MYSQL_TYPE_GEOMETRY => "geometry",
    }
}

fn raw_data_type(column: &Column) -> String {
    let raw = column_type_name(column).to_string();
    if is_binary_column(column) {
        match column.column_type() {
            ColumnType::MYSQL_TYPE_BLOB
            | ColumnType::MYSQL_TYPE_TINY_BLOB
            | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
            | ColumnType::MYSQL_TYPE_LONG_BLOB => return "blob".to_string(),
            ColumnType::MYSQL_TYPE_STRING | ColumnType::MYSQL_TYPE_VAR_STRING => {
                return "binary".to_string();
            }
            ColumnType::MYSQL_TYPE_VARCHAR => return "varbinary".to_string(),
            _ => {}
        }
    }
    raw
}

/// Decodes a wire row into IPC cells.
pub fn decode_row(row: &Row) -> Vec<CellValue> {
    row.columns_ref()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let value = row.as_ref(index).unwrap_or(&Value::NULL);
            decode_cell(value, column)
        })
        .collect()
}

/// Reads a cell from an `INFORMATION_SCHEMA` row by column name.
///
/// Only the requested cell is decoded. The previous implementation decoded the
/// entire row into `Vec<CellValue>` and then dropped all but one element, which
/// made metadata reads quadratic in the number of columns.
pub fn row_text(row: &Row, column_name: &str) -> Option<String> {
    let index = row
        .columns_ref()
        .iter()
        .position(|column| column.name_str() == column_name)?;
    let column = row.columns_ref().get(index)?;
    let value = row.as_ref(index).unwrap_or(&Value::NULL);
    match decode_cell(value, column) {
        CellValue::Text { value } | CellValue::Json { value } => Some(value),
        CellValue::Number { value } => Some(value),
        CellValue::Bool { value } => Some(if value { "1" } else { "0" }.to_string()),
        CellValue::Bytes { hex, .. } => Some(hex),
        CellValue::Null => None,
    }
}

/// Reads an integer cell from an `INFORMATION_SCHEMA` row by column name.
pub fn row_u64(row: &Row, column_name: &str) -> Option<u64> {
    row_text(row, column_name).and_then(|value| value.parse::<u64>().ok())
}

/// Reads a boolean-ish integer cell from an `INFORMATION_SCHEMA` row.
pub fn row_bool(row: &Row, column_name: &str) -> bool {
    row_text(row, column_name).is_some_and(|value| {
        value == "1" || value.eq_ignore_ascii_case("YES") || value.eq_ignore_ascii_case("true")
    })
}

/// Converts a validated numeric literal to a JSON number without losing exact
/// values. Integers that fit JSON's signed/unsigned ranges remain numbers;
/// arbitrary-precision decimals and out-of-range integers stay strings.
pub fn numeric_literal_to_json(value: &str) -> serde_json::Value {
    let trimmed = value.trim();
    if let Ok(integer) = trimmed.parse::<i64>() {
        return serde_json::Value::Number(integer.into());
    }
    if let Ok(unsigned) = trimmed.parse::<u64>() {
        return serde_json::Value::Number(unsigned.into());
    }
    if is_valid_numeric_literal(trimmed) {
        if let Ok(float) = trimmed.parse::<f64>() {
            if float.is_finite() && float.to_string() == trimmed {
                if let Some(number) = serde_json::Number::from_f64(float) {
                    return serde_json::Value::Number(number);
                }
            }
        }
    }
    serde_json::Value::String(value.to_string())
}

/// Builds a `Column` with metadata for unit tests.
#[cfg(test)]
fn test_column(column_type: ColumnType, charset: u16, length: u32) -> Column {
    Column::new(column_type)
        .with_name(b"value")
        .with_character_set(charset)
        .with_column_length(length)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::CellValue;

    #[test]
    fn encodes_non_utf8_bytes_without_loss() {
        let encoded = encode_bytes(&[0xff, 0x00, 0xfe]);
        assert_eq!(
            encoded,
            CellValue::Bytes {
                hex: "ff00fe".to_string(),
                byte_len: 3,
                preview: "FF 00 FE".to_string(),
            }
        );
    }

    #[test]
    fn decodes_null_and_exact_numeric_values() {
        let numeric = test_column(ColumnType::MYSQL_TYPE_LONGLONG, 63, 20);
        assert_eq!(decode_cell(&Value::NULL, &numeric), CellValue::Null);
        assert_eq!(
            decode_cell(&Value::Int(i64::MIN), &numeric),
            CellValue::Number {
                value: i64::MIN.to_string()
            }
        );
        assert_eq!(
            decode_cell(&Value::UInt(u64::MAX), &numeric),
            CellValue::Number {
                value: u64::MAX.to_string()
            }
        );

        let decimal = test_column(ColumnType::MYSQL_TYPE_NEWDECIMAL, 63, 65);
        assert_eq!(
            decode_cell(
                &Value::Bytes(b"12345678901234567890.1234567890".to_vec()),
                &decimal
            ),
            CellValue::Number {
                value: "12345678901234567890.1234567890".to_string()
            }
        );
    }

    #[test]
    fn decodes_json_dates_and_times() {
        let json_col = test_column(ColumnType::MYSQL_TYPE_JSON, 45, 0);
        assert_eq!(
            decode_cell(&Value::Bytes(br#"{"a":1}"#.to_vec()), &json_col),
            CellValue::Json {
                value: r#"{"a":1}"#.to_string()
            }
        );

        let date_col = test_column(ColumnType::MYSQL_TYPE_DATE, 63, 0);
        assert_eq!(
            decode_cell(&Value::Date(2026, 12, 18, 0, 0, 0, 0), &date_col),
            CellValue::Text {
                value: "2026-12-18".to_string()
            }
        );

        let datetime_col = test_column(ColumnType::MYSQL_TYPE_DATETIME, 63, 0);
        assert_eq!(
            decode_cell(&Value::Date(2026, 12, 18, 9, 8, 7, 123456), &datetime_col),
            CellValue::Text {
                value: "2026-12-18 09:08:07.123456".to_string()
            }
        );

        let time_col = test_column(ColumnType::MYSQL_TYPE_TIME, 63, 0);
        assert_eq!(
            decode_cell(&Value::Time(true, 2, 3, 4, 5, 600000), &time_col),
            CellValue::Text {
                value: "-51:04:05.600000".to_string()
            }
        );

        let timestamp_col = test_column(ColumnType::MYSQL_TYPE_TIMESTAMP, 63, 0);
        assert_eq!(
            decode_cell(&Value::Date(2026, 12, 18, 23, 59, 58, 0), &timestamp_col),
            CellValue::Text {
                value: "2026-12-18 23:59:58".to_string()
            }
        );

        let float_col = test_column(ColumnType::MYSQL_TYPE_FLOAT, 63, 0);
        assert_eq!(
            decode_cell(&Value::Float(1.5_f32), &float_col),
            CellValue::Number {
                value: "1.5".to_string()
            }
        );
    }

    #[test]
    fn respects_fractional_second_precision_from_column_metadata() {
        let time_millis = Column::new(ColumnType::MYSQL_TYPE_TIME)
            .with_name(b"time_val")
            .with_character_set(63)
            .with_decimals(3);
        assert_eq!(
            decode_cell(&Value::Time(false, 0, 12, 34, 56, 789_000), &time_millis),
            CellValue::Text {
                value: "12:34:56.789".to_string()
            }
        );

        let datetime_micros = Column::new(ColumnType::MYSQL_TYPE_DATETIME)
            .with_name(b"dt_val")
            .with_character_set(63)
            .with_decimals(6);
        assert_eq!(
            decode_cell(
                &Value::Date(2026, 12, 18, 23, 59, 58, 123_456),
                &datetime_micros
            ),
            CellValue::Text {
                value: "2026-12-18 23:59:58.123456".to_string()
            }
        );

        let datetime_zero = Column::new(ColumnType::MYSQL_TYPE_DATETIME)
            .with_name(b"dt_val")
            .with_character_set(63)
            .with_decimals(0);
        assert_eq!(
            decode_cell(&Value::Date(2026, 12, 18, 9, 8, 7, 0), &datetime_zero),
            CellValue::Text {
                value: "2026-12-18 09:08:07".to_string()
            }
        );
    }

    #[test]
    fn distinguishes_utf8_text_blob_from_binary_blob() {
        let text_col = test_column(ColumnType::MYSQL_TYPE_BLOB, 45, 0);
        let payload = "中文测试🚀𠀀".as_bytes().to_vec();
        assert_eq!(
            decode_cell(&Value::Bytes(payload.clone()), &text_col),
            CellValue::Text {
                value: "中文测试🚀𠀀".to_string()
            }
        );

        let binary_col = test_column(ColumnType::MYSQL_TYPE_BLOB, 63, 0);
        assert_eq!(
            decode_cell(&Value::Bytes(payload), &binary_col),
            encode_bytes("中文测试🚀𠀀".as_bytes())
        );

        let invalid = vec![0xff, 0xfe, 0x00, 0x80];
        assert_eq!(
            decode_cell(&Value::Bytes(invalid.clone()), &text_col),
            encode_bytes(&invalid)
        );
    }

    #[test]
    fn temporal_columns_are_not_misclassified_as_binary() {
        for column_type in [
            ColumnType::MYSQL_TYPE_DATE,
            ColumnType::MYSQL_TYPE_DATETIME,
            ColumnType::MYSQL_TYPE_TIMESTAMP,
            ColumnType::MYSQL_TYPE_TIME,
        ] {
            let column = test_column(column_type, 63, 0);
            assert!(!is_binary_column(&column));
        }
        assert!(is_binary_column(&test_column(
            ColumnType::MYSQL_TYPE_BLOB,
            63,
            0
        )));
    }

    #[test]
    fn decodes_tiny_boolean_only_when_clearly_boolean() {
        let bool_col = test_column(ColumnType::MYSQL_TYPE_TINY, 63, 1);
        assert_eq!(
            decode_cell(&Value::Bytes(b"1".to_vec()), &bool_col),
            CellValue::Bool { value: true }
        );
        let false_col = test_column(ColumnType::MYSQL_TYPE_TINY, 63, 1);
        assert_eq!(
            decode_cell(&Value::Bytes(b"0".to_vec()), &false_col),
            CellValue::Bool { value: false }
        );
        assert_eq!(
            decode_cell(&Value::Int(1), &bool_col),
            CellValue::Bool { value: true }
        );
        assert_eq!(
            decode_cell(&Value::UInt(0), &bool_col),
            CellValue::Bool { value: false }
        );
    }

    #[test]
    fn quotes_identifiers_and_rejects_invalid_input() {
        assert_eq!(quote_ident("normal").ok().as_deref(), Some("`normal`"));
        assert_eq!(
            quote_ident("weird`name").ok().as_deref(),
            Some("`weird``name`")
        );
        assert!(quote_ident("").is_err());
        assert!(quote_ident("bad\0name").is_err());
        assert_eq!(
            quote_ident("x`; DROP TABLE users; --").ok().as_deref(),
            Some("`x``; DROP TABLE users; --`")
        );
    }

    #[test]
    fn encodes_and_formats_sql_literals() {
        let text = CellValue::Text {
            value: "O'Reilly 中文 🚀".to_string(),
        };
        assert_eq!(format_sql_literal(&text), "'O''Reilly 中文 🚀'");
        assert_eq!(format_sql_literal(&CellValue::Null), "NULL");
        assert_eq!(format_sql_literal(&CellValue::Bool { value: true }), "1");
        assert_eq!(
            decode_cell(
                &encode_cell(&text).expect("encode"),
                &test_column(ColumnType::MYSQL_TYPE_VAR_STRING, 45, 0)
            ),
            text
        );
    }

    #[test]
    fn escape_sql_string_is_safe_for_quotes_backslashes_newlines_nul_and_literal_null() {
        // With NO_BACKSLASH_ESCAPES pinned, double quotes are the only string
        // escape and backslashes remain literal.
        let tricky = CellValue::Text {
            value: "O'Reilly \\ C:\\temp\nline".to_string(),
        };
        assert_eq!(
            try_format_sql_literal(&tricky).expect("literal"),
            "'O''Reilly \\ C:\\temp\nline'"
        );
        let literal_null = CellValue::Text {
            value: "NULL".to_string(),
        };
        assert_eq!(
            try_format_sql_literal(&literal_null).expect("literal"),
            "'NULL'",
            "the text NULL must never collapse into SQL NULL"
        );
        let with_nul = CellValue::Text {
            value: "a\0b".to_string(),
        };
        assert_eq!(
            try_format_sql_literal(&with_nul).expect("nul literal"),
            "CONVERT(0x610062 USING utf8mb4)"
        );
        let bad_hex = CellValue::Bytes {
            hex: "abc".to_string(),
            byte_len: 1,
            preview: "AB".to_string(),
        };
        assert!(try_format_sql_literal(&bad_hex).is_err());
    }

    #[test]
    fn binds_decimals_exactly_and_rejects_malformed_numbers() {
        let decimal = CellValue::Number {
            value: "12345678901234567890.1234567890".to_string(),
        };
        assert_eq!(
            encode_cell(&decimal).ok(),
            Some(Value::Bytes(b"12345678901234567890.1234567890".to_vec()))
        );
        assert_eq!(
            encode_cell(&CellValue::Number {
                value: "-42".to_string()
            })
            .ok(),
            Some(Value::Int(-42))
        );
        assert_eq!(
            encode_cell(&CellValue::Number {
                value: "18446744073709551615".to_string()
            })
            .ok(),
            Some(Value::UInt(u64::MAX))
        );
        for bad in ["12abc", "1; DROP TABLE users", "1e", ".", ""] {
            let cell = CellValue::Number {
                value: bad.to_string(),
            };
            assert!(encode_cell(&cell).is_err(), "expected error for {bad}");
        }
        let invalid = CellValue::Number {
            value: "1; DROP TABLE users".to_string(),
        };
        assert_eq!(format_sql_literal(&invalid), "NULL");
    }
    #[test]
    fn encodes_large_binary_values_as_bounded_preview() {
        let payload = vec![0xab; MAX_ENCODED_BINARY_BYTES + 99];
        let encoded = encode_bytes(&payload);
        let CellValue::Bytes {
            hex,
            byte_len,
            preview,
        } = encoded
        else {
            panic!("expected binary cell");
        };
        assert_eq!(byte_len, payload.len());
        assert!(hex.ends_with("…[truncated]"));
        assert!(hex.len() < payload.len() * 2);
        assert!(preview.ends_with("…[truncated]"));
        assert!(preview.len() < 256);

        let small = encode_bytes(&[0x00, 0xff]);
        assert_eq!(
            small,
            CellValue::Bytes {
                hex: "00ff".to_string(),
                byte_len: 2,
                preview: "00 FF".to_string(),
            }
        );
    }

    #[test]
    fn comment_cache_is_connection_scoped_and_bounded() {
        let connection_a = format!("cache-a-{}", uuid::Uuid::new_v4());
        let connection_b = format!("cache-b-{}", uuid::Uuid::new_v4());
        let key_a = CommentKey {
            connection_id: connection_a.clone(),
            schema: "app".to_string(),
            table: "users".to_string(),
        };
        let key_b = CommentKey {
            connection_id: connection_b.clone(),
            schema: "app".to_string(),
            table: "users".to_string(),
        };
        store_comments(
            key_a.clone(),
            HashMap::from([("name".to_string(), "A".to_string())]),
        );
        store_comments(
            key_b.clone(),
            HashMap::from([("name".to_string(), "B".to_string())]),
        );
        let first = cached_comments(&key_a).expect("cached A");
        let second = cached_comments(&key_a).expect("cached A again");
        assert!(
            Arc::ptr_eq(&first, &second),
            "cache reads must share an Arc"
        );
        assert_eq!(first.get("name").map(String::as_str), Some("A"));
        assert_eq!(
            cached_comments(&key_b).and_then(|entry| entry.get("name").cloned()),
            Some("B".to_string())
        );

        for index in 0..600 {
            store_comments(
                CommentKey {
                    connection_id: format!("cap-{index}"),
                    schema: "app".to_string(),
                    table: format!("table_{index}"),
                },
                HashMap::new(),
            );
        }
        assert!(with_comment_cache(|cache| cache.len()) <= COMMENT_CACHE_CAPACITY);

        clear_column_comment_cache_for_connection(&connection_a);
        assert!(cached_comments(&key_a).is_none());
        clear_column_comment_cache_for_connection(&connection_b);

        // Poisoning the cache lock must clear the potentially inconsistent
        // state and allow subsequent reads/writes instead of propagating panic.
        let _ = std::thread::spawn(|| {
            let _guard = comment_cache().lock().expect("cache lock");
            panic!("intentionally poison cache lock for test");
        })
        .join();
        assert!(cached_comments(&key_a).is_none());
        store_comments(
            key_a.clone(),
            HashMap::from([("name".to_string(), "after-poison".to_string())]),
        );
        assert_eq!(
            cached_comments(&key_a).and_then(|entry| entry.get("name").cloned()),
            Some("after-poison".to_string())
        );
        clear_column_comment_cache_for_connection(&connection_a);
    }
}
