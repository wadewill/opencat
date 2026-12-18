//! Query result export to CSV, JSON and SQL INSERT statements.
//!
//! CSV files include a UTF-8 BOM so spreadsheet applications detect Chinese
//! and emoji content correctly. All exports preserve exact string-backed
//! numerics and represent binary values as `0x<hex>`.

use std::fs;
use std::path::{Path, PathBuf};

use mysql_async::prelude::Queryable;
use serde_json::Value as JsonValue;

use crate::connection::ConnectionManager;
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{decode_cell, format_sql_literal, numeric_literal_to_json, quote_ident};
use crate::storage::atomic_write;
use crate::types::{CellValue, ExportFormat, ExportRequest, ExportResponse};

const DEFAULT_EXPORT_ROWS: u64 = 100_000;
const MAX_EXPORT_ROWS: u64 = 5_000_000;

#[derive(Debug, Clone)]
pub struct ExportTable {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
    pub truncated: bool,
}

fn cell_to_csv(cell: &CellValue, null_as: &str) -> String {
    match cell {
        CellValue::Null => null_as.to_string(),
        CellValue::Text { value } | CellValue::Json { value } => value.clone(),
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

fn cell_to_sql(cell: &CellValue) -> String {
    format_sql_literal(cell)
}

/// Renders a result table as CSV text with a UTF-8 BOM.
pub fn render_csv(
    table: &ExportTable,
    include_headers: bool,
    null_as: Option<&str>,
) -> AppResult<Vec<u8>> {
    let mut output = Vec::new();
    output.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    {
        let mut writer = csv::WriterBuilder::new()
            .terminator(csv::Terminator::CRLF)
            .from_writer(&mut output);
        let null_text = null_as.unwrap_or("");
        if include_headers {
            writer.write_record(&table.columns).map_err(|error| {
                AppError::export_failed(format!("Failed to write CSV header: {error}"))
            })?;
        }
        for row in &table.rows {
            let record: Vec<String> = row
                .iter()
                .map(|cell| cell_to_csv(cell, null_text))
                .collect();
            writer.write_record(&record).map_err(|error| {
                AppError::export_failed(format!("Failed to write CSV row: {error}"))
            })?;
        }
        writer.flush().map_err(|error| {
            AppError::export_failed(format!("Failed to flush CSV output: {error}"))
        })?;
    }
    Ok(output)
}

/// Renders a result table as a pretty-printed JSON array of objects.
pub fn render_json(table: &ExportTable) -> AppResult<Vec<u8>> {
    let mut records = Vec::with_capacity(table.rows.len());
    for row in &table.rows {
        let mut object = serde_json::Map::with_capacity(table.columns.len());
        for (index, column) in table.columns.iter().enumerate() {
            let cell = row.get(index).unwrap_or(&CellValue::Null);
            object.insert(column.clone(), cell_to_json(cell));
        }
        records.push(JsonValue::Object(object));
    }
    serde_json::to_vec_pretty(&records).map_err(|error| {
        AppError::export_failed(format!("Failed to serialize JSON export: {error}"))
    })
}

/// Renders a result table as SQL INSERT statements.
pub fn render_sql_insert(table: &ExportTable, table_name: &str) -> AppResult<Vec<u8>> {
    let quoted_table = quote_ident(table_name)?;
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
            .map(|(index, _column)| cell_to_sql(row.get(index).unwrap_or(&CellValue::Null)))
            .collect::<Vec<_>>()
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

async fn fetch_export_table(
    manager: &ConnectionManager,
    request: &ExportRequest,
) -> AppResult<ExportTable> {
    let mut conn = manager.get_conn(&request.connection_id).await?;
    if let Some(schema) = request.schema.as_deref().filter(|value| !value.is_empty()) {
        let quoted_schema = quote_ident(schema)?;
        conn.query_drop(format!("USE {quoted_schema}"))
            .await
            .map_err(|error| crate::mysql_codec::map_mysql_error(error, "query"))?;
    }

    let max_rows = request
        .max_rows
        .unwrap_or(DEFAULT_EXPORT_ROWS)
        .min(MAX_EXPORT_ROWS);
    let mut result = conn
        .query_iter(&request.sql)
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
    let mut rows = Vec::new();
    let mut truncated = false;
    while let Some(row) = result
        .next()
        .await
        .map_err(|error| crate::mysql_codec::map_mysql_error(error, "query"))?
    {
        if rows.len() as u64 >= max_rows {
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
            .collect();
        rows.push(decoded);
    }
    let _ = result.drop_result().await;
    Ok(ExportTable {
        columns: column_names,
        rows,
        truncated,
    })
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

pub async fn export_query_result_on(
    manager: &ConnectionManager,
    request: ExportRequest,
) -> AppResult<ExportResponse> {
    if request.sql.trim().is_empty() {
        return Err(AppError::invalid_input("Export SQL cannot be empty"));
    }
    let table = fetch_export_table(manager, &request).await?;
    let table_name =
        infer_sql_table_name(&request.sql).unwrap_or_else(|| "exported_rows".to_string());
    let bytes = render_export(
        request.format,
        &table,
        &table_name,
        request.include_headers,
        request.null_as.as_deref(),
    )?;

    let destination_input = request
        .destination_path
        .filter(|path| !path.trim().is_empty());
    let bytes_written = bytes.len() as u64;
    let mut destination = None;
    if let Some(path) = destination_input.as_deref() {
        let path_ref = resolve_destination_path(path);
        if let Some(parent) = path_ref.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|error| {
                    AppError::export_failed(format!(
                        "Failed to create export directory {}: {error}",
                        parent.display()
                    ))
                })?;
            }
        }
        atomic_write(&path_ref, &bytes)
            .map_err(|error| AppError::export_failed(error.message().to_string()))?;
        destination = Some(path_ref.to_string_lossy().into_owned());
    }

    let row_count = table.rows.len() as u64;
    let message = if let Some(path) = destination.as_deref() {
        format!("Exported {row_count} row(s) to {path}")
    } else {
        format!("Rendered {row_count} row(s) in memory")
    };

    Ok(ExportResponse {
        format: request.format,
        destination_path: destination,
        bytes_written,
        row_count,
        truncated: table.truncated,
        message,
    })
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
        assert!(text.contains("'comma, quote \" and newline\\n'"));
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
}
