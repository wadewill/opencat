//! Schema browser, DDL introspection and table-data operations.
//!
//! T2 owns implementation. Column metadata must retain raw MySQL type and flag
//! information so the frontend can distinguish binary, unsigned and key columns.

use crate::error::{AppError, AppResult};
use crate::types::{
    AlterTableRequest, ApplyChangesRequest, ApplyChangesResponse, CreateDatabaseRequest,
    CreateTableRequest, DatabaseInfo, RoutineInfo, SchemaRequest, TableDataRequest,
    TableDataResponse, TableInfo, TableRefRequest, TableStructure, ViewInfo,
};

pub async fn list_databases(connection_id: String) -> AppResult<Vec<DatabaseInfo>> {
    let _ = connection_id;
    Err(AppError::not_implemented("schema::list_databases"))
}

pub async fn create_database(request: CreateDatabaseRequest) -> AppResult<DatabaseInfo> {
    let _ = request;
    Err(AppError::not_implemented("schema::create_database"))
}

pub async fn drop_database(connection_id: String, database: String) -> AppResult<()> {
    let _ = (connection_id, database);
    Err(AppError::not_implemented("schema::drop_database"))
}

pub async fn list_tables(request: SchemaRequest) -> AppResult<Vec<TableInfo>> {
    let _ = request;
    Err(AppError::not_implemented("schema::list_tables"))
}

pub async fn list_views(request: SchemaRequest) -> AppResult<Vec<ViewInfo>> {
    let _ = request;
    Err(AppError::not_implemented("schema::list_views"))
}

pub async fn list_routines(request: SchemaRequest) -> AppResult<Vec<RoutineInfo>> {
    let _ = request;
    Err(AppError::not_implemented("schema::list_routines"))
}

pub async fn get_table_structure(request: TableRefRequest) -> AppResult<TableStructure> {
    let _ = request;
    Err(AppError::not_implemented("schema::get_table_structure"))
}

pub async fn create_table(request: CreateTableRequest) -> AppResult<TableStructure> {
    let _ = request;
    Err(AppError::not_implemented("schema::create_table"))
}

pub async fn alter_table(request: AlterTableRequest) -> AppResult<TableStructure> {
    let _ = request;
    Err(AppError::not_implemented("schema::alter_table"))
}

pub async fn drop_table(request: TableRefRequest) -> AppResult<()> {
    let _ = request;
    Err(AppError::not_implemented("schema::drop_table"))
}

pub async fn fetch_table_data(request: TableDataRequest) -> AppResult<TableDataResponse> {
    let _ = request;
    Err(AppError::not_implemented("schema::fetch_table_data"))
}

pub async fn apply_table_changes(request: ApplyChangesRequest) -> AppResult<ApplyChangesResponse> {
    let _ = request;
    Err(AppError::not_implemented("schema::apply_table_changes"))
}
