//! Connection lifecycle and MySQL pool registry.
//!
//! T2 owns implementation. Commands in `commands.rs` delegate here so that
//! connection state, secrets handling and pool reuse stay isolated from IPC
//! serialization details.

use crate::error::{AppError, AppResult};
use crate::types::{
    ConnectionConfig, ConnectionStatus, ConnectionSummary, ConnectionTestResult,
    SaveConnectionRequest,
};

pub async fn save_connection(request: SaveConnectionRequest) -> AppResult<ConnectionSummary> {
    let _ = request;
    Err(AppError::not_implemented("connection::save_connection"))
}

pub async fn list_connections() -> AppResult<Vec<ConnectionSummary>> {
    Err(AppError::not_implemented("connection::list_connections"))
}

pub async fn get_connection(connection_id: String) -> AppResult<ConnectionConfig> {
    let _ = connection_id;
    Err(AppError::not_implemented("connection::get_connection"))
}

pub async fn delete_connection(connection_id: String) -> AppResult<()> {
    let _ = connection_id;
    Err(AppError::not_implemented("connection::delete_connection"))
}

pub async fn test_connection(config: ConnectionConfig) -> AppResult<ConnectionTestResult> {
    let _ = config;
    Err(AppError::not_implemented("connection::test_connection"))
}

pub async fn connect_connection(connection_id: String) -> AppResult<ConnectionStatus> {
    let _ = connection_id;
    Err(AppError::not_implemented("connection::connect_connection"))
}

pub async fn disconnect_connection(connection_id: String) -> AppResult<()> {
    let _ = connection_id;
    Err(AppError::not_implemented(
        "connection::disconnect_connection",
    ))
}

pub async fn get_connection_status(connection_id: String) -> AppResult<ConnectionStatus> {
    let _ = connection_id;
    Err(AppError::not_implemented(
        "connection::get_connection_status",
    ))
}
