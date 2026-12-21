//! Connection lifecycle and MySQL pool registry.
//!
//! `ConnectionManager` owns the live connection pools, their lifecycle status,
//! and the query cancellation registry. Persistent profiles and secrets live in
//! `StorageService`; this module intentionally never emits passwords in logs or
//! summaries.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::{Duration, Instant};

use mysql_async::prelude::Queryable;
use mysql_async::{
    Conn, DriverError, Error as MysqlError, IoError, Opts, OptsBuilder, Pool, PoolConstraints,
    PoolOpts, SslOpts,
};
use tokio::sync::RwLock;
use tokio::time::timeout;

use crate::error::{AppError, AppResult};
use crate::mysql_codec::map_mysql_error;
use crate::storage::StorageService;
use crate::types::{
    ConnectionConfig, ConnectionStatus, ConnectionSummary, ConnectionTestResult, SslMode,
    TestConnectionRequest,
};

#[derive(Debug, Clone)]
pub struct ActiveQuery {
    pub connection_id: String,
    pub mysql_conn_id: u32,
    pub cancel_flag: Arc<AtomicBool>,
}

#[derive(Debug, Default)]
pub struct ActiveQueryRegistry {
    queries: StdRwLock<HashMap<String, ActiveQuery>>,
}

impl ActiveQueryRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(
        &self,
        query_id: String,
        connection_id: String,
        mysql_conn_id: u32,
    ) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut queries = self
            .queries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queries.insert(
            query_id,
            ActiveQuery {
                connection_id,
                mysql_conn_id,
                cancel_flag: flag.clone(),
            },
        );
        flag
    }

    pub fn unregister(&self, query_id: &str) {
        let mut queries = self
            .queries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queries.remove(query_id);
    }

    pub fn mark_cancelled(&self, query_id: &str) -> Option<ActiveQuery> {
        let queries = self
            .queries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let active = queries.get(query_id)?;
        active.cancel_flag.store(true, Ordering::SeqCst);
        Some(active.clone())
    }

    pub fn find(&self, query_id: &str) -> Option<ActiveQuery> {
        let queries = self
            .queries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queries.get(query_id).cloned()
    }

    pub fn is_cancelled(&self, query_id: &str) -> bool {
        let queries = self
            .queries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queries
            .get(query_id)
            .is_some_and(|active| active.cancel_flag.load(Ordering::SeqCst))
    }

    pub fn len(&self) -> usize {
        self.queries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn invalidate_connection(&self, connection_id: &str) {
        let mut queries = self
            .queries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queries.retain(|_, query| query.connection_id != connection_id);
    }
}

struct LiveConnection {
    pool: Pool,
    /// Shared so `get_conn` can read the cached profile without cloning the
    /// password on every checkout.
    config: Arc<ConnectionConfig>,
    status: ConnectionStatus,
}

impl fmt::Debug for LiveConnection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LiveConnection")
            .field("connection_id", &self.config.id)
            .field("host", &self.config.host)
            .field("port", &self.config.port)
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

/// How long a successfully probed pooled connection is trusted without another
/// round trip. Rapid interactions (paging, sorting, re-running) all reuse the
/// same pool within a few seconds, so probing every checkout doubled the
/// latency of every command for no extra safety.
const PING_REUSE_WINDOW: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub struct ConnectionManager {
    connections: RwLock<HashMap<String, LiveConnection>>,
    transient_statuses: RwLock<HashMap<String, ConnectionStatus>>,
    storage: StorageService,
    active_queries: Arc<ActiveQueryRegistry>,
    /// Last time each connection's pool was successfully probed.
    last_probe: StdRwLock<HashMap<String, Instant>>,
}

impl ConnectionManager {
    pub fn new(storage: StorageService, active_queries: Arc<ActiveQueryRegistry>) -> Self {
        Self {
            connections: RwLock::new(HashMap::new()),
            transient_statuses: RwLock::new(HashMap::new()),
            storage,
            active_queries,
            last_probe: StdRwLock::new(HashMap::new()),
        }
    }

    fn probe_is_fresh(&self, connection_id: &str) -> bool {
        self.last_probe
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(connection_id)
            .is_some_and(|at| at.elapsed() < PING_REUSE_WINDOW)
    }

    fn mark_probed(&self, connection_id: &str) {
        self.last_probe
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(connection_id.to_string(), Instant::now());
    }

    fn clear_probe(&self, connection_id: &str) {
        self.last_probe
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(connection_id);
    }

    pub fn active_queries(&self) -> Arc<ActiveQueryRegistry> {
        self.active_queries.clone()
    }

    pub fn storage(&self) -> &StorageService {
        &self.storage
    }

    pub async fn save_connection(
        &self,
        request: crate::types::SaveConnectionRequest,
    ) -> AppResult<ConnectionSummary> {
        let request_id = request.id.clone();
        let summary = self.storage.save_connection(request).await?;
        if let Some(connection_id) = request_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            let was_live = {
                let mut connections = self.connections.write().await;
                connections.remove(connection_id)
            };
            if let Some(live) = was_live {
                self.active_queries.invalidate_connection(connection_id);
                self.clear_probe(connection_id);
                tokio::spawn(async move {
                    let _ = live.pool.disconnect().await;
                });
                if let Ok(fresh_config) = self.storage.get_connection(connection_id).await {
                    match acquire_connection(&fresh_config).await {
                        Ok((pool, conn)) => {
                            drop(conn);
                            let mut connections = self.connections.write().await;
                            connections.insert(
                                connection_id.to_string(),
                                LiveConnection {
                                    pool,
                                    config: Arc::new(fresh_config),
                                    status: ConnectionStatus::Connected,
                                },
                            );
                            drop(connections);
                            self.mark_probed(connection_id);
                            self.clear_transient_status(connection_id).await;
                        }
                        Err(_) => {
                            self.set_transient_status(
                                connection_id,
                                ConnectionStatus::Disconnected,
                            )
                            .await;
                        }
                    }
                }
            }
        }
        Ok(summary)
    }

    pub async fn list_connections(&self) -> AppResult<Vec<ConnectionSummary>> {
        self.storage.list_connections().await
    }

    pub async fn get_connection(&self, connection_id: &str) -> AppResult<ConnectionConfig> {
        self.storage.get_connection(connection_id).await
    }

    pub async fn ensure_writable(
        &self,
        connection_id: &str,
        operation: &str,
    ) -> AppResult<ConnectionConfig> {
        let config = self.storage.get_connection(connection_id).await?;
        if config.read_only {
            return Err(AppError::read_only(format!(
                "Connection '{}' is configured as read-only; {} is blocked",
                config.name, operation
            )));
        }
        Ok(config)
    }

    pub async fn delete_connection(&self, connection_id: &str) -> AppResult<()> {
        let _ = self.disconnect_connection(connection_id).await;
        self.storage.delete_connection(connection_id).await
    }

    pub async fn get_connection_status(&self, connection_id: &str) -> AppResult<ConnectionStatus> {
        let connections = self.connections.read().await;
        if let Some(live) = connections.get(connection_id) {
            return Ok(live.status);
        }
        drop(connections);
        if let Some(status) = self
            .transient_statuses
            .read()
            .await
            .get(connection_id)
            .copied()
        {
            return Ok(status);
        }
        let exists = self
            .storage
            .list_connections()
            .await?
            .iter()
            .any(|item| item.id == connection_id);
        if !exists {
            return Err(AppError::not_found(format!(
                "Connection '{connection_id}' was not found"
            )));
        }
        Ok(ConnectionStatus::Disconnected)
    }

    pub async fn connect_connection(&self, connection_id: &str) -> AppResult<ConnectionStatus> {
        let config = self.storage.get_connection(connection_id).await?;
        self.set_transient_status(connection_id, ConnectionStatus::Connecting)
            .await;
        // A failed connect must not leave a stale "recently probed" marker for
        // a pool that is about to be replaced.
        self.clear_probe(connection_id);

        let (pool, conn) = match acquire_connection(&config).await {
            Ok(result) => result,
            Err(error) => {
                let removed = {
                    let mut connections = self.connections.write().await;
                    connections.remove(connection_id)
                };
                if let Some(live) = removed {
                    spawn_pool_disconnect(live.pool);
                }
                self.set_transient_status(connection_id, ConnectionStatus::Error)
                    .await;
                return Err(error);
            }
        };
        drop(conn);

        let old = {
            let mut connections = self.connections.write().await;
            connections.insert(
                connection_id.to_string(),
                LiveConnection {
                    pool,
                    config: Arc::new(config),
                    status: ConnectionStatus::Connected,
                },
            )
        };
        if let Some(old) = old {
            spawn_pool_disconnect(old.pool);
        }
        self.mark_probed(connection_id);
        self.clear_transient_status(connection_id).await;
        Ok(ConnectionStatus::Connected)
    }

    pub async fn disconnect_connection(&self, connection_id: &str) -> AppResult<()> {
        self.active_queries.invalidate_connection(connection_id);
        self.clear_probe(connection_id);
        let live = {
            let mut connections = self.connections.write().await;
            connections.remove(connection_id)
        };
        self.clear_transient_status(connection_id).await;
        if let Some(live) = live {
            spawn_pool_disconnect(live.pool);
        }
        Ok(())
    }

    /// Returns a healthy pooled connection, transparently reconnecting when the
    /// server has dropped the existing session.
    pub async fn get_conn(&self, connection_id: &str) -> AppResult<Conn> {
        let (mut pool, cached_config) =
            self.existing_pool(connection_id).await.ok_or_else(|| {
                AppError::connection_failed(
                    format!("Connection '{connection_id}' is not connected"),
                    None,
                    None,
                )
            })?;
        // Always resolve the current profile from storage instead of the
        // cached copy. A profile edited concurrently (or saved before the
        // live pool entry was rebuilt) must never keep serving stale host,
        // credentials, database, SSL, timeout, or read-only configuration.
        // `StorageService` serves this from its decrypted in-memory cache, so
        // the comparison is cheap (no key-file read, no AES round trip).
        let config = match self.storage.get_connection(connection_id).await {
            Ok(config) => {
                if config != *cached_config {
                    self.rebuild_live_connection(&config).await?;
                    if let Some((fresh_pool, _)) = self.existing_pool(connection_id).await {
                        pool = fresh_pool;
                    }
                }
                config
            }
            Err(_) => (*cached_config).clone(),
        };

        match with_timeout(Duration::from_secs(timeout_secs(&config)), pool.get_conn()).await {
            Ok(Ok(mut conn)) => {
                // `PoolOpts::with_reset_connection(true)` replays the pool setup
                // commands (`SET NAMES`, `sql_mode`, `USE <default db>`) on every
                // checkout, so a fresh probe is only needed when the pool has not
                // been validated recently.
                if self.probe_is_fresh(connection_id) {
                    return Ok(conn);
                }
                let ping =
                    with_timeout(Duration::from_secs(timeout_secs(&config)), conn.ping()).await;
                match ping {
                    Ok(Ok(())) => {
                        self.mark_probed(connection_id);
                        // Defensive guard for older servers where setup commands
                        // are not replayed after COM_RESET_CONNECTION.
                        if let Some(database) = config
                            .database
                            .as_deref()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            let quoted = crate::mysql_codec::quote_ident(database)?;
                            if conn.query_drop(format!("USE {quoted}")).await.is_err() {
                                drop(conn);
                                return self.reconnect_from_config(&config).await;
                            }
                        }
                        Ok(conn)
                    }
                    _ => {
                        drop(conn);
                        self.reconnect_from_config(&config).await
                    }
                }
            }
            _ => self.reconnect_from_config(&config).await,
        }
    }

    async fn existing_pool(&self, connection_id: &str) -> Option<(Pool, Arc<ConnectionConfig>)> {
        let connections = self.connections.read().await;
        connections
            .get(connection_id)
            .map(|live| (live.pool.clone(), live.config.clone()))
    }

    async fn reconnect_from_config(&self, config: &ConnectionConfig) -> AppResult<Conn> {
        // Refresh the profile before reconnecting so a pool checkout failure
        // cannot revive a stale endpoint or stale read-only/TLS settings.
        let config = self
            .storage
            .get_connection(&config.id)
            .await
            .unwrap_or_else(|_| config.clone());
        let (pool, conn) = match acquire_connection(&config).await {
            Ok(result) => result,
            Err(error) => {
                let removed = {
                    let mut connections = self.connections.write().await;
                    connections.remove(&config.id)
                };
                if let Some(live) = removed {
                    spawn_pool_disconnect(live.pool);
                }
                self.set_transient_status(&config.id, ConnectionStatus::Error)
                    .await;
                return Err(error);
            }
        };

        let old = {
            let mut connections = self.connections.write().await;
            connections.insert(
                config.id.clone(),
                LiveConnection {
                    pool,
                    config: Arc::new(config.clone()),
                    status: ConnectionStatus::Connected,
                },
            )
        };
        if let Some(old) = old {
            spawn_pool_disconnect(old.pool);
        }
        self.mark_probed(&config.id);
        self.clear_transient_status(&config.id).await;
        Ok(conn)
    }

    async fn rebuild_live_connection(&self, config: &ConnectionConfig) -> AppResult<()> {
        let old = {
            let mut connections = self.connections.write().await;
            connections.remove(&config.id)
        };
        if let Some(old) = old {
            tokio::spawn(async move {
                let _ = old.pool.disconnect().await;
            });
        }
        match acquire_connection(config).await {
            Ok((pool, conn)) => {
                drop(conn);
                let mut connections = self.connections.write().await;
                connections.insert(
                    config.id.clone(),
                    LiveConnection {
                        pool,
                        config: Arc::new(config.clone()),
                        status: ConnectionStatus::Connected,
                    },
                );
                drop(connections);
                self.mark_probed(&config.id);
                self.clear_transient_status(&config.id).await;
                Ok(())
            }
            Err(error) => {
                self.set_transient_status(&config.id, ConnectionStatus::Disconnected)
                    .await;
                Err(error)
            }
        }
    }

    pub async fn kill_query(&self, connection_id: &str, mysql_conn_id: u32) -> AppResult<()> {
        let (_pool, config) = self.existing_pool(connection_id).await.ok_or_else(|| {
            AppError::connection_failed(
                format!("Connection '{connection_id}' is not connected"),
                None,
                None,
            )
        })?;
        let timeout_duration = Duration::from_secs(10);
        let sql = format!("KILL QUERY {}", mysql_conn_id);
        // A dedicated connection is used instead of a pooled one: when the pool
        // is saturated by long-running queries, `pool.get_conn()` would block
        // (or time out) and the cancel request would never reach the server.
        let mut killer = match with_timeout(timeout_duration, Conn::new(build_opts(&config)?)).await
        {
            Ok(Ok(conn)) => conn,
            Ok(Err(error)) => return Err(map_connect_error(error)),
            Err(_) => return Err(connect_timeout_error()),
        };
        mysql_async::prelude::Queryable::query_drop(&mut killer, sql)
            .await
            .map_err(|error| map_mysql_error(error, "query"))?;
        let _ = killer.disconnect().await;
        Ok(())
    }

    async fn set_transient_status(&self, connection_id: &str, status: ConnectionStatus) {
        let mut statuses = self.transient_statuses.write().await;
        statuses.insert(connection_id.to_string(), status);
    }

    async fn clear_transient_status(&self, connection_id: &str) {
        let mut statuses = self.transient_statuses.write().await;
        statuses.remove(connection_id);
    }
}

pub fn timeout_secs(config: &ConnectionConfig) -> u64 {
    config.connect_timeout_secs.clamp(1, 120)
}

fn build_opts_with_mode(config: &ConnectionConfig, ssl_mode: SslMode) -> AppResult<Opts> {
    let host = config.host.trim();
    if host.is_empty() {
        return Err(AppError::invalid_input("Connection host cannot be empty"));
    }
    if config.port == 0 {
        return Err(AppError::invalid_input(
            "Connection port must be between 1 and 65535",
        ));
    }

    let ssl_opts = match ssl_mode {
        SslMode::Disabled => None,
        SslMode::Preferred => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        ),
        SslMode::Required => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        ),
        SslMode::VerifyCa => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(false)
                .with_danger_skip_domain_validation(true),
        ),
        SslMode::VerifyIdentity => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(false)
                .with_danger_skip_domain_validation(false),
        ),
    };

    let pool_constraints = PoolConstraints::new(0, 10)
        .ok_or_else(|| AppError::internal("Invalid fixed MySQL pool constraints"))?;
    let pool_opts = PoolOpts::new()
        .with_constraints(pool_constraints)
        .with_inactive_connection_ttl(Duration::from_secs(300))
        .with_reset_connection(true);

    let configured_database = config
        .database
        .clone()
        .filter(|value| !value.trim().is_empty());
    // MySQL's COM_RESET_CONNECTION resets session state but keeps the current
    // database selection. Re-select the configured default database on every
    // pool checkout/setup so an explicit `USE other_schema` cannot leak to the
    // next borrower.
    let mut setup = vec![
        "SET NAMES utf8mb4".to_string(),
        "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,NO_ENGINE_SUBSTITUTION'".to_string(),
    ];
    if let Some(database) = configured_database.as_deref() {
        let quoted = crate::mysql_codec::quote_ident(database)?;
        setup.push(format!("USE {quoted}"));
    }

    let builder = OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(config.port)
        .user(Some(config.username.clone()))
        .pass(Some(config.password.clone()))
        .db_name(configured_database)
        .prefer_socket(false)
        .init(vec!["SET NAMES utf8mb4".to_string()])
        .setup(setup)
        .pool_opts(pool_opts)
        .ssl_opts(ssl_opts);
    Ok(Opts::from(builder))
}

pub fn build_opts(config: &ConnectionConfig) -> AppResult<Opts> {
    build_opts_with_mode(config, config.ssl_mode)
}

fn is_tls_failure(error: &MysqlError) -> bool {
    matches!(
        error,
        MysqlError::Driver(DriverError::NoClientSslFlagFromServer)
            | MysqlError::Io(IoError::Tls(_))
    )
}

fn map_connect_error(error: MysqlError) -> AppError {
    map_mysql_error(error, "connection")
}

fn connect_timeout_error() -> AppError {
    AppError::connection_failed("Timed out while connecting to MySQL server", None, None)
}

fn response_timeout_error() -> AppError {
    AppError::connection_failed(
        "Timed out while waiting for MySQL server response",
        None,
        None,
    )
}

async fn acquire_from_pool(pool: &Pool, timeout_duration: Duration) -> AppResult<Conn> {
    let mut conn = with_timeout(timeout_duration, pool.get_conn())
        .await
        .map_err(|_| connect_timeout_error())?
        .map_err(map_connect_error)?;
    with_timeout(timeout_duration, conn.ping())
        .await
        .map_err(|_| response_timeout_error())?
        .map_err(map_connect_error)?;
    Ok(conn)
}

/// Acquires a connection from a fresh pool, falling back from `Preferred` TLS
/// to plaintext when the server does not speak TLS.
async fn acquire_connection(config: &ConnectionConfig) -> AppResult<(Pool, Conn)> {
    let timeout_duration = Duration::from_secs(timeout_secs(config));
    let opts = build_opts(config)?;
    let pool = Pool::new(opts);
    match acquire_from_pool(&pool, timeout_duration).await {
        Ok(conn) => Ok((pool, conn)),
        Err(error) => {
            let _ = pool.disconnect().await;
            if config.ssl_mode != SslMode::Preferred || !app_error_is_tls_failure(&error) {
                return Err(error);
            }
            let fallback_opts = build_opts_with_mode(config, SslMode::Disabled)?;
            let fallback_pool = Pool::new(fallback_opts);
            match acquire_from_pool(&fallback_pool, timeout_duration).await {
                Ok(conn) => Ok((fallback_pool, conn)),
                Err(fallback_error) => {
                    let _ = fallback_pool.disconnect().await;
                    Err(fallback_error)
                }
            }
        }
    }
}

fn app_error_is_tls_failure(error: &AppError) -> bool {
    error.message().to_ascii_lowercase().contains("tls")
        || error.message().to_ascii_lowercase().contains("ssl")
}

async fn test_connection_once(
    opts: Opts,
    timeout_duration: Duration,
) -> Result<Result<(Conn, Option<String>), MysqlError>, tokio::time::error::Elapsed> {
    let mut conn = match with_timeout(timeout_duration, Conn::new(opts)).await {
        Ok(Ok(conn)) => conn,
        Ok(Err(error)) => return Ok(Err(error)),
        Err(elapsed) => return Err(elapsed),
    };
    let version = with_timeout(
        timeout_duration,
        conn.query_first::<String, _>("SELECT VERSION()"),
    )
    .await;
    match version {
        Ok(Ok(version)) => Ok(Ok((conn, version))),
        Ok(Err(error)) => {
            let _ = conn.disconnect().await;
            Ok(Err(error))
        }
        Err(elapsed) => {
            let _ = conn.disconnect().await;
            Err(elapsed)
        }
    }
}

async fn with_timeout<F, T>(duration: Duration, future: F) -> Result<T, tokio::time::error::Elapsed>
where
    F: std::future::Future<Output = T>,
{
    timeout(duration, future).await
}

/// Tests a candidate connection without persisting any state.
pub async fn test_connection(config: ConnectionConfig) -> AppResult<ConnectionTestResult> {
    let opts = match build_opts(&config) {
        Ok(opts) => opts,
        Err(error) => {
            return Ok(ConnectionTestResult {
                success: false,
                message: error.message().to_string(),
                server_version: None,
                latency_ms: None,
                error: Some(error),
            })
        }
    };
    let connect_timeout = Duration::from_secs(timeout_secs(&config));
    let started = Instant::now();
    let first = test_connection_once(opts, connect_timeout).await;
    let result = match first {
        Ok(Ok(result)) => Ok(Ok(result)),
        Ok(Err(error)) if config.ssl_mode == SslMode::Preferred && is_tls_failure(&error) => {
            let fallback = build_opts_with_mode(&config, SslMode::Disabled);
            match fallback {
                Ok(opts) => test_connection_once(opts, connect_timeout).await,
                Err(error) => {
                    let latency_ms = Some(started.elapsed().as_millis() as u64);
                    return Ok(ConnectionTestResult {
                        success: false,
                        message: error.message().to_string(),
                        server_version: None,
                        latency_ms,
                        error: Some(error),
                    });
                }
            }
        }
        other => other,
    };
    let latency_ms = started.elapsed().as_millis() as u64;

    let (server_version, error) = match result {
        Ok(Ok((conn, version))) => {
            let _ = conn.disconnect().await;
            (version, None)
        }
        Ok(Err(error)) => (None, Some(map_connect_error(error))),
        Err(_) => (None, Some(connect_timeout_error())),
    };
    if let Some(error) = error {
        return Ok(ConnectionTestResult {
            success: false,
            message: error.message().to_string(),
            server_version: None,
            latency_ms: Some(latency_ms),
            error: Some(error),
        });
    }
    match server_version {
        Some(version) if !version.trim().is_empty() => Ok(ConnectionTestResult {
            success: true,
            message: format!("Connected to MySQL {version}"),
            server_version: Some(version),
            latency_ms: Some(latency_ms),
            error: None,
        }),
        _ => {
            let error = AppError::connection_failed(
                "MySQL server returned an empty version string",
                None,
                None,
            );
            Ok(ConnectionTestResult {
                success: false,
                message: error.message().to_string(),
                server_version: None,
                latency_ms: Some(latency_ms),
                error: Some(error),
            })
        }
    }
}

/// Compatibility wrapper used by command tests and direct callers.
pub async fn test_connection_request(
    request: TestConnectionRequest,
) -> AppResult<ConnectionTestResult> {
    test_connection(request.config).await
}

/// Tears a pool down off the request path. `mysql_async::Pool::disconnect()`
/// waits for every checked-out connection to be returned, so awaiting it while
/// a long-running query holds a connection would block disconnect/edit/reconnect
/// commands and freeze the UI. Dropping the pool immediately removes it from
/// the manager (preventing new checkouts); the background task then closes the
/// sockets once active queries finish or are cancelled.
fn spawn_pool_disconnect(pool: Pool) {
    tokio::spawn(async move {
        let _ = pool.disconnect().await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(ssl_mode: SslMode, timeout: u64) -> ConnectionConfig {
        ConnectionConfig {
            id: "test".to_string(),
            name: "Test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 3306,
            username: "root".to_string(),
            password: "secret".to_string(),
            database: Some("app".to_string()),
            ssl_mode,
            connect_timeout_secs: timeout,
            read_only: false,
            color: None,
        }
    }

    #[test]
    fn builds_opts_with_utf8mb4_init_and_no_socket_preference() {
        let opts = build_opts(&config(SslMode::Disabled, 10)).expect("opts should build");
        assert_eq!(opts.ip_or_hostname(), "127.0.0.1");
        assert_eq!(opts.tcp_port(), 3306);
        assert_eq!(opts.user(), Some("root"));
        assert_eq!(opts.pass(), Some("secret"));
        assert_eq!(opts.db_name(), Some("app"));
        assert!(!opts.prefer_socket());
        assert_eq!(opts.init(), &["SET NAMES utf8mb4".to_string()]);
        assert_eq!(
            opts.setup(),
            &[
                "SET NAMES utf8mb4".to_string(),
                "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,NO_ENGINE_SUBSTITUTION'".to_string(),
                "USE `app`".to_string(),
            ]
        );
        assert!(opts.pool_opts().reset_connection());
        assert_eq!(opts.pool_opts().constraints().min(), 0);
        assert_eq!(opts.pool_opts().constraints().max(), 10);
        assert!(opts.ssl_opts().is_none());
    }

    #[test]
    fn clamps_timeout_and_configures_tls_modes() {
        assert_eq!(timeout_secs(&config(SslMode::Disabled, 0)), 1);
        assert_eq!(timeout_secs(&config(SslMode::Disabled, 999)), 120);

        let required = build_opts(&config(SslMode::Required, 10)).expect("opts");
        let ssl = required.ssl_opts().expect("required ssl");
        assert!(ssl.accept_invalid_certs());
        assert!(ssl.skip_domain_validation());

        let preferred = build_opts(&config(SslMode::Preferred, 10)).expect("preferred opts");
        let ssl = preferred.ssl_opts().expect("preferred ssl");
        assert!(ssl.accept_invalid_certs());
        assert!(ssl.skip_domain_validation());

        let verify_ca = build_opts(&config(SslMode::VerifyCa, 10)).expect("opts");
        let ssl = verify_ca.ssl_opts().expect("verify ca ssl");
        assert!(!ssl.accept_invalid_certs());
        assert!(ssl.skip_domain_validation());

        let verify_identity = build_opts(&config(SslMode::VerifyIdentity, 10)).expect("opts");
        let ssl = verify_identity.ssl_opts().expect("verify identity ssl");
        assert!(!ssl.accept_invalid_certs());
        assert!(!ssl.skip_domain_validation());
    }

    #[test]
    fn identifies_preferred_tls_fallback_errors() {
        let ssl_error =
            AppError::connection_failed("TLS error: server does not support SSL", None, None);
        assert!(app_error_is_tls_failure(&ssl_error));
        let auth_error = AppError::connection_failed(
            "Access denied for user",
            Some(1045),
            Some("28000".to_string()),
        );
        assert!(!app_error_is_tls_failure(&auth_error));
    }
}
