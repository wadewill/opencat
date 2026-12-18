//! Local persistence for connection profiles, query history and saved queries.
//!
//! T2 owns implementation. Storage failures must surface as typed `AppError`s
//! and never corrupt existing local files.

use crate::error::{AppError, AppResult};
use crate::types::{QueryHistoryItem, QueryHistoryRequest, SaveQueryRequest, SavedQueryItem};

pub async fn list_query_history(request: QueryHistoryRequest) -> AppResult<Vec<QueryHistoryItem>> {
    let _ = request;
    Err(AppError::not_implemented("storage::list_query_history"))
}

pub async fn clear_query_history(connection_id: Option<String>) -> AppResult<()> {
    let _ = connection_id;
    Err(AppError::not_implemented("storage::clear_query_history"))
}

pub async fn save_query(request: SaveQueryRequest) -> AppResult<SavedQueryItem> {
    let _ = request;
    Err(AppError::not_implemented("storage::save_query"))
}

pub async fn list_saved_queries() -> AppResult<Vec<SavedQueryItem>> {
    Err(AppError::not_implemented("storage::list_saved_queries"))
}

pub async fn delete_saved_query(id: String) -> AppResult<()> {
    let _ = id;
    Err(AppError::not_implemented("storage::delete_saved_query"))
}
