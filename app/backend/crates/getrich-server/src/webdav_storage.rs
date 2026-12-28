use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, SecondsFormat, Utc};
use getrich_core::webdav_contracts::{
    WebDavBreadcrumbDto, WebDavEntryKind, WebDavFileItemDto, WebDavStorageState,
    normalize_webdav_path,
};
use tokio::sync::{RwLock, Semaphore};
use uuid::Uuid;

use crate::r2_storage::{
    SharedR2Config, aws_uri_encode, classify_r2_http_status, sanitized_r2_request_id, sha256_hex,
};

pub const WEBDAV_R2_PREFIX: &str = "webdav";
pub const MAX_WEBDAV_FILE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_RECURSIVE_OBJECTS: usize = 500;
const MAX_CONCURRENT_R2_OPS: usize = 12;
const HEALTH_CACHE_TTL: Duration = Duration::from_secs(30);
const USAGE_CACHE_TTL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebDavStorageError {
    NotConfigured,
    NotFound,
    AlreadyExists,
    ParentNotFound,
    Conflict(&'static str),
    Forbidden(&'static str),
    InvalidPath,
    TooLarge,
    TooManyObjects,
    PreconditionFailed,
    AuthFailed,
    Unavailable(&'static str),
}

#[derive(Debug, Clone)]
pub struct StoredObjectMeta {
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_at: DateTime<Utc>,
    pub etag: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ListedChildEntry {
    pub name: String,
    pub path: String,
    pub meta: StoredObjectMeta,
}

#[derive(Debug, Clone)]
pub struct StorageHealthSnapshot {
    pub configured: bool,
    pub state: WebDavStorageState,
    pub message: Option<String>,
    pub checked_at: DateTime<Utc>,
}

pub fn workspace_root_r2_prefix(workspace_id: Uuid) -> String {
    format!("{WEBDAV_R2_PREFIX}/{workspace_id}/")
}

/// Convert a normalized logical path (`/`, `/Tampermonkey/scripts.json`) to an isolated
/// R2 object key strictly under `webdav/{workspace_id}/`.
pub fn build_webdav_r2_key(
    workspace_id: Uuid,
    canonical_path: &str,
    is_dir_marker: bool,
) -> Result<String, WebDavStorageError> {
    let normalized =
        normalize_webdav_path(canonical_path).map_err(|_| WebDavStorageError::InvalidPath)?;
    let root_prefix = workspace_root_r2_prefix(workspace_id);
    let key = if normalized == "/" {
        root_prefix.clone()
    } else {
        let rel = normalized.trim_start_matches('/');
        if is_dir_marker {
            format!("{root_prefix}{rel}/")
        } else {
            format!("{root_prefix}{rel}")
        }
    };
    if !key.starts_with(&root_prefix) {
        return Err(WebDavStorageError::Forbidden(
            "workspace_boundary_violation",
        ));
    }
    Ok(key)
}

pub fn breadcrumbs_for_path(canonical_path: &str) -> Vec<WebDavBreadcrumbDto> {
    let mut crumbs = vec![WebDavBreadcrumbDto {
        name: "根目录".to_string(),
        path: "/".to_string(),
    }];
    if canonical_path == "/" || canonical_path.is_empty() {
        return crumbs;
    }
    let mut acc = String::new();
    for seg in canonical_path.trim_start_matches('/').split('/') {
        if seg.is_empty() {
            continue;
        }
        acc.push('/');
        acc.push_str(seg);
        crumbs.push(WebDavBreadcrumbDto {
            name: seg.to_string(),
            path: acc.clone(),
        });
    }
    crumbs
}

pub fn to_file_item_dto(entry: &ListedChildEntry) -> WebDavFileItemDto {
    WebDavFileItemDto {
        name: entry.name.clone(),
        path: entry.path.clone(),
        kind: if entry.meta.is_dir {
            WebDavEntryKind::Folder
        } else {
            WebDavEntryKind::File
        },
        size_bytes: if entry.meta.is_dir {
            0
        } else {
            entry.meta.size_bytes
        },
        modified_at: Some(
            entry
                .meta
                .modified_at
                .to_rfc3339_opts(SecondsFormat::Secs, true),
        ),
        mime_type: entry.meta.mime_type.clone(),
        etag: entry.meta.etag.clone(),
    }
}

#[derive(Debug, Default, Clone)]
pub struct PutConditions {
    pub create_only: bool,
    pub update_only: bool,
}

#[async_trait]
pub trait WebDavObjectBackend: Send + Sync {
    fn is_configured(&self) -> bool;
    async fn check_health(&self, workspace_id: Uuid, force: bool) -> StorageHealthSnapshot;
    async fn ensure_workspace_initialized(
        &self,
        workspace_id: Uuid,
    ) -> Result<(), WebDavStorageError>;
    async fn workspace_used_bytes(
        &self,
        workspace_id: Uuid,
        force: bool,
    ) -> Result<u64, WebDavStorageError>;
    async fn stat_entry(
        &self,
        workspace_id: Uuid,
        canonical_path: &str,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError>;
    async fn list_directory(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
        virtual_roots: &[&str],
    ) -> Result<Vec<ListedChildEntry>, WebDavStorageError>;
    async fn get_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
    ) -> Result<(StoredObjectMeta, Bytes), WebDavStorageError>;
    async fn put_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
        content_type: Option<&str>,
        bytes: Bytes,
        conditions: PutConditions,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError>;
    async fn create_directory(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError>;
    async fn delete_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
    ) -> Result<(), WebDavStorageError>;
    async fn delete_tree(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
    ) -> Result<u32, WebDavStorageError>;
    async fn copy_entry(
        &self,
        workspace_id: Uuid,
        src_canonical: &str,
        dst_canonical: &str,
        overwrite: bool,
        virtual_roots: &[&str],
    ) -> Result<u32, WebDavStorageError>;
    async fn move_entry(
        &self,
        workspace_id: Uuid,
        src_canonical: &str,
        dst_canonical: &str,
        overwrite: bool,
        virtual_roots: &[&str],
    ) -> Result<u32, WebDavStorageError>;
}

pub struct UnconfiguredWebDavBackend;

#[async_trait]
impl WebDavObjectBackend for UnconfiguredWebDavBackend {
    fn is_configured(&self) -> bool {
        false
    }

    async fn check_health(&self, _workspace_id: Uuid, _force: bool) -> StorageHealthSnapshot {
        StorageHealthSnapshot {
            configured: false,
            state: WebDavStorageState::NotConfigured,
            message: Some("尚未配置 Cloudflare R2 私有存储环境变量。".to_string()),
            checked_at: Utc::now(),
        }
    }

    async fn ensure_workspace_initialized(&self, _: Uuid) -> Result<(), WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn workspace_used_bytes(&self, _: Uuid, _: bool) -> Result<u64, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn stat_entry(
        &self,
        _: Uuid,
        _: &str,
        _: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn list_directory(
        &self,
        _: Uuid,
        _: &str,
        _: &[&str],
    ) -> Result<Vec<ListedChildEntry>, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn get_file(
        &self,
        _: Uuid,
        _: &str,
    ) -> Result<(StoredObjectMeta, Bytes), WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn put_file(
        &self,
        _: Uuid,
        _: &str,
        _: Option<&str>,
        _: Bytes,
        _: PutConditions,
        _: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn create_directory(
        &self,
        _: Uuid,
        _: &str,
        _: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn delete_file(&self, _: Uuid, _: &str) -> Result<(), WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn delete_tree(&self, _: Uuid, _: &str) -> Result<u32, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn copy_entry(
        &self,
        _: Uuid,
        _: &str,
        _: &str,
        _: bool,
        _: &[&str],
    ) -> Result<u32, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }

    async fn move_entry(
        &self,
        _: Uuid,
        _: &str,
        _: &str,
        _: bool,
        _: &[&str],
    ) -> Result<u32, WebDavStorageError> {
        Err(WebDavStorageError::NotConfigured)
    }
}

#[derive(Debug, Clone)]
struct S3ListedObject {
    key: String,
    size: u64,
    last_modified: DateTime<Utc>,
    etag: Option<String>,
}

#[derive(Debug, Default)]
struct S3ListPage {
    objects: Vec<S3ListedObject>,
    common_prefixes: Vec<String>,
    is_truncated: bool,
    next_continuation_token: Option<String>,
}

pub struct R2WebDavBackend {
    config: SharedR2Config,
    http: reqwest::Client,
    op_sem: Arc<Semaphore>,
    health_cache: RwLock<Option<(Instant, StorageHealthSnapshot)>>,
    usage_cache: RwLock<HashMap<Uuid, (Instant, u64)>>,
}

impl R2WebDavBackend {
    pub fn new(config: SharedR2Config) -> Self {
        let http = config.build_http_client();
        Self {
            config,
            http,
            op_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_R2_OPS)),
            health_cache: RwLock::new(None),
            usage_cache: RwLock::new(HashMap::new()),
        }
    }

    pub fn from_env_or_unconfigured() -> Arc<dyn WebDavObjectBackend> {
        match SharedR2Config::from_env() {
            Some(cfg) => Arc::new(Self::new(cfg)),
            None => Arc::new(UnconfiguredWebDavBackend),
        }
    }

    async fn invalidate_usage(&self, workspace_id: Uuid) {
        self.usage_cache.write().await.remove(&workspace_id);
    }

    fn verify_key_ownership(workspace_id: Uuid, key: &str) -> Result<(), WebDavStorageError> {
        let expected_prefix = workspace_root_r2_prefix(workspace_id);
        if key.starts_with(&expected_prefix)
            && !key.contains("..")
            && !key.contains('\\')
            && !key.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            Ok(())
        } else {
            Err(WebDavStorageError::Forbidden(
                "workspace_boundary_violation",
            ))
        }
    }

    fn parse_header_meta(headers: &reqwest::header::HeaderMap, is_dir: bool) -> StoredObjectMeta {
        let size_bytes = headers
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        let modified_at = headers
            .get(reqwest::header::LAST_MODIFIED)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| DateTime::parse_from_rfc2822(s).ok())
            .map(|d| d.with_timezone(&Utc))
            .unwrap_or_else(Utc::now);
        let etag = headers
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        let mime_type = if is_dir {
            None
        } else {
            headers
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string())
        };
        StoredObjectMeta {
            is_dir,
            size_bytes,
            modified_at,
            etag,
            mime_type,
        }
    }

    fn map_r2_status_error(
        status: u16,
        headers: &reqwest::header::HeaderMap,
        op: &'static str,
    ) -> WebDavStorageError {
        let req_id = sanitized_r2_request_id(headers);
        tracing::warn!(
            status,
            op,
            reason = classify_r2_http_status(status),
            request_id = %req_id,
            "WebDAV R2 request failed"
        );
        match status {
            401 | 403 => WebDavStorageError::AuthFailed,
            404 => WebDavStorageError::NotFound,
            412 => WebDavStorageError::PreconditionFailed,
            413 => WebDavStorageError::TooLarge,
            _ => WebDavStorageError::Unavailable("r2_request_failed"),
        }
    }

    async fn s3_head_object(
        &self,
        workspace_id: Uuid,
        key: &str,
    ) -> Result<Option<StoredObjectMeta>, WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, key)?;
        let _permit = self
            .op_sem
            .acquire()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
        let empty_hash = sha256_hex(&[]);
        let headers =
            self.config
                .sign_s3_v4_request("HEAD", Some(key), &[], &empty_hash, Utc::now(), &[]);
        let mut req = self.http.head(self.config.object_url(key));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let resp = req
            .send()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
        let status = resp.status().as_u16();
        if resp.status().is_success() {
            Ok(Some(Self::parse_header_meta(
                resp.headers(),
                key.ends_with('/'),
            )))
        } else if status == 404 {
            Ok(None)
        } else {
            Err(Self::map_r2_status_error(status, resp.headers(), "HEAD"))
        }
    }

    async fn s3_get_object(
        &self,
        workspace_id: Uuid,
        key: &str,
    ) -> Result<(StoredObjectMeta, Bytes), WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, key)?;
        let _permit = self
            .op_sem
            .acquire()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
        let empty_hash = sha256_hex(&[]);
        let headers =
            self.config
                .sign_s3_v4_request("GET", Some(key), &[], &empty_hash, Utc::now(), &[]);
        let mut req = self.http.get(self.config.object_url(key));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let mut resp = req
            .send()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            return Err(Self::map_r2_status_error(status, resp.headers(), "GET"));
        }
        let expected_len = resp.content_length();
        if let Some(len) = expected_len
            && len > MAX_WEBDAV_FILE_BYTES as u64
        {
            return Err(WebDavStorageError::TooLarge);
        }
        let mut meta = Self::parse_header_meta(resp.headers(), false);
        let cap = expected_len
            .and_then(|n| usize::try_from(n).ok())
            .map(|n| n.min(MAX_WEBDAV_FILE_BYTES))
            .unwrap_or(0);
        let mut buf = Vec::with_capacity(cap);
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_stream_error"))?
        {
            if buf.len().saturating_add(chunk.len()) > MAX_WEBDAV_FILE_BYTES {
                return Err(WebDavStorageError::TooLarge);
            }
            buf.extend_from_slice(&chunk);
        }
        if let Some(expected) = expected_len
            && buf.len() as u64 != expected
        {
            return Err(WebDavStorageError::Unavailable("r2_stream_truncated"));
        }
        meta.size_bytes = buf.len() as u64;
        Ok((meta, Bytes::from(buf)))
    }

    async fn s3_put_object(
        &self,
        workspace_id: Uuid,
        key: &str,
        content_type: &str,
        bytes: Bytes,
        if_none_match_star: bool,
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, key)?;
        if bytes.len() > MAX_WEBDAV_FILE_BYTES {
            return Err(WebDavStorageError::TooLarge);
        }
        let _permit = self
            .op_sem
            .acquire()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
        let payload_hash = sha256_hex(&bytes);
        let extra = if if_none_match_star {
            vec![("if-none-match", "*".to_string())]
        } else {
            Vec::new()
        };
        let now = Utc::now();
        let headers =
            self.config
                .sign_s3_v4_request("PUT", Some(key), &[], &payload_hash, now, &extra);
        let len = bytes.len();
        let mut req = self
            .http
            .put(self.config.object_url(key))
            .header("content-type", content_type)
            .header("content-length", len.to_string())
            .body(bytes);
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let resp = req
            .send()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            return Err(Self::map_r2_status_error(status, resp.headers(), "PUT"));
        }
        let etag = resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        self.invalidate_usage(workspace_id).await;
        Ok(StoredObjectMeta {
            is_dir: key.ends_with('/'),
            size_bytes: len as u64,
            modified_at: now,
            etag,
            mime_type: if key.ends_with('/') {
                None
            } else {
                Some(content_type.to_string())
            },
        })
    }

    async fn s3_copy_object_verified(
        &self,
        workspace_id: Uuid,
        src_key: &str,
        dst_key: &str,
    ) -> Result<(), WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, src_key)?;
        Self::verify_key_ownership(workspace_id, dst_key)?;
        {
            let _permit = self
                .op_sem
                .acquire()
                .await
                .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
            let empty_hash = sha256_hex(&[]);
            let copy_source = format!(
                "/{}/{}",
                self.config.bucket,
                aws_uri_encode(src_key.trim_start_matches('/'), false)
            );
            let extra = vec![("x-amz-copy-source", copy_source)];
            let headers = self.config.sign_s3_v4_request(
                "PUT",
                Some(dst_key),
                &[],
                &empty_hash,
                Utc::now(),
                &extra,
            );
            let mut req = self
                .http
                .put(self.config.object_url(dst_key))
                .header("content-length", "0");
            for (k, v) in headers {
                req = req.header(k, v);
            }
            let resp = req
                .send()
                .await
                .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
            let status = resp.status().as_u16();
            if !resp.status().is_success() {
                return Err(Self::map_r2_status_error(status, resp.headers(), "COPY"));
            }
            // S3/R2 CopyObject can return HTTP 200 with an <Error> XML body on server-side error.
            let body_text = resp
                .text()
                .await
                .map_err(|_| WebDavStorageError::Unavailable("r2_copy_body_error"))?;
            if body_text.contains("<Error>") || !body_text.contains("CopyObjectResult") {
                return Err(WebDavStorageError::Unavailable("r2_copy_failed"));
            }
        }
        // Explicitly verify destination exists in R2 before any caller deletes the source.
        match self.s3_head_object(workspace_id, dst_key).await? {
            Some(_) => {
                self.invalidate_usage(workspace_id).await;
                Ok(())
            }
            None => Err(WebDavStorageError::Unavailable(
                "r2_copy_verification_failed",
            )),
        }
    }

    async fn s3_delete_object(
        &self,
        workspace_id: Uuid,
        key: &str,
    ) -> Result<(), WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, key)?;
        let _permit = self
            .op_sem
            .acquire()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
        let empty_hash = sha256_hex(&[]);
        let headers =
            self.config
                .sign_s3_v4_request("DELETE", Some(key), &[], &empty_hash, Utc::now(), &[]);
        let mut req = self.http.delete(self.config.object_url(key));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let resp = req
            .send()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
        let status = resp.status().as_u16();
        if resp.status().is_success() || status == 404 {
            self.invalidate_usage(workspace_id).await;
            Ok(())
        } else {
            Err(Self::map_r2_status_error(status, resp.headers(), "DELETE"))
        }
    }

    async fn s3_list_objects_v2(
        &self,
        workspace_id: Uuid,
        prefix: &str,
        delimiter: Option<&str>,
        max_keys: u32,
        continuation_token: Option<&str>,
    ) -> Result<S3ListPage, WebDavStorageError> {
        Self::verify_key_ownership(workspace_id, prefix)?;
        let _permit = self
            .op_sem
            .acquire()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("semaphore_closed"))?;
        let max_keys_str = max_keys.to_string();
        let mut query = vec![
            ("list-type", "2"),
            ("max-keys", max_keys_str.as_str()),
            ("prefix", prefix),
        ];
        if let Some(d) = delimiter {
            query.push(("delimiter", d));
        }
        if let Some(token) = continuation_token {
            query.push(("continuation-token", token));
        }
        let empty_hash = sha256_hex(&[]);
        let headers =
            self.config
                .sign_s3_v4_request("GET", None, &query, &empty_hash, Utc::now(), &[]);
        let mut req = self.http.get(self.config.bucket_url(&query));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let resp = req
            .send()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_transport_error"))?;
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            return Err(Self::map_r2_status_error(status, resp.headers(), "LIST"));
        }
        let xml_bytes = resp
            .bytes()
            .await
            .map_err(|_| WebDavStorageError::Unavailable("r2_list_read_error"))?;
        parse_s3_list_xml(&xml_bytes)
    }

    async fn list_all_keys_under_prefix(
        &self,
        workspace_id: Uuid,
        prefix: &str,
        max_total: usize,
    ) -> Result<Vec<S3ListedObject>, WebDavStorageError> {
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let page = self
                .s3_list_objects_v2(workspace_id, prefix, None, 500, token.as_deref())
                .await?;
            for obj in page.objects {
                Self::verify_key_ownership(workspace_id, &obj.key)?;
                out.push(obj);
                if out.len() > max_total {
                    return Err(WebDavStorageError::TooManyObjects);
                }
            }
            if page.is_truncated {
                token = page.next_continuation_token;
                if token.is_none() {
                    break;
                }
            } else {
                break;
            }
        }
        Ok(out)
    }

    async fn directory_exists(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
        virtual_roots: &[&str],
    ) -> Result<Option<StoredObjectMeta>, WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_dir_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" || virtual_roots.contains(&normalized.as_str()) {
            let marker_key = build_webdav_r2_key(workspace_id, &normalized, true)?;
            if let Some(meta) = self.s3_head_object(workspace_id, &marker_key).await? {
                return Ok(Some(StoredObjectMeta {
                    is_dir: true,
                    size_bytes: 0,
                    ..meta
                }));
            }
            return Ok(Some(StoredObjectMeta {
                is_dir: true,
                size_bytes: 0,
                modified_at: Utc::now(),
                etag: None,
                mime_type: None,
            }));
        }
        let dir_prefix = build_webdav_r2_key(workspace_id, &normalized, true)?;
        let page = self
            .s3_list_objects_v2(workspace_id, &dir_prefix, Some("/"), 1, None)
            .await
            .map_err(|err| match err {
                // A missing prefix is an empty successful LIST, not a bucket-level 404.
                WebDavStorageError::NotFound => {
                    WebDavStorageError::Unavailable("r2_list_bucket_not_found")
                }
                other => other,
            })?;
        if let Some(first) = page.objects.first() {
            return Ok(Some(StoredObjectMeta {
                is_dir: true,
                size_bytes: 0,
                modified_at: first.last_modified,
                etag: first.etag.clone(),
                mime_type: None,
            }));
        }
        if !page.common_prefixes.is_empty() {
            return Ok(Some(StoredObjectMeta {
                is_dir: true,
                size_bytes: 0,
                modified_at: Utc::now(),
                etag: None,
                mime_type: None,
            }));
        }
        Ok(None)
    }

    async fn parent_directory_exists(
        &self,
        workspace_id: Uuid,
        canonical_path: &str,
        virtual_roots: &[&str],
    ) -> Result<bool, WebDavStorageError> {
        let parent = parent_canonical_path(canonical_path);
        Ok(self
            .directory_exists(workspace_id, &parent, virtual_roots)
            .await?
            .is_some())
    }
}

pub fn parent_canonical_path(canonical_path: &str) -> String {
    if canonical_path == "/" {
        return "/".to_string();
    }
    match canonical_path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(idx) => canonical_path[..idx].to_string(),
    }
}

#[async_trait]
impl WebDavObjectBackend for R2WebDavBackend {
    fn is_configured(&self) -> bool {
        true
    }

    async fn check_health(&self, workspace_id: Uuid, force: bool) -> StorageHealthSnapshot {
        if !force
            && let Some((at, ref snap)) = *self.health_cache.read().await
            && at.elapsed() < HEALTH_CACHE_TTL
        {
            return snap.clone();
        }
        let prefix = workspace_root_r2_prefix(workspace_id);
        let snap = match self
            .s3_list_objects_v2(workspace_id, &prefix, Some("/"), 1, None)
            .await
        {
            Ok(_) => StorageHealthSnapshot {
                configured: true,
                state: WebDavStorageState::Healthy,
                message: None,
                checked_at: Utc::now(),
            },
            Err(WebDavStorageError::AuthFailed) => StorageHealthSnapshot {
                configured: true,
                state: WebDavStorageState::AuthFailed,
                message: Some("Cloudflare R2 访问密钥或存储桶权限校验失败。".to_string()),
                checked_at: Utc::now(),
            },
            Err(_) => StorageHealthSnapshot {
                configured: true,
                state: WebDavStorageState::Unreachable,
                message: Some("暂时无法连接 Cloudflare R2 存储服务。".to_string()),
                checked_at: Utc::now(),
            },
        };
        *self.health_cache.write().await = Some((Instant::now(), snap.clone()));
        snap
    }

    async fn ensure_workspace_initialized(
        &self,
        workspace_id: Uuid,
    ) -> Result<(), WebDavStorageError> {
        let prefix = workspace_root_r2_prefix(workspace_id);
        let page = self
            .s3_list_objects_v2(workspace_id, &prefix, Some("/"), 1, None)
            .await?;
        if page.objects.is_empty() && page.common_prefixes.is_empty() {
            let _ = self
                .s3_put_object(
                    workspace_id,
                    &prefix,
                    "application/x-directory",
                    Bytes::new(),
                    false,
                )
                .await?;
        }
        *self.health_cache.write().await = Some((
            Instant::now(),
            StorageHealthSnapshot {
                configured: true,
                state: WebDavStorageState::Healthy,
                message: None,
                checked_at: Utc::now(),
            },
        ));
        Ok(())
    }

    async fn workspace_used_bytes(
        &self,
        workspace_id: Uuid,
        force: bool,
    ) -> Result<u64, WebDavStorageError> {
        if !force
            && let Some(&(at, used)) = self.usage_cache.read().await.get(&workspace_id)
            && at.elapsed() < USAGE_CACHE_TTL
        {
            return Ok(used);
        }
        let prefix = workspace_root_r2_prefix(workspace_id);
        let mut total: u64 = 0;
        let mut token: Option<String> = None;
        let mut pages = 0usize;
        loop {
            let page = self
                .s3_list_objects_v2(workspace_id, &prefix, None, 1000, token.as_deref())
                .await?;
            for obj in &page.objects {
                if !obj.key.ends_with('/') {
                    total = total.saturating_add(obj.size);
                }
            }
            pages += 1;
            if page.is_truncated && pages < 20 {
                token = page.next_continuation_token;
                if token.is_none() {
                    break;
                }
            } else {
                break;
            }
        }
        self.usage_cache
            .write()
            .await
            .insert(workspace_id, (Instant::now(), total));
        Ok(total)
    }

    async fn stat_entry(
        &self,
        workspace_id: Uuid,
        canonical_path: &str,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        let normalized =
            normalize_webdav_path(canonical_path).map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return self
                .directory_exists(workspace_id, "/", virtual_roots)
                .await?
                .ok_or(WebDavStorageError::NotFound);
        }
        // Check regular file first unless virtual root
        let file_key = build_webdav_r2_key(workspace_id, &normalized, false)?;
        if let Some(meta) = self.s3_head_object(workspace_id, &file_key).await? {
            return Ok(meta);
        }
        if let Some(dir_meta) = self
            .directory_exists(workspace_id, &normalized, virtual_roots)
            .await?
        {
            return Ok(dir_meta);
        }
        Err(WebDavStorageError::NotFound)
    }

    async fn list_directory(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
        virtual_roots: &[&str],
    ) -> Result<Vec<ListedChildEntry>, WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_dir_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if self
            .directory_exists(workspace_id, &normalized, virtual_roots)
            .await?
            .is_none()
        {
            return Err(WebDavStorageError::NotFound);
        }
        let dir_prefix = build_webdav_r2_key(workspace_id, &normalized, true)?;
        let mut folders: HashMap<String, ListedChildEntry> = HashMap::new();
        let mut files: Vec<ListedChildEntry> = Vec::new();
        let mut token: Option<String> = None;

        loop {
            let page = self
                .s3_list_objects_v2(workspace_id, &dir_prefix, Some("/"), 1000, token.as_deref())
                .await?;

            for cp in page.common_prefixes {
                if let Some(rest) = cp.strip_prefix(&dir_prefix) {
                    let folder_name = rest.trim_end_matches('/');
                    if !folder_name.is_empty() && !folder_name.contains('/') {
                        let child_path = if normalized == "/" {
                            format!("/{folder_name}")
                        } else {
                            format!("{normalized}/{folder_name}")
                        };
                        folders.entry(folder_name.to_string()).or_insert_with(|| {
                            ListedChildEntry {
                                name: folder_name.to_string(),
                                path: child_path,
                                meta: StoredObjectMeta {
                                    is_dir: true,
                                    size_bytes: 0,
                                    modified_at: Utc::now(),
                                    etag: None,
                                    mime_type: None,
                                },
                            }
                        });
                    }
                }
            }

            for obj in page.objects {
                if obj.key == dir_prefix {
                    continue;
                }
                let Some(rest) = obj.key.strip_prefix(&dir_prefix) else {
                    continue;
                };
                if rest.is_empty() {
                    continue;
                }
                if let Some(folder_name) = rest.strip_suffix('/') {
                    if !folder_name.is_empty() && !folder_name.contains('/') {
                        let child_path = if normalized == "/" {
                            format!("/{folder_name}")
                        } else {
                            format!("{normalized}/{folder_name}")
                        };
                        folders.insert(
                            folder_name.to_string(),
                            ListedChildEntry {
                                name: folder_name.to_string(),
                                path: child_path,
                                meta: StoredObjectMeta {
                                    is_dir: true,
                                    size_bytes: 0,
                                    modified_at: obj.last_modified,
                                    etag: obj.etag,
                                    mime_type: None,
                                },
                            },
                        );
                    }
                } else if !rest.contains('/') {
                    let child_path = if normalized == "/" {
                        format!("/{rest}")
                    } else {
                        format!("{normalized}/{rest}")
                    };
                    let guessed_mime = mime_guess::from_path(rest)
                        .first_raw()
                        .unwrap_or("application/octet-stream")
                        .to_string();
                    files.push(ListedChildEntry {
                        name: rest.to_string(),
                        path: child_path,
                        meta: StoredObjectMeta {
                            is_dir: false,
                            size_bytes: obj.size,
                            modified_at: obj.last_modified,
                            etag: obj.etag,
                            mime_type: Some(guessed_mime),
                        },
                    });
                }
            }

            if page.is_truncated {
                token = page.next_continuation_token;
                if token.is_none() {
                    break;
                }
            } else {
                break;
            }
        }

        // Remove any folder shadow if a file with the exact same name somehow coexists?
        // No, keep folders first sorted alphabetically, then files sorted alphabetically.
        let mut result: Vec<ListedChildEntry> = folders.into_values().collect();
        result.sort_by_key(|a| a.name.to_lowercase());
        files.sort_by_key(|a| a.name.to_lowercase());
        result.extend(files);
        Ok(result)
    }

    async fn get_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
    ) -> Result<(StoredObjectMeta, Bytes), WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_file_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return Err(WebDavStorageError::Forbidden(
                "cannot_read_directory_as_file",
            ));
        }
        let key = build_webdav_r2_key(workspace_id, &normalized, false)?;
        self.s3_get_object(workspace_id, &key).await
    }

    async fn put_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
        content_type: Option<&str>,
        bytes: Bytes,
        conditions: PutConditions,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_file_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return Err(WebDavStorageError::Forbidden("cannot_overwrite_directory"));
        }
        if bytes.len() > MAX_WEBDAV_FILE_BYTES {
            return Err(WebDavStorageError::TooLarge);
        }
        if !self
            .parent_directory_exists(workspace_id, &normalized, virtual_roots)
            .await?
        {
            return Err(WebDavStorageError::ParentNotFound);
        }
        if self
            .directory_exists(workspace_id, &normalized, &[])
            .await?
            .is_some()
        {
            return Err(WebDavStorageError::Forbidden("cannot_overwrite_directory"));
        }
        let key = build_webdav_r2_key(workspace_id, &normalized, false)?;
        if conditions.update_only && self.s3_head_object(workspace_id, &key).await?.is_none() {
            return Err(WebDavStorageError::PreconditionFailed);
        }
        let mime = content_type
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                mime_guess::from_path(&normalized)
                    .first_raw()
                    .unwrap_or("application/octet-stream")
            });
        self.s3_put_object(workspace_id, &key, mime, bytes, conditions.create_only)
            .await
    }

    async fn create_directory(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
        virtual_roots: &[&str],
    ) -> Result<StoredObjectMeta, WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_dir_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return Err(WebDavStorageError::AlreadyExists);
        }
        if !self
            .parent_directory_exists(workspace_id, &normalized, virtual_roots)
            .await?
        {
            return Err(WebDavStorageError::ParentNotFound);
        }
        // Reject if a file or real directory already exists at this path.
        let file_key = build_webdav_r2_key(workspace_id, &normalized, false)?;
        if self
            .s3_head_object(workspace_id, &file_key)
            .await?
            .is_some()
        {
            return Err(WebDavStorageError::AlreadyExists);
        }
        if self
            .directory_exists(workspace_id, &normalized, &[])
            .await?
            .is_some()
        {
            return Err(WebDavStorageError::AlreadyExists);
        }
        let marker_key = build_webdav_r2_key(workspace_id, &normalized, true)?;
        self.s3_put_object(
            workspace_id,
            &marker_key,
            "application/x-directory",
            Bytes::new(),
            false,
        )
        .await
    }

    async fn delete_file(
        &self,
        workspace_id: Uuid,
        canonical_file_path: &str,
    ) -> Result<(), WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_file_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return Err(WebDavStorageError::Forbidden("cannot_delete_root"));
        }
        let key = build_webdav_r2_key(workspace_id, &normalized, false)?;
        if self.s3_head_object(workspace_id, &key).await?.is_none() {
            return Err(WebDavStorageError::NotFound);
        }
        self.s3_delete_object(workspace_id, &key).await
    }

    async fn delete_tree(
        &self,
        workspace_id: Uuid,
        canonical_dir_path: &str,
    ) -> Result<u32, WebDavStorageError> {
        let normalized = normalize_webdav_path(canonical_dir_path)
            .map_err(|_| WebDavStorageError::InvalidPath)?;
        if normalized == "/" {
            return Err(WebDavStorageError::Forbidden("cannot_delete_root"));
        }
        let dir_prefix = build_webdav_r2_key(workspace_id, &normalized, true)?;
        let objects = self
            .list_all_keys_under_prefix(workspace_id, &dir_prefix, MAX_RECURSIVE_OBJECTS)
            .await?;
        if objects.is_empty() {
            return Err(WebDavStorageError::NotFound);
        }
        let mut deleted = 0u32;
        // Delete child files first, directory markers last so an interrupted delete
        // never leaves an orphaned file hidden without its directory prefix.
        let (markers, files): (Vec<_>, Vec<_>) =
            objects.into_iter().partition(|o| o.key.ends_with('/'));
        for obj in files.into_iter().chain(markers) {
            self.s3_delete_object(workspace_id, &obj.key).await?;
            deleted += 1;
        }
        Ok(deleted)
    }

    async fn copy_entry(
        &self,
        workspace_id: Uuid,
        src_canonical: &str,
        dst_canonical: &str,
        overwrite: bool,
        virtual_roots: &[&str],
    ) -> Result<u32, WebDavStorageError> {
        let src =
            normalize_webdav_path(src_canonical).map_err(|_| WebDavStorageError::InvalidPath)?;
        let dst =
            normalize_webdav_path(dst_canonical).map_err(|_| WebDavStorageError::InvalidPath)?;
        if src == "/" || dst == "/" || src == dst {
            return Err(WebDavStorageError::Forbidden("invalid_copy_target"));
        }
        if dst.starts_with(&format!("{src}/")) {
            return Err(WebDavStorageError::Conflict("cannot_copy_into_descendant"));
        }
        if !self
            .parent_directory_exists(workspace_id, &dst, virtual_roots)
            .await?
        {
            return Err(WebDavStorageError::ParentNotFound);
        }

        let dst_existing = match self.stat_entry(workspace_id, &dst, &[]).await {
            Ok(meta) => Some(meta),
            Err(WebDavStorageError::NotFound) => None,
            Err(err) => return Err(err),
        };
        if dst_existing.is_some() && !overwrite {
            return Err(WebDavStorageError::PreconditionFailed);
        }

        let src_meta = self.stat_entry(workspace_id, &src, virtual_roots).await?;
        if !src_meta.is_dir {
            if let Some(ref existing) = dst_existing
                && existing.is_dir
            {
                let _ = self.delete_tree(workspace_id, &dst).await?;
            }
            let src_key = build_webdav_r2_key(workspace_id, &src, false)?;
            let dst_key = build_webdav_r2_key(workspace_id, &dst, false)?;
            self.s3_copy_object_verified(workspace_id, &src_key, &dst_key)
                .await?;
            return Ok(1);
        }

        // Source is a directory
        let src_prefix = build_webdav_r2_key(workspace_id, &src, true)?;
        let dst_prefix = build_webdav_r2_key(workspace_id, &dst, true)?;
        let objects = self
            .list_all_keys_under_prefix(workspace_id, &src_prefix, MAX_RECURSIVE_OBJECTS)
            .await?;

        if let Some(ref existing) = dst_existing
            && !existing.is_dir
        {
            self.delete_file(workspace_id, &dst).await?;
        }

        if objects.is_empty() {
            self.s3_put_object(
                workspace_id,
                &dst_prefix,
                "application/x-directory",
                Bytes::new(),
                false,
            )
            .await?;
            return Ok(1);
        }

        let mut copied = 0u32;
        for obj in &objects {
            let suffix = obj
                .key
                .strip_prefix(&src_prefix)
                .ok_or(WebDavStorageError::InvalidPath)?;
            let target_key = format!("{dst_prefix}{suffix}");
            if target_key.ends_with('/') {
                self.s3_put_object(
                    workspace_id,
                    &target_key,
                    "application/x-directory",
                    Bytes::new(),
                    false,
                )
                .await?;
            } else {
                self.s3_copy_object_verified(workspace_id, &obj.key, &target_key)
                    .await?;
            }
            copied += 1;
        }
        Ok(copied)
    }

    async fn move_entry(
        &self,
        workspace_id: Uuid,
        src_canonical: &str,
        dst_canonical: &str,
        overwrite: bool,
        virtual_roots: &[&str],
    ) -> Result<u32, WebDavStorageError> {
        let src =
            normalize_webdav_path(src_canonical).map_err(|_| WebDavStorageError::InvalidPath)?;
        let dst =
            normalize_webdav_path(dst_canonical).map_err(|_| WebDavStorageError::InvalidPath)?;
        if src == "/" || dst == "/" || src == dst {
            return Err(WebDavStorageError::Forbidden("invalid_move_target"));
        }
        if dst.starts_with(&format!("{src}/")) {
            return Err(WebDavStorageError::Conflict("cannot_move_into_descendant"));
        }
        if !self
            .parent_directory_exists(workspace_id, &dst, virtual_roots)
            .await?
        {
            return Err(WebDavStorageError::ParentNotFound);
        }

        let dst_existing = match self.stat_entry(workspace_id, &dst, &[]).await {
            Ok(meta) => Some(meta),
            Err(WebDavStorageError::NotFound) => None,
            Err(err) => return Err(err),
        };
        if dst_existing.is_some() && !overwrite {
            return Err(WebDavStorageError::PreconditionFailed);
        }

        let src_meta = self.stat_entry(workspace_id, &src, virtual_roots).await?;
        if !src_meta.is_dir {
            let src_key = build_webdav_r2_key(workspace_id, &src, false)?;
            let dst_key = build_webdav_r2_key(workspace_id, &dst, false)?;
            // Copy and verify destination FIRST; if destination was an existing directory,
            // clean it up only after the destination file is safely verified in R2.
            self.s3_copy_object_verified(workspace_id, &src_key, &dst_key)
                .await?;
            if let Some(ref existing) = dst_existing
                && existing.is_dir
            {
                let _ = self.delete_tree(workspace_id, &dst).await?;
            }
            self.s3_delete_object(workspace_id, &src_key).await?;
            return Ok(1);
        }

        // Directory MOVE: copy and verify ALL destination objects BEFORE deleting ANY source object!
        let src_prefix = build_webdav_r2_key(workspace_id, &src, true)?;
        let dst_prefix = build_webdav_r2_key(workspace_id, &dst, true)?;
        let objects = self
            .list_all_keys_under_prefix(workspace_id, &src_prefix, MAX_RECURSIVE_OBJECTS)
            .await?;
        if objects.is_empty() {
            // Virtual-only root cannot be moved if empty in R2
            return Err(WebDavStorageError::NotFound);
        }

        let mut copied_targets = Vec::with_capacity(objects.len());
        for obj in &objects {
            let suffix = obj
                .key
                .strip_prefix(&src_prefix)
                .ok_or(WebDavStorageError::InvalidPath)?;
            let target_key = format!("{dst_prefix}{suffix}");
            if target_key.ends_with('/') {
                self.s3_put_object(
                    workspace_id,
                    &target_key,
                    "application/x-directory",
                    Bytes::new(),
                    false,
                )
                .await?;
            } else {
                self.s3_copy_object_verified(workspace_id, &obj.key, &target_key)
                    .await?;
            }
            copied_targets.push(target_key);
        }

        // If destination previously had a regular file at `dst`, remove that stale file key now
        // that all directory children under `dst/` are verified in R2.
        if let Some(ref existing) = dst_existing
            && !existing.is_dir
        {
            // DELETE treats an already-absent object as success. Any other
            // cleanup failure must stop MOVE before removing the source.
            let dst_file_key = build_webdav_r2_key(workspace_id, &dst, false)?;
            self.s3_delete_object(workspace_id, &dst_file_key).await?;
        }

        // Delete source objects only after every destination object has been verified.
        let (markers, files): (Vec<_>, Vec<_>) =
            objects.into_iter().partition(|o| o.key.ends_with('/'));
        let count = u32::try_from(copied_targets.len()).unwrap_or(0);
        for obj in files.into_iter().chain(markers) {
            self.s3_delete_object(workspace_id, &obj.key).await?;
        }
        Ok(count)
    }
}

/// Parse S3 `ListObjectsV2` XML response using lightweight streaming XML parser
/// without external heavy S3 SDK dependencies.
fn parse_s3_list_xml(xml_bytes: &[u8]) -> Result<S3ListPage, WebDavStorageError> {
    let text = std::str::from_utf8(xml_bytes)
        .map_err(|_| WebDavStorageError::Unavailable("r2_invalid_xml"))?;
    let mut page = S3ListPage {
        is_truncated: extract_xml_tag(text, "IsTruncated")
            .is_some_and(|v| v.eq_ignore_ascii_case("true")),
        next_continuation_token: extract_xml_tag(text, "NextContinuationToken").map(unescape_xml),
        ..Default::default()
    };

    for block in extract_xml_blocks(text, "Contents") {
        let Some(raw_key) = extract_xml_tag(block, "Key") else {
            continue;
        };
        let key = unescape_xml(raw_key);
        let size = extract_xml_tag(block, "Size")
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let last_modified = extract_xml_tag(block, "LastModified")
            .and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok())
            .map(|d| d.with_timezone(&Utc))
            .unwrap_or_else(Utc::now);
        let etag = extract_xml_tag(block, "ETag")
            .map(unescape_xml)
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty());
        page.objects.push(S3ListedObject {
            key,
            size,
            last_modified,
            etag,
        });
    }

    for block in extract_xml_blocks(text, "CommonPrefixes") {
        if let Some(raw_prefix) = extract_xml_tag(block, "Prefix") {
            let prefix = unescape_xml(raw_prefix);
            if !prefix.is_empty() {
                page.common_prefixes.push(prefix);
            }
        }
    }

    Ok(page)
}

fn extract_xml_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(&xml[start..end])
}

fn extract_xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut blocks = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel_start) = xml[cursor..].find(&open) {
        let content_start = cursor + rel_start + open.len();
        let Some(rel_end) = xml[content_start..].find(&close) else {
            break;
        };
        let content_end = content_start + rel_end;
        blocks.push(&xml[content_start..content_end]);
        cursor = content_end + close.len();
    }
    blocks
}

fn unescape_xml(raw: &str) -> String {
    raw.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_s3_list_v2_xml_with_escaped_utf8_keys_and_prefixes() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>getrich-storage</Name>
  <Prefix>webdav/00000000-0000-0000-0000-000000000001/</Prefix>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-1&amp;2</NextContinuationToken>
  <Contents>
    <Key>webdav/00000000-0000-0000-0000-000000000001/Tampermonkey/scripts &amp; backup.json</Key>
    <LastModified>2026-12-28T05:28:00.000Z</LastModified>
    <ETag>&quot;abc123def&quot;</ETag>
    <Size>131072</Size>
  </Contents>
  <CommonPrefixes>
    <Prefix>webdav/00000000-0000-0000-0000-000000000001/Clash/</Prefix>
  </CommonPrefixes>
</ListBucketResult>"#;
        let parsed = parse_s3_list_xml(xml).unwrap();
        assert!(parsed.is_truncated);
        assert_eq!(parsed.next_continuation_token.as_deref(), Some("tok-1&2"));
        assert_eq!(parsed.objects.len(), 1);
        assert_eq!(
            parsed.objects[0].key,
            "webdav/00000000-0000-0000-0000-000000000001/Tampermonkey/scripts & backup.json"
        );
        assert_eq!(parsed.objects[0].size, 131072);
        assert_eq!(parsed.objects[0].etag.as_deref(), Some("abc123def"));
        assert_eq!(
            parsed.common_prefixes,
            vec!["webdav/00000000-0000-0000-0000-000000000001/Clash/"]
        );
    }

    #[test]
    fn builds_isolated_r2_keys_and_forbids_traversal() {
        let ws = Uuid::from_u128(42);
        assert_eq!(
            build_webdav_r2_key(ws, "/", true).unwrap(),
            format!("webdav/{ws}/")
        );
        assert_eq!(
            build_webdav_r2_key(ws, "/Tampermonkey/scripts.json", false).unwrap(),
            format!("webdav/{ws}/Tampermonkey/scripts.json")
        );
        assert_eq!(
            build_webdav_r2_key(ws, "/Tampermonkey", true).unwrap(),
            format!("webdav/{ws}/Tampermonkey/")
        );
        assert!(build_webdav_r2_key(ws, "/Tampermonkey/../mail/att", false).is_err());
    }
}
