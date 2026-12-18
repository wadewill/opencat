use std::fmt;

use serde::{Deserialize, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NotImplemented,
    InvalidInput,
    ReadOnly,
    ConnectionFailed,
    QueryFailed,
    QueryCancelled,
    NotFound,
    StorageFailed,
    ExportFailed,
    Internal,
}

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotImplemented => "NOT_IMPLEMENTED",
            Self::InvalidInput => "INVALID_INPUT",
            Self::ReadOnly => "READ_ONLY",
            Self::ConnectionFailed => "CONNECTION_FAILED",
            Self::QueryFailed => "QUERY_FAILED",
            Self::QueryCancelled => "QUERY_CANCELLED",
            Self::NotFound => "NOT_FOUND",
            Self::StorageFailed => "STORAGE_FAILED",
            Self::ExportFailed => "EXPORT_FAILED",
            Self::Internal => "INTERNAL",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppError {
    NotImplemented(String),
    InvalidInput(String),
    ReadOnly(String),
    ConnectionFailed {
        message: String,
        mysql_errno: Option<u32>,
        sql_state: Option<String>,
    },
    QueryFailed {
        message: String,
        mysql_errno: Option<u32>,
        sql_state: Option<String>,
    },
    QueryCancelled(String),
    NotFound(String),
    StorageFailed(String),
    ExportFailed(String),
    Internal(String),
}

pub type AppResult<T> = Result<T, AppError>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppErrorWireOwned {
    code: ErrorCode,
    message: String,
    #[serde(default)]
    mysql_errno: Option<u32>,
    #[serde(default)]
    sql_state: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppErrorWire<'a> {
    code: ErrorCode,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    mysql_errno: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sql_state: Option<&'a str>,
}

impl AppError {
    pub fn not_implemented(operation: impl Into<String>) -> Self {
        Self::NotImplemented(format!("{} is not implemented yet", operation.into()))
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::InvalidInput(message.into())
    }

    pub fn read_only(message: impl Into<String>) -> Self {
        Self::ReadOnly(message.into())
    }

    pub fn connection_failed(
        message: impl Into<String>,
        mysql_errno: Option<u32>,
        sql_state: Option<String>,
    ) -> Self {
        Self::ConnectionFailed {
            message: message.into(),
            mysql_errno,
            sql_state,
        }
    }

    pub fn query_failed(
        message: impl Into<String>,
        mysql_errno: Option<u32>,
        sql_state: Option<String>,
    ) -> Self {
        Self::QueryFailed {
            message: message.into(),
            mysql_errno,
            sql_state,
        }
    }

    pub fn query_cancelled(message: impl Into<String>) -> Self {
        Self::QueryCancelled(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn storage_failed(message: impl Into<String>) -> Self {
        Self::StorageFailed(message.into())
    }

    pub fn export_failed(message: impl Into<String>) -> Self {
        Self::ExportFailed(message.into())
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }

    pub const fn code(&self) -> ErrorCode {
        match self {
            Self::NotImplemented(_) => ErrorCode::NotImplemented,
            Self::InvalidInput(_) => ErrorCode::InvalidInput,
            Self::ReadOnly(_) => ErrorCode::ReadOnly,
            Self::ConnectionFailed { .. } => ErrorCode::ConnectionFailed,
            Self::QueryFailed { .. } => ErrorCode::QueryFailed,
            Self::QueryCancelled(_) => ErrorCode::QueryCancelled,
            Self::NotFound(_) => ErrorCode::NotFound,
            Self::StorageFailed(_) => ErrorCode::StorageFailed,
            Self::ExportFailed(_) => ErrorCode::ExportFailed,
            Self::Internal(_) => ErrorCode::Internal,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::NotImplemented(message)
            | Self::InvalidInput(message)
            | Self::ReadOnly(message)
            | Self::QueryCancelled(message)
            | Self::NotFound(message)
            | Self::StorageFailed(message)
            | Self::ExportFailed(message)
            | Self::Internal(message) => message,
            Self::ConnectionFailed { message, .. } | Self::QueryFailed { message, .. } => message,
        }
    }

    pub fn mysql_errno(&self) -> Option<u32> {
        match self {
            Self::ConnectionFailed { mysql_errno, .. } | Self::QueryFailed { mysql_errno, .. } => {
                *mysql_errno
            }
            _ => None,
        }
    }

    pub fn sql_state(&self) -> Option<&str> {
        match self {
            Self::ConnectionFailed { sql_state, .. } | Self::QueryFailed { sql_state, .. } => {
                sql_state.as_deref()
            }
            _ => None,
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code(), self.message())
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        AppErrorWire {
            code: self.code(),
            message: self.message(),
            mysql_errno: self.mysql_errno(),
            sql_state: self.sql_state(),
        }
        .serialize(serializer)
    }
}

impl<'de> serde::Deserialize<'de> for AppError {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = AppErrorWireOwned::deserialize(deserializer)?;
        Ok(match wire.code {
            ErrorCode::NotImplemented => Self::NotImplemented(wire.message),
            ErrorCode::InvalidInput => Self::InvalidInput(wire.message),
            ErrorCode::ReadOnly => Self::ReadOnly(wire.message),
            ErrorCode::ConnectionFailed => Self::ConnectionFailed {
                message: wire.message,
                mysql_errno: wire.mysql_errno,
                sql_state: wire.sql_state,
            },
            ErrorCode::QueryFailed => Self::QueryFailed {
                message: wire.message,
                mysql_errno: wire.mysql_errno,
                sql_state: wire.sql_state,
            },
            ErrorCode::QueryCancelled => Self::QueryCancelled(wire.message),
            ErrorCode::NotFound => Self::NotFound(wire.message),
            ErrorCode::StorageFailed => Self::StorageFailed(wire.message),
            ErrorCode::ExportFailed => Self::ExportFailed(wire.message),
            ErrorCode::Internal => Self::Internal(wire.message),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{AppError, ErrorCode};

    #[test]
    fn serializes_error_without_optional_mysql_fields() {
        let error = AppError::not_implemented("execute_multi_query");
        let serialized = serde_json::to_string(&error);

        assert!(serialized.is_ok());
        if let Ok(json) = serialized {
            assert_eq!(
                json,
                r#"{"code":"NOT_IMPLEMENTED","message":"execute_multi_query is not implemented yet"}"#
            );
        }
    }

    #[test]
    fn serializes_mysql_error_metadata() {
        let error = AppError::query_failed(
            "Duplicate entry for key 'PRIMARY'",
            Some(1062),
            Some("23000".to_string()),
        );

        assert_eq!(error.code(), ErrorCode::QueryFailed);
        assert_eq!(error.mysql_errno(), Some(1062));
        assert_eq!(error.sql_state(), Some("23000"));

        let serialized = serde_json::to_value(&error);
        assert!(serialized.is_ok());
        if let Ok(value) = serialized {
            assert_eq!(value["code"], "QUERY_FAILED");
            assert_eq!(value["mysqlErrno"], 1062);
            assert_eq!(value["sqlState"], "23000");
        }
    }
}
