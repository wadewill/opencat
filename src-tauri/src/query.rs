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

use crate::connection::{discard_conn, ActiveQueryRegistry, ConnectionManager};
use crate::error::{AppError, AppResult};
use crate::mysql_codec::{attach_column_comments_for_connection, decode_row, map_mysql_error};
use crate::types::{
    MultiQueryRequest, MultiQueryResponse, QueryColumn, QueryHistoryItem, QueryResultSet,
};

/// Safe default for ad-hoc queries. A caller can opt into a larger explicit
/// budget, but an unbounded `SELECT *` must never pull an entire huge table
/// into memory by accident.
const DEFAULT_MAX_ROWS: u32 = 1_000;
const MAX_MAX_ROWS: u32 = 1_000_000;
/// Row caps alone do not bound memory: a single wide `TEXT`/`BLOB` row can be
/// megabytes. Result sets are additionally truncated once the decoded payload
/// exceeds this budget so one query can never exhaust the process.
const MAX_RESULT_BYTES: usize = 64 * 1024 * 1024;
/// Total decoded payload allowed across every statement of one script. A
/// 20-statement script must not multiply a 64 MiB per-result ceiling into
/// multi-gigabyte process memory pressure.
pub const MAX_MULTI_QUERY_BYTES: usize = 64 * 1024 * 1024;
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
                // Sessions are pinned to NO_BACKSLASH_ESCAPES, so backslashes
                // are ordinary characters and only doubled quotes escape.
                if character == '\'' {
                    if chars.peek() == Some(&'\'') {
                        current.push(chars.next().unwrap_or('\''));
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::DoubleQuote => {
                current.push(character);
                if character == '"' {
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

fn has_top_level_keyword(sql: &str, keyword: &str) -> bool {
    let cleaned = strip_sql_literals_and_comments(sql);
    let keyword = keyword.to_ascii_uppercase();
    let mut depth = 0usize;
    let mut token = String::new();
    let flush = |token: &mut String, depth: usize| -> bool {
        let matches = depth == 0 && token.eq_ignore_ascii_case(&keyword);
        token.clear();
        matches
    };
    for character in cleaned.chars() {
        match character {
            '(' => {
                if flush(&mut token, depth) {
                    return true;
                }
                depth = depth.saturating_add(1);
            }
            ')' => {
                if flush(&mut token, depth) {
                    return true;
                }
                depth = depth.saturating_sub(1);
            }
            c if c.is_ascii_alphanumeric() || c == '_' => token.push(c),
            _ => {
                if flush(&mut token, depth) {
                    return true;
                }
            }
        }
    }
    flush(&mut token, depth)
}

fn effective_max_rows(requested_max_rows: Option<u32>, statement: &str) -> u64 {
    if let Some(value) = requested_max_rows {
        return u64::from(value).min(u64::from(MAX_MAX_ROWS));
    }
    // A bare SELECT * gets a small safety budget. An explicit top-level LIMIT
    // is pagination chosen by the user, so allow it up to the hard
    // process-memory ceiling instead of truncating it to the default.
    if has_top_level_keyword(statement, "LIMIT") {
        u64::from(MAX_MAX_ROWS)
    } else {
        u64::from(DEFAULT_MAX_ROWS)
    }
}

/// Reports whether a script is safe to execute for a read-only profile.
pub fn is_read_only_statement(statement: &str) -> bool {
    let statements = split_sql_statements(statement);
    if statements.is_empty() {
        return true;
    }
    if statements.len() > 1 {
        return false;
    }
    single_statement_is_read_only(&statements[0])
}

/// Classifies an already-split single statement. Callers that have already run
/// `split_sql_statements` use this directly instead of paying for a second
/// full scan of the script.
pub fn single_statement_is_read_only(statement: &str) -> bool {
    // Check before stripping leading comments: `/*!50000 ... */` starts with a
    // comment delimiter but is executed by MySQL, and must never become an
    // empty harmless statement.
    if contains_mysql_executable_comment(statement) {
        return false;
    }
    let trimmed = strip_leading_comments(statement)
        .trim()
        .trim_end_matches(';')
        .trim();
    if trimmed.is_empty() {
        return true;
    }
    let upper = strip_sql_literals_and_comments(trimmed).to_ascii_uppercase();
    if upper.is_empty() {
        return false;
    }
    // `;` in the stripped text means stacked statements, even if the caller
    // supplied an unsplit string. A single trailing semicolon was removed
    // above and is harmless punctuation.
    if upper.contains(';') {
        return false;
    }
    let mut keyword_source = trimmed;
    // Parenthesized SELECTs are valid MySQL read queries. Only skip a leading
    // run of opening parens; anything containing syntax that changes statement
    // kind still has to pass the token checks below.
    while let Some(rest) = keyword_source.strip_prefix('(') {
        keyword_source = rest.trim_start();
    }
    let keyword: String = keyword_source
        .chars()
        .take_while(|character| character.is_ascii_alphabetic() || *character == '_')
        .collect::<String>()
        .to_ascii_uppercase();
    if keyword.is_empty()
        || !keyword_source
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphabetic() || character == '_')
    {
        return false;
    }
    if keyword == "SHOW" || keyword == "DESCRIBE" || keyword == "DESC" {
        // SHOW/DESC metadata syntax is narrow. Reject write/execution verbs
        // even if a crafted statement tries to smuggle one into an option.
        return !contains_forbidden_metadata_fragment(&upper);
    }
    if contains_forbidden_read_only_fragment(&upper) {
        return false;
    }
    match keyword.as_str() {
        "SELECT" | "EXPLAIN" | "VALUES" | "TABLE" => {
            validate_keyword_statement_body(&keyword, &upper)
        }
        "WITH" => with_statement_is_read_only(trimmed),
        _ => false,
    }
}

fn contains_mysql_executable_comment(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut index = 0usize;
    let mut quote: Option<u8> = None;
    while index < bytes.len() {
        if let Some(delimiter) = quote {
            if bytes[index] == delimiter {
                if bytes.get(index + 1) == Some(&delimiter) {
                    index += 2;
                    continue;
                }
                quote = None;
            }
            index += 1;
            continue;
        }
        match bytes[index] {
            b'\'' | b'"' | b'`' => quote = Some(bytes[index]),
            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                // Only `/*!` (executable version comments) and `/*+` (optimizer
                // hints) are special. Ordinary `/* comments */` are handled by
                // the strip function, which intentionally leaves strings alone.
                if bytes
                    .get(index + 2)
                    .is_some_and(|next| matches!(next, b'!' | b'+'))
                {
                    return true;
                }
            }
            _ => {}
        }
        index += 1;
    }
    false
}

fn contains_forbidden_read_only_fragment(upper: &str) -> bool {
    // Clause checks use token boundaries to avoid matching a harmless string
    // identifier, while the lock/into forms are also checked as exact phrases.
    let tokens: Vec<&str> = upper
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .filter(|token| !token.is_empty())
        .collect();
    let has = |keyword: &str| tokens.contains(&keyword);
    let has_pair = |first: &str, second: &str| {
        tokens
            .windows(2)
            .any(|pair| pair[0] == first && pair[1] == second)
    };
    let has_triple = |first: &str, second: &str, third: &str| {
        tokens
            .windows(3)
            .any(|triple| triple[0] == first && triple[1] == second && triple[2] == third)
    };
    if has_pair("FOR", "SHARE")
        || has_pair("FOR", "UPDATE")
        || has_triple("LOCK", "IN", "SHARE")
        || has_triple("IN", "SHARE", "MODE")
        || has_pair("INTO", "OUTFILE")
        || has_pair("INTO", "DUMPFILE")
        || has("INTO")
    {
        return true;
    }
    let forbidden = [
        "CALL",
        "DO",
        "HANDLER",
        "LOAD",
        "LOAD_FILE",
        "SET",
        "LOCK",
        "UNLOCK",
        "FLUSH",
        "KILL",
        "PREPARE",
        "EXECUTE",
        "DEALLOCATE",
        "INSERT",
        "UPDATE",
        "DELETE",
        "REPLACE",
        "CREATE",
        "DROP",
        "ALTER",
        "TRUNCATE",
        "GRANT",
        "REVOKE",
        "RESET",
        "RENAME",
        "REPAIR",
        "OPTIMIZE",
        "XA",
        "COMMIT",
        "ROLLBACK",
        "SAVEPOINT",
        "RELEASE",
        "SLEEP",
        "BENCHMARK",
        "GET_LOCK",
        "RELEASE_LOCK",
        "RELEASE_ALL_LOCKS",
        "IS_FREE_LOCK",
        "IS_USED_LOCK",
        "MASTER_POS_WAIT",
        "SOURCE_POS_WAIT",
        "WAIT_FOR_EXECUTED_GTID_SET",
        "LAST_INSERT_ID",
        "PROCEDURE",
    ];
    forbidden.iter().any(|keyword| has(keyword))
}

fn contains_forbidden_metadata_fragment(upper: &str) -> bool {
    let tokens: Vec<&str> = upper
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .filter(|token| !token.is_empty())
        .collect();
    let has = |keyword: &str| tokens.contains(&keyword);
    let has_pair = |first: &str, second: &str| {
        tokens
            .windows(2)
            .any(|pair| pair[0] == first && pair[1] == second)
    };
    has("INTO")
        || has("CALL")
        || has("DO")
        || has("HANDLER")
        || has("LOAD")
        || has("SET")
        || has("LOCK")
        || has("UNLOCK")
        || has("FLUSH")
        || has("KILL")
        || has("PREPARE")
        || has("EXECUTE")
        || has("DEALLOCATE")
        || has_pair("FOR", "SHARE")
        || has_pair("FOR", "UPDATE")
}

fn validate_keyword_statement_body(keyword: &str, upper: &str) -> bool {
    let tokens: Vec<&str> = upper
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .filter(|token| !token.is_empty())
        .collect();
    match keyword {
        "EXPLAIN" => {
            let analyze_index = tokens.iter().position(|&token| token == "ANALYZE");
            let explained = tokens
                .iter()
                .skip(analyze_index.map_or(1, |index| index + 1))
                .find(|&&token| {
                    !matches!(
                        token,
                        "EXTENDED" | "PARTITIONS" | "FORMAT" | "JSON" | "TRADITIONAL" | "TREE"
                    )
                })
                .copied();
            matches!(explained, Some("SELECT" | "TABLE" | "VALUES" | "WITH"))
                || (analyze_index.is_none() && explained == Some("SHOW"))
        }
        "SELECT" | "VALUES" | "TABLE" => true,
        _ => false,
    }
}

fn strip_sql_literals_and_comments(sql: &str) -> String {
    let mut output = String::with_capacity(sql.len());
    let mut chars = sql.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            '\'' | '"' => {
                let quote = character;
                while let Some(inner) = chars.next() {
                    if inner == quote {
                        if chars.peek() == Some(&quote) {
                            let _ = chars.next();
                        } else {
                            break;
                        }
                    }
                }
                output.push(' ');
            }
            '`' => {
                while let Some(inner) = chars.next() {
                    if inner == '`' {
                        if chars.peek() == Some(&'`') {
                            let _ = chars.next();
                        } else {
                            break;
                        }
                    }
                }
                output.push(' ');
            }
            '-' if chars.peek() == Some(&'-') => {
                let _ = chars.next();
                for inner in chars.by_ref() {
                    if inner == '\n' {
                        break;
                    }
                }
                output.push(' ');
            }
            '/' if chars.peek() == Some(&'*') => {
                let _ = chars.next();
                let mut previous = '\0';
                for inner in chars.by_ref() {
                    if previous == '*' && inner == '/' {
                        break;
                    }
                    previous = inner;
                }
                output.push(' ');
            }
            '#' => {
                for inner in chars.by_ref() {
                    if inner == '\n' {
                        break;
                    }
                }
                output.push(' ');
            }
            other => output.push(other),
        }
    }
    output
}

fn with_statement_is_read_only(statement: &str) -> bool {
    if contains_mysql_executable_comment(statement) {
        return false;
    }
    let upper = strip_sql_literals_and_comments(statement).to_ascii_uppercase();
    if upper.contains(';') || contains_forbidden_read_only_fragment(&upper) {
        return false;
    }
    // A CTE expression is `WITH [RECURSIVE] name [(cols)] AS (...)` optionally
    // followed by `, name AS (...)`. Track top-level parentheses and only
    // inspect the token that follows the final CTE's closed body.
    let chars: Vec<char> = upper.chars().collect();
    let mut index = 0usize;
    let mut depth = 0usize;
    let mut saw_with = false;
    let mut saw_cte_body = false;
    let mut tail_tokens = Vec::new();
    while index < chars.len() {
        let character = chars[index];
        if character == '(' {
            depth = depth.saturating_add(1);
            index += 1;
            continue;
        }
        if character == ')' {
            depth = depth.saturating_sub(1);
            index += 1;
            if depth == 0 && saw_with {
                saw_cte_body = true;
            }
            continue;
        }
        if character.is_ascii_alphanumeric() || character == '_' {
            let start = index;
            while index < chars.len()
                && (chars[index].is_ascii_alphanumeric() || chars[index] == '_')
            {
                index += 1;
            }
            let token: String = chars[start..index].iter().collect();
            if depth == 0 {
                if !saw_with {
                    if token != "WITH" {
                        return false;
                    }
                    saw_with = true;
                } else if saw_cte_body {
                    // We are after at least one CTE body closed. A comma starts
                    // another CTE; any other token is the final statement head.
                    if token == "AS" || token == "NOT" || token == "MATERIALIZED" {
                        saw_cte_body = false;
                        continue;
                    }
                    tail_tokens.push(token);
                    if tail_tokens.len() == 1 {
                        return matches!(tail_tokens[0].as_str(), "SELECT" | "TABLE" | "VALUES");
                    }
                }
            }
            continue;
        }
        if depth == 0 && saw_cte_body && character == ',' {
            // Next CTE definition; stop treating subsequent parens as a tail.
            saw_cte_body = false;
        }
        index += 1;
    }
    false
}

/// Validates a user-supplied table-data WHERE predicate. The predicate must be
/// a single read-only boolean expression: no stacked statements, trailing
/// semicolons, SQL comments, file-writing clauses, locking reads, or writes.
pub fn validate_where_predicate(clause: &str) -> AppResult<()> {
    let trimmed = clause.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed.ends_with(';') {
        return Err(AppError::invalid_input(
            "WHERE predicate must not contain a trailing semicolon",
        ));
    }
    let statements = split_sql_statements(trimmed);
    if statements.len() != 1 {
        return Err(AppError::invalid_input(
            "WHERE predicate must be a single expression without stacked statements",
        ));
    }
    // Comments in predicates make parsing ambiguous and are never needed by
    // the table filter UI.
    let mut chars = trimmed.chars().peekable();
    let mut in_quote: Option<char> = None;
    let mut previous = '\0';
    while let Some(character) = chars.next() {
        if let Some(quote) = in_quote {
            if character == quote {
                if chars.peek() == Some(&quote) {
                    let _ = chars.next();
                } else {
                    in_quote = None;
                }
            }
            previous = character;
            continue;
        }
        match character {
            '\'' | '"' | '`' => in_quote = Some(character),
            '#' => {
                return Err(AppError::invalid_input(
                    "WHERE predicate cannot contain SQL comments",
                ))
            }
            '/' if chars.peek() == Some(&'*') => {
                return Err(AppError::invalid_input(
                    "WHERE predicate cannot contain SQL comments",
                ))
            }
            '-' if chars.peek() == Some(&'-') && (previous.is_whitespace() || previous == '\0') => {
                return Err(AppError::invalid_input(
                    "WHERE predicate cannot contain SQL comments",
                ))
            }
            _ => {}
        }
        previous = character;
    }
    if in_quote.is_some() {
        return Err(AppError::invalid_input(
            "WHERE predicate contains an unterminated quote",
        ));
    }
    if contains_mysql_executable_comment(trimmed) {
        return Err(AppError::invalid_input(
            "WHERE predicate cannot contain executable MySQL comments",
        ));
    }
    let upper = strip_sql_literals_and_comments(trimmed).to_ascii_uppercase();
    if contains_forbidden_read_only_fragment(&upper) {
        return Err(AppError::invalid_input(
            "WHERE predicate contains a forbidden read-only fragment",
        ));
    }
    let dangerous = [
        "INTO OUTFILE",
        "INTO DUMPFILE",
        "FOR UPDATE",
        "LOCK IN SHARE MODE",
        "INSERT",
        "UPDATE",
        "DELETE",
        "REPLACE",
        "CREATE",
        "DROP",
        "ALTER",
        "TRUNCATE",
        "GRANT",
        "REVOKE",
        "CALL",
        "LOCK",
        "UNLOCK",
        "KILL",
        "LOAD",
        "LOAD_FILE",
        "SLEEP",
        "BENCHMARK",
        "PREPARE",
        "EXECUTE",
        "SET",
    ];
    let tokens = upper
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    for keyword in dangerous {
        if keyword.contains(' ') {
            if upper.contains(keyword) {
                return Err(AppError::invalid_input(format!(
                    "WHERE predicate contains dangerous SQL fragment '{keyword}'"
                )));
            }
        } else if tokens.contains(&keyword) {
            return Err(AppError::invalid_input(format!(
                "WHERE predicate contains forbidden keyword '{keyword}'"
            )));
        }
    }
    if upper.trim().is_empty() {
        return Err(AppError::invalid_input("WHERE predicate cannot be empty"));
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct ResultMemoryBudget {
    used: usize,
    limit: usize,
}

impl ResultMemoryBudget {
    fn new(limit: usize) -> Self {
        Self { used: 0, limit }
    }

    fn remaining(&self) -> usize {
        self.limit.saturating_sub(self.used)
    }

    fn try_consume(&mut self, bytes: usize) -> bool {
        let Some(next) = self.used.checked_add(bytes) else {
            return false;
        };
        if next > self.limit {
            return false;
        }
        self.used = next;
        true
    }

    fn is_exhausted(&self) -> bool {
        self.used >= self.limit
    }
}

#[derive(Debug, Clone)]
struct StatementOutcome {
    result: QueryResultSet,
    bytes_used: usize,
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
    connection_id: &str,
    statement: &str,
    max_rows: u64,
    byte_budget: usize,
) -> AppResult<StatementOutcome> {
    if registry.is_cancelled(query_id) {
        return Err(AppError::query_cancelled("Query was cancelled by the user"));
    }

    let started = Instant::now();
    let mut result = conn
        .query_iter(statement)
        .await
        .map_err(|error| map_query_error(error, registry, query_id))?;

    let wire_columns = result
        .columns()
        .map(|slice| slice.to_vec())
        .unwrap_or_default();
    let mut columns = wire_columns
        .iter()
        .map(query_column_from_column)
        .collect::<Vec<_>>();
    let mut rows: Vec<Vec<crate::types::CellValue>> = Vec::new();
    let mut truncated = false;
    let mut truncated_by_budget = false;
    let mut result_bytes = 0usize;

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
            let decoded = decode_row(&row);
            let row_bytes = approximate_row_bytes(&decoded);
            if result_bytes.saturating_add(row_bytes) > byte_budget {
                truncated = true;
                truncated_by_budget = true;
                break;
            }
            result_bytes = result_bytes.saturating_add(row_bytes);
            rows.push(decoded);
            if result_bytes >= MAX_RESULT_BYTES {
                truncated = true;
                break;
            }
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
    if !columns.is_empty() {
        attach_column_comments_for_connection(connection_id, conn, &wire_columns, &mut columns)
            .await?;
    }
    let execution_time_ms = started.elapsed().as_millis() as u64;
    let row_count = rows.len() as u64;
    let mut warnings = if warnings == 0 {
        Vec::new()
    } else {
        vec![format!("{warnings} warning(s) reported by MySQL")]
    };
    if truncated_by_budget {
        warnings.push(format!(
            "Result set truncated to stay within the {}-byte multi-statement memory budget",
            MAX_MULTI_QUERY_BYTES
        ));
    }
    Ok(StatementOutcome {
        result: QueryResultSet {
            columns,
            rows,
            row_count,
            affected_rows,
            last_insert_id,
            execution_time_ms,
            warnings,
            statement: Some(statement.to_string()),
            truncated,
        },
        bytes_used: result_bytes,
    })
}

fn query_column_from_column(column: &Column) -> QueryColumn {
    crate::mysql_codec::query_column_from_column(column)
}

/// Cheap upper-bound estimate of a decoded row's heap footprint. Used only to
/// enforce the result-set byte budget, so exactness is not required.
fn approximate_row_bytes(row: &[crate::types::CellValue]) -> usize {
    const CELL_OVERHEAD: usize = 48;
    row.iter()
        .map(|cell| {
            CELL_OVERHEAD
                + match cell {
                    crate::types::CellValue::Text { value }
                    | crate::types::CellValue::Number { value }
                    | crate::types::CellValue::Json { value } => value.len(),
                    crate::types::CellValue::Bytes { hex, preview, .. } => {
                        hex.len() + preview.len()
                    }
                    crate::types::CellValue::Null | crate::types::CellValue::Bool { .. } => 0,
                }
        })
        .sum()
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

/// Applies the session-level read-only safety boundary for read-only
/// profiles. `SET SESSION TRANSACTION READ ONLY` is used rather than opening a
/// long-lived transaction: metadata statements (SHOW/DESCRIBE/EXPLAIN) remain
/// usable, MySQL's session mode rejects writes on servers that support it, and
/// the pool's `COM_RESET_CONNECTION` plus setup commands reset the session on
/// the way back to the pool. If the server rejects the session boundary, the
/// query fails closed rather than falling back to the client-side classifier.
async fn apply_read_only_session_boundary(
    conn: &mut mysql_async::Conn,
    registry: &ActiveQueryRegistry,
    query_id: &str,
) -> AppResult<()> {
    conn.query_drop("SET SESSION TRANSACTION READ ONLY")
        .await
        .map_err(|error| {
            let mapped = map_query_error(error, registry, query_id);
            AppError::connection_failed(
                format!(
                    "Unable to establish the MySQL read-only session boundary: {}",
                    mapped.message()
                ),
                mapped.mysql_errno(),
                mapped.sql_state().map(str::to_string),
            )
        })
}

fn statement_has_following(statements: &[String], statement: &String) -> bool {
    statements
        .iter()
        .position(|candidate| std::ptr::eq(candidate, statement))
        .is_some_and(|index| index + 1 < statements.len())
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

    // Reject blocked statements before touching the pool: the previous order
    // acquired a connection and issued `USE <schema>` first, so a rejected write
    // still cost a checkout plus a round trip.
    let read_only_blocked = config.read_only
        && statements
            .iter()
            .any(|statement| !single_statement_is_read_only(statement));
    if read_only_blocked {
        let error = AppError::read_only(format!(
            "Connection '{}' is configured as read-only; write statements are blocked",
            config.name
        ));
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
    let mut discard_connection = false;
    let mut primary_error: Option<AppError> = None;
    let mut results: Vec<QueryResultSet> = Vec::with_capacity(statements.len());
    let mut result_budget = ResultMemoryBudget::new(MAX_MULTI_QUERY_BYTES);
    let timeout_ms = request.timeout_ms.filter(|value| *value > 0);

    if config.read_only {
        let boundary = apply_read_only_session_boundary(&mut conn, &registry, &request.query_id);
        let boundary_result = match timeout_ms {
            Some(ms) => match timeout(Duration::from_millis(ms), boundary).await {
                Ok(result) => result,
                Err(_) => Err(AppError::query_cancelled(
                    "Read-only session setup timed out",
                )),
            },
            None => boundary.await,
        };
        if let Err(error) = boundary_result {
            discard_connection = true;
            primary_error = Some(error);
        }
    }

    if primary_error.is_none() {
        if let Some(database) = request
            .schema
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            match crate::mysql_codec::quote_ident(database) {
                Ok(quoted) => {
                    let use_query = async {
                        conn.query_drop(format!("USE {quoted}"))
                            .await
                            .map_err(|error| map_query_error(error, &registry, &request.query_id))
                    };
                    let use_result = match timeout_ms {
                        Some(ms) => match timeout(Duration::from_millis(ms), use_query).await {
                            Ok(result) => result,
                            Err(_) => {
                                discard_connection = true;
                                primary_error =
                                    Some(AppError::query_cancelled("Schema selection timed out"));
                                Ok(())
                            }
                        },
                        None => use_query.await,
                    };
                    if let Err(error) = use_result {
                        discard_connection = true;
                        primary_error = Some(error);
                    }
                }
                Err(error) => {
                    primary_error = Some(error);
                }
            }
        }
    }

    if primary_error.is_none() {
        for statement in &statements {
            if registry.is_cancelled(&request.query_id) {
                primary_error = Some(AppError::query_cancelled("Query was cancelled by the user"));
                break;
            }
            let remaining_budget = result_budget.remaining();
            if remaining_budget == 0 {
                // No result can fit: stop before touching the server and mark
                // the last delivered result only if it was truncated by the
                // shared budget. If there are no delivered results, report a
                // clear cancellation-style resource error instead of claiming
                // success with an empty response.
                if let Some(last) = results.last_mut() {
                    last.truncated = true;
                    last.warnings.push(format!(
                        "Remaining statements were skipped after the {}-byte multi-statement memory budget was exhausted",
                        MAX_MULTI_QUERY_BYTES
                    ));
                    break;
                }
                primary_error = Some(AppError::query_failed(
                    "Multi-statement memory budget was exhausted before any result could be read",
                    None,
                    None,
                ));
                break;
            }
            let max_rows = effective_max_rows(request.max_rows, statement);
            let execution = execute_single_statement(
                &mut conn,
                &registry,
                &request.query_id,
                &request.connection_id,
                statement,
                max_rows,
                remaining_budget,
            );
            let outcome = match timeout_ms {
                Some(ms) => match timeout(Duration::from_millis(ms), execution).await {
                    Ok(result) => result,
                    Err(_) => {
                        discard_connection = true;
                        // The common QueryCancelled branch below sends KILL
                        // once and then routes the connection through
                        // discard_conn so the abandoned stream never returns
                        // to the pool.
                        Err(AppError::query_cancelled(
                            "Query timed out and was cancelled",
                        ))
                    }
                },
                None => execution.await,
            };
            match outcome {
                Ok(outcome) => {
                    if !result_budget.try_consume(outcome.bytes_used) {
                        primary_error = Some(AppError::query_failed(
                            "Multi-statement memory budget was exceeded before results could be retained",
                            None,
                            None,
                        ));
                        break;
                    }
                    results.push(outcome.result);
                    if result_budget.is_exhausted() {
                        let has_more = statement_has_following(&statements, statement);
                        if has_more {
                            if let Some(last) = results.last_mut() {
                                last.truncated = true;
                                last.warnings.push(format!(
                                    "Further statements were skipped after the {}-byte multi-statement memory budget was exhausted",
                                    MAX_MULTI_QUERY_BYTES
                                ));
                            }
                        }
                        break;
                    }
                }
                Err(error) => {
                    discard_connection = true;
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
    }

    // Any error path (timeout, user cancellation, IO/protocol failure, or a
    // statement error after a possibly partial result stream) must not return
    // the original connection to the pool. Explicitly disconnect it with a
    // hard deadline; only a fully successful script can return cleanly.
    if discard_connection || primary_error.is_some() {
        discard_conn(conn).await;
    } else {
        drop(conn);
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
    fn splits_comments_and_doubled_quotes_without_splitting_inside() {
        let sql = "-- comment; still comment\nSELECT 'a\\b; ok', 'two''s; ok'; # hash; comment\n/* block; comment */ SELECT '中文测试🚀';";
        let statements = split_sql_statements(sql);
        assert_eq!(statements.len(), 2);
        assert!(statements[0].contains("'a\\b; ok'"));
        assert!(statements[0].contains("two''s; ok"));
        assert!(statements[0].contains("-- comment; still comment"));
        assert!(statements[1].contains("中文测试🚀"));
        assert!(statements[1].contains("/* block; comment */"));
    }

    #[test]
    fn pinned_no_backslash_escapes_treats_backslash_before_quote_as_literal() {
        // Under NO_BACKSLASH_ESCAPES, the quote after the backslash terminates
        // the string, so the semicolon that follows is a statement boundary.
        let statements = split_sql_statements("SELECT 'a\\'; SELECT 2;");
        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0], "SELECT 'a\\'");
        assert_eq!(statements[1], "SELECT 2");
        assert!(validate_where_predicate("note = 'a\\b'").is_ok());
        assert!(validate_where_predicate("note = 'it\\'s'").is_err());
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
        assert!(!is_read_only_statement(
            "WITH recent AS (SELECT id FROM users) SELECT * FROM recent INTO OUTFILE '/tmp/x'"
        ));
        assert!(!is_read_only_statement(
            "WITH recent AS (SELECT id FROM users) SELECT * FROM recent FOR UPDATE"
        ));
    }

    #[test]
    fn rejects_stacked_comments_file_writes_and_locking_reads() {
        for unsafe_sql in [
            "SELECT 1; DELETE FROM users",
            "SELECT 1; SELECT 2",
            "SELECT * FROM users INTO OUTFILE '/tmp/x'",
            "SELECT * FROM users INTO DUMPFILE '/tmp/x'",
            "SELECT * FROM users FOR UPDATE",
            "SELECT * FROM users LOCK IN SHARE MODE",
            "SELECT 1 /* comment */ DELETE FROM users",
            "WITH x AS (SELECT 1) DELETE FROM users",
            "INSERT INTO t VALUES (1)",
            "UPDATE t SET a = 1",
            "DELETE FROM t",
            "DROP TABLE t",
            "ALTER TABLE t ADD COLUMN x INT",
            "CREATE TABLE t (id INT)",
            "TRUNCATE TABLE t",
            "CALL proc()",
            "SET GLOBAL read_only = 0",
            "LOAD DATA INFILE '/tmp/x' INTO TABLE t",
            "GRANT ALL ON *.* TO u",
            "EXPLAIN ANALYZE DELETE FROM t",
        ] {
            assert!(
                !is_read_only_statement(unsafe_sql),
                "expected statement to be rejected: {unsafe_sql}"
            );
        }
        for safe_sql in [
            "SELECT 1",
            // A single trailing semicolon is punctuation, not a stacked
            // statement: it must stay usable on read-only profiles.
            "SELECT 1;",
            "SHOW TABLES;",
            "  SELECT 'DELETE FROM users' AS harmless",
            "SELECT id FROM users -- trailing note",
            "SHOW CREATE TABLE users",
            "DESCRIBE users",
            "EXPLAIN SELECT * FROM users",
            "(SELECT 1)",
            "WITH recent AS (SELECT id FROM t) SELECT * FROM recent",
        ] {
            assert!(
                is_read_only_statement(safe_sql),
                "expected statement to be read-only: {safe_sql}"
            );
        }
    }

    #[test]
    fn validates_where_predicates_for_table_filters() {
        for valid in [
            "",
            "   ",
            "status = 'active' AND id <= 1000",
            "`name` LIKE '陈%' AND created_at >= '2026-01-01'",
            "id IN (1, 2, 3) OR deleted_at IS NULL",
            "price BETWEEN 1.5 AND 9.5 AND note <> 'x;y'",
            "JSON_CONTAINS(payload, '{\"k\":1}')",
            "id = 1 -- not seen because quotes handled below",
        ] {
            if valid.contains("--") {
                assert!(
                    validate_where_predicate(valid).is_err(),
                    "comments must be rejected: {valid}"
                );
            } else {
                assert!(
                    validate_where_predicate(valid).is_ok(),
                    "expected valid predicate: {valid}"
                );
            }
        }
        for invalid in [
            "1=1; DELETE FROM users",
            "1=1;",
            "id = 1 # comment",
            "id = 1 /* comment */",
            "id = 1 -- comment",
            "id = 1 INTO OUTFILE '/tmp/x'",
            "id = 1 INTO DUMPFILE '/tmp/x'",
            "id = 1 FOR UPDATE",
            "id = 1 AND SLEEP(10) = 0) LOCK IN SHARE MODE",
            "id = 1 OR DELETE FROM t",
            "id = 1 AND UPDATE t SET a=1",
            "id = 1 AND DROP TABLE t",
            "id = 1 AND INSERT INTO t VALUES (1)",
            "id = 1 AND TRUNCATE t",
            "id = 1 AND CALL p()",
            "id = 1 AND SET @a = 1",
            "id = 1 AND LOAD_FILE('/etc/passwd')",
            "id = 1 AND SLEEP(10) = 0 OR --",
            "'unterminated",
        ] {
            assert!(
                validate_where_predicate(invalid).is_err(),
                "expected predicate to be rejected: {invalid}"
            );
        }
    }

    #[test]
    fn applies_safe_default_rows_unless_the_statement_has_explicit_pagination() {
        assert_eq!(effective_max_rows(None, "SELECT * FROM users"), 1_000);
        assert_eq!(
            effective_max_rows(None, "SELECT * FROM users LIMIT 2000 OFFSET 0"),
            MAX_MAX_ROWS as u64
        );
        assert_eq!(
            effective_max_rows(None, "SELECT * FROM (SELECT * FROM users LIMIT 10) t"),
            1_000,
            "a nested LIMIT must not disable the outer query guard"
        );
        assert_eq!(
            effective_max_rows(Some(250), "SELECT * FROM users LIMIT 5000"),
            250
        );
    }
    #[test]
    fn rejects_executable_comments_optimizer_hints_and_lock_variants() {
        for unsafe_sql in [
            "/*!50000 SELECT * FROM users INTO OUTFILE '/tmp/x' */",
            "SELECT /*!50000 * FROM users */ 1",
            "SELECT /*+ NO_INDEX(t idx) */ * FROM users",
            "SELECT * FROM users FOR SHARE",
            "SELECT * FROM users FOR UPDATE NOWAIT",
            "SELECT * FROM users LOCK IN SHARE MODE",
            "SELECT * FROM users INTO @captured",
            "SELECT GET_LOCK('opencat', 30)",
            "SELECT SLEEP(30)",
            "SELECT LOAD_FILE('/etc/passwd')",
            "SELECT BENCHMARK(1000000, MD5('x'))",
            "SELECT RELEASE_LOCK('opencat')",
            "SHOW TABLES LIKE 'users' FOR UPDATE",
            "DO 1",
            "DEALLOCATE PREPARE stmt",
            "CALL dangerous_proc()",
            "DO SLEEP(30)",
            "HANDLER users OPEN",
            "LOAD DATA INFILE '/tmp/x' INTO TABLE users",
            "SET SESSION read_only = 0",
            "LOCK TABLES users WRITE",
            "UNLOCK TABLES",
            "FLUSH PRIVILEGES",
            "KILL QUERY 12",
            "PREPARE stmt FROM 'DELETE FROM users'",
            "EXECUTE stmt",
            "DEALLOCATE PREPARE stmt",
            "EXPLAIN ANALYZE DELETE FROM users",
            "WITH recent AS (SELECT id FROM users) UPDATE users SET status = 'x'",
            "SELECT 1; SELECT 2",
        ] {
            assert!(
                !is_read_only_statement(unsafe_sql),
                "expected statement to be rejected: {unsafe_sql}"
            );
        }
    }

    #[test]
    fn allows_metadata_and_read_only_forms_but_not_fake_ones() {
        for safe_sql in [
            "SHOW CREATE TABLE users",
            "DESCRIBE users",
            "DESC users",
            "EXPLAIN SELECT * FROM users",
            "EXPLAIN FORMAT=JSON SELECT * FROM users",
            "SELECT '/*!50000 DELETE */' AS harmless",
            "SELECT `update` FROM `set` WHERE id = 1",
            "VALUES ROW(1, 2)",
            "TABLE users",
            "(SELECT 1) UNION (SELECT 2)",
            "WITH a AS (SELECT 1), b AS (SELECT 2) SELECT * FROM a JOIN b",
            "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 3) SELECT * FROM nums",
        ] {
            assert!(
                is_read_only_statement(safe_sql),
                "expected statement to be read-only: {safe_sql}"
            );
        }
        for unsafe_sql in [
            "EXPLAIN DELETE FROM users",
            "EXPLAIN ANALYZE UPDATE users SET name = 'x'",
            "WITH changed AS (SELECT id FROM users) DELETE FROM users WHERE id IN (SELECT id FROM changed)",
            "WITH changed AS (SELECT id FROM users) SELECT * FROM changed FOR SHARE",
            "SHOW TABLES; DELETE FROM users",
        ] {
            assert!(
                !is_read_only_statement(unsafe_sql),
                "expected statement to be rejected: {unsafe_sql}"
            );
        }
        assert!(is_read_only_statement(
            "EXPLAIN ANALYZE SELECT * FROM users"
        ));
        assert!(is_read_only_statement(
            "EXPLAIN FORMAT=JSON ANALYZE SELECT * FROM users"
        ));
        assert!(is_read_only_statement(
            "EXPLAIN ANALYZE WITH x AS (SELECT 1) SELECT * FROM x"
        ));
        assert!(validate_where_predicate("id = 1 /*+ INDEX(t) */").is_err());
    }

    #[test]
    fn multi_query_memory_budget_is_cumulative_and_hard_bound() {
        let mut budget = ResultMemoryBudget::new(100);
        assert_eq!(budget.remaining(), 100);
        assert!(budget.try_consume(60));
        assert_eq!(budget.remaining(), 40);
        assert!(!budget.try_consume(41));
        assert_eq!(budget.remaining(), 40, "failed consumption must not mutate");
        assert!(budget.try_consume(40));
        assert!(budget.is_exhausted());
        assert!(!budget.try_consume(1));
        assert_eq!(MAX_MULTI_QUERY_BYTES, 64 * 1024 * 1024);
    }

    #[test]
    fn following_statement_helpers_respect_script_order() {
        let statements = vec!["SELECT 1".to_string(), "SELECT 2".to_string()];
        assert!(statement_has_following(&statements, &statements[0]));
        assert!(!statement_has_following(&statements, &statements[1]));
    }
}
