//! Tauri IPC command surface.
//!
//! Every command here maps 1:1 to `src/types/ipc.ts` and
//! `docs/IPC_CONTRACT.md`. Implementation details live in the domain modules.

use tauri::State;

use crate::connection;
use crate::error::{AppError, AppResult};
use crate::export;
use crate::query;
use crate::schema;
use crate::types::{
    AlterTableRequest, ApplyChangesRequest, ApplyChangesResponse, CancelQueryRequest,
    ClearQueryHistoryRequest, ConnectionConfig, ConnectionIdRequest, ConnectionStatus,
    ConnectionSummary, ConnectionTestResult, CreateDatabaseRequest, CreateTableRequest,
    DatabaseInfo, DropDatabaseRequest, ExportRequest, ExportResponse, IdRequest, MultiQueryRequest,
    MultiQueryResponse, QueryHistoryItem, QueryHistoryRequest, RoutineInfo, SaveConnectionRequest,
    SaveQueryRequest, SavedQueryItem, SchemaRequest, TableDataRequest, TableDataResponse,
    TableInfo, TableRefRequest, TableStructure, TestConnectionRequest, ViewInfo,
};
use crate::AppState;

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    request: SaveConnectionRequest,
) -> AppResult<ConnectionSummary> {
    state.connection_manager.save_connection(request).await
}

#[tauri::command]
pub async fn list_connections(state: State<'_, AppState>) -> AppResult<Vec<ConnectionSummary>> {
    state.connection_manager.list_connections().await
}

#[tauri::command]
pub async fn get_connection(
    state: State<'_, AppState>,
    request: ConnectionIdRequest,
) -> AppResult<ConnectionConfig> {
    state
        .connection_manager
        .get_connection(&request.connection_id)
        .await
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, AppState>, request: IdRequest) -> AppResult<()> {
    state
        .connection_manager
        .delete_connection(&request.id)
        .await
}

#[tauri::command]
pub async fn test_connection(request: TestConnectionRequest) -> AppResult<ConnectionTestResult> {
    connection::test_connection(request.config).await
}

#[tauri::command]
pub async fn connect_connection(
    state: State<'_, AppState>,
    request: ConnectionIdRequest,
) -> AppResult<ConnectionStatus> {
    state
        .connection_manager
        .connect_connection(&request.connection_id)
        .await
}

#[tauri::command]
pub async fn disconnect_connection(
    state: State<'_, AppState>,
    request: ConnectionIdRequest,
) -> AppResult<()> {
    state
        .connection_manager
        .disconnect_connection(&request.connection_id)
        .await
}

#[tauri::command]
pub async fn get_connection_status(
    state: State<'_, AppState>,
    request: ConnectionIdRequest,
) -> AppResult<ConnectionStatus> {
    state
        .connection_manager
        .get_connection_status(&request.connection_id)
        .await
}

#[tauri::command]
pub async fn list_databases(
    state: State<'_, AppState>,
    request: ConnectionIdRequest,
) -> AppResult<Vec<DatabaseInfo>> {
    schema::list_databases_on(&state.connection_manager, &request.connection_id).await
}

#[tauri::command]
pub async fn create_database(
    state: State<'_, AppState>,
    request: CreateDatabaseRequest,
) -> AppResult<DatabaseInfo> {
    schema::create_database_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn drop_database(
    state: State<'_, AppState>,
    request: DropDatabaseRequest,
) -> AppResult<()> {
    schema::drop_database_on(
        &state.connection_manager,
        &request.connection_id,
        &request.database,
    )
    .await
}

#[tauri::command]
pub async fn list_tables(
    state: State<'_, AppState>,
    request: SchemaRequest,
) -> AppResult<Vec<TableInfo>> {
    schema::list_tables_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn list_views(
    state: State<'_, AppState>,
    request: SchemaRequest,
) -> AppResult<Vec<ViewInfo>> {
    schema::list_views_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn list_routines(
    state: State<'_, AppState>,
    request: SchemaRequest,
) -> AppResult<Vec<RoutineInfo>> {
    schema::list_routines_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn get_table_structure(
    state: State<'_, AppState>,
    request: TableRefRequest,
) -> AppResult<TableStructure> {
    schema::get_table_structure_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn create_table(
    state: State<'_, AppState>,
    request: CreateTableRequest,
) -> AppResult<TableStructure> {
    schema::create_table_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn alter_table(
    state: State<'_, AppState>,
    request: AlterTableRequest,
) -> AppResult<TableStructure> {
    schema::alter_table_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn drop_table(state: State<'_, AppState>, request: TableRefRequest) -> AppResult<()> {
    schema::drop_table_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn execute_multi_query(
    state: State<'_, AppState>,
    request: MultiQueryRequest,
) -> AppResult<MultiQueryResponse> {
    query::execute_multi_query_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn cancel_query(
    state: State<'_, AppState>,
    request: CancelQueryRequest,
) -> AppResult<()> {
    query::cancel_query_on(
        &state.connection_manager,
        request.connection_id,
        request.query_id,
    )
    .await
}

#[tauri::command]
pub async fn fetch_table_data(
    state: State<'_, AppState>,
    request: TableDataRequest,
) -> AppResult<TableDataResponse> {
    schema::fetch_table_data_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn apply_table_changes(
    state: State<'_, AppState>,
    request: ApplyChangesRequest,
) -> AppResult<ApplyChangesResponse> {
    schema::apply_table_changes_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn export_query_result(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> AppResult<ExportResponse> {
    export::export_query_result_on(&state.connection_manager, request).await
}

#[tauri::command]
pub async fn list_query_history(
    state: State<'_, AppState>,
    request: QueryHistoryRequest,
) -> AppResult<Vec<QueryHistoryItem>> {
    state
        .storage
        .list_query_history(request.connection_id.as_deref(), request.limit)
        .await
}

#[tauri::command]
pub async fn clear_query_history(
    state: State<'_, AppState>,
    request: ClearQueryHistoryRequest,
) -> AppResult<()> {
    state
        .storage
        .clear_query_history(request.connection_id.as_deref())
        .await
}

#[tauri::command]
pub async fn save_query(
    state: State<'_, AppState>,
    request: SaveQueryRequest,
) -> AppResult<SavedQueryItem> {
    state.storage.save_query(request).await
}

#[tauri::command]
pub async fn list_saved_queries(state: State<'_, AppState>) -> AppResult<Vec<SavedQueryItem>> {
    state.storage.list_saved_queries().await
}

#[tauri::command]
pub async fn delete_saved_query(state: State<'_, AppState>, request: IdRequest) -> AppResult<()> {
    state.storage.delete_saved_query(&request.id).await
}

#[allow(dead_code)]
fn _assert_app_error_is_error() {
    fn assert_error<T: std::error::Error + Send + Sync + 'static>() {}
    assert_error::<AppError>();
}
