//! Connection lifecycle and MySQL pool registry.
//!
//! `ConnectionManager` owns the live connection pools, their lifecycle status,
//! and the query cancellation registry. Persistent profiles and secrets live in
//! `StorageService`; this module intentionally never emits passwords in logs or
//! summaries.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, Instant};

use mysql_async::prelude::Queryable;
use mysql_async::{
    Conn, DriverError, Error as MysqlError, IoError, Opts, OptsBuilder, Pool, PoolConstraints,
    PoolOpts, SslOpts,
};
use tokio::sync::{Mutex as AsyncMutex, RwLock, Semaphore};
use tokio::time::timeout;

use crate::error::{AppError, AppResult};
use crate::mysql_codec::{clear_column_comment_cache_for_connection, map_mysql_error};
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
        self.queries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|_, query| query.connection_id != connection_id);
    }

    /// Marks every query for a connection as cancelled and returns the
    /// affected active-query records. Used before tearing a pool down so
    /// server-side work does not linger after a disconnect/edit/delete.
    pub fn mark_connection_cancelled(&self, connection_id: &str) -> Vec<ActiveQuery> {
        let queries = self
            .queries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut affected = Vec::new();
        for query in queries.values() {
            if query.connection_id == connection_id {
                query.cancel_flag.store(true, Ordering::SeqCst);
                affected.push(query.clone());
            }
        }
        affected
    }
}

/// Maximum connections one pooled profile can hold at once.
const MAX_POOL_CONNECTIONS_PER_PROFILE: usize = 10;
/// Global cap over reserved pool slots (including pools still draining) owned
/// by one `ConnectionManager`.
pub const MAX_TOTAL_POOL_CONNECTIONS: usize = 64;
/// Cap over reserved pool slots for profiles targeting the same MySQL
/// `host:port`. Multiple profiles to one server still cannot collectively
/// exhaust a small MySQL `max_connections`.
pub const MAX_ENDPOINT_POOL_CONNECTIONS: usize = 24;
/// Upper bound for each KILL stage (helper connect, query, disconnect) and for
/// the aggregate cancellation window.
const KILL_CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);
/// Hard deadline for background pool teardown.
const POOL_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Hard deadline for closing a dirty checked-out connection before returning an
/// error to the query caller.
const DIRTY_CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);
/// Concurrent KILL helpers when tearing down many active queries.
const MAX_CONCURRENT_KILL_HELPERS: usize = 8;

struct LiveConnection {
    pool: Pool,
    /// Monotonic generation used so a late reconnect cannot replace a newer
    /// pool or configuration saved while it was being built.
    generation: u64,
    budget: PoolBudget,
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
    /// Bounds simultaneous pool connections globally and per `host:port`
    /// endpoint. Reservations are allocated before a pool is created and
    /// released only after that pool's teardown deadline.
    global_slots: AtomicUsize,
    pool_budgets: StdMutex<HashMap<String, PoolBudget>>,
    retired_budgets: StdMutex<Vec<(Instant, PoolBudget)>>,
    endpoint_slots: StdMutex<HashMap<String, usize>>,
    connection_epochs: StdMutex<HashMap<String, u64>>,
    reconnect_locks: StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    reconnect_backoff: StdMutex<HashMap<String, Instant>>,
    reconnect_metrics: StdMutex<HashMap<String, ReconnectMetric>>,
    pool_generation: AtomicU64,
    budget_generation: AtomicU64,
}

#[derive(Debug, Clone, Copy, Default)]
struct ReconnectMetric {
    attempts: u64,
    suppressed: u64,
}

impl ConnectionManager {
    pub fn new(storage: StorageService, active_queries: Arc<ActiveQueryRegistry>) -> Self {
        Self {
            connections: RwLock::new(HashMap::new()),
            transient_statuses: RwLock::new(HashMap::new()),
            storage,
            active_queries,
            last_probe: StdRwLock::new(HashMap::new()),
            global_slots: AtomicUsize::new(0),
            pool_budgets: StdMutex::new(HashMap::new()),
            retired_budgets: StdMutex::new(Vec::new()),
            endpoint_slots: StdMutex::new(HashMap::new()),
            connection_epochs: StdMutex::new(HashMap::new()),
            reconnect_locks: StdMutex::new(HashMap::new()),
            reconnect_backoff: StdMutex::new(HashMap::new()),
            reconnect_metrics: StdMutex::new(HashMap::new()),
            pool_generation: AtomicU64::new(1),
            budget_generation: AtomicU64::new(1),
        }
    }

    fn with_probe_cache<T>(&self, operation: impl FnOnce(&mut HashMap<String, Instant>) -> T) -> T {
        let mut cache = match self.last_probe.write() {
            Ok(guard) => guard,
            Err(poisoned) => {
                eprintln!("OpenCat: connection probe cache lock was poisoned; clearing state");
                let mut guard = poisoned.into_inner();
                guard.clear();
                self.last_probe.clear_poison();
                guard
            }
        };
        operation(&mut cache)
    }

    fn probe_is_fresh(&self, connection_id: &str) -> bool {
        self.with_probe_cache(|cache| {
            cache
                .get(connection_id)
                .is_some_and(|at| at.elapsed() < PING_REUSE_WINDOW)
        })
    }

    fn mark_probed(&self, connection_id: &str) {
        self.with_probe_cache(|cache| {
            cache.insert(connection_id.to_string(), Instant::now());
        });
    }

    fn clear_probe(&self, connection_id: &str) {
        self.with_probe_cache(|cache| {
            cache.remove(connection_id);
        });
    }

    fn endpoint_key(config: &ConnectionConfig) -> String {
        format!(
            "{}:{}",
            config.host.trim().to_ascii_lowercase(),
            config.port
        )
    }

    fn next_generation(&self) -> u64 {
        self.pool_generation.fetch_add(1, Ordering::SeqCst)
    }

    fn next_budget_id(&self) -> u64 {
        self.budget_generation.fetch_add(1, Ordering::SeqCst)
    }

    fn bump_epoch(&self, connection_id: &str) -> u64 {
        let mut epochs = self
            .connection_epochs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let epoch = epochs
            .entry(connection_id.to_string())
            .and_modify(|value| *value = value.saturating_add(1))
            .or_insert(1);
        *epoch
    }

    fn current_epoch(&self, connection_id: &str) -> u64 {
        self.connection_epochs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(connection_id)
            .copied()
            .unwrap_or(0)
    }

    fn reconnect_lock(&self, connection_id: &str) -> Arc<AsyncMutex<()>> {
        self.reconnect_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(connection_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    fn reconnect_backoff_remaining(&self, connection_id: &str) -> Option<Duration> {
        let backoff = self
            .reconnect_backoff
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        backoff.get(connection_id).and_then(|deadline| {
            let now = Instant::now();
            deadline
                .checked_duration_since(now)
                .filter(|left| !left.is_zero())
        })
    }

    fn set_reconnect_backoff(&self, connection_id: &str, duration: Duration) {
        self.reconnect_backoff
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(connection_id.to_string(), Instant::now() + duration);
    }

    fn clear_reconnect_backoff(&self, connection_id: &str) {
        self.reconnect_backoff
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(connection_id);
    }

    fn note_reconnect_attempt(&self, connection_id: &str, suppressed: bool) {
        let mut metrics = self
            .reconnect_metrics
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let metric = metrics.entry(connection_id.to_string()).or_default();
        if suppressed {
            metric.suppressed = metric.suppressed.saturating_add(1);
        } else {
            metric.attempts = metric.attempts.saturating_add(1);
        }
    }

    fn prune_retired_budgets(&self) {
        let now = Instant::now();
        let expired: Vec<PoolBudget> = {
            let mut retired = self
                .retired_budgets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut keep = Vec::with_capacity(retired.len());
            let mut expired = Vec::new();
            for (expires_at, budget) in retired.drain(..) {
                if expires_at <= now {
                    expired.push(budget);
                } else {
                    keep.push((expires_at, budget));
                }
            }
            *retired = keep;
            expired
        };
        if expired.is_empty() {
            return;
        }
        let mut slots = self
            .endpoint_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for budget in expired {
            self.global_slots.fetch_sub(budget.size, Ordering::SeqCst);
            if let Some(current) = slots.get_mut(&budget.endpoint_key) {
                *current = current.saturating_sub(budget.size);
                if *current == 0 {
                    slots.remove(&budget.endpoint_key);
                }
            }
        }
    }

    fn allocate_budget(
        &self,
        connection_id: &str,
        config: &ConnectionConfig,
    ) -> AppResult<PoolBudget> {
        self.prune_retired_budgets();
        let endpoint_key = Self::endpoint_key(config);
        let mut budgets = self
            .pool_budgets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut slots = self
            .endpoint_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = budgets.get(connection_id).cloned();
        let previous_slots = previous.as_ref().map_or(0, |budget| budget.size);
        let replacing_same_endpoint = previous
            .as_ref()
            .is_some_and(|budget| budget.endpoint_key == endpoint_key);
        let currently_reserved = slots
            .get(&endpoint_key)
            .copied()
            .unwrap_or(0)
            .saturating_sub(if replacing_same_endpoint {
                previous_slots
            } else {
                0
            });
        let remaining_endpoint = MAX_ENDPOINT_POOL_CONNECTIONS.saturating_sub(currently_reserved);
        if remaining_endpoint == 0 {
            return Err(AppError::connection_failed(
                format!(
                    "MySQL endpoint '{endpoint_key}' connection budget of {MAX_ENDPOINT_POOL_CONNECTIONS} is exhausted"
                ),
                None,
                None,
            ));
        }
        let currently_global =
            self.global_slots
                .load(Ordering::SeqCst)
                .saturating_sub(if replacing_same_endpoint {
                    previous_slots
                } else {
                    0
                });
        let remaining_global = MAX_TOTAL_POOL_CONNECTIONS.saturating_sub(currently_global);
        if remaining_global == 0 {
            return Err(AppError::connection_failed(
                format!(
                    "Global MySQL connection budget of {MAX_TOTAL_POOL_CONNECTIONS} is exhausted"
                ),
                None,
                None,
            ));
        }
        let peers = budgets
            .values()
            .filter(|budget| {
                budget.endpoint_key == endpoint_key && !budget.connection_id.eq(connection_id)
            })
            .count();
        let fair_share = (MAX_ENDPOINT_POOL_CONNECTIONS / (peers + 1)).max(1);
        let size = MAX_POOL_CONNECTIONS_PER_PROFILE
            .min(fair_share)
            .min(remaining_endpoint)
            .min(remaining_global)
            .max(1);
        if let Some(previous) = previous {
            if previous.endpoint_key != endpoint_key {
                if let Some(current) = slots.get_mut(&previous.endpoint_key) {
                    *current = current.saturating_sub(previous.size);
                    if *current == 0 {
                        slots.remove(&previous.endpoint_key);
                    }
                }
            }
            self.global_slots.fetch_sub(previous.size, Ordering::SeqCst);
        }
        *slots.entry(endpoint_key.clone()).or_insert(0) = currently_reserved.saturating_add(size);
        self.global_slots.fetch_add(size, Ordering::SeqCst);
        let budget = PoolBudget {
            reservation_id: self.next_budget_id(),
            connection_id: connection_id.to_string(),
            endpoint_key,
            size,
        };
        budgets.insert(connection_id.to_string(), budget.clone());
        Ok(budget)
    }

    fn dispose_budget(&self, connection_id: &str, budget: PoolBudget) {
        let released_active = {
            let mut budgets = self
                .pool_budgets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if budgets
                .get(connection_id)
                .is_some_and(|current| current.reservation_id == budget.reservation_id)
            {
                budgets.remove(connection_id);
                true
            } else {
                false
            }
        };
        if !released_active {
            // The reservation was already replaced or retired by a newer
            // generation; its accounting was settled at replacement time.
            return;
        }
        let mut slots = self
            .endpoint_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(current) = slots.get_mut(&budget.endpoint_key) {
            *current = current.saturating_sub(budget.size);
            if *current == 0 {
                slots.remove(&budget.endpoint_key);
            }
        }
        self.global_slots.fetch_sub(budget.size, Ordering::SeqCst);
    }

    async fn acquire_connection_with_budget(
        &self,
        config: &ConnectionConfig,
    ) -> AppResult<(Pool, Conn, PoolBudget)> {
        let budget = self.allocate_budget(&config.id, config)?;
        let timeout_duration = Duration::from_secs(timeout_secs(config));
        let opts = match build_opts_with_mode_and_limit(config, config.ssl_mode, budget.size) {
            Ok(opts) => opts,
            Err(error) => {
                self.dispose_budget(&config.id, budget);
                return Err(error);
            }
        };
        let pool = Pool::new(opts);
        match acquire_from_pool(&pool, timeout_duration).await {
            Ok(conn) => Ok((pool, conn, budget)),
            Err(error) => {
                self.dispose_budget(&config.id, budget);
                let _ = with_timeout(POOL_DISCONNECT_TIMEOUT, pool.disconnect()).await;
                if config.ssl_mode == SslMode::Preferred && app_error_is_tls_failure(&error) {
                    let budget = self.allocate_budget(&config.id, config)?;
                    let fallback_opts = match build_opts_with_mode_and_limit(
                        config,
                        SslMode::Disabled,
                        budget.size,
                    ) {
                        Ok(opts) => opts,
                        Err(fallback_error) => {
                            self.dispose_budget(&config.id, budget);
                            return Err(fallback_error);
                        }
                    };
                    let fallback_pool = Pool::new(fallback_opts);
                    match acquire_from_pool(&fallback_pool, timeout_duration).await {
                        Ok(conn) => return Ok((fallback_pool, conn, budget)),
                        Err(fallback_error) => {
                            self.dispose_budget(&config.id, budget);
                            let _ =
                                with_timeout(POOL_DISCONNECT_TIMEOUT, fallback_pool.disconnect())
                                    .await;
                            return Err(fallback_error);
                        }
                    }
                }
                Err(error)
            }
        }
    }

    pub fn active_queries(&self) -> Arc<ActiveQueryRegistry> {
        self.active_queries.clone()
    }

    pub fn storage(&self) -> &StorageService {
        &self.storage
    }

    /// Read-only pool metrics for diagnostics and tests. The per-pool
    /// snapshot contains live connection counts and pool lifecycle counters
    /// without exposing credentials or profile secrets.
    pub fn pool_metrics(&self) -> HashMap<String, Arc<mysql_async::Metrics>> {
        self.connections
            .try_read()
            .map(|connections| {
                connections
                    .iter()
                    .map(|(id, live)| (id.clone(), live.pool.metrics()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Monotonic pool generation per live connection. A higher generation
    /// means a later successful connect/reconnect; tests and diagnostics can
    /// use this to verify stale rebuilds never replace newer pools.
    pub fn pool_generations(&self) -> HashMap<String, u64> {
        self.connections
            .try_read()
            .map(|connections| {
                connections
                    .iter()
                    .map(|(id, live)| (id.clone(), live.generation))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Lightweight snapshot of connection budget usage for tests and future
    /// diagnostics commands.
    pub fn connection_budget_stats(&self) -> ConnectionBudgetStats {
        self.prune_retired_budgets();
        let used_global = self.global_slots.load(Ordering::SeqCst);
        let endpoints = self
            .endpoint_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let reconnect = self
            .reconnect_metrics
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .map(|(id, metric)| (id.clone(), (metric.attempts, metric.suppressed)))
            .collect();
        ConnectionBudgetStats {
            total_limit: MAX_TOTAL_POOL_CONNECTIONS,
            used_total: used_global,
            endpoint_limit: MAX_ENDPOINT_POOL_CONNECTIONS,
            endpoint_used: endpoints,
            reconnect,
        }
    }

    /// Bounds and cancel all active server-side work for a connection before
    /// its pool is removed. The function is intentionally time-bounded so a
    /// dead endpoint cannot stall disconnect/edit/delete commands.
    async fn cancel_active_queries(&self, connection_id: &str, config: Option<&ConnectionConfig>) {
        let active = self.active_queries.mark_connection_cancelled(connection_id);
        if active.is_empty() {
            return;
        }
        let config = match config.cloned() {
            Some(config) => Some(config),
            None => self.storage.get_connection(connection_id).await.ok(),
        };
        let Some(config) = config else {
            return;
        };
        let kill_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_KILL_HELPERS));
        let mut jobs = Vec::new();
        for query in active {
            if query.mysql_conn_id == 0 {
                continue;
            }
            let config = config.clone();
            let mysql_conn_id = query.mysql_conn_id;
            let kill_limit = kill_limit.clone();
            jobs.push(tokio::spawn(async move {
                let Ok(_permit) = kill_limit.acquire_owned().await else {
                    return;
                };
                let _ =
                    kill_query_with_config(&config, mysql_conn_id, KILL_CONNECTION_TIMEOUT).await;
            }));
        }
        let deadline =
            tokio::time::Instant::now() + KILL_CONNECTION_TIMEOUT + Duration::from_secs(2);
        for mut job in jobs {
            if tokio::time::timeout_at(deadline, &mut job).await.is_err() {
                job.abort();
            }
        }
    }

    async fn retire_live(&self, live: LiveConnection, connection_id: &str) {
        let was_current = {
            let mut budgets = self
                .pool_budgets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if budgets
                .get(connection_id)
                .is_some_and(|current| current.reservation_id == live.budget.reservation_id)
            {
                budgets.remove(connection_id);
                true
            } else {
                false
            }
        };
        if was_current {
            // Keep the reservation for the hard teardown window, then reclaim
            // it; this prevents a burst of reconnects from opening unbounded
            // old/new pools simultaneously while still bounding the overlap.
            self.retired_budgets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((
                    Instant::now() + POOL_DISCONNECT_TIMEOUT + Duration::from_secs(1),
                    live.budget,
                ));
        }
        spawn_pool_disconnect(live.pool);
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
            clear_column_comment_cache_for_connection(connection_id);
            // Bump even when no pool is live: an in-flight connect/reconnect
            // for the previous profile must not insert a stale pool after save.
            let epoch = self.bump_epoch(connection_id);
            let live_config = self
                .existing_pool(connection_id)
                .await
                .map(|(_, config)| config);
            if live_config.is_some() {
                self.cancel_active_queries(connection_id, live_config.as_deref())
                    .await;
            }
            let was_live = {
                let mut connections = self.connections.write().await;
                connections.remove(connection_id)
            };
            if let Some(live) = was_live {
                self.retire_live(live, connection_id).await;
                if let Ok(fresh_config) = self.storage.get_connection(connection_id).await {
                    let generation = self.next_generation();
                    match self.acquire_connection_with_budget(&fresh_config).await {
                        Ok((pool, conn, budget)) => {
                            drop(conn);
                            let fresh_config = Arc::new(fresh_config);
                            let mut connections = self.connections.write().await;
                            if self.current_epoch(connection_id) == epoch {
                                connections.insert(
                                    connection_id.to_string(),
                                    LiveConnection {
                                        pool,
                                        generation,
                                        budget,
                                        config: fresh_config,
                                        status: ConnectionStatus::Connected,
                                    },
                                );
                                drop(connections);
                                self.clear_reconnect_backoff(connection_id);
                                self.mark_probed(connection_id);
                                self.clear_transient_status(connection_id).await;
                            } else {
                                drop(connections);
                                self.dispose_budget(connection_id, budget);
                                spawn_pool_disconnect(pool);
                            }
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
        let epoch = self.bump_epoch(connection_id);
        self.cancel_active_queries(connection_id, Some(&config))
            .await;
        clear_column_comment_cache_for_connection(connection_id);
        let old = {
            let mut connections = self.connections.write().await;
            connections.remove(connection_id)
        };
        if let Some(live) = old {
            self.retire_live(live, connection_id).await;
        }

        let generation = self.next_generation();
        let (pool, conn, budget) = match self.acquire_connection_with_budget(&config).await {
            Ok(result) => result,
            Err(error) => {
                self.set_transient_status(connection_id, ConnectionStatus::Error)
                    .await;
                return Err(error);
            }
        };
        drop(conn);

        {
            let mut connections = self.connections.write().await;
            if self.current_epoch(connection_id) == epoch {
                connections.insert(
                    connection_id.to_string(),
                    LiveConnection {
                        pool,
                        generation,
                        budget,
                        config: Arc::new(config.clone()),
                        status: ConnectionStatus::Connected,
                    },
                );
            } else {
                // A newer connect/save/disconnect won the race while this
                // connection was being established.
                drop(connections);
                self.dispose_budget(&config.id, budget);
                let _ = with_timeout(POOL_DISCONNECT_TIMEOUT, pool.disconnect()).await;
                self.set_transient_status(connection_id, ConnectionStatus::Disconnected)
                    .await;
                return Ok(ConnectionStatus::Disconnected);
            }
        }
        self.clear_reconnect_backoff(connection_id);
        self.mark_probed(connection_id);
        self.clear_transient_status(connection_id).await;
        Ok(ConnectionStatus::Connected)
    }

    pub async fn disconnect_connection(&self, connection_id: &str) -> AppResult<()> {
        // Bump the epoch before cancelling so an in-flight reconnect cannot put
        // a stale pool back after the user disconnected.
        self.bump_epoch(connection_id);
        let live_config = self
            .existing_pool(connection_id)
            .await
            .map(|(_, config)| config);
        self.cancel_active_queries(connection_id, live_config.as_deref())
            .await;
        self.clear_probe(connection_id);
        let live = {
            let mut connections = self.connections.write().await;
            connections.remove(connection_id)
        };
        self.clear_transient_status(connection_id).await;
        if let Some(live) = live {
            self.retire_live(live, connection_id).await;
        }
        clear_column_comment_cache_for_connection(connection_id);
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
                    let (fresh_pool, latest_config) =
                        self.existing_pool(connection_id).await.ok_or_else(|| {
                            AppError::connection_failed(
                                format!("Connection '{connection_id}' is not connected"),
                                None,
                                None,
                            )
                        })?;
                    // A concurrent storage edit may have installed a newer
                    // pool while this caller waited. Do not use a stale
                    // snapshot if its epoch is already behind.
                    if latest_config.as_ref() != &config {
                        return Err(AppError::connection_failed(
                            format!("Connection '{connection_id}' changed while reconnecting"),
                            None,
                            None,
                        ));
                    }
                    pool = fresh_pool;
                }
                config
            }
            Err(_) => (*cached_config).clone(),
        };

        let checkout_timeout = Duration::from_secs(timeout_secs(&config));
        match with_timeout(checkout_timeout, pool.get_conn()).await {
            Ok(Ok(mut conn)) => {
                // `PoolOpts::with_reset_connection(true)` replays the pool setup
                // commands (`SET NAMES`, `sql_mode`, `USE <default db>`) on every
                // checkout, so a fresh probe is only needed when the pool has not
                // been validated recently.
                if self.probe_is_fresh(connection_id) {
                    return Ok(conn);
                }
                let ping = with_timeout(checkout_timeout, conn.ping()).await;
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
                                discard_conn(conn).await;
                                return self.reconnect_from_config(&config).await;
                            }
                        }
                        Ok(conn)
                    }
                    Err(_) => {
                        discard_conn(conn).await;
                        self.reconnect_from_config(&config).await
                    }
                    Ok(Err(error)) if error.is_fatal() => {
                        discard_conn(conn).await;
                        self.reconnect_from_config(&config).await
                    }
                    Ok(Err(error)) => {
                        discard_conn(conn).await;
                        Err(map_connect_error(error))
                    }
                }
            }
            Ok(Err(error)) if error.is_fatal() => self.reconnect_from_config(&config).await,
            Ok(Err(error)) => Err(map_connect_error(error)),
            Err(_) => {
                // Under saturation this timeout means the pool is busy, not
                // broken; do not create a second fleet just because checkout
                // waited too long. The caller receives a bounded error.
                Err(AppError::connection_failed(
                    "Timed out while waiting for a pooled MySQL connection",
                    None,
                    None,
                ))
            }
        }
    }

    async fn existing_pool(&self, connection_id: &str) -> Option<(Pool, Arc<ConnectionConfig>)> {
        let connections = self.connections.read().await;
        connections
            .get(connection_id)
            .map(|live| (live.pool.clone(), live.config.clone()))
    }

    async fn existing_pool_generation(&self, connection_id: &str) -> Option<u64> {
        let connections = self.connections.read().await;
        connections.get(connection_id).map(|live| live.generation)
    }

    async fn reconnect_from_config(&self, config: &ConnectionConfig) -> AppResult<Conn> {
        // Single-flight per connection id: concurrent callers that all observed
        // a stale checkout or pool timeout wait for one rebuild rather than
        // opening a fleet of replacement pools.
        let reconnect_lock = self.reconnect_lock(&config.id);
        let generation_before_lock = self.existing_pool_generation(&config.id).await;
        let _single_flight = reconnect_lock.lock().await;
        let current_epoch = self.current_epoch(&config.id);
        if self.reconnect_backoff_remaining(&config.id).is_some() || current_epoch == 0 {
            self.note_reconnect_attempt(&config.id, true);
            return Err(AppError::connection_failed(
                format!(
                    "Connection '{}' is temporarily cooling down after a reconnect failure",
                    config.id
                ),
                None,
                None,
            ));
        }

        // Another caller may have completed the rebuild while this caller was
        // waiting for the per-connection lock. If the pool generation changed,
        // return a fresh connection from that pool instead of creating another.
        let generation_after_lock = self.existing_pool_generation(&config.id).await;
        if generation_before_lock != generation_after_lock {
            if let Some((pool, cached_config)) = self.existing_pool(&config.id).await {
                if cached_config.as_ref() == config {
                    let timeout_duration = Duration::from_secs(timeout_secs(config));
                    return self.checkout_and_probe(pool, timeout_duration).await;
                }
            }
        }

        self.note_reconnect_attempt(&config.id, false);
        // Refresh the profile before reconnecting so a pool checkout failure
        // cannot revive a stale endpoint or stale read-only/TLS settings.
        let fresh_config = self
            .storage
            .get_connection(&config.id)
            .await
            .unwrap_or_else(|_| config.clone());
        let epoch = self.current_epoch(&fresh_config.id);
        if epoch != current_epoch {
            self.note_reconnect_attempt(&fresh_config.id, true);
            return Err(AppError::connection_failed(
                format!(
                    "Connection '{}' changed while reconnecting",
                    fresh_config.id
                ),
                None,
                None,
            ));
        }

        let previous_config = self
            .existing_pool(&fresh_config.id)
            .await
            .map(|(_, config)| config);
        if previous_config.is_some() {
            self.cancel_active_queries(&fresh_config.id, previous_config.as_deref())
                .await;
        }
        let previous = {
            let mut connections = self.connections.write().await;
            connections.remove(&fresh_config.id)
        };
        if let Some(previous) = previous {
            clear_column_comment_cache_for_connection(&fresh_config.id);
            self.retire_live(previous, &fresh_config.id).await;
        }
        let generation = self.next_generation();
        let (pool, conn, budget) = match self.acquire_connection_with_budget(&fresh_config).await {
            Ok(result) => result,
            Err(error) => {
                self.set_reconnect_backoff(&fresh_config.id, Duration::from_secs(2));
                self.set_transient_status(&fresh_config.id, ConnectionStatus::Error)
                    .await;
                return Err(error);
            }
        };

        {
            let mut connections = self.connections.write().await;
            if self.current_epoch(&fresh_config.id) != epoch {
                drop(connections);
                self.dispose_budget(&fresh_config.id, budget);
                let _ = with_timeout(POOL_DISCONNECT_TIMEOUT, pool.disconnect()).await;
                self.note_reconnect_attempt(&fresh_config.id, true);
                return Err(AppError::connection_failed(
                    format!(
                        "Connection '{}' was closed before reconnect completed",
                        fresh_config.id
                    ),
                    None,
                    None,
                ));
            }
            connections.insert(
                fresh_config.id.clone(),
                LiveConnection {
                    pool,
                    generation,
                    budget,
                    config: Arc::new(fresh_config.clone()),
                    status: ConnectionStatus::Connected,
                },
            );
        }
        self.clear_reconnect_backoff(&fresh_config.id);
        self.mark_probed(&fresh_config.id);
        self.clear_transient_status(&fresh_config.id).await;
        Ok(conn)
    }

    async fn checkout_and_probe(&self, pool: Pool, timeout_duration: Duration) -> AppResult<Conn> {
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

    async fn rebuild_live_connection(&self, config: &ConnectionConfig) -> AppResult<()> {
        let reconnect_lock = self.reconnect_lock(&config.id);
        let _single_flight = reconnect_lock.lock().await;
        if let Some((_, live_config)) = self.existing_pool(&config.id).await {
            if live_config.as_ref() == config {
                return Ok(());
            }
        }
        self.bump_epoch(&config.id);
        let epoch = self.current_epoch(&config.id);
        let old_config = self
            .existing_pool(&config.id)
            .await
            .map(|(_, old_config)| old_config);
        if old_config.is_some() {
            clear_column_comment_cache_for_connection(&config.id);
            self.cancel_active_queries(&config.id, old_config.as_deref())
                .await;
        }
        let old = {
            let mut connections = self.connections.write().await;
            connections.remove(&config.id)
        };
        if let Some(old) = old {
            self.retire_live(old, &config.id).await;
        }
        let generation = self.next_generation();
        match self.acquire_connection_with_budget(config).await {
            Ok((pool, conn, budget)) => {
                drop(conn);
                let mut connections = self.connections.write().await;
                if self.current_epoch(&config.id) == epoch {
                    connections.insert(
                        config.id.clone(),
                        LiveConnection {
                            pool,
                            generation,
                            budget,
                            config: Arc::new(config.clone()),
                            status: ConnectionStatus::Connected,
                        },
                    );
                    drop(connections);
                    self.mark_probed(&config.id);
                    self.clear_transient_status(&config.id).await;
                    Ok(())
                } else {
                    drop(connections);
                    self.dispose_budget(&config.id, budget);
                    spawn_pool_disconnect(pool);
                    Err(AppError::connection_failed(
                        format!("Connection '{}' changed while rebuilding", config.id),
                        None,
                        None,
                    ))
                }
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
        kill_query_with_config(&config, mysql_conn_id, KILL_CONNECTION_TIMEOUT).await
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
    build_opts_with_mode_and_limit(config, ssl_mode, MAX_POOL_CONNECTIONS_PER_PROFILE)
}

fn build_opts_with_mode_and_limit(
    config: &ConnectionConfig,
    ssl_mode: SslMode,
    max_pool_size: usize,
) -> AppResult<Opts> {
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

    let max_pool_size = max_pool_size.clamp(1, MAX_POOL_CONNECTIONS_PER_PROFILE);
    let pool_constraints = PoolConstraints::new(0, max_pool_size)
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
    if config.read_only {
        // Reinforce the SQL classifier at the server session level and reapply
        // it after every COM_RESET_CONNECTION pool reset.
        setup.push("SET SESSION TRANSACTION READ ONLY".to_string());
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
            discard_conn(conn).await;
            Ok(Err(error))
        }
        Err(elapsed) => {
            discard_conn(conn).await;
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
            discard_conn(conn).await;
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
        if with_timeout(POOL_DISCONNECT_TIMEOUT, pool.disconnect())
            .await
            .is_err()
        {
            eprintln!("OpenCat: timed out while closing a retired MySQL connection pool");
        }
    });
}

#[derive(Debug, Clone)]
struct PoolBudget {
    reservation_id: u64,
    connection_id: String,
    endpoint_key: String,
    size: usize,
}

/// Read-only connection budget and reconnect diagnostics returned for tests and
/// future status surfaces.
#[derive(Debug, Clone)]
pub struct ConnectionBudgetStats {
    pub total_limit: usize,
    pub used_total: usize,
    pub endpoint_limit: usize,
    pub endpoint_used: HashMap<String, usize>,
    pub reconnect: HashMap<String, (u64, u64)>,
}

async fn kill_query_with_config(
    config: &ConnectionConfig,
    mysql_conn_id: u32,
    timeout_duration: Duration,
) -> AppResult<()> {
    let sql = format!("KILL QUERY {}", mysql_conn_id);
    let mut control_config = config.clone();
    control_config.read_only = false;
    // A dedicated connection is used instead of a pooled one: when the pool is
    // saturated by long-running queries, `pool.get_conn()` would block (or time
    // out) and the cancel request would never reach the server.
    let mut killer =
        match with_timeout(timeout_duration, Conn::new(build_opts(&control_config)?)).await {
            Ok(Ok(conn)) => conn,
            Ok(Err(error)) => return Err(map_connect_error(error)),
            Err(_) => return Err(connect_timeout_error()),
        };
    let query_result = match with_timeout(
        timeout_duration,
        mysql_async::prelude::Queryable::query_drop(&mut killer, sql),
    )
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(map_mysql_error(error, "query")),
        Err(_) => Err(response_timeout_error()),
    };
    // Every stage (connect, KILL, disconnect) has its own deadline. On error or
    // timeout the killer is still explicitly disconnected with a bound before
    // returning the original failure.
    let _ = with_timeout(timeout_duration, killer.disconnect()).await;
    query_result
}

/// Forces a checked-out `Conn` out of its pool and closes it with a hard
/// timeout. Use this after query timeout, cancellation, or IO/protocol errors
/// instead of returning a potentially half-drained connection to the pool.
pub async fn discard_conn(conn: Conn) {
    if with_timeout(DIRTY_CONNECTION_TIMEOUT, conn.disconnect())
        .await
        .is_err()
    {
        eprintln!("OpenCat: timed out while discarding a dirty MySQL connection");
    }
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
    fn read_only_pool_setup_replays_server_side_read_only_boundary() {
        let mut read_only = config(SslMode::Disabled, 10);
        read_only.read_only = true;
        let opts = build_opts(&read_only).expect("read-only opts");
        assert!(opts
            .setup()
            .iter()
            .any(|command| command == "SET SESSION TRANSACTION READ ONLY"));
        // KILL helpers deliberately open a normal control session; otherwise
        // the read-only session mode would reject KILL QUERY itself.
        let mut control = read_only.clone();
        control.read_only = false;
        let control_opts = build_opts(&control).expect("control opts");
        assert!(!control_opts
            .setup()
            .iter()
            .any(|command| command == "SET SESSION TRANSACTION READ ONLY"));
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
    #[test]
    fn pool_budget_enforces_per_endpoint_global_caps_and_reclaims() {
        let dir = std::env::temp_dir().join(format!("opencat-budget-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::with_dir(&dir).expect("storage");
        let manager = ConnectionManager::new(storage, Arc::new(ActiveQueryRegistry::new()));

        for index in 0..4 {
            let mut cfg = config(SslMode::Disabled, 5);
            cfg.id = format!("same-{index}");
            cfg.host = "db.example.test".to_string();
            cfg.port = 3306;
            if index < 3 {
                manager
                    .allocate_budget(&cfg.id, &cfg)
                    .expect("endpoint slot");
            } else {
                assert!(
                    manager.allocate_budget(&cfg.id, &cfg).is_err(),
                    "fourth profile on one endpoint must exceed the endpoint cap"
                );
            }
        }
        let endpoint_stats = manager.connection_budget_stats();
        assert_eq!(endpoint_stats.used_total, MAX_ENDPOINT_POOL_CONNECTIONS);
        assert_eq!(
            endpoint_stats
                .endpoint_used
                .get("db.example.test:3306")
                .copied(),
            Some(MAX_ENDPOINT_POOL_CONNECTIONS)
        );

        // Separate endpoints share the global budget; once all 64 slots are
        // reserved another endpoint is rejected rather than exceeding the cap.
        let mut allocations = Vec::new();
        let mut overflowed = false;
        for index in 0..10 {
            let mut cfg = config(SslMode::Disabled, 5);
            cfg.id = format!("global-{index}");
            cfg.host = format!("node-{index}.example.test");
            match manager.allocate_budget(&cfg.id, &cfg) {
                Ok(budget) => allocations.push((cfg.id.clone(), budget)),
                Err(_) => {
                    overflowed = true;
                    break;
                }
            }
        }
        assert!(overflowed, "global cap should reject a later endpoint");
        assert_eq!(
            manager.connection_budget_stats().used_total,
            MAX_TOTAL_POOL_CONNECTIONS
        );

        for (id, budget) in allocations {
            manager.dispose_budget(&id, budget);
        }
        let endpoint_ids: Vec<String> = manager
            .pool_budgets
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for cfg_id in endpoint_ids {
            let budget = manager
                .pool_budgets
                .lock()
                .unwrap()
                .get(&cfg_id)
                .cloned()
                .expect("budget");
            manager.dispose_budget(&cfg_id, budget);
        }
        assert_eq!(manager.connection_budget_stats().used_total, 0);
        assert!(manager.pool_metrics().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stale_budget_dispose_is_idempotent() {
        let dir =
            std::env::temp_dir().join(format!("opencat-budget-idem-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::with_dir(&dir).expect("storage");
        let manager = ConnectionManager::new(storage, Arc::new(ActiveQueryRegistry::new()));
        let cfg = config(SslMode::Disabled, 5);
        let budget = manager.allocate_budget(&cfg.id, &cfg).expect("budget");
        manager.dispose_budget(&cfg.id, budget.clone());
        assert_eq!(manager.connection_budget_stats().used_total, 0);

        // A replacement reservation with the same connection id and size must
        // not be released by a late stale clone from the old generation.
        let replacement = manager
            .allocate_budget(&cfg.id, &cfg)
            .expect("replacement budget");
        manager.dispose_budget(&cfg.id, budget);
        assert_eq!(
            manager.connection_budget_stats().used_total,
            replacement.size
        );
        manager.dispose_budget(&cfg.id, replacement);
        assert_eq!(manager.connection_budget_stats().used_total, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pool_connection_limit_is_applied_to_budget_pools() {
        let cfg = config(SslMode::Disabled, 5);
        let opts =
            build_opts_with_mode_and_limit(&cfg, SslMode::Disabled, 3).expect("limited pool opts");
        assert_eq!(opts.pool_opts().constraints().max(), 3);
        let clamped =
            build_opts_with_mode_and_limit(&cfg, SslMode::Disabled, 99).expect("clamped pool opts");
        assert_eq!(
            clamped.pool_opts().constraints().max(),
            MAX_POOL_CONNECTIONS_PER_PROFILE
        );
    }

    #[test]
    fn retired_budget_stays_reserved_until_teardown_deadline() {
        let dir = std::env::temp_dir().join(format!("opencat-retired-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::with_dir(&dir).expect("storage");
        let manager = ConnectionManager::new(storage, Arc::new(ActiveQueryRegistry::new()));
        let cfg = config(SslMode::Disabled, 5);
        let budget = manager
            .allocate_budget(&cfg.id, &cfg)
            .expect("initial budget");
        let size = budget.size;
        manager.pool_budgets.lock().unwrap().remove(&cfg.id);
        manager
            .retired_budgets
            .lock()
            .unwrap()
            .push((Instant::now() + Duration::from_secs(60), budget));

        assert_eq!(manager.connection_budget_stats().used_total, size);
        let mut slots = manager.endpoint_slots.lock().unwrap();
        let entry = slots.values_mut().next().expect("endpoint slot");
        *entry = entry.saturating_sub(size);
        drop(slots);
        manager.global_slots.fetch_sub(size, Ordering::SeqCst);
        manager.retired_budgets.lock().unwrap().clear();
        assert_eq!(manager.connection_budget_stats().used_total, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn endpoint_key_normalizes_host_case_and_keeps_port_separate() {
        let mut upper = config(SslMode::Disabled, 5);
        upper.host = " MySQL.EXAMPLE.com ".to_string();
        upper.port = 3307;
        let mut lower = upper.clone();
        lower.host = "mysql.example.com".to_string();
        assert_eq!(
            ConnectionManager::endpoint_key(&upper),
            ConnectionManager::endpoint_key(&lower)
        );
        lower.port = 3308;
        assert_ne!(
            ConnectionManager::endpoint_key(&upper),
            ConnectionManager::endpoint_key(&lower)
        );
    }
}
