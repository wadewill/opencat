//! Tauri IPC command surface.
//!
//! Every command here maps 1:1 to `src/types/ipc.ts` and
//! `docs/IPC_CONTRACT.md`. Keep this file free of driver and filesystem
//! implementation details.

use crate::connection;
use crate::error::AppResult;
use crate::export;
use crate::query;
use crate::schema;
use crate::storage;
use crate::types::{
    AlterTableRequest, ApplyChangesRequest, ApplyChangesResponse, CancelQueryRequest,
    ClearQueryHistoryRequest, ConnectionConfig, ConnectionIdRequest, ConnectionStatus,
    ConnectionSummary, ConnectionTestResult, CreateDatabaseRequest, CreateTableRequest,
    DatabaseInfo, ExportRequest, ExportResponse, IdRequest, MultiQueryRequest, MultiQueryResponse,
    QueryHistoryItem, QueryHistoryRequest, RoutineInfo, SaveConnectionRequest, SaveQueryRequest,
    SavedQueryItem, SchemaRequest, TableDataRequest, TableDataResponse, TableInfo, TableRefRequest,
    TableStructure, TestConnectionRequest, ViewInfo,
};

#[tauri::command]
pub async fn save_connection(request: SaveConnectionRequest) -> AppResult<ConnectionSummary> {
    connection::save_connection(request).await
}

#[tauri::command]
pub async fn list_connections() -> AppResult<Vec<ConnectionSummary>> {
    connection::list_connections().await
}

#[tauri::command]
pub async fn get_connection(request: ConnectionIdRequest) -> AppResult<ConnectionConfig> {
    connection::get_connection(request.connection_id).await
}

#[tauri::command]
pub async fn delete_connection(request: IdRequest) -> AppResult<()> {
    connection::delete_connection(request.id).await
}

#[tauri::command]
pub async fn test_connection(request: TestConnectionRequest) -> AppResult<ConnectionTestResult> {
    connection::test_connection(request.config).await
}

#[tauri::command]
pub async fn connect_connection(request: ConnectionIdRequest) -> AppResult<ConnectionStatus> {
    connection::connect_connection(request.connection_id).await
}

#[tauri::command]
pub async fn disconnect_connection(request: ConnectionIdRequest) -> AppResult<()> {
    connection::disconnect_connection(request.connection_id).await
}

#[tauri::command]
pub async fn get_connection_status(request: ConnectionIdRequest) -> AppResult<ConnectionStatus> {
    connection::get_connection_status(request.connection_id).await
}

#[tauri::command]
pub async fn list_databases(request: ConnectionIdRequest) -> AppResult<Vec<DatabaseInfo>> {
    schema::list_databases(request.connection_id).await
}

#[tauri::command]
pub async fn create_database(request: CreateDatabaseRequest) -> AppResult<DatabaseInfo> {
    schema::create_database(request).await
}

#[tauri::command]
pub async fn drop_database(request: crate::types::DropDatabaseRequest) -> AppResult<()> {
    schema::drop_database(request.connection_id, request.database).await
}

#[tauri::command]
pub async fn list_tables(request: SchemaRequest) -> AppResult<Vec<TableInfo>> {
    schema::list_tables(request).await
}

#[tauri::command]
pub async fn list_views(request: SchemaRequest) -> AppResult<Vec<ViewInfo>> {
    schema::list_views(request).await
}

#[tauri::command]
pub async fn list_routines(request: SchemaRequest) -> AppResult<Vec<RoutineInfo>> {
    schema::list_routines(request).await
}

#[tauri::command]
pub async fn get_table_structure(request: TableRefRequest) -> AppResult<TableStructure> {
    schema::get_table_structure(request).await
}

#[tauri::command]
pub async fn create_table(request: CreateTableRequest) -> AppResult<TableStructure> {
    schema::create_table(request).await
}

#[tauri::command]
pub async fn alter_table(request: AlterTableRequest) -> AppResult<TableStructure> {
    schema::alter_table(request).await
}

#[tauri::command]
pub async fn drop_table(request: TableRefRequest) -> AppResult<()> {
    schema::drop_table(request).await
}

#[tauri::command]
pub async fn execute_multi_query(request: MultiQueryRequest) -> AppResult<MultiQueryResponse> {
    query::execute_multi_query(request).await
}

#[tauri::command]
pub async fn cancel_query(request: CancelQueryRequest) -> AppResult<()> {
    query::cancel_query(request.connection_id, request.query_id).await
}

#[tauri::command]
pub async fn fetch_table_data(request: TableDataRequest) -> AppResult<TableDataResponse> {
    schema::fetch_table_data(request).await
}

#[tauri::command]
pub async fn apply_table_changes(request: ApplyChangesRequest) -> AppResult<ApplyChangesResponse> {
    schema::apply_table_changes(request).await
}

#[tauri::command]
pub async fn export_query_result(request: ExportRequest) -> AppResult<ExportResponse> {
    export::export_query_result(request).await
}

#[tauri::command]
pub async fn list_query_history(request: QueryHistoryRequest) -> AppResult<Vec<QueryHistoryItem>> {
    storage::list_query_history(request).await
}

#[tauri::command]
pub async fn clear_query_history(request: ClearQueryHistoryRequest) -> AppResult<()> {
    storage::clear_query_history(request.connection_id).await
}

#[tauri::command]
pub async fn save_query(request: SaveQueryRequest) -> AppResult<SavedQueryItem> {
    storage::save_query(request).await
}

#[tauri::command]
pub async fn list_saved_queries() -> AppResult<Vec<SavedQueryItem>> {
    storage::list_saved_queries().await
}

#[tauri::command]
pub async fn delete_saved_query(request: IdRequest) -> AppResult<()> {
    storage::delete_saved_query(request.id).await
}
