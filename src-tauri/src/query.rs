//! SQL execution, cancellation and result-set production.
//!
//! Scripts are split on statement boundaries only outside quoted strings,
//! quoted identifiers and SQL comments. Cancellation is cooperative and also
//! issues `KILL QUERY <mysql_conn_id>` through a second pooled connection.

use std::time::Instant;

use chrono::Utc;
use mysql_async::prelude::Queryable;
use mysql_async::Column;
use tokio::time::{timeout, Duration};
use uuid::Uuid;

use crate::connection::{ActiveQueryRegistry, ConnectionManager};
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{decode_row, map_mysql_error};
use crate::types::{
    MultiQueryRequest, MultiQueryResponse, QueryColumn, QueryHistoryItem, QueryResultSet,
};

const DEFAULT_MAX_ROWS: u32 = 10_000;
const MAX_MAX_ROWS: u32 = 1_000_000;
const MYSQL_ERR_INTERRUPTED: u32 = 1317;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Backtick,
    LineComment,
    HashComment,
    BlockComment,
}

/// Splits a SQL script into executable statements without splitting inside
/// strings, quoted identifiers, or comments.
pub fn split_sql_statements(sql: &str) -> Vec<String> {
    let mut statements = Vec::new();
    let mut current = String::new();
    let mut state = ScanState::Normal;
    let mut chars = sql.chars().peekable();

    while let Some(character) = chars.next() {
        match state {
            ScanState::Normal => match character {
                '\'' => {
                    current.push(character);
                    state = ScanState::SingleQuote;
                }
                '"' => {
                    current.push(character);
                    state = ScanState::DoubleQuote;
                }
                '`' => {
                    current.push(character);
                    state = ScanState::Backtick;
                }
                '#' => {
                    current.push(character);
                    state = ScanState::HashComment;
                }
                '-' if chars.peek() == Some(&'-') => {
                    current.push(character);
                    current.push(chars.next().unwrap_or('-'));
                    if chars
                        .peek()
                        .map_or(true, |next| next.is_whitespace() || next.is_control())
                    {
                        state = ScanState::LineComment;
                    }
                }
                '/' if chars.peek() == Some(&'*') => {
                    current.push(character);
                    current.push(chars.next().unwrap_or('*'));
                    state = ScanState::BlockComment;
                }
                ';' => {
                    let trimmed = current.trim();
                    if !trimmed.is_empty() {
                        statements.push(trimmed.to_string());
                    }
                    current.clear();
                }
                _ => current.push(character),
            },
            ScanState::SingleQuote => {
                current.push(character);
                if character == '\\' {
                    if let Some(escaped) = chars.next() {
                        current.push(escaped);
                    }
                } else if character == '\'' {
                    if chars.peek() == Some(&'\'') {
                        current.push(chars.next().unwrap_or('\''));
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::DoubleQuote => {
                current.push(character);
                if character == '\\' {
                    if let Some(escaped) = chars.next() {
                        current.push(escaped);
                    }
                } else if character == '"' {
                    if chars.peek() == Some(&'"') {
                        current.push(chars.next().unwrap_or('"'));
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::Backtick => {
                current.push(character);
                if character == '`' {
                    if chars.peek() == Some(&'`') {
                        current.push(chars.next().unwrap_or('`'));
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::LineComment => {
                current.push(character);
                if character == '\n' {
                    state = ScanState::Normal;
                }
            }
            ScanState::HashComment => {
                current.push(character);
                if character == '\n' {
                    state = ScanState::Normal;
                }
            }
            ScanState::BlockComment => {
                current.push(character);
                if character == '*' && chars.peek() == Some(&'/') {
                    current.push(chars.next().unwrap_or('/'));
                    state = ScanState::Normal;
                }
            }
        }
    }

    let trailing = current.trim();
    if !trailing.is_empty() {
        statements.push(trailing.to_string());
    }
    statements
}

fn strip_leading_comments(statement: &str) -> &str {
    let mut remaining = statement.trim_start();
    loop {
        if let Some(after_dashes) = remaining.strip_prefix("--") {
            let is_comment = after_dashes
                .chars()
                .next()
                .map_or(true, |next| next.is_whitespace() || next.is_control());
            if is_comment {
                remaining = match remaining.split_once('\n') {
                    Some((_, rest)) => rest,
                    None => "",
                };
                remaining = remaining.trim_start();
                continue;
            }
        }
        if remaining.starts_with('#') {
            remaining = match remaining.split_once('\n') {
                Some((_, rest)) => rest,
                None => "",
            };
            remaining = remaining.trim_start();
            continue;
        }
        if remaining.starts_with("/*") {
            remaining = match remaining.split_once("*/") {
                Some((_, rest)) => rest,
                None => "",
            };
            remaining = remaining.trim_start();
            continue;
        }
        return remaining;
    }
}

/// Reports whether a statement is safe to execute for a read-only profile.
pub fn is_read_only_statement(statement: &str) -> bool {
    let trimmed = strip_leading_comments(statement).trim_start();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.starts_with('(') {
        return is_read_only_statement(trimmed.trim_start_matches('('));
    }
    let keyword: String = trimmed
        .chars()
        .take_while(|character| character.is_ascii_alphabetic() || *character == '_')
        .collect::<String>()
        .to_ascii_uppercase();
    let allowed = matches!(
        keyword.as_str(),
        "SELECT"
            | "SHOW"
            | "DESCRIBE"
            | "DESC"
            | "EXPLAIN"
            | "SET"
            | "USE"
            | "START"
            | "BEGIN"
            | "COMMIT"
            | "ROLLBACK"
            | "SAVEPOINT"
            | "RELEASE"
    );
    if allowed {
        return true;
    }
    if keyword == "WITH" {
        return with_statement_is_read_only(trimmed);
    }
    false
}

fn with_statement_is_read_only(statement: &str) -> bool {
    let upper = statement.to_ascii_uppercase();
    if upper.contains("INSERT ")
        || upper.contains("UPDATE ")
        || upper.contains("DELETE ")
        || upper.contains("REPLACE ")
        || upper.contains("CREATE ")
        || upper.contains("DROP ")
        || upper.contains("ALTER ")
        || upper.contains("TRUNCATE ")
        || upper.contains("GRANT ")
        || upper.contains("REVOKE ")
        || upper.contains("CALL ")
    {
        return false;
    }
    upper.contains("SELECT") || upper.contains("SHOW")
}

#[derive(Debug, Clone)]
struct StatementOutcome {
    result: QueryResultSet,
}

fn map_query_error(
    error: mysql_async::Error,
    registry: &ActiveQueryRegistry,
    query_id: &str,
) -> AppError {
    let interrupted = matches!(
        &error,
        mysql_async::Error::Server(server) if u32::from(server.code) == MYSQL_ERR_INTERRUPTED
    );
    if registry.is_cancelled(query_id) || interrupted {
        AppError::query_cancelled("Query was cancelled by the user")
    } else {
        map_mysql_error(error, "query")
    }
}

async fn execute_single_statement(
    conn: &mut mysql_async::Conn,
    registry: &ActiveQueryRegistry,
    query_id: &str,
    statement: &str,
    max_rows: u64,
) -> AppResult<StatementOutcome> {
    if registry.is_cancelled(query_id) {
        return Err(AppError::query_cancelled("Query was cancelled by the user"));
    }

    let started = Instant::now();
    let mut result = conn
        .query_iter(statement)
        .await
        .map_err(|error| map_query_error(error, registry, query_id))?;

    let columns = result
        .columns()
        .map(|slice| {
            slice
                .iter()
                .map(query_column_from_column)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut rows: Vec<Vec<crate::types::CellValue>> = Vec::new();
    let mut truncated = false;

    if !columns.is_empty() {
        while let Some(row) = result
            .next()
            .await
            .map_err(|error| map_query_error(error, registry, query_id))?
        {
            if registry.is_cancelled(query_id) {
                let _ = result.drop_result().await;
                return Err(AppError::query_cancelled("Query was cancelled by the user"));
            }
            if rows.len() as u64 >= max_rows {
                truncated = true;
                break;
            }
            rows.push(decode_row(&row));
        }
    }

    let affected_rows = if columns.is_empty() {
        result.affected_rows()
    } else {
        0
    };
    let last_insert_id = if columns.is_empty() {
        result.last_insert_id().map(|value| value.to_string())
    } else {
        None
    };
    let warnings = result.warnings();
    // `drop_result` may fail after a cancellation/kill because the server has
    // already closed the pending stream; the primary cancellation result must
    // not be masked by that cleanup error.
    let _ = result.drop_result().await;
    let execution_time_ms = started.elapsed().as_millis() as u64;
    let row_count = rows.len() as u64;
    Ok(StatementOutcome {
        result: QueryResultSet {
            columns,
            rows,
            row_count,
            affected_rows,
            last_insert_id,
            execution_time_ms,
            warnings: if warnings == 0 {
                Vec::new()
            } else {
                vec![format!("{warnings} warning(s) reported by MySQL")]
            },
            statement: Some(statement.to_string()),
            truncated,
        },
    })
}

fn query_column_from_column(column: &Column) -> QueryColumn {
    crate::mysql_codec::query_column_from_column(column)
}

struct QueryGuard {
    registry: std::sync::Arc<ActiveQueryRegistry>,
    query_id: String,
}

impl Drop for QueryGuard {
    fn drop(&mut self) {
        self.registry.unregister(&self.query_id);
    }
}

pub async fn execute_multi_query_on(
    manager: &ConnectionManager,
    request: MultiQueryRequest,
) -> AppResult<MultiQueryResponse> {
    if request.query_id.trim().is_empty() {
        return Err(AppError::invalid_input("queryId cannot be empty"));
    }
    let statements = split_sql_statements(&request.sql);
    if statements.is_empty() {
        return Err(AppError::invalid_input(
            "SQL script contains no executable statements",
        ));
    }

    let started_all = Instant::now();
    let config = manager.get_connection(&request.connection_id).await?;
    let mut conn = manager.get_conn(&request.connection_id).await?;
    let mysql_conn_id = conn.id();
    let registry = manager.active_queries();
    let _guard = QueryGuard {
        registry: registry.clone(),
        query_id: request.query_id.clone(),
    };
    let _cancel_flag = registry.register(
        request.query_id.clone(),
        request.connection_id.clone(),
        mysql_conn_id,
    );

    let max_rows = request
        .max_rows
        .map(u64::from)
        .unwrap_or(u64::from(DEFAULT_MAX_ROWS))
        .min(u64::from(MAX_MAX_ROWS));

    if let Some(database) = request
        .schema
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        let quoted = crate::mysql_codec::quote_ident(database)?;
        conn.query_drop(format!("USE {quoted}"))
            .await
            .map_err(|error| map_query_error(error, &registry, &request.query_id))?;
    }
    let read_only_blocked = config.read_only
        && statements
            .iter()
            .any(|statement| !is_read_only_statement(statement));
    if read_only_blocked {
        let error = AppError::query_failed(
            "Connection is configured as read-only; write statements are blocked",
            None,
            None,
        );
        record_query_history(
            manager,
            &request,
            started_all.elapsed().as_millis() as u64,
            0,
            Some(&error),
        )
        .await;
        return Err(error);
    }

    let timeout_ms = request.timeout_ms.filter(|value| *value > 0);
    let mut results = Vec::with_capacity(statements.len());
    let mut primary_error: Option<AppError> = None;

    for statement in &statements {
        if registry.is_cancelled(&request.query_id) {
            primary_error = Some(AppError::query_cancelled("Query was cancelled by the user"));
            break;
        }
        let execution =
            execute_single_statement(&mut conn, &registry, &request.query_id, statement, max_rows);
        let outcome = match timeout_ms {
            Some(ms) => match timeout(Duration::from_millis(ms), execution).await {
                Ok(result) => result,
                Err(_) => {
                    let _ = manager
                        .kill_query(&request.connection_id, mysql_conn_id)
                        .await;
                    Err(AppError::query_cancelled(
                        "Query timed out and was cancelled",
                    ))
                }
            },
            None => execution.await,
        };
        match outcome {
            Ok(outcome) => results.push(outcome.result),
            Err(error) => {
                if matches!(error, AppError::QueryCancelled(_)) {
                    let _ = manager
                        .kill_query(&request.connection_id, mysql_conn_id)
                        .await;
                }
                primary_error = Some(error);
                break;
            }
        }
    }

    let total_execution_time_ms = started_all.elapsed().as_millis() as u64;
    let row_count: u64 = results.iter().map(|result| result.row_count).sum();
    record_query_history(
        manager,
        &request,
        total_execution_time_ms,
        row_count,
        primary_error.as_ref(),
    )
    .await;

    if let Some(error) = primary_error {
        return Err(error);
    }

    Ok(MultiQueryResponse {
        query_id: request.query_id,
        results,
        total_execution_time_ms,
    })
}

async fn record_query_history(
    manager: &ConnectionManager,
    request: &MultiQueryRequest,
    duration_ms: u64,
    row_count: u64,
    error: Option<&AppError>,
) {
    if let Err(_error) = manager
        .storage()
        .record_history(QueryHistoryItem {
            id: Uuid::new_v4().to_string(),
            connection_id: request.connection_id.clone(),
            schema: request.schema.clone(),
            sql: request.sql.clone(),
            executed_at: Utc::now().to_rfc3339(),
            duration_ms,
            row_count,
            success: error.is_none(),
            error_message: error.map(|error| error.message().to_string()),
        })
        .await
    {
        // History persistence must never make a successful query fail.
    }
}

pub async fn cancel_query_on(
    manager: &ConnectionManager,
    connection_id: String,
    query_id: String,
) -> AppResult<()> {
    let active = manager
        .active_queries()
        .find(&query_id)
        .ok_or_else(|| AppError::not_found(format!("No active query '{query_id}' was found")))?;
    if !connection_id.is_empty() && active.connection_id != connection_id {
        return Err(AppError::invalid_input(
            "Active query belongs to a different connection",
        ));
    }
    let cancelled = manager
        .active_queries()
        .mark_cancelled(&query_id)
        .ok_or_else(|| AppError::not_found(format!("No active query '{query_id}' was found")))?;
    match manager
        .kill_query(&cancelled.connection_id, cancelled.mysql_conn_id)
        .await
    {
        Ok(()) => Ok(()),
        Err(error) if error.mysql_errno() == Some(1094) => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_multi_statement_scripts_and_preserves_semicolons_in_quotes() {
        let sql = "SELECT 'a;b' AS semi; SELECT \"c;d\"; SELECT `weird;name` FROM t;";
        let statements = split_sql_statements(sql);
        assert_eq!(statements.len(), 3);
        assert!(statements[0].contains("'a;b'"));
        assert!(statements[1].contains("\"c;d\""));
        assert!(statements[2].contains("`weird;name`"));
    }

    #[test]
    fn splits_comments_and_escaped_quotes_without_splitting_inside() {
        let sql = "-- comment; still comment\nSELECT 'it\\'s; ok', 'two''s; ok'; # hash; comment\n/* block; comment */ SELECT '中文测试🚀';";
        let statements = split_sql_statements(sql);
        assert_eq!(statements.len(), 2);
        assert!(statements[0].contains("it\\'s; ok"));
        assert!(statements[0].contains("two''s; ok"));
        assert!(statements[0].contains("-- comment; still comment"));
        assert!(statements[1].contains("中文测试🚀"));
        assert!(statements[1].contains("/* block; comment */"));
    }

    #[test]
    fn treats_double_dash_without_whitespace_as_operator() {
        let statements = split_sql_statements("SELECT 1--2; SELECT 3;");
        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0], "SELECT 1--2");
        assert_eq!(statements[1], "SELECT 3");
    }

    #[test]
    fn handles_utf8_and_trailing_semicolons() {
        let statements = split_sql_statements("SELECT '中文🚀'; ; SELECT '𠀀';  ");
        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0], "SELECT '中文🚀'");
        assert_eq!(statements[1], "SELECT '𠀀'");
    }

    #[test]
    fn classifies_read_only_statements() {
        assert!(is_read_only_statement("SELECT 1"));
        assert!(is_read_only_statement("-- note\nSHOW TABLES"));
        assert!(!is_read_only_statement("DELETE FROM users"));
        assert!(!is_read_only_statement("/* note */ UPDATE t SET a=1"));
        assert!(is_read_only_statement(
            "WITH recent AS (SELECT * FROM users) SELECT * FROM recent"
        ));
        assert!(!is_read_only_statement(
            "WITH recent AS (SELECT id FROM users) DELETE FROM users WHERE id IN (SELECT id FROM recent)"
        ));
        assert!(!is_read_only_statement(
            "WITH recent AS (SELECT 1) UPDATE users SET a = 1"
        ));
    }
}
