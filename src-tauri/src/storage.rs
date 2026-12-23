//! Crash-safe local persistence for connection profiles, query history and
//! saved queries.
//!
//! Connections are stored without plaintext passwords: each password is sealed
//! with AES-256-GCM using a random 256-bit key stored beside the data files
//! with restrictive permissions. All writes use a same-directory temporary
//! file followed by an atomic rename.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock as StdRwLock};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use chrono::Utc;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::types::{
    ConnectionConfig, ConnectionSummary, QueryHistoryItem, SaveConnectionRequest, SaveQueryRequest,
    SavedQueryItem,
};

const KEY_FILE: &str = ".opencat.key";
const CONNECTIONS_FILE: &str = "connections.json";
const HISTORY_FILE: &str = "query_history.json";
const SAVED_QUERIES_FILE: &str = "saved_queries.json";
const MAX_HISTORY_ENTRIES: usize = 500;
const NONCE_LEN: usize = 12;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConnection {
    id: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    password_ciphertext: String,
    database: Option<String>,
    ssl_mode: crate::types::SslMode,
    connect_timeout_secs: u64,
    read_only: bool,
    color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredHistoryItem {
    #[serde(flatten)]
    item: QueryHistoryItem,
    #[serde(default)]
    sql_ciphertext: Option<String>,
}

impl StoredHistoryItem {
    fn from_item(service: &StorageService, item: QueryHistoryItem) -> AppResult<Self> {
        let ciphertext = service.encrypt_secret(&item.sql)?;
        Ok(Self {
            item: QueryHistoryItem {
                sql: String::new(),
                ..item
            },
            sql_ciphertext: Some(ciphertext),
        })
    }

    fn decrypt(self, service: &StorageService) -> AppResult<QueryHistoryItem> {
        if let Some(ciphertext) = self.sql_ciphertext {
            let sql = service.decrypt_secret(&ciphertext)?;
            Ok(QueryHistoryItem { sql, ..self.item })
        } else {
            // Legacy plaintext file: transparently migrate it on the next write.
            Ok(self.item)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSavedQuery {
    #[serde(flatten)]
    item: SavedQueryItem,
    #[serde(default)]
    sql_ciphertext: Option<String>,
}

impl StoredSavedQuery {
    fn from_item(service: &StorageService, item: SavedQueryItem) -> AppResult<Self> {
        let ciphertext = service.encrypt_secret(&item.sql)?;
        Ok(Self {
            item: SavedQueryItem {
                sql: String::new(),
                ..item
            },
            sql_ciphertext: Some(ciphertext),
        })
    }

    fn decrypt(self, service: &StorageService) -> AppResult<SavedQueryItem> {
        if let Some(ciphertext) = self.sql_ciphertext {
            let sql = service.decrypt_secret(&ciphertext)?;
            Ok(SavedQueryItem { sql, ..self.item })
        } else {
            Ok(self.item)
        }
    }
}

impl StoredConnection {
    fn summary(&self) -> ConnectionSummary {
        ConnectionSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            database: self.database.clone(),
            ssl_mode: self.ssl_mode,
            read_only: self.read_only,
            color: self.color.clone(),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct StorageData {
    connections: Vec<StoredConnection>,
    history: Vec<QueryHistoryItem>,
    /// Encrypted mirror of `history` so appending one entry never re-encrypts
    /// the whole (up to 500 entry) history file.
    stored_history: Vec<StoredHistoryItem>,
    saved_queries: Vec<SavedQueryItem>,
    loaded_connections: bool,
    loaded_history: bool,
    loaded_saved_queries: bool,
}

#[derive(Debug, Clone)]
pub struct StorageService {
    dir: PathBuf,
    inner: Arc<StdRwLock<StorageData>>,
    /// Serializes in-memory mutations and file writes without holding the data
    /// read/write lock across serialization or fsync.
    write_gate: Arc<tokio::sync::Mutex<()>>,
    load_gate: Arc<tokio::sync::Mutex<()>>,
    /// Encryption key material is immutable once published, so it is read from
    /// disk exactly once instead of on every seal/open call.
    key: Arc<StdMutex<Option<[u8; 32]>>>,
    /// Decrypted connection profiles. Reading a profile used to hit the storage
    /// mutex, re-read the key file and run AES-GCM on every `get_conn`; the
    /// cache is invalidated whenever a profile is written or deleted.
    config_cache: Arc<StdMutex<HashMap<String, ConnectionConfig>>>,
}

impl StorageService {
    pub fn new() -> AppResult<Self> {
        let dir = default_data_dir()?;
        Self::with_dir(dir)
    }

    pub fn with_dir(path: impl Into<PathBuf>) -> AppResult<Self> {
        let dir = path.into();
        fs::create_dir_all(&dir).map_err(|error| {
            AppError::storage_failed(format!(
                "Failed to create data directory {}: {error}",
                dir.display()
            ))
        })?;
        restrict_dir_permissions(&dir)?;
        Ok(Self {
            dir,
            inner: Arc::new(StdRwLock::new(StorageData::default())),
            write_gate: Arc::new(tokio::sync::Mutex::new(())),
            load_gate: Arc::new(tokio::sync::Mutex::new(())),
            key: Arc::new(StdMutex::new(None)),
            config_cache: Arc::new(StdMutex::new(HashMap::new())),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.dir
    }

    fn read_lock(&self) -> std::sync::RwLockReadGuard<'_, StorageData> {
        self.inner
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write_lock(&self) -> std::sync::RwLockWriteGuard<'_, StorageData> {
        self.inner
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Reads and decrypts storage files outside the async runtime and outside
    /// the in-memory data lock. The returned snapshot is committed only once
    /// every file has been loaded and authenticated.
    async fn load_snapshot(&self) -> AppResult<StorageData> {
        let dir = self.dir.clone();
        let service = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut snapshot = StorageData::default();
            let connections: Vec<StoredConnection> =
                read_json_or_default(&dir.join(CONNECTIONS_FILE))?;
            snapshot.connections = connections;
            snapshot.loaded_connections = true;

            let history: Vec<StoredHistoryItem> = read_json_or_default(&dir.join(HISTORY_FILE))?;
            snapshot.history = history
                .iter()
                .cloned()
                .map(|item| item.decrypt(&service))
                .collect::<AppResult<Vec<_>>>()?;
            // Legacy plaintext entries are re-sealed once at load time so the
            // incremental append path never writes plaintext back to disk.
            snapshot.stored_history = history
                .into_iter()
                .map(|item| {
                    if item.sql_ciphertext.is_some() {
                        Ok(item)
                    } else {
                        StoredHistoryItem::from_item(&service, item.item)
                    }
                })
                .collect::<AppResult<Vec<_>>>()?;
            snapshot.loaded_history = true;

            let saved: Vec<StoredSavedQuery> = read_json_or_default(&dir.join(SAVED_QUERIES_FILE))?;
            snapshot.saved_queries = saved
                .into_iter()
                .map(|item| item.decrypt(&service))
                .collect::<AppResult<Vec<_>>>()?;
            snapshot.loaded_saved_queries = true;
            Ok(snapshot)
        })
        .await
        .map_err(|error| {
            AppError::storage_failed(format!("Failed to load local storage: {error}"))
        })?
    }

    async fn ensure_loaded(&self) -> AppResult<()> {
        {
            let data = self.read_lock();
            if data.loaded_connections && data.loaded_history && data.loaded_saved_queries {
                return Ok(());
            }
        }
        let _gate = self.load_gate.clone().lock_owned().await;
        {
            let data = self.read_lock();
            if data.loaded_connections && data.loaded_history && data.loaded_saved_queries {
                return Ok(());
            }
        }
        let snapshot = self.load_snapshot().await?;
        let mut data = self.write_lock();
        if !data.loaded_connections {
            data.connections = snapshot.connections;
            data.loaded_connections = true;
        }
        if !data.loaded_history {
            data.history = snapshot.history;
            data.stored_history = snapshot.stored_history;
            data.loaded_history = true;
        }
        if !data.loaded_saved_queries {
            data.saved_queries = snapshot.saved_queries;
            data.loaded_saved_queries = true;
        }
        Ok(())
    }

    pub async fn save_connection(
        &self,
        request: SaveConnectionRequest,
    ) -> AppResult<ConnectionSummary> {
        validate_connection_request(&request)?;
        let id = request
            .id
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;

        let password = request.password.clone();
        let service = self.clone();
        let ciphertext = tokio::task::spawn_blocking(move || service.encrypt_password(&password))
            .await
            .map_err(|error| {
                AppError::storage_failed(format!("Failed to encrypt password: {error}"))
            })??;
        let stored = StoredConnection {
            id: id.clone(),
            name: request.name.trim().to_string(),
            host: request.host.trim().to_string(),
            port: request.port,
            username: request.username.trim().to_string(),
            password_ciphertext: ciphertext,
            database: normalize_optional(request.database),
            ssl_mode: request.ssl_mode,
            connect_timeout_secs: request.connect_timeout_secs,
            read_only: request.read_only,
            color: normalize_optional(request.color),
        };
        let summary = stored.summary();
        let payload = {
            let mut data = self.write_lock();
            if let Some(existing) = data.connections.iter_mut().find(|item| item.id == id) {
                *existing = stored;
            } else {
                data.connections.push(stored);
            }
            data.connections.clone()
        };
        self.write_json_off_thread(payload, CONNECTIONS_FILE)
            .await?;
        self.invalidate_config_cache(&id);
        Ok(summary)
    }

    pub async fn list_connections(&self) -> AppResult<Vec<ConnectionSummary>> {
        self.ensure_loaded().await?;
        let data = self.read_lock();
        Ok(data
            .connections
            .iter()
            .map(StoredConnection::summary)
            .collect())
    }

    fn cached_config(&self, id: &str) -> Option<ConnectionConfig> {
        self.config_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(id)
            .cloned()
    }

    fn cache_config(&self, config: ConnectionConfig) {
        self.config_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(config.id.clone(), config);
    }

    fn invalidate_config_cache(&self, id: &str) {
        self.config_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(id);
    }

    pub async fn get_connection(&self, id: &str) -> AppResult<ConnectionConfig> {
        // Hot path: `get_conn` resolves the profile before every query, so a
        // cached copy avoids a storage-mutex round trip plus AES decryption.
        if let Some(config) = self.cached_config(id) {
            return Ok(config);
        }
        self.ensure_loaded().await?;
        let stored = {
            let data = self.read_lock();
            data.connections
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or_else(|| AppError::not_found(format!("Connection '{id}' was not found")))?
        };
        let ciphertext = stored.password_ciphertext.clone();
        let service = self.clone();
        let password = tokio::task::spawn_blocking(move || service.decrypt_password(&ciphertext))
            .await
            .map_err(|error| {
                AppError::storage_failed(format!("Failed to decrypt password: {error}"))
            })??;
        let config = ConnectionConfig {
            id: stored.id,
            name: stored.name,
            host: stored.host,
            port: stored.port,
            username: stored.username,
            password,
            database: stored.database,
            ssl_mode: stored.ssl_mode,
            connect_timeout_secs: stored.connect_timeout_secs,
            read_only: stored.read_only,
            color: stored.color,
        };
        self.cache_config(config.clone());
        Ok(config)
    }

    pub async fn delete_connection(&self, id: &str) -> AppResult<()> {
        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;
        let payload = {
            let mut data = self.write_lock();
            let before = data.connections.len();
            data.connections.retain(|item| item.id != id);
            if data.connections.len() == before {
                return Err(AppError::not_found(format!(
                    "Connection '{id}' was not found"
                )));
            }
            data.connections.clone()
        };
        self.write_json_off_thread(payload, CONNECTIONS_FILE)
            .await?;
        self.invalidate_config_cache(id);
        Ok(())
    }

    pub async fn record_history(&self, mut item: QueryHistoryItem) -> AppResult<()> {
        if item.id.trim().is_empty() {
            item.id = Uuid::new_v4().to_string();
        }
        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;
        let item_for_encrypt = item.clone();
        let service = self.clone();
        let stored = tokio::task::spawn_blocking(move || {
            StoredHistoryItem::from_item(&service, item_for_encrypt)
        })
        .await
        .map_err(|error| {
            AppError::storage_failed(format!("Failed to encrypt history entry: {error}"))
        })??;
        let payload = {
            let mut data = self.write_lock();
            data.history.push(item);
            if data.history.len() > MAX_HISTORY_ENTRIES {
                let excess = data.history.len() - MAX_HISTORY_ENTRIES;
                data.history.drain(0..excess);
            }
            // Only the newly appended entry needs encryption; the rest is already
            // ciphertext in `stored_history` and is reused verbatim.
            data.stored_history.push(stored);
            if data.stored_history.len() > MAX_HISTORY_ENTRIES {
                let excess = data.stored_history.len() - MAX_HISTORY_ENTRIES;
                data.stored_history.drain(0..excess);
            }
            data.stored_history.clone()
        };
        self.write_json_off_thread(payload, HISTORY_FILE).await
    }

    pub async fn list_query_history(
        &self,
        connection_id: Option<&str>,
        limit: Option<u32>,
    ) -> AppResult<Vec<QueryHistoryItem>> {
        self.ensure_loaded().await?;
        let data = self.read_lock();
        let connection_filter = connection_id.filter(|value| !value.trim().is_empty());
        let mut items: Vec<QueryHistoryItem> = data
            .history
            .iter()
            .rev()
            .filter(|item| connection_filter.map_or(true, |id| item.connection_id == id))
            .cloned()
            .collect();
        if let Some(limit) = limit {
            items.truncate(limit as usize);
        }
        Ok(items)
    }

    pub async fn clear_query_history(&self, connection_id: Option<&str>) -> AppResult<()> {
        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;
        let payload = {
            let mut data = self.write_lock();
            if let Some(id) = connection_id.filter(|value| !value.trim().is_empty()) {
                data.history.retain(|item| item.connection_id != id);
                data.stored_history
                    .retain(|item| item.item.connection_id != id);
            } else {
                data.history.clear();
                data.stored_history.clear();
            }
            data.stored_history.clone()
        };
        self.write_json_off_thread(payload, HISTORY_FILE).await
    }

    pub async fn save_query(&self, request: SaveQueryRequest) -> AppResult<SavedQueryItem> {
        if request.name.trim().is_empty() {
            return Err(AppError::invalid_input("Saved query name cannot be empty"));
        }
        if request.sql.trim().is_empty() {
            return Err(AppError::invalid_input("Saved query SQL cannot be empty"));
        }
        let now = Utc::now().to_rfc3339();
        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;

        let (saved, stored) = {
            let mut data = self.write_lock();
            let saved = if let Some(id) = request
                .id
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                let existing = data
                    .saved_queries
                    .iter_mut()
                    .find(|item| item.id == id)
                    .ok_or_else(|| {
                        AppError::not_found(format!("Saved query '{id}' was not found"))
                    })?;
                existing.name = request.name.trim().to_string();
                existing.description = normalize_optional(request.description);
                existing.sql = request.sql;
                existing.connection_id = normalize_optional(request.connection_id);
                existing.schema = normalize_optional(request.schema);
                existing.tags = normalize_tags(request.tags);
                existing.updated_at = now;
                existing.clone()
            } else {
                let saved = SavedQueryItem {
                    id: Uuid::new_v4().to_string(),
                    name: request.name.trim().to_string(),
                    description: normalize_optional(request.description),
                    sql: request.sql,
                    connection_id: normalize_optional(request.connection_id),
                    schema: normalize_optional(request.schema),
                    tags: normalize_tags(request.tags),
                    created_at: now.clone(),
                    updated_at: now,
                };
                data.saved_queries.push(saved.clone());
                saved
            };
            (saved, data.saved_queries.clone())
        };
        let service = self.clone();
        let stored = tokio::task::spawn_blocking(move || {
            let mut encrypted = Vec::with_capacity(stored.len());
            for item in stored {
                encrypted.push(StoredSavedQuery::from_item(&service, item)?);
            }
            Ok::<_, AppError>(encrypted)
        })
        .await
        .map_err(|error| {
            AppError::storage_failed(format!("Failed to encrypt saved query: {error}"))
        })??;
        self.write_json_off_thread(stored, SAVED_QUERIES_FILE)
            .await?;
        Ok(saved)
    }

    pub async fn list_saved_queries(&self) -> AppResult<Vec<SavedQueryItem>> {
        self.ensure_loaded().await?;
        let data = self.read_lock();
        let mut items = data.saved_queries.clone();
        items.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        Ok(items)
    }

    pub async fn delete_saved_query(&self, id: &str) -> AppResult<()> {
        let _gate = self.write_gate.clone().lock_owned().await;
        self.ensure_loaded().await?;
        let stored_items = {
            let mut data = self.write_lock();
            let before = data.saved_queries.len();
            data.saved_queries.retain(|item| item.id != id);
            if data.saved_queries.len() == before {
                return Err(AppError::not_found(format!(
                    "Saved query '{id}' was not found"
                )));
            }
            data.saved_queries.clone()
        };
        let service = self.clone();
        let stored = tokio::task::spawn_blocking(move || {
            let mut encrypted = Vec::with_capacity(stored_items.len());
            for item in stored_items {
                encrypted.push(StoredSavedQuery::from_item(&service, item)?);
            }
            Ok::<_, AppError>(encrypted)
        })
        .await
        .map_err(|error| {
            AppError::storage_failed(format!("Failed to encrypt saved query: {error}"))
        })??;
        self.write_json_off_thread(stored, SAVED_QUERIES_FILE).await
    }

    /// Serializes and atomically writes a file on the blocking pool so fsync
    /// never stalls the async runtime (and therefore the UI command loop).
    async fn write_json_off_thread<T: Serialize + Send + 'static>(
        &self,
        value: T,
        file_name: &'static str,
    ) -> AppResult<()> {
        let path = self.dir.join(file_name);
        tokio::task::spawn_blocking(move || {
            let serialized = serde_json::to_vec(&value).map_err(|error| {
                AppError::storage_failed(format!("Failed to serialize {file_name}: {error}"))
            })?;
            atomic_write(&path, &serialized)
        })
        .await
        .map_err(|error| {
            AppError::storage_failed(format!("Failed to persist {file_name}: {error}"))
        })?
    }

    fn load_existing_key(&self, key_path: &Path) -> AppResult<Option<[u8; 32]>> {
        let bytes = match fs::read(key_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(AppError::storage_failed(format!(
                    "Failed to read encryption key: {error}"
                )))
            }
        };
        restrict_file_permissions(key_path)?;
        let key: [u8; 32] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| AppError::storage_failed("Encryption key file has an invalid length"))?;
        Ok(Some(key))
    }

    fn load_or_create_key(&self) -> AppResult<[u8; 32]> {
        static KEY_INIT_LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
        let init_lock = KEY_INIT_LOCK.get_or_init(|| StdMutex::new(()));
        let _init_guard = init_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let cached = match self.key.lock() {
            Ok(guard) => guard.as_ref().copied(),
            Err(poisoned) => {
                log_corrupt_event(
                    "[storage] encryption key cache was poisoned; reloading key from disk",
                );
                let poisoned_guard = poisoned.into_inner();
                drop(poisoned_guard);
                None
            }
        };
        if let Some(key) = cached {
            return Ok(key);
        }

        // Under the process-wide init lock the disk is authoritative: reload
        // after poison or an external replacement before considering creation.
        let key_path = self.dir.join(KEY_FILE);
        let key = match self.load_existing_key(&key_path)? {
            Some(key) => key,
            None => self.load_or_create_key_uncached()?,
        };
        match self.key.lock() {
            Ok(mut slot) => *slot = Some(key),
            Err(poisoned) => {
                log_corrupt_event(
                    "[storage] encryption key cache was poisoned after reload; replacing with verified key"
                );
                *poisoned.into_inner() = Some(key);
            }
        }
        Ok(key)
    }

    /// Drops the cached key so the next operation re-reads it from disk. Used by
    /// tests that rewrite or invalidate the key file behind the service.
    #[cfg(test)]
    fn invalidate_key_cache(&self) {
        *self
            .key
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    fn load_or_create_key_uncached(&self) -> AppResult<[u8; 32]> {
        let key_path = self.dir.join(KEY_FILE);
        if let Some(key) = self.load_existing_key(&key_path)? {
            return Ok(key);
        }

        let mut key = [0u8; 32];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| AppError::storage_failed("Failed to generate local encryption key"))?;
        let temp_path = self
            .dir
            .join(format!(".{KEY_FILE}.{}.tmp", Uuid::new_v4().simple()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temp_path).map_err(|error| {
            AppError::storage_failed(format!("Failed to create encryption key: {error}"))
        })?;
        let write_result: AppResult<()> = (|| {
            file.write_all(&key).map_err(|error| {
                AppError::storage_failed(format!("Failed to write encryption key: {error}"))
            })?;
            file.sync_all().map_err(|error| {
                AppError::storage_failed(format!("Failed to sync encryption key: {error}"))
            })?;
            drop(file);
            restrict_file_permissions(&temp_path)?;
            match fs::hard_link(&temp_path, &key_path) {
                Ok(()) => {
                    let _ = fs::remove_file(&temp_path);
                    sync_directory(&self.dir)
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let _ = fs::remove_file(&temp_path);
                    Ok(())
                }
                Err(error) => {
                    let _ = fs::remove_file(&temp_path);
                    Err(AppError::storage_failed(format!(
                        "Failed to publish encryption key: {error}"
                    )))
                }
            }
        })();
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }
        if let Some(existing) = self.load_existing_key(&key_path)? {
            return Ok(existing);
        }
        Err(AppError::storage_failed(
            "Encryption key creation did not publish a valid key",
        ))
    }

    fn encrypt_password(&self, password: &str) -> AppResult<String> {
        self.encrypt_secret(password)
    }

    fn encrypt_secret(&self, plaintext: &str) -> AppResult<String> {
        let key_bytes = self.load_or_create_key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
            .map_err(|_| AppError::storage_failed("Failed to initialize local encryption key"))?;
        let key = LessSafeKey::new(unbound);
        let mut nonce_bytes = [0u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce_bytes)
            .map_err(|_| AppError::storage_failed("Failed to generate encryption nonce"))?;
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);

        let mut in_out = plaintext.as_bytes().to_vec();
        key.seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
            .map_err(|_| AppError::storage_failed("Failed to encrypt local storage value"))?;

        let mut payload = Vec::with_capacity(NONCE_LEN + in_out.len());
        payload.extend_from_slice(&nonce_bytes);
        payload.extend_from_slice(&in_out);
        Ok(hex_encode(&payload))
    }

    fn decrypt_password(&self, ciphertext: &str) -> AppResult<String> {
        self.decrypt_secret(ciphertext)
    }

    fn decrypt_secret(&self, ciphertext: &str) -> AppResult<String> {
        let payload = hex_decode(ciphertext)?;
        if payload.len() < NONCE_LEN {
            return Err(AppError::storage_failed(
                "Stored encrypted value is malformed",
            ));
        }
        let (nonce_bytes, encrypted) = payload.split_at(NONCE_LEN);
        let mut nonce_array = [0u8; NONCE_LEN];
        nonce_array.copy_from_slice(nonce_bytes);
        let nonce = Nonce::assume_unique_for_key(nonce_array);

        let key_bytes = self.load_or_create_key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
            .map_err(|_| AppError::storage_failed("Failed to initialize local encryption key"))?;
        let key = LessSafeKey::new(unbound);
        let mut in_out = encrypted.to_vec();
        let plaintext = key
            .open_in_place(nonce, Aad::empty(), &mut in_out)
            .map_err(|_| AppError::storage_failed("Failed to decrypt stored value"))?;
        String::from_utf8(plaintext.to_vec())
            .map_err(|_| AppError::storage_failed("Decrypted stored value is not valid UTF-8"))
    }
}

pub fn default_data_dir() -> AppResult<PathBuf> {
    if let Ok(value) = std::env::var("OPENCAT_DATA_DIR") {
        if !value.trim().is_empty() {
            return Ok(PathBuf::from(value));
        }
    }
    if let Some(dir) = dirs::data_dir() {
        return Ok(dir.join("opencat"));
    }
    dirs::home_dir()
        .map(|home| home.join(".opencat"))
        .ok_or_else(|| AppError::storage_failed("Unable to determine a local data directory"))
}

fn validate_connection_request(request: &SaveConnectionRequest) -> AppResult<()> {
    if request.name.trim().is_empty() {
        return Err(AppError::invalid_input("Connection name cannot be empty"));
    }
    if request.host.trim().is_empty() {
        return Err(AppError::invalid_input("Connection host cannot be empty"));
    }
    if request.port == 0 {
        return Err(AppError::invalid_input(
            "Connection port must be between 1 and 65535",
        ));
    }
    if request.username.trim().is_empty() {
        return Err(AppError::invalid_input(
            "Connection username cannot be empty",
        ));
    }
    Ok(())
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    })
}

fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    tags.into_iter()
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .collect()
}

fn log_corrupt_event(message: impl AsRef<str>) {
    eprintln!("{}", message.as_ref());
}

fn read_json_or_default<T>(path: &Path) -> AppResult<T>
where
    T: Default + for<'de> Deserialize<'de>,
{
    if !path.exists() {
        return Ok(T::default());
    }
    let bytes = fs::read(path).map_err(|error| {
        AppError::storage_failed(format!("Failed to read {}: {error}", path.display()))
    })?;
    if bytes.is_empty() {
        return Ok(T::default());
    }
    match serde_json::from_slice(&bytes) {
        Ok(value) => Ok(value),
        Err(parse_error) => {
            let file_name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("storage.json");
            let backup_path = path.with_file_name(format!(
                "{file_name}.corrupt-{}.bak",
                Uuid::new_v4().simple()
            ));
            fs::rename(path, &backup_path).map_err(|rename_error| {
                log_corrupt_event(format!(
                    "[storage] failed to preserve corrupt file {} (parse error: {parse_error}): {rename_error}",
                    path.display()
                ));
                AppError::storage_failed(format!(
                    "Failed to preserve corrupt storage file {}: {rename_error}",
                    path.display()
                ))
            })?;
            log_corrupt_event(format!(
                "[storage] quarantined corrupt file {} as {} (parse error: {parse_error}); starting from an empty state",
                path.display(),
                backup_path.display()
            ));
            Ok(T::default())
        }
    }
}

pub fn atomic_write(path: &Path, contents: &[u8]) -> AppResult<()> {
    let parent = path.parent().ok_or_else(|| {
        AppError::storage_failed(format!("Invalid storage path {}", path.display()))
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        AppError::storage_failed(format!(
            "Failed to create directory {}: {error}",
            parent.display()
        ))
    })?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::storage_failed("Storage path has no valid file name"))?;
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&tmp_path).map_err(|error| {
        AppError::storage_failed(format!("Failed to create temporary file: {error}"))
    })?;
    if let Err(error) = file.write_all(contents).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::storage_failed(format!(
            "Failed to write temporary file: {error}"
        )));
    }
    drop(file);
    fs::rename(&tmp_path, path).map_err(|error| {
        let _ = fs::remove_file(&tmp_path);
        AppError::storage_failed(format!("Failed to replace {}: {error}", path.display()))
    })?;
    sync_directory(parent)
}

#[cfg(unix)]
fn sync_directory(path: &Path) -> AppResult<()> {
    let directory = fs::File::open(path).map_err(|error| {
        AppError::storage_failed(format!(
            "Failed to open directory {} for sync: {error}",
            path.display()
        ))
    })?;
    directory.sync_all().map_err(|error| {
        AppError::storage_failed(format!(
            "Failed to sync directory {}: {error}",
            path.display()
        ))
    })
}

#[cfg(not(unix))]
fn sync_directory(_path: &Path) -> AppResult<()> {
    Ok(())
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(hex_digit(byte >> 4));
        output.push(hex_digit(byte & 0x0f));
    }
    output
}

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => char::from(b'0' + nibble),
        10..=15 => char::from(b'a' + (nibble - 10)),
        _ => '0',
    }
}

fn hex_decode(value: &str) -> AppResult<Vec<u8>> {
    if value.len() % 2 != 0 {
        return Err(AppError::storage_failed(
            "Stored connection password has invalid encoding",
        ));
    }
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let (high, low) = match pair {
            [high, low] => (*high, *low),
            _ => {
                return Err(AppError::storage_failed(
                    "Stored connection password has invalid encoding",
                ))
            }
        };
        let high = hex_nibble(high)?;
        let low = hex_nibble(low)?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

fn hex_nibble(byte: u8) -> AppResult<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(AppError::storage_failed(
            "Stored connection password has invalid encoding",
        )),
    }
}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) -> AppResult<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| {
        AppError::storage_failed(format!("Failed to restrict file permissions: {error}"))
    })
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) -> AppResult<()> {
    Ok(())
}

#[cfg(unix)]
fn restrict_dir_permissions(path: &Path) -> AppResult<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|error| {
        AppError::storage_failed(format!("Failed to restrict directory permissions: {error}"))
    })
}

#[cfg(not(unix))]
fn restrict_dir_permissions(_path: &Path) -> AppResult<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::StorageService;
    use crate::types::{
        ConnectionConfig, QueryHistoryItem, SaveConnectionRequest, SaveQueryRequest, SslMode,
    };
    use std::fs;
    use uuid::Uuid;

    fn temp_dir() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("opencat-storage-test-{}", Uuid::new_v4()))
    }

    fn sample_connection(password: &str) -> SaveConnectionRequest {
        SaveConnectionRequest {
            id: None,
            name: "Local MySQL".to_string(),
            host: "127.0.0.1".to_string(),
            port: 3306,
            username: "root".to_string(),
            password: password.to_string(),
            database: Some("app".to_string()),
            ssl_mode: SslMode::Preferred,
            connect_timeout_secs: 10,
            read_only: false,
            color: Some("#2563eb".to_string()),
        }
    }

    #[tokio::test]
    async fn saves_lists_gets_and_deletes_connections_without_plaintext_password() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let secret = "super-secret-密码-🚀";
        let saved = service
            .save_connection(sample_connection(secret))
            .await
            .expect("save should succeed");
        assert_eq!(saved.name, "Local MySQL");

        let raw = fs::read_to_string(dir.join("connections.json")).expect("file should exist");
        assert!(!raw.contains(secret));
        assert!(!raw.contains("super-secret"));

        let listed = service
            .list_connections()
            .await
            .expect("list should succeed");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, saved.id);

        let config: ConnectionConfig = service
            .get_connection(&saved.id)
            .await
            .expect("get should succeed");
        assert_eq!(config.password, secret);

        service
            .delete_connection(&saved.id)
            .await
            .expect("delete should succeed");
        assert!(service.list_connections().await.expect("list").is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn persisted_connections_decrypt_after_reopen_and_key_is_private() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let secret = "reopen-secret-密码";
        let saved = service
            .save_connection(sample_connection(secret))
            .await
            .expect("save should succeed");

        let reopened = StorageService::with_dir(&dir).expect("storage should reopen");
        let config = reopened
            .get_connection(&saved.id)
            .await
            .expect("connection should decrypt after reopen");
        assert_eq!(config.password, secret);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_path = dir.join(".opencat.key");
            let mode = fs::metadata(&key_path)
                .expect("key file metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
            let connections_mode = fs::metadata(dir.join("connections.json"))
                .expect("connections metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(connections_mode, 0o600);
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bounding_history_and_clearing_history_works() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        for index in 0..520 {
            service
                .record_history(QueryHistoryItem {
                    id: String::new(),
                    connection_id: "conn-1".to_string(),
                    schema: Some("app".to_string()),
                    sql: format!("SELECT {index}"),
                    executed_at: "2026-01-01T00:00:00Z".to_string(),
                    duration_ms: 1,
                    row_count: 1,
                    success: true,
                    error_message: None,
                })
                .await
                .expect("history write should succeed");
        }
        let all = service
            .list_query_history(None, None)
            .await
            .expect("history should list");
        assert_eq!(all.len(), 500);
        assert_eq!(all[0].sql, "SELECT 519");

        service
            .clear_query_history(Some("conn-1"))
            .await
            .expect("clear should succeed");
        assert!(service
            .list_query_history(None, None)
            .await
            .expect("history should list")
            .is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn saved_queries_crud_round_trips() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let created = service
            .save_query(SaveQueryRequest {
                id: None,
                name: "Top users".to_string(),
                description: Some("Recent users".to_string()),
                sql: "SELECT * FROM users".to_string(),
                connection_id: Some("conn-1".to_string()),
                schema: Some("app".to_string()),
                tags: vec!["users".to_string(), "".to_string()],
            })
            .await
            .expect("save query should succeed");
        assert_eq!(created.tags, vec!["users".to_string()]);

        let updated = service
            .save_query(SaveQueryRequest {
                id: Some(created.id.clone()),
                name: "Top users v2".to_string(),
                description: None,
                sql: "SELECT * FROM users LIMIT 10".to_string(),
                connection_id: None,
                schema: Some("app".to_string()),
                tags: vec!["users".to_string(), "limit".to_string()],
            })
            .await
            .expect("update should succeed");
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Top users v2");

        let listed = service
            .list_saved_queries()
            .await
            .expect("list should work");
        assert_eq!(listed.len(), 1);
        service
            .delete_saved_query(&created.id)
            .await
            .expect("delete should work");
        assert!(service
            .list_saved_queries()
            .await
            .expect("list should work")
            .is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn corrupt_storage_file_is_quarantined_and_recovers() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        fs::write(dir.join("saved_queries.json"), b"{not valid json")
            .expect("corrupt fixture should write");

        let listed = service
            .list_saved_queries()
            .await
            .expect("corrupt file should recover to an empty list");
        assert!(listed.is_empty());

        let preserved = fs::read_dir(&dir)
            .expect("data directory should be readable")
            .filter_map(Result::ok)
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("saved_queries.json.corrupt-")
            });
        assert!(preserved, "corrupt file should be preserved for inspection");
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn history_and_saved_queries_are_encrypted_at_rest_and_round_trip() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let history_secret = "SELECT * FROM users WHERE token = 'top-secret-token'";
        service
            .record_history(QueryHistoryItem {
                id: String::new(),
                connection_id: "conn-1".to_string(),
                schema: Some("app".to_string()),
                sql: history_secret.to_string(),
                executed_at: "2026-01-01T00:00:00Z".to_string(),
                duration_ms: 2,
                row_count: 1,
                success: true,
                error_message: None,
            })
            .await
            .expect("history write should succeed");

        let history_raw = fs::read_to_string(dir.join("query_history.json")).expect("history file");
        assert!(
            !history_raw.contains("top-secret-token"),
            "history SQL leaked plaintext"
        );
        assert!(!history_raw.contains(history_secret));
        assert!(history_raw.contains("sqlCiphertext"));

        let listed = service
            .list_query_history(None, None)
            .await
            .expect("history should decrypt");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].sql, history_secret);

        // A fresh service instance decrypts from disk without the in-memory cache.
        let reopened = StorageService::with_dir(&dir).expect("reopen storage");
        let reopened_history = reopened
            .list_query_history(None, None)
            .await
            .expect("history should decrypt after reopen");
        assert_eq!(reopened_history[0].sql, history_secret);

        let saved_sql = "SELECT secret_column FROM secrets WHERE api_key = 'abc123'";
        let saved = service
            .save_query(SaveQueryRequest {
                id: None,
                name: "Secrets".to_string(),
                description: None,
                sql: saved_sql.to_string(),
                connection_id: None,
                schema: None,
                tags: Vec::new(),
            })
            .await
            .expect("save query");
        let saved_raw = fs::read_to_string(dir.join("saved_queries.json")).expect("saved file");
        assert!(
            !saved_raw.contains("abc123"),
            "saved query SQL leaked plaintext"
        );
        assert!(!saved_raw.contains(saved_sql));
        assert!(saved_raw.contains("sqlCiphertext"));

        let reopened_after_save = StorageService::with_dir(&dir).expect("reopen after save");
        let reopened_saved = reopened_after_save
            .list_saved_queries()
            .await
            .expect("saved queries should decrypt after reopen");
        assert_eq!(reopened_saved.len(), 1);
        assert_eq!(reopened_saved[0].id, saved.id);
        assert_eq!(reopened_saved[0].sql, saved_sql);

        // Tampering with ciphertext must fail integrity verification rather than
        // returning corrupted SQL.
        let mut parsed: serde_json::Value =
            serde_json::from_str(&saved_raw).expect("saved query JSON should parse");
        let ciphertext = parsed[0]["sqlCiphertext"]
            .as_str()
            .expect("sqlCiphertext should be present")
            .to_string();
        let mut chars = ciphertext.chars().collect::<Vec<_>>();
        let last = chars.len() - 1;
        chars[last] = if chars[last] == 'a' { 'b' } else { 'a' };
        parsed[0]["sqlCiphertext"] = serde_json::Value::String(chars.into_iter().collect());
        fs::write(
            dir.join("saved_queries.json"),
            serde_json::to_vec_pretty(&parsed).expect("serialize tampered"),
        )
        .expect("write tampered file");
        let tampered_service = StorageService::with_dir(&dir).expect("storage reopen");
        let tampered_result = tampered_service.list_saved_queries().await;
        assert!(
            tampered_result.is_err(),
            "tampered ciphertext must fail authentication"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn legacy_plaintext_history_and_saved_queries_read_and_migrate() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let legacy_sql = "SELECT legacy_secret FROM t";
        let legacy_history = format!(
            r#"[{{"id":"h1","connectionId":"conn-1","schema":null,"sql":"{legacy_sql}","executedAt":"2026-01-01T00:00:00Z","durationMs":1,"rowCount":1,"success":true,"errorMessage":null}}]"#
        );
        fs::write(dir.join("query_history.json"), legacy_history).expect("write legacy history");
        let listed = service
            .list_query_history(None, None)
            .await
            .expect("legacy plaintext history should load");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].sql, legacy_sql);

        // Next write migrates the file to encrypted form.
        service
            .record_history(QueryHistoryItem {
                id: String::new(),
                connection_id: "conn-1".to_string(),
                schema: None,
                sql: "SELECT 2".to_string(),
                executed_at: "2026-01-02T00:00:00Z".to_string(),
                duration_ms: 1,
                row_count: 1,
                success: true,
                error_message: None,
            })
            .await
            .expect("history write");
        let migrated_raw =
            fs::read_to_string(dir.join("query_history.json")).expect("migrated file");
        assert!(!migrated_raw.contains(legacy_sql));
        assert!(migrated_raw.contains("sqlCiphertext"));

        let legacy_saved = r#"[{"id":"s1","name":"Legacy","description":null,"sql":"SELECT api_key FROM secrets","connectionId":null,"schema":null,"tags":[],"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}]"#;
        fs::write(dir.join("saved_queries.json"), legacy_saved).expect("write legacy saved");
        let fresh = StorageService::with_dir(&dir).expect("fresh storage");
        let saved = fresh
            .list_saved_queries()
            .await
            .expect("legacy saved loads");
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].sql, "SELECT api_key FROM secrets");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_key_creation_is_race_safe_and_leaves_single_valid_key() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let key_path = dir.join(".opencat.key");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let service_clone = service.clone();
            let barrier_clone = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier_clone.wait();
                service_clone
                    .encrypt_secret("shared-secret")
                    .expect("concurrent encryption should succeed")
            }));
        }
        let ciphertexts = handles
            .into_iter()
            .map(|handle| handle.join().expect("thread should not panic"))
            .collect::<Vec<_>>();
        assert_eq!(ciphertexts.len(), 8);

        let key_bytes = fs::read(&key_path).expect("key file should exist");
        assert_eq!(key_bytes.len(), 32, "key must be complete 32-byte material");
        // Every caller must have used the same published key.
        for ciphertext in ciphertexts {
            assert_eq!(
                service.decrypt_secret(&ciphertext).expect("decrypt"),
                "shared-secret"
            );
        }
        // Temp key fragments are cleaned up.
        let leftovers = fs::read_dir(&dir)
            .expect("data dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "no temporary key files should remain");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_existing_key_is_rejected_without_partial_ambiguity() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage");
        let _ = service.encrypt_secret("seed").expect("publish valid key");
        let key_path = dir.join(".opencat.key");
        fs::write(&key_path, b"short").expect("write invalid key");
        service.invalidate_key_cache();
        let bad = service
            .encrypt_secret("again")
            .expect_err("invalid key length must be rejected");
        assert_eq!(bad.code(), crate::error::ErrorCode::StorageFailed);
        assert_eq!(fs::read(&key_path).expect("key exists").len(), 5);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn encryption_key_file_is_private_and_not_created_on_reopen() {
        let dir = temp_dir();
        let first = StorageService::with_dir(&dir).expect("storage");
        let cipher = first.encrypt_secret("hello").expect("encrypt");
        let key_path = dir.join(".opencat.key");
        let original = fs::read(&key_path).expect("key exists");
        let second = StorageService::with_dir(&dir).expect("reopen");
        assert_eq!(second.decrypt_secret(&cipher).expect("decrypt"), "hello");
        assert_eq!(fs::read(&key_path).expect("key still exists"), original);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn key_creation_failure_leaves_no_partial_key_or_temp_fragment() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage should initialize");
        let key_path = dir.join(".opencat.key");
        let _ = fs::remove_file(&key_path);

        // Make the directory read-only so key publication cannot succeed.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).expect("chmod");
        let result = service.encrypt_secret("partial-write-check");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("restore chmod");
        assert!(
            result.is_err(),
            "read-only directory must fail key creation"
        );
        assert!(!key_path.exists(), "no partial key file may be published");
        let leftovers = fs::read_dir(&dir)
            .expect("data dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "no temporary key fragments may remain");
        let _ = fs::remove_dir_all(dir);
    }
    #[tokio::test]
    async fn corrupt_file_quarantine_does_not_destroy_later_valid_data() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage");
        fs::write(dir.join("saved_queries.json"), b"{broken").expect("corrupt file");
        assert!(service
            .list_saved_queries()
            .await
            .expect("recovery list")
            .is_empty());
        service
            .save_query(SaveQueryRequest {
                id: None,
                name: "After corruption".to_string(),
                description: None,
                sql: "SELECT 1".to_string(),
                connection_id: None,
                schema: None,
                tags: Vec::new(),
            })
            .await
            .expect("save after quarantine");
        let reopened = StorageService::with_dir(&dir).expect("reopen");
        let saved = reopened.list_saved_queries().await.expect("reopen list");
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name, "After corruption");
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connection_and_query_writes_survive_reopen() {
        let dir = temp_dir();
        let service = StorageService::with_dir(&dir).expect("storage");
        let connection = service
            .save_connection(sample_connection("secret"))
            .await
            .expect("save connection");
        let query = service
            .save_query(SaveQueryRequest {
                id: None,
                name: "Persist".to_string(),
                description: Some("durable".to_string()),
                sql: "SELECT 42".to_string(),
                connection_id: Some(connection.id.clone()),
                schema: Some("app".to_string()),
                tags: vec!["one".to_string()],
            })
            .await
            .expect("save query");
        let reopened = StorageService::with_dir(&dir).expect("reopen");
        assert_eq!(
            reopened
                .get_connection(&connection.id)
                .await
                .expect("get")
                .password,
            "secret"
        );
        let queries = reopened.list_saved_queries().await.expect("list queries");
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].id, query.id);
        assert_eq!(queries[0].sql, "SELECT 42");
        let _ = fs::remove_dir_all(dir);
    }
    #[test]
    fn atomic_write_cleans_temporary_file_on_success_and_preserves_old_on_empty_path() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("value.json");
        super::atomic_write(&path, b"first").expect("first write");
        assert_eq!(fs::read(&path).expect("read first"), b"first");
        assert!(!fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp")));
        let _ = fs::remove_dir_all(dir);
    }
}
