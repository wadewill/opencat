//! Query result export to CSV, JSON and SQL INSERT statements.
//!
//! T2 owns implementation. Exports must preserve string-backed numerics and
//! escape binary/control values instead of lossy UTF-8 coercion.

use crate::error::{AppError, AppResult};
use crate::types::{ExportRequest, ExportResponse};

pub async fn export_query_result(request: ExportRequest) -> AppResult<ExportResponse> {
    let _ = request;
    Err(AppError::not_implemented("export::export_query_result"))
}
