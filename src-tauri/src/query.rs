//! SQL execution, cancellation and result-set production.
//!
//! T2 owns implementation. Query cancellation must use `mysql_async`'s
//! connection id (`KILL QUERY <id>`) rather than dropping futures silently.

use crate::error::{AppError, AppResult};
use crate::types::{MultiQueryRequest, MultiQueryResponse};

pub async fn execute_multi_query(request: MultiQueryRequest) -> AppResult<MultiQueryResponse> {
    let _ = request;
    Err(AppError::not_implemented("query::execute_multi_query"))
}

pub async fn cancel_query(connection_id: String, query_id: String) -> AppResult<()> {
    let _ = (connection_id, query_id);
    Err(AppError::not_implemented("query::cancel_query"))
}
