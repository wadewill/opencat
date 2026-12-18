pub mod commands;
pub mod connection;
pub mod error;
pub mod export;
pub mod mysql_codec;
pub mod query;
pub mod schema;
pub mod storage;
pub mod types;

pub fn build_app() -> Result<tauri::App<tauri::Wry>, tauri::Error> {
    tauri::Builder::default()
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
