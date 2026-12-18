pub mod commands;
pub mod connection;
pub mod error;
pub mod export;
pub mod mysql_codec;
pub mod query;
pub mod schema;
pub mod storage;
pub mod types;

use std::sync::Arc;

use connection::{ActiveQueryRegistry, ConnectionManager};
use error::AppResult;
use storage::StorageService;

/// Shared application state managed by Tauri and injected into every command.
#[derive(Debug, Clone)]
pub struct AppState {
    pub storage: StorageService,
    pub connection_manager: Arc<ConnectionManager>,
    pub active_queries: Arc<ActiveQueryRegistry>,
}

impl AppState {
    pub fn new() -> AppResult<Self> {
        let storage = StorageService::new()?;
        Self::with_storage(storage)
    }

    pub fn with_storage(storage: StorageService) -> AppResult<Self> {
        let active_queries = Arc::new(ActiveQueryRegistry::new());
        let connection_manager = Arc::new(ConnectionManager::new(
            storage.clone(),
            active_queries.clone(),
        ));
        Ok(Self {
            storage,
            connection_manager,
            active_queries,
        })
    }
}

pub fn build_app() -> Result<tauri::App<tauri::Wry>, tauri::Error> {
    let state = AppState::new()
        .map_err(|error| tauri::Error::Setup(Box::<dyn std::error::Error>::from(error).into()))?;
    tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::save_connection,
            commands::list_connections,
            commands::get_connection,
            commands::delete_connection,
            commands::test_connection,
            commands::connect_connection,
            commands::disconnect_connection,
            commands::get_connection_status,
            commands::list_databases,
            commands::create_database,
            commands::drop_database,
            commands::list_tables,
            commands::list_views,
            commands::list_routines,
            commands::get_table_structure,
            commands::create_table,
            commands::alter_table,
            commands::drop_table,
            commands::execute_multi_query,
            commands::cancel_query,
            commands::fetch_table_data,
            commands::apply_table_changes,
            commands::export_query_result,
            commands::list_query_history,
            commands::clear_query_history,
            commands::save_query,
            commands::list_saved_queries,
            commands::delete_saved_query,
        ])
        .build(tauri::generate_context!())
}

pub fn run() {
    match build_app() {
        Ok(app) => app.run(|_app_handle, _event| {}),
        Err(error) => eprintln!("failed to build OpenCat application: {error}"),
    }
}

#[cfg(test)]
mod app_state_tests {
    use super::AppState;
    use crate::storage::StorageService;
    use uuid::Uuid;

    #[test]
    fn app_state_initializes_with_shared_storage_and_registry() {
        let dir = std::env::temp_dir().join(format!("opencat-appstate-{}", Uuid::new_v4()));
        let storage = StorageService::with_dir(&dir).expect("storage should initialize");
        let state = AppState::with_storage(storage).expect("state should initialize");
        assert_eq!(state.storage.data_dir(), dir);
        assert_eq!(state.connection_manager.active_queries().len(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
