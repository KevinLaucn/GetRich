use std::collections::{HashMap, VecDeque};
use std::future;
use std::io::SeekFrom;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::body::Body as AxumBody;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::{Buf, Bytes, BytesMut};
use dav_server::davpath::DavPath;
use dav_server::fs::{
    DavDirEntry, DavFile, DavFileSystem, DavMetaData, FsError, FsFuture, FsResult, FsStream,
    OpenOptions, ReadDirMeta,
};
use dav_server::{DavConfig, DavMethod, DavMethodSet};
use futures::StreamExt;
use getrich_core::webdav_contracts::{
    WebDavActivityOutcome, is_path_within_scope, normalize_webdav_path, validate_raw_dav_uri_path,
};
use getrich_db::webdav::{
    AuthenticatedDavCredential, NewWebDavActivity, WebDavAuthOutcome, WebDavDbError, WebDavStore,
};
use tokio::sync::{Mutex, Semaphore};
use url::Url;
use uuid::Uuid;

use crate::auth::resolve_allowed_origin;
use crate::state::AppState;
use crate::webdav_storage::{
    MAX_WEBDAV_FILE_BYTES, PutConditions, StoredObjectMeta, WebDavObjectBackend, WebDavStorageError,
};

const MAX_CONCURRENT_DAV_REQUESTS: usize = 16;
const AUTH_FAILURE_WINDOW: Duration = Duration::from_secs(60);
const AUTH_FAILURE_LIMIT: usize = 12;
const POLL_LOG_THROTTLE: Duration = Duration::from_secs(60);
const MAX_POLL_LOG_CACHE: usize = 256;

#[async_trait]
pub trait WebDavAuthPort: Send + Sync {
    async fn authenticate_basic(
        &self,
        username: &str,
        password: &str,
    ) -> Result<WebDavAuthOutcome, WebDavDbError>;
    async fn touch_credential_last_used(&self, credential_id: Uuid);
    async fn record_activity(&self, entry: NewWebDavActivity<'_>);
}

#[async_trait]
impl WebDavAuthPort for WebDavStore {
    async fn authenticate_basic(
        &self,
        username: &str,
        password: &str,
    ) -> Result<WebDavAuthOutcome, WebDavDbError> {
        WebDavStore::authenticate_basic(self, username, password).await
    }

    async fn touch_credential_last_used(&self, credential_id: Uuid) {
        WebDavStore::touch_credential_last_used(self, credential_id).await
    }

    async fn record_activity(&self, entry: NewWebDavActivity<'_>) {
        WebDavStore::record_activity(self, entry).await
    }
}

pub struct WebDavRuntime {
    pub store: Option<WebDavStore>,
    pub auth_port: Option<Arc<dyn WebDavAuthPort>>,
    pub backend: Arc<dyn WebDavObjectBackend>,
    dav_concurrency: Arc<Semaphore>,
    auth_failures: Mutex<VecDeque<Instant>>,
    poll_log_cache: Mutex<HashMap<(Uuid, String, String), Instant>>,
}

impl WebDavRuntime {
    pub fn new(store: Option<WebDavStore>, backend: Arc<dyn WebDavObjectBackend>) -> Self {
        let auth_port = store
            .clone()
            .map(|s| Arc::new(s) as Arc<dyn WebDavAuthPort>);
        Self {
            store,
            auth_port,
            backend,
            dav_concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_DAV_REQUESTS)),
            auth_failures: Mutex::new(VecDeque::with_capacity(AUTH_FAILURE_LIMIT + 1)),
            poll_log_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_auth_port(
        auth_port: Arc<dyn WebDavAuthPort>,
        backend: Arc<dyn WebDavObjectBackend>,
    ) -> Self {
        Self {
            store: None,
            auth_port: Some(auth_port),
            backend,
            dav_concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_DAV_REQUESTS)),
            auth_failures: Mutex::new(VecDeque::with_capacity(AUTH_FAILURE_LIMIT + 1)),
            poll_log_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn disabled() -> Self {
        Self::new(
            None,
            Arc::new(crate::webdav_storage::UnconfiguredWebDavBackend),
        )
    }

    pub fn from_env(pool: Option<sqlx::PgPool>) -> Self {
        let store = pool.map(WebDavStore::new);
        let backend = crate::webdav_storage::R2WebDavBackend::from_env_or_unconfigured();
        Self::new(store, backend)
    }

    pub async fn is_auth_rate_limited(&self) -> bool {
        let now = Instant::now();
        let mut guard = self.auth_failures.lock().await;
        while guard
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) > AUTH_FAILURE_WINDOW)
        {
            guard.pop_front();
        }
        guard.len() >= AUTH_FAILURE_LIMIT
    }

    pub async fn record_auth_failure(&self) {
        let now = Instant::now();
        let mut guard = self.auth_failures.lock().await;
        while guard
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) > AUTH_FAILURE_WINDOW)
        {
            guard.pop_front();
        }
        if guard.len() < AUTH_FAILURE_LIMIT * 2 {
            guard.push_back(now);
        }
    }

    pub async fn should_log_poll(&self, cred_id: Uuid, method: &str, path: &str) -> bool {
        let now = Instant::now();
        let mut cache = self.poll_log_cache.lock().await;
        if cache.len() >= MAX_POLL_LOG_CACHE {
            cache.retain(|_, ts| now.saturating_duration_since(*ts) < POLL_LOG_THROTTLE);
            if cache.len() >= MAX_POLL_LOG_CACHE {
                cache.clear();
            }
        }
        let key = (cred_id, method.to_string(), path.to_string());
        if let Some(prev) = cache.get(&key)
            && now.saturating_duration_since(*prev) < POLL_LOG_THROTTLE
        {
            return false;
        }
        cache.insert(key, now);
        true
    }
}

#[derive(Debug, Clone)]
struct R2DavMetaData {
    is_dir: bool,
    len: u64,
    modified: SystemTime,
    etag: Option<String>,
}

impl From<StoredObjectMeta> for R2DavMetaData {
    fn from(meta: StoredObjectMeta) -> Self {
        let modified = if meta.modified_at.timestamp() >= 0 {
            UNIX_EPOCH + Duration::from_secs(meta.modified_at.timestamp() as u64)
        } else {
            UNIX_EPOCH
        };
        Self {
            is_dir: meta.is_dir,
            len: if meta.is_dir { 0 } else { meta.size_bytes },
            modified,
            etag: meta.etag,
        }
    }
}

impl DavMetaData for R2DavMetaData {
    fn len(&self) -> u64 {
        self.len
    }

    fn modified(&self) -> FsResult<SystemTime> {
        Ok(self.modified)
    }

    fn is_dir(&self) -> bool {
        self.is_dir
    }

    fn is_symlink(&self) -> bool {
        false
    }

    fn etag(&self) -> Option<String> {
        if let Some(ref tag) = self.etag {
            return Some(tag.trim_matches('"').to_string());
        }
        if let Ok(dur) = self.modified.duration_since(UNIX_EPOCH) {
            if self.is_dir {
                Some(format!("dir-{:x}", dur.as_secs()))
            } else {
                Some(format!("{:x}-{:x}", self.len, dur.as_secs()))
            }
        } else {
            None
        }
    }
}

struct R2DavDirEntry {
    name: Vec<u8>,
    meta: R2DavMetaData,
}

impl DavDirEntry for R2DavDirEntry {
    fn name(&self) -> Vec<u8> {
        self.name.clone()
    }

    fn metadata(&'_ self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        let meta: Box<dyn DavMetaData> = Box::new(self.meta.clone());
        Box::pin(future::ready(Ok(meta)))
    }
}

enum R2DavFileMode {
    Read {
        data: Bytes,
        pos: usize,
        meta: R2DavMetaData,
    },
    Write {
        backend: Arc<dyn WebDavObjectBackend>,
        credential: AuthenticatedDavCredential,
        canonical_path: String,
        expected_size: Option<u64>,
        conditions: PutConditions,
        buf: BytesMut,
        flushed_meta: Option<R2DavMetaData>,
        overflowed: bool,
    },
}

struct R2DavFile {
    mode: R2DavFileMode,
}

impl std::fmt::Debug for R2DavFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.mode {
            R2DavFileMode::Read { pos, meta, .. } => f
                .debug_struct("R2DavFile::Read")
                .field("pos", pos)
                .field("len", &meta.len)
                .finish(),
            R2DavFileMode::Write {
                canonical_path,
                expected_size,
                buf,
                ..
            } => f
                .debug_struct("R2DavFile::Write")
                .field("canonical_path", canonical_path)
                .field("expected_size", expected_size)
                .field("buffered", &buf.len())
                .finish(),
        }
    }
}

fn map_storage_error(err: WebDavStorageError) -> FsError {
    match err {
        WebDavStorageError::NotConfigured
        | WebDavStorageError::AuthFailed
        | WebDavStorageError::Unavailable(_) => FsError::GeneralFailure,
        WebDavStorageError::NotFound | WebDavStorageError::ParentNotFound => FsError::NotFound,
        WebDavStorageError::AlreadyExists | WebDavStorageError::PreconditionFailed => {
            FsError::Exists
        }
        WebDavStorageError::Conflict(_) | WebDavStorageError::Forbidden(_) => FsError::Forbidden,
        WebDavStorageError::InvalidPath => FsError::Forbidden,
        WebDavStorageError::TooLarge => FsError::TooLarge,
        WebDavStorageError::TooManyObjects => FsError::Forbidden,
    }
}

impl DavFile for R2DavFile {
    fn metadata(&'_ mut self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        match &self.mode {
            R2DavFileMode::Read { meta, .. } => {
                let m: Box<dyn DavMetaData> = Box::new(meta.clone());
                Box::pin(future::ready(Ok(m)))
            }
            R2DavFileMode::Write {
                flushed_meta, buf, ..
            } => {
                let m = flushed_meta.clone().unwrap_or(R2DavMetaData {
                    is_dir: false,
                    len: buf.len() as u64,
                    modified: SystemTime::now(),
                    etag: None,
                });
                let boxed: Box<dyn DavMetaData> = Box::new(m);
                Box::pin(future::ready(Ok(boxed)))
            }
        }
    }

    fn write_buf(&'_ mut self, mut data: Box<dyn Buf + Send>) -> FsFuture<'_, ()> {
        let mut chunk = BytesMut::with_capacity(data.remaining().min(65536));
        while data.has_remaining() {
            let slice = data.chunk();
            if chunk.len().saturating_add(slice.len()) > MAX_WEBDAV_FILE_BYTES + 1 {
                return Box::pin(future::ready(Err(FsError::TooLarge)));
            }
            chunk.extend_from_slice(slice);
            let n = slice.len();
            data.advance(n);
        }
        self.write_bytes(chunk.freeze())
    }

    fn write_bytes(&'_ mut self, data: Bytes) -> FsFuture<'_, ()> {
        match &mut self.mode {
            R2DavFileMode::Read { .. } => Box::pin(future::ready(Err(FsError::Forbidden))),
            R2DavFileMode::Write {
                buf,
                expected_size,
                overflowed,
                ..
            } => {
                let next_len = buf.len().saturating_add(data.len());
                if next_len > MAX_WEBDAV_FILE_BYTES {
                    *overflowed = true;
                    return Box::pin(future::ready(Err(FsError::TooLarge)));
                }
                if let Some(expected) = *expected_size
                    && (next_len as u64) > expected
                {
                    *overflowed = true;
                    return Box::pin(future::ready(Err(FsError::Forbidden)));
                }
                buf.extend_from_slice(&data);
                Box::pin(future::ready(Ok(())))
            }
        }
    }

    fn read_bytes(&'_ mut self, count: usize) -> FsFuture<'_, Bytes> {
        match &mut self.mode {
            R2DavFileMode::Read { data, pos, .. } => {
                if *pos >= data.len() || count == 0 {
                    return Box::pin(future::ready(Ok(Bytes::new())));
                }
                let end = (*pos).saturating_add(count).min(data.len());
                let slice = data.slice(*pos..end);
                *pos = end;
                Box::pin(future::ready(Ok(slice)))
            }
            R2DavFileMode::Write { .. } => Box::pin(future::ready(Err(FsError::Forbidden))),
        }
    }

    fn seek(&'_ mut self, pos: SeekFrom) -> FsFuture<'_, u64> {
        match &mut self.mode {
            R2DavFileMode::Read { data, pos: cur, .. } => {
                let len = data.len() as i64;
                let next: i64 = match pos {
                    SeekFrom::Start(offset) => match i64::try_from(offset) {
                        Ok(v) => v,
                        Err(_) => return Box::pin(future::ready(Err(FsError::TooLarge))),
                    },
                    SeekFrom::End(delta) => len.saturating_add(delta),
                    SeekFrom::Current(delta) => (*cur as i64).saturating_add(delta),
                };
                if next < 0 {
                    return Box::pin(future::ready(Err(FsError::Forbidden)));
                }
                let clamped = (next as usize).min(data.len());
                *cur = clamped;
                Box::pin(future::ready(Ok(clamped as u64)))
            }
            R2DavFileMode::Write { .. } => Box::pin(future::ready(Err(FsError::NotImplemented))),
        }
    }

    fn flush(&'_ mut self) -> FsFuture<'_, ()> {
        match &mut self.mode {
            R2DavFileMode::Read { .. } => Box::pin(future::ready(Ok(()))),
            R2DavFileMode::Write {
                backend,
                credential,
                canonical_path,
                expected_size,
                conditions,
                buf,
                flushed_meta,
                overflowed,
            } => {
                if *overflowed {
                    return Box::pin(future::ready(Err(FsError::TooLarge)));
                }
                if flushed_meta.is_some() {
                    return Box::pin(future::ready(Ok(())));
                }
                // Guard against premature EOF overwriting an existing object in R2!
                if let Some(expected) = *expected_size
                    && (buf.len() as u64) != expected
                {
                    return Box::pin(future::ready(Err(FsError::GeneralFailure)));
                }
                let payload = buf.clone().freeze();
                let backend = Arc::clone(backend);
                let ws_id = credential.workspace_id;
                let root_scope = credential.root_path.clone();
                let path = canonical_path.clone();
                let conds = conditions.clone();
                Box::pin(async move {
                    let roots = [root_scope.as_str()];
                    let stored = backend
                        .put_file(ws_id, &path, None, payload, conds, &roots)
                        .await
                        .map_err(map_storage_error)?;
                    *flushed_meta = Some(R2DavMetaData::from(stored));
                    Ok(())
                })
            }
        }
    }
}

#[derive(Clone)]
struct ScopedR2DavFs {
    backend: Arc<dyn WebDavObjectBackend>,
    credential: AuthenticatedDavCredential,
    overwrite: bool,
    // Shared by the DAV filesystem clones of a single COPY/MOVE request.
    lookup_failed: Option<Arc<AtomicBool>>,
}

impl ScopedR2DavFs {
    fn resolve_authorized_path(&self, dav_path: &DavPath) -> FsResult<String> {
        let raw_bytes = dav_path.as_bytes();
        let raw_str = std::str::from_utf8(raw_bytes).map_err(|_| FsError::Forbidden)?;
        let normalized = normalize_webdav_path(raw_str).map_err(|_| FsError::Forbidden)?;
        if !is_path_within_scope(&self.credential.root_path, &normalized) {
            return Err(FsError::Forbidden);
        }
        Ok(normalized)
    }

    fn require_write(&self) -> FsResult<()> {
        if !self.credential.permission.can_write() {
            return Err(FsError::Forbidden);
        }
        if self
            .lookup_failed
            .as_ref()
            .is_some_and(|failed| failed.load(Ordering::Acquire))
        {
            return Err(FsError::GeneralFailure);
        }
        Ok(())
    }
}

impl DavFileSystem for ScopedR2DavFs {
    fn open<'a>(
        &'a self,
        path: &'a DavPath,
        options: OpenOptions,
    ) -> FsFuture<'a, Box<dyn DavFile>> {
        Box::pin(async move {
            let canonical = self.resolve_authorized_path(path)?;
            if options.write
                || options.create
                || options.create_new
                || options.append
                || options.truncate
            {
                self.require_write()?;
                if options.append {
                    return Err(FsError::NotImplemented);
                }
                if let Some(size) = options.size
                    && size > MAX_WEBDAV_FILE_BYTES as u64
                {
                    return Err(FsError::TooLarge);
                }
                let roots = [self.credential.root_path.as_str()];
                let parent = crate::webdav_storage::parent_canonical_path(&canonical);
                // Verify parent directory exists upfront so `PUT` into a missing parent returns 409 Conflict.
                if parent != "/"
                    && parent != self.credential.root_path
                    && !self
                        .backend
                        .stat_entry(self.credential.workspace_id, &parent, &roots)
                        .await
                        .is_ok_and(|m| m.is_dir)
                {
                    return Err(FsError::NotFound);
                }
                if options.create_new
                    && self
                        .backend
                        .stat_entry(self.credential.workspace_id, &canonical, &[])
                        .await
                        .is_ok()
                {
                    return Err(FsError::Exists);
                }
                if !options.create
                    && self
                        .backend
                        .stat_entry(self.credential.workspace_id, &canonical, &[])
                        .await
                        .is_err()
                {
                    return Err(FsError::NotFound);
                }
                let cap = options
                    .size
                    .and_then(|n| usize::try_from(n).ok())
                    .map(|n| n.min(MAX_WEBDAV_FILE_BYTES))
                    .unwrap_or(0);
                let file: Box<dyn DavFile> = Box::new(R2DavFile {
                    mode: R2DavFileMode::Write {
                        backend: Arc::clone(&self.backend),
                        credential: self.credential.clone(),
                        canonical_path: canonical,
                        expected_size: options.size,
                        conditions: PutConditions {
                            create_only: options.create_new,
                            update_only: !options.create,
                        },
                        buf: BytesMut::with_capacity(cap),
                        flushed_meta: None,
                        overflowed: false,
                    },
                });
                return Ok(file);
            }

            let (meta, bytes) = self
                .backend
                .get_file(self.credential.workspace_id, &canonical)
                .await
                .map_err(map_storage_error)?;
            let file: Box<dyn DavFile> = Box::new(R2DavFile {
                mode: R2DavFileMode::Read {
                    data: bytes,
                    pos: 0,
                    meta: R2DavMetaData::from(meta),
                },
            });
            Ok(file)
        })
    }

    fn read_dir<'a>(
        &'a self,
        path: &'a DavPath,
        _meta: ReadDirMeta,
    ) -> FsFuture<'a, FsStream<Box<dyn DavDirEntry>>> {
        Box::pin(async move {
            let canonical = self.resolve_authorized_path(path)?;
            let roots = [self.credential.root_path.as_str()];
            let children = self
                .backend
                .list_directory(self.credential.workspace_id, &canonical, &roots)
                .await
                .map_err(map_storage_error)?;
            let entries: Vec<FsResult<Box<dyn DavDirEntry>>> = children
                .into_iter()
                .map(|item| {
                    let entry: Box<dyn DavDirEntry> = Box::new(R2DavDirEntry {
                        name: item.name.into_bytes(),
                        meta: R2DavMetaData::from(item.meta),
                    });
                    Ok(entry)
                })
                .collect();
            Ok(futures::stream::iter(entries).boxed())
        })
    }

    fn metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let canonical = self.resolve_authorized_path(path)?;
            let roots = [self.credential.root_path.as_str()];
            let meta = self
                .backend
                .stat_entry(self.credential.workspace_id, &canonical, &roots)
                .await
                .map_err(map_storage_error)?;
            let boxed: Box<dyn DavMetaData> = Box::new(R2DavMetaData::from(meta));
            Ok(boxed)
        })
    }

    fn symlink_metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let result = self.metadata(path).await;
            // dav-server 0.12 treats every failed destination lookup as absent.
            // Preserve a failed preflight through all later write callbacks,
            // including recursive COPY, even if a second R2 lookup would succeed.
            if let Some(failed) = &self.lookup_failed
                && let Err(error) = &result
                && !matches!(error, FsError::NotFound)
            {
                failed.store(true, Ordering::Release);
            }
            result
        })
    }

    fn create_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.require_write()?;
            let canonical = self.resolve_authorized_path(path)?;
            let roots = [self.credential.root_path.as_str()];
            self.backend
                .create_directory(self.credential.workspace_id, &canonical, &roots)
                .await
                .map(|_| ())
                .map_err(map_storage_error)
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.require_write()?;
            let canonical = self.resolve_authorized_path(path)?;
            if canonical == "/" || canonical == self.credential.root_path {
                return Err(FsError::Forbidden);
            }
            self.backend
                .delete_tree(self.credential.workspace_id, &canonical)
                .await
                .map(|_| ())
                .map_err(map_storage_error)
        })
    }

    fn remove_tree<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        self.remove_dir(path)
    }

    fn remove_file<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.require_write()?;
            let canonical = self.resolve_authorized_path(path)?;
            if canonical == "/" || canonical == self.credential.root_path {
                return Err(FsError::Forbidden);
            }
            self.backend
                .delete_file(self.credential.workspace_id, &canonical)
                .await
                .map_err(map_storage_error)
        })
    }

    fn rename<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.require_write()?;
            let src = self.resolve_authorized_path(from)?;
            let dst = self.resolve_authorized_path(to)?;
            if src == "/" || src == self.credential.root_path || dst == "/" {
                return Err(FsError::Forbidden);
            }
            let roots = [self.credential.root_path.as_str()];
            self.backend
                .move_entry(
                    self.credential.workspace_id,
                    &src,
                    &dst,
                    self.overwrite,
                    &roots,
                )
                .await
                .map(|_| ())
                .map_err(map_storage_error)
        })
    }

    fn rename_replace<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        self.rename(from, to)
    }

    fn copy<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.require_write()?;
            let src = self.resolve_authorized_path(from)?;
            let dst = self.resolve_authorized_path(to)?;
            if src == "/" || dst == "/" {
                return Err(FsError::Forbidden);
            }
            let roots = [self.credential.root_path.as_str()];
            self.backend
                .copy_entry(
                    self.credential.workspace_id,
                    &src,
                    &dst,
                    self.overwrite,
                    &roots,
                )
                .await
                .map(|_| ())
                .map_err(map_storage_error)
        })
    }

    fn copy_tree<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        self.copy(from, to)
    }
}

fn allowed_dav_methods(can_write: bool) -> DavMethodSet {
    let mut set = DavMethodSet::none();
    set.add(DavMethod::Options);
    set.add(DavMethod::PropFind);
    set.add(DavMethod::Get);
    set.add(DavMethod::Head);
    if can_write {
        set.add(DavMethod::Put);
        set.add(DavMethod::MkCol);
        set.add(DavMethod::Delete);
        set.add(DavMethod::Move);
        set.add(DavMethod::Copy);
    }
    set
}

fn parse_basic_auth(headers: &axum::http::HeaderMap) -> Option<(String, String)> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let encoded = raw
        .strip_prefix("Basic ")
        .or_else(|| raw.strip_prefix("basic "))?
        .trim();
    let decoded = STANDARD.decode(encoded).ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let (user, pass) = text.split_once(':')?;
    if user.is_empty() || pass.is_empty() {
        return None;
    }
    Some((user.to_string(), pass.to_string()))
}

fn unauthorized_dav_response() -> Response {
    let mut res = Response::new(AxumBody::empty());
    *res.status_mut() = StatusCode::UNAUTHORIZED;
    res.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_static("Basic realm=\"GetRich WebDAV\", charset=\"UTF-8\""),
    );
    apply_dav_security_headers(&mut res);
    res
}

fn apply_dav_security_headers(res: &mut Response) {
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    // Treat all WebDAV files as untrusted content; never execute HTML/JS in GetRich origin.
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
}

fn extract_destination_path(raw_dest: &str, request_host: Option<&str>) -> Result<String, ()> {
    if raw_dest.starts_with('/') {
        Ok(raw_dest.to_string())
    } else {
        let parsed = Url::parse(raw_dest).map_err(|_| ())?;
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(());
        }
        if let Some(req_host) = request_host
            && let Some(dest_host) = parsed.host_str()
        {
            let dest_authority = match parsed.port() {
                Some(p) => format!("{dest_host}:{p}"),
                None => dest_host.to_string(),
            };
            let req_host_only = req_host.split(':').next().unwrap_or(req_host);
            if !dest_authority.eq_ignore_ascii_case(req_host)
                && !dest_host.eq_ignore_ascii_case(req_host_only)
            {
                return Err(());
            }
        }
        Ok(parsed.path().to_string())
    }
}

fn display_request_path(raw_uri_path: &str) -> String {
    let stripped = raw_uri_path.strip_prefix("/dav").unwrap_or(raw_uri_path);
    let decoded = getrich_core::webdav_contracts::percent_decode_utf8(stripped)
        .unwrap_or_else(|| stripped.to_string());
    if decoded.is_empty() {
        "/".to_string()
    } else if decoded.starts_with('/') {
        decoded
    } else {
        format!("/{decoded}")
    }
}

pub async fn handle_dav_request(State(state): State<Arc<AppState>>, req: Request) -> Response {
    if resolve_allowed_origin(req.headers(), &state.config).is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }

    let runtime = &state.webdav;
    let Some(ref auth_port) = runtime.auth_port else {
        let mut res = StatusCode::SERVICE_UNAVAILABLE.into_response();
        apply_dav_security_headers(&mut res);
        return res;
    };

    let Ok(_permit) = runtime.dav_concurrency.clone().try_acquire_owned() else {
        let mut res = StatusCode::SERVICE_UNAVAILABLE.into_response();
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("2"));
        apply_dav_security_headers(&mut res);
        return res;
    };

    if runtime.is_auth_rate_limited().await {
        let mut res = StatusCode::TOO_MANY_REQUESTS.into_response();
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
        apply_dav_security_headers(&mut res);
        return res;
    }

    let method_str = req.method().as_str().to_string();
    let raw_path = req.uri().path().to_string();
    let logged_path = display_request_path(&raw_path);

    // 1. Validate raw URI path and Destination header BEFORE authentication or DavHandler parsing
    //    to block path traversal and single/double percent-encoding attacks at the outer boundary.
    if validate_raw_dav_uri_path(&raw_path).is_err() {
        let mut res = StatusCode::FORBIDDEN.into_response();
        apply_dav_security_headers(&mut res);
        return res;
    }
    let request_host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut destination_logical_path: Option<String> = None;
    if let Some(dest_hdr) = req.headers().get("destination") {
        let Ok(dest_str) = dest_hdr.to_str() else {
            let mut res = StatusCode::BAD_REQUEST.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        };
        let Ok(dest_path) = extract_destination_path(dest_str, request_host.as_deref()) else {
            let mut res = StatusCode::BAD_REQUEST.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        };
        if !(dest_path == "/dav" || dest_path.starts_with("/dav/"))
            || validate_raw_dav_uri_path(&dest_path).is_err()
        {
            let mut res = StatusCode::FORBIDDEN.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        }
        let Ok(normalized_dest) = normalize_webdav_path(&display_request_path(&dest_path)) else {
            let mut res = StatusCode::FORBIDDEN.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        };
        destination_logical_path = Some(normalized_dest);
    }

    // 2. Enforce body size ceiling upfront when Content-Length / X-Expected-Entity-Length is present.
    for len_header in ["content-length", "x-expected-entity-length"] {
        if let Some(val) = req.headers().get(len_header).and_then(|v| v.to_str().ok())
            && let Ok(parsed_len) = val.trim().parse::<u64>()
            && parsed_len > MAX_WEBDAV_FILE_BYTES as u64
        {
            let mut res = StatusCode::PAYLOAD_TOO_LARGE.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        }
    }

    // 3. Authenticate HTTP Basic application credential (anonymous access is strictly forbidden).
    let Some((username, password)) = parse_basic_auth(req.headers()) else {
        return unauthorized_dav_response();
    };

    let credential = match auth_port.authenticate_basic(&username, &password).await {
        Ok(WebDavAuthOutcome::Authenticated(cred)) => cred,
        Ok(WebDavAuthOutcome::ServiceDisabled { .. }) => {
            let mut res = StatusCode::FORBIDDEN.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        }
        Ok(WebDavAuthOutcome::InvalidCredentials { workspace_id }) => {
            runtime.record_auth_failure().await;
            if let Some(ws_id) = workspace_id {
                auth_port
                    .record_activity(NewWebDavActivity {
                        workspace_id: ws_id,
                        credential_id: None,
                        app_name: "未授权请求",
                        method: &method_str,
                        request_path: &logged_path,
                        status_code: StatusCode::UNAUTHORIZED.as_u16(),
                        outcome: WebDavActivityOutcome::Denied,
                        error_summary: Some("invalid_or_revoked_credential"),
                        byte_size: None,
                    })
                    .await;
            }
            return unauthorized_dav_response();
        }
        Err(_) => {
            let mut res = StatusCode::SERVICE_UNAVAILABLE.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        }
    };

    if !runtime.backend.is_configured() {
        auth_port
            .record_activity(NewWebDavActivity {
                workspace_id: credential.workspace_id,
                credential_id: Some(credential.id),
                app_name: &credential.app_name,
                method: &method_str,
                request_path: &logged_path,
                status_code: StatusCode::SERVICE_UNAVAILABLE.as_u16(),
                outcome: WebDavActivityOutcome::Failed,
                error_summary: Some("r2_not_configured"),
                byte_size: None,
            })
            .await;
        let mut res = StatusCode::SERVICE_UNAVAILABLE.into_response();
        apply_dav_security_headers(&mut res);
        return res;
    }

    // 4. Reject unimplemented Class 2 Locking / PROPPATCH / PATCH explicitly (never return fake 200 OK).
    if matches!(
        method_str.as_str(),
        "LOCK" | "UNLOCK" | "PROPPATCH" | "PATCH" | "MKCALENDAR" | "MKADDRESSBOOK" | "REPORT"
    ) {
        let mut res = StatusCode::METHOD_NOT_ALLOWED.into_response();
        let allow_val = if credential.permission.can_write() {
            "OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY"
        } else {
            "OPTIONS, PROPFIND, GET, HEAD"
        };
        res.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static(allow_val));
        apply_dav_security_headers(&mut res);
        return res;
    }

    let is_write_method = !matches!(method_str.as_str(), "OPTIONS" | "PROPFIND" | "GET" | "HEAD");
    if is_write_method && !credential.permission.can_write() {
        auth_port
            .record_activity(NewWebDavActivity {
                workspace_id: credential.workspace_id,
                credential_id: Some(credential.id),
                app_name: &credential.app_name,
                method: &method_str,
                request_path: &logged_path,
                status_code: StatusCode::FORBIDDEN.as_u16(),
                outcome: WebDavActivityOutcome::Denied,
                error_summary: Some("readonly_credential"),
                byte_size: None,
            })
            .await;
        let mut res = StatusCode::FORBIDDEN.into_response();
        apply_dav_security_headers(&mut res);
        return res;
    }

    // Verify requested path is inside credential's authorized directory before invoking DavHandler.
    let target_logical_path = match normalize_webdav_path(&logged_path) {
        Ok(p) => p,
        Err(_) => {
            let mut res = StatusCode::FORBIDDEN.into_response();
            apply_dav_security_headers(&mut res);
            return res;
        }
    };
    let dest_outside = destination_logical_path
        .as_deref()
        .is_some_and(|dest_logical| !is_path_within_scope(&credential.root_path, dest_logical));
    let copy_move = matches!(method_str.as_str(), "COPY" | "MOVE");
    // dav-server may delete an existing destination before calling copy().
    // Reject overlapping trees before it can delete the source or any of its children.
    let overlaps_source = copy_move
        && destination_logical_path.as_deref().is_some_and(|dest| {
            is_path_within_scope(dest, &target_logical_path)
                || is_path_within_scope(&target_logical_path, dest)
        });
    if !is_path_within_scope(&credential.root_path, &target_logical_path)
        || dest_outside
        || overlaps_source
    {
        auth_port
            .record_activity(NewWebDavActivity {
                workspace_id: credential.workspace_id,
                credential_id: Some(credential.id),
                app_name: &credential.app_name,
                method: &method_str,
                request_path: &logged_path,
                status_code: StatusCode::FORBIDDEN.as_u16(),
                outcome: WebDavActivityOutcome::Denied,
                error_summary: Some(if overlaps_source {
                    "overlapping_copy_move_paths"
                } else {
                    "outside_authorized_directory"
                }),
                byte_size: None,
            })
            .await;
        let mut res = StatusCode::FORBIDDEN.into_response();
        apply_dav_security_headers(&mut res);
        return res;
    }

    let content_len_hint = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());

    let overwrite = if copy_move {
        let mut flags = req.headers().get_all("overwrite").iter();
        match (flags.next().map(HeaderValue::as_bytes), flags.next()) {
            (None | Some(b"T"), None) => true,
            (Some(b"F"), None) => false,
            _ => {
                let mut res = StatusCode::BAD_REQUEST.into_response();
                apply_dav_security_headers(&mut res);
                return res;
            }
        }
    } else {
        false
    };
    let fs = ScopedR2DavFs {
        backend: Arc::clone(&runtime.backend),
        credential: credential.clone(),
        overwrite,
        lookup_failed: copy_move.then(|| Arc::new(AtomicBool::new(false))),
    };
    let dav_handler = DavConfig::new()
        .strip_prefix("/dav")
        .filesystem(Box::new(fs))
        .methods(allowed_dav_methods(credential.permission.can_write()))
        .allow_infinity_depth(false)
        .autoindex(false)
        .collection_get_empty(true)
        .hide_symlinks(true)
        .build_handler();

    let is_options = req.method() == Method::OPTIONS;
    let dav_resp = dav_handler.handle(req).await;
    let mut res = dav_resp.into_response();

    // Ensure OPTIONS never advertises Class 2 locking or unsupported PATCH capabilities.
    if is_options {
        res.headers_mut()
            .insert("dav", HeaderValue::from_static("1, 3"));
        if let Some(allow) = res
            .headers()
            .get(header::ALLOW)
            .and_then(|v| v.to_str().ok())
        {
            let filtered: Vec<&str> = allow
                .split(',')
                .map(str::trim)
                .filter(|m| !matches!(*m, "PATCH" | "LOCK" | "UNLOCK" | "PROPPATCH"))
                .collect();
            if let Ok(hv) = HeaderValue::from_str(&filtered.join(", ")) {
                res.headers_mut().insert(header::ALLOW, hv);
            }
        }
    }

    apply_dav_security_headers(&mut res);

    let status_u16 = res.status().as_u16();
    auth_port.touch_credential_last_used(credential.id).await;

    let outcome = if status_u16 < 400 {
        WebDavActivityOutcome::Succeeded
    } else if matches!(status_u16, 401 | 403) {
        WebDavActivityOutcome::Denied
    } else {
        WebDavActivityOutcome::Failed
    };

    let should_log = match (outcome, method_str.as_str()) {
        (WebDavActivityOutcome::Succeeded, "OPTIONS") => false,
        (WebDavActivityOutcome::Succeeded, "PROPFIND" | "HEAD") => {
            runtime
                .should_log_poll(credential.id, &method_str, &target_logical_path)
                .await
        }
        _ => true,
    };

    if should_log {
        let error_summary = match outcome {
            WebDavActivityOutcome::Succeeded => None,
            WebDavActivityOutcome::Denied => Some("access_denied"),
            WebDavActivityOutcome::Failed => match status_u16 {
                404 => Some("resource_not_found"),
                405 => Some("method_or_target_conflict"),
                409 => Some("parent_or_state_conflict"),
                412 => Some("precondition_failed"),
                413 => Some("payload_too_large"),
                _ => Some("operation_failed"),
            },
        };
        auth_port
            .record_activity(NewWebDavActivity {
                workspace_id: credential.workspace_id,
                credential_id: Some(credential.id),
                app_name: &credential.app_name,
                method: &method_str,
                request_path: &target_logical_path,
                status_code: status_u16,
                outcome,
                error_summary,
                byte_size: if method_str == "PUT" {
                    content_len_hint
                } else {
                    None
                },
            })
            .await;
    }

    res
}
