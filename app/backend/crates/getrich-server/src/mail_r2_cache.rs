use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::mail_asset_reader::{MailAssetCacheKey, MailAssetCachePort};

type HmacSha256 = Hmac<Sha256>;

const R2_TTL_DAYS: i64 = 30;
const MAX_PENDING_WRITE_BYTES: usize = 32 * 1024 * 1024;
const MAX_R2_READ_BYTES: usize = 32 * 1024 * 1024;
const MAX_CONCURRENT_WRITES: usize = 4;
const CIRCUIT_BREAKER_SECS: i64 = 30;

pub fn is_mail_r2_enabled() -> bool {
    MailR2Config::from_env().is_some()
}

fn valid_r2_endpoint(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

fn valid_r2_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && bucket
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && bucket
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

#[derive(Clone)]
pub struct MailR2Config {
    pub enabled: bool,
    pub bucket: String,
    pub endpoint: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub request_timeout: Duration,
}

impl std::fmt::Debug for MailR2Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MailR2Config")
            .field("enabled", &self.enabled)
            .field("bucket", &self.bucket)
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("request_timeout", &self.request_timeout)
            .finish()
    }
}

impl MailR2Config {
    pub fn from_env() -> Option<Self> {
        let enabled = std::env::var("MAIL_R2_ENABLED")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        if !enabled {
            return None;
        }
        let bucket = std::env::var("MAIL_R2_BUCKET").ok()?.trim().to_string();
        let endpoint = std::env::var("MAIL_R2_ENDPOINT")
            .ok()?
            .trim()
            .trim_end_matches('/')
            .to_string();
        let access_key_id = std::env::var("MAIL_R2_ACCESS_KEY_ID")
            .ok()?
            .trim()
            .to_string();
        let secret_access_key = std::env::var("MAIL_R2_SECRET_ACCESS_KEY")
            .ok()?
            .trim()
            .to_string();
        if !valid_r2_endpoint(&endpoint)
            || !valid_r2_bucket(&bucket)
            || access_key_id.is_empty()
            || secret_access_key.is_empty()
        {
            return None;
        }
        let region = std::env::var("MAIL_R2_REGION")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "auto".to_string());
        Some(Self {
            enabled: true,
            bucket,
            endpoint,
            region,
            access_key_id,
            secret_access_key,
            request_timeout: Duration::from_secs(10),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MailObjectKind {
    Attachment,
    Cid,
}

/// Build canonical private R2 object key strictly following the bucket layout contract:
/// - `mail/att/{ws}/{acct}/{asset}/{gen}`
/// - `mail/cid/{ws}/{acct}/{asset}/{gen}`
/// - `mail/th/{ws}/{acct}/{asset}/{gen}/s320-v1.webp`
pub fn build_mail_object_key(
    kind: MailObjectKind,
    ws: Uuid,
    acct: Uuid,
    asset: Uuid,
    gen_id: Uuid,
    thumbnail: bool,
) -> String {
    if thumbnail {
        format!("mail/th/{ws}/{acct}/{asset}/{gen_id}/s320-v1.webp")
    } else {
        let prefix = match kind {
            MailObjectKind::Attachment => "att",
            MailObjectKind::Cid => "cid",
        };
        format!("mail/{prefix}/{ws}/{acct}/{asset}/{gen_id}")
    }
}

fn is_managed_mail_object_key(key: &str) -> bool {
    let parts: Vec<_> = key.split('/').collect();
    let canonical_uuid = |part: &str| Uuid::parse_str(part).is_ok_and(|id| id.to_string() == part);
    let valid_ids = |ids: &[&str]| ids.iter().all(|id| canonical_uuid(id));
    match parts.as_slice() {
        ["mail", "att" | "cid", ws, acct, asset, generation] => {
            valid_ids(&[ws, acct, asset, generation])
        }
        ["mail", "th", ws, acct, asset, generation, "s320-v1.webp"] => {
            valid_ids(&[ws, acct, asset, generation])
        }
        _ => false,
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub struct R2MailAssetCache {
    config: MailR2Config,
    http: reqwest::Client,
    pool: PgPool,
    write_sem: Arc<Semaphore>,
    pending_write_bytes: Arc<AtomicUsize>,
    circuit_open_until_epoch: Arc<AtomicI64>,
}

impl R2MailAssetCache {
    pub fn new(config: MailR2Config, pool: PgPool) -> Self {
        let http = getrich_integrations::http_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.request_timeout)
            .build()
            .unwrap_or_else(|_| {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(config.request_timeout)
                    .build()
                    .expect("fixed R2 HTTP client configuration must be valid")
            });
        Self {
            config,
            http,
            pool,
            write_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_WRITES)),
            pending_write_bytes: Arc::new(AtomicUsize::new(0)),
            circuit_open_until_epoch: Arc::new(AtomicI64::new(0)),
        }
    }

    fn is_circuit_open(&self) -> bool {
        let now = Utc::now().timestamp();
        self.circuit_open_until_epoch.load(Ordering::Relaxed) > now
    }

    fn trip_circuit(&self) {
        let until = Utc::now().timestamp() + CIRCUIT_BREAKER_SECS;
        self.circuit_open_until_epoch
            .store(until, Ordering::Relaxed);
    }

    fn object_url(&self, object_key: &str) -> String {
        format!(
            "{}/{}/{}",
            self.config.endpoint,
            self.config.bucket,
            object_key.trim_start_matches('/')
        )
    }

    fn sign_request(
        &self,
        method: &str,
        object_key: &str,
        payload_hash: &str,
        now: DateTime<Utc>,
    ) -> Vec<(&'static str, String)> {
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let canonical_uri = format!(
            "/{}/{}",
            self.config.bucket,
            object_key.trim_start_matches('/')
        );
        let host = self
            .config
            .endpoint
            .strip_prefix("https://")
            .or_else(|| self.config.endpoint.strip_prefix("http://"))
            .unwrap_or(&self.config.endpoint)
            .split('/')
            .next()
            .unwrap_or("");
        let canonical_headers =
            format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";
        let canonical_request = format!(
            "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", self.config.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );

        let k_secret = format!("AWS4{}", self.config.secret_access_key);
        let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
        let k_region = hmac_sha256(&k_date, self.config.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            self.config.access_key_id, credential_scope, signed_headers, signature
        );

        vec![
            ("authorization", authorization),
            ("x-amz-date", amz_date),
            ("x-amz-content-sha256", payload_hash.to_string()),
        ]
    }

    fn sanitized_request_id(headers: &reqwest::header::HeaderMap) -> String {
        headers
            .get("x-amz-request-id")
            .or_else(|| headers.get("cf-ray"))
            .and_then(|v| v.to_str().ok())
            .map(|s| {
                s.chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .take(48)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn classify_http_status(status: u16) -> &'static str {
        match status {
            401 | 403 => "auth_failed",
            404 => "not_found",
            429 => "rate_limited",
            500..=599 => "server_error",
            _ => "rejected",
        }
    }

    async fn r2_get(&self, object_key: &str) -> Result<Option<Vec<u8>>, ()> {
        if self.is_circuit_open() || !is_managed_mail_object_key(object_key) {
            return Err(());
        }
        let empty_hash = sha256_hex(&[]);
        let headers = self.sign_request("GET", object_key, &empty_hash, Utc::now());
        let mut req = self.http.get(self.object_url(object_key));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(mut resp) if resp.status().is_success() => {
                let expected_len = resp.content_length();
                if let Some(len) = expected_len
                    && len > MAX_R2_READ_BYTES as u64
                {
                    return Err(());
                }
                let cap = expected_len
                    .and_then(|n| usize::try_from(n).ok())
                    .map(|n| n.min(MAX_R2_READ_BYTES))
                    .unwrap_or(0);
                let mut buf = Vec::with_capacity(cap);
                loop {
                    match resp.chunk().await {
                        Ok(Some(chunk)) => {
                            if buf.len().saturating_add(chunk.len()) > MAX_R2_READ_BYTES {
                                return Err(());
                            }
                            buf.extend_from_slice(&chunk);
                        }
                        Ok(None) => {
                            if let Some(expected) = expected_len
                                && buf.len() as u64 != expected
                            {
                                tracing::warn!(
                                    reason = "truncated",
                                    expected,
                                    actual = buf.len(),
                                    "R2 GET stream truncated"
                                );
                                self.trip_circuit();
                                return Err(());
                            }
                            return Ok(Some(buf));
                        }
                        Err(_) => {
                            tracing::warn!(reason = "stream_error", "R2 GET stream read failed");
                            self.trip_circuit();
                            return Err(());
                        }
                    }
                }
            }
            Ok(resp) if resp.status().as_u16() == 404 => Ok(None),
            Ok(resp) if resp.status().is_server_error() || resp.status().as_u16() == 429 => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 GET transient failure"
                );
                self.trip_circuit();
                Err(())
            }
            Ok(resp) => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 GET rejected"
                );
                Err(())
            }
            Err(_) => {
                tracing::warn!(reason = "transport_error", "R2 GET transport error");
                self.trip_circuit();
                Err(())
            }
        }
    }

    async fn r2_put(&self, object_key: &str, mime: &str, bytes: &[u8]) -> Result<(), ()> {
        if self.is_circuit_open() {
            return Err(());
        }
        let payload_hash = sha256_hex(bytes);
        let headers = self.sign_request("PUT", object_key, &payload_hash, Utc::now());
        let mut req = self
            .http
            .put(self.object_url(object_key))
            .header("content-type", mime)
            .header("content-length", bytes.len().to_string())
            .body(bytes.to_vec());
        for (k, v) in headers {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => Ok(()),
            Ok(resp) if resp.status().is_server_error() || resp.status().as_u16() == 429 => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 PUT transient failure"
                );
                self.trip_circuit();
                Err(())
            }
            Ok(resp) => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 PUT rejected"
                );
                Err(())
            }
            Err(_) => {
                tracing::warn!(reason = "transport_error", "R2 PUT transport error");
                self.trip_circuit();
                Err(())
            }
        }
    }

    async fn r2_delete_checked(&self, object_key: &str) -> Result<(), &'static str> {
        if !is_managed_mail_object_key(object_key) {
            return Err("invalid_object_key");
        }
        if self.is_circuit_open() {
            return Err("circuit_open");
        }
        let empty_hash = sha256_hex(&[]);
        let headers = self.sign_request("DELETE", object_key, &empty_hash, Utc::now());
        let mut req = self.http.delete(self.object_url(object_key));
        for (k, v) in headers {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 404 => Ok(()),
            Ok(resp) if resp.status().is_server_error() || resp.status().as_u16() == 429 => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 DELETE transient failure"
                );
                self.trip_circuit();
                Err(Self::classify_http_status(status))
            }
            Ok(resp) => {
                let status = resp.status().as_u16();
                let req_id = Self::sanitized_request_id(resp.headers());
                tracing::warn!(
                    status,
                    reason = Self::classify_http_status(status),
                    request_id = %req_id,
                    "R2 DELETE rejected"
                );
                Err(Self::classify_http_status(status))
            }
            Err(_) => {
                tracing::warn!(reason = "transport_error", "R2 DELETE transport error");
                self.trip_circuit();
                Err("transport_error")
            }
        }
    }

    pub async fn drain_delete_queue_once(&self, batch_size: i32) -> (usize, usize) {
        let claimed: Vec<(Uuid, String, i32)> = match sqlx::query_as(
            "SELECT id, object_key, attempts FROM facai.claim_mail_r2_delete_batch($1)",
        )
        .bind(batch_size)
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => rows,
            Err(err) => {
                tracing::warn!(error = %err, "claim_mail_r2_delete_batch failed");
                return (0, 0);
            }
        };
        let mut completed = 0usize;
        let mut failed = 0usize;
        for (id, object_key, attempts) in claimed {
            match self.r2_delete_checked(&object_key).await {
                Ok(()) => {
                    if sqlx::query_scalar::<_, bool>("SELECT facai.complete_mail_r2_delete($1)")
                        .bind(id)
                        .fetch_one(&self.pool)
                        .await
                        .unwrap_or(false)
                    {
                        completed += 1;
                    }
                }
                Err(reason) => {
                    failed += 1;
                    let backoff_secs = (30i64 * (1i64 << attempts.clamp(0, 7))).min(3600) as i32;
                    let _ = sqlx::query("SELECT facai.fail_mail_r2_delete($1, $2, $3)")
                        .bind(id)
                        .bind(reason)
                        .bind(backoff_secs)
                        .execute(&self.pool)
                        .await;
                }
            }
        }
        (completed, failed)
    }

    pub async fn reclaim_expired_pointers_once(&self, limit: i32) -> usize {
        match sqlx::query_scalar::<_, String>(
            "SELECT object_key FROM facai.reclaim_expired_mail_asset_cache($1)",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        {
            Ok(keys) => keys.len(),
            Err(err) => {
                tracing::warn!(error = %err, "reclaim_expired_mail_asset_cache failed");
                0
            }
        }
    }

    async fn lookup_active_pointer(
        &self,
        key: &MailAssetCacheKey,
    ) -> Option<(Uuid, Uuid, String, i64, String)> {
        match sqlx::query_as::<_, (Uuid, Uuid, String, i64, String, String)>(
            "SELECT asset_id, generation, object_key, byte_size, mime, digest
             FROM facai.lookup_mail_asset_cache($1, $2, $3, $4, $5, $6, 'original')",
        )
        .bind(key.workspace_id)
        .bind(key.account_id)
        .bind(key.auth_generation)
        .bind(&key.external_message_id)
        .bind(&key.part_ref)
        .bind(&key.source_revision)
        .fetch_optional(&self.pool)
        .await
        {
            Ok(Some((asset_id, generation, object_key, byte_size, _mime, digest))) => {
                Some((asset_id, generation, object_key, byte_size, digest))
            }
            Ok(None) => None,
            Err(err) => {
                tracing::warn!(error = %err, "lookup_mail_asset_cache failed");
                None
            }
        }
    }

    async fn invalidate_generation(&self, ws: Uuid, acct: Uuid, asset_id: Uuid, generation: Uuid) {
        if let Err(err) = sqlx::query_scalar::<_, i32>(
            "SELECT facai.invalidate_mail_asset_cache_generation($1, $2, $3, $4)",
        )
        .bind(ws)
        .bind(acct)
        .bind(asset_id)
        .bind(generation)
        .fetch_one(&self.pool)
        .await
        {
            tracing::warn!(error = %err, "invalidate_mail_asset_cache_generation failed");
        }
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC can take key of any size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Evaluate whether a cached object with `expires_at` is still logically valid at `now`.
pub fn is_cache_entry_valid(expires_at: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    expires_at > now
}

/// Compute logical expiration timestamp (`written_at + 30 days`) in UTC.
pub fn compute_mail_cache_expires_at(written_at: DateTime<Utc>) -> DateTime<Utc> {
    written_at + ChronoDuration::days(R2_TTL_DAYS)
}

#[async_trait::async_trait]
impl MailAssetCachePort for R2MailAssetCache {
    async fn get_original(&self, key: &MailAssetCacheKey) -> Option<Vec<u8>> {
        let (asset_id, generation, object_key, expected_size, expected_digest) =
            self.lookup_active_pointer(key).await?;
        match self.r2_get(&object_key).await {
            Ok(Some(bytes)) => {
                if bytes.len() as i64 != expected_size || sha256_hex(&bytes) != expected_digest {
                    self.invalidate_generation(
                        key.workspace_id,
                        key.account_id,
                        asset_id,
                        generation,
                    )
                    .await;
                    return None;
                }
                // Re-verify account authorization, generation, and pointer right before delivery.
                let (still_asset, still_gen, _, _, _) = self.lookup_active_pointer(key).await?;
                if still_asset != asset_id || still_gen != generation {
                    return None;
                }
                Some(bytes)
            }
            Ok(None) => {
                self.invalidate_generation(key.workspace_id, key.account_id, asset_id, generation)
                    .await;
                None
            }
            Err(()) => None,
        }
    }

    async fn put_original_async(&self, key: MailAssetCacheKey, mime: String, bytes: Arc<Vec<u8>>) {
        if self.is_circuit_open() || bytes.is_empty() {
            return;
        }
        let len = bytes.len();
        let prev = self.pending_write_bytes.fetch_add(len, Ordering::SeqCst);
        if prev + len > MAX_PENDING_WRITE_BYTES {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        }
        let Ok(_permit) = self.write_sem.clone().try_acquire_owned() else {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        };

        let part_kind = if key.is_inline_only { "cid" } else { "att" };
        let cid_arr: Vec<String> = vec![key.cid.clone().unwrap_or_default()];
        let part_refs = vec![key.part_ref.clone()];
        let part_kinds = vec![part_kind.to_string()];
        let mimes = vec![mime.clone()];
        let sizes = vec![len as i64];
        let revs = vec![key.source_revision.clone()];

        let asset_row: Option<(String, Uuid, String, i64)> = match sqlx::query_as(
            "SELECT part_ref, asset_id, source_revision, auth_generation
             FROM facai.ensure_mail_asset_refs_batch($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false)",
        )
        .bind(key.workspace_id)
        .bind(key.account_id)
        .bind(key.auth_generation)
        .bind(&key.external_message_id)
        .bind(&part_refs)
        .bind(&cid_arr)
        .bind(&part_kinds)
        .bind(&mimes)
        .bind(&sizes)
        .bind(&revs)
        .fetch_optional(&self.pool)
        .await
        {
            Ok(row) => row,
            Err(err) => {
                tracing::warn!(error = %err, "ensure_mail_asset_refs_batch failed");
                None
            }
        };

        let Some((_, asset_id, actual_rev, actual_gen)) = asset_row else {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        };
        // Abort if authoritative projection already moved to a newer revision or generation.
        if actual_rev != key.source_revision || actual_gen != key.auth_generation {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        }

        let gen_id = Uuid::new_v4();
        let object_kind = if key.is_inline_only {
            MailObjectKind::Cid
        } else {
            MailObjectKind::Attachment
        };
        let object_key = build_mail_object_key(
            object_kind,
            key.workspace_id,
            key.account_id,
            asset_id,
            gen_id,
            false,
        );
        // Reserve the exact immutable key before touching R2. Unknown PUT or
        // database outcomes retain a durable cleanup intent across restarts.
        let reserved = sqlx::query_scalar::<_, bool>(
            "SELECT facai.reserve_mail_r2_upload($1, $2, $3, $4, $5)",
        )
        .bind(key.workspace_id)
        .bind(key.account_id)
        .bind(asset_id)
        .bind(gen_id)
        .bind(&object_key)
        .fetch_one(&self.pool)
        .await;
        if !matches!(reserved, Ok(true)) {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        }
        // Upload to R2 outside any database transaction.
        if self.r2_put(&object_key, &mime, &bytes).await.is_err() {
            self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
            return;
        }

        let written_at = Utc::now();
        let expires_at = compute_mail_cache_expires_at(written_at);
        let digest = sha256_hex(&bytes);
        let committed = sqlx::query_scalar::<_, bool>(
            "SELECT facai.upsert_mail_asset_cache($1, $2, $3, $4, $5, 'original', $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(key.workspace_id)
        .bind(key.account_id)
        .bind(key.auth_generation)
        .bind(asset_id)
        .bind(&key.source_revision)
        .bind(gen_id)
        .bind(&object_key)
        .bind(len as i64)
        .bind(&mime)
        .bind(&digest)
        .bind(written_at)
        .bind(expires_at)
        .fetch_one(&self.pool)
        .await;

        match committed {
            Ok(true) => {}
            Ok(false) => {
                let _ = sqlx::query("SELECT facai.release_mail_r2_upload($1)")
                    .bind(&object_key)
                    .execute(&self.pool)
                    .await;
            }
            Err(err) => {
                // A transport failure is not proof that the transaction rolled
                // back. Never physically delete a possibly committed object.
                tracing::warn!(error = %err, "upsert_mail_asset_cache outcome unknown");
            }
        }
        self.pending_write_bytes.fetch_sub(len, Ordering::SeqCst);
    }

    async fn invalidate_asset(&self, workspace_id: Uuid, account_id: Uuid, asset_id: Uuid) {
        let _ = (workspace_id, account_id, asset_id);
    }
}

pub async fn invalidate_account_assets(
    pool: &PgPool,
    r2: Option<&R2MailAssetCache>,
    workspace_id: Uuid,
    account_id: Uuid,
    max_invalid_generation: i64,
) {
    match sqlx::query_scalar::<_, String>(
        "SELECT object_key FROM facai.invalidate_mail_assets_for_account($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(account_id)
    .bind(max_invalid_generation)
    .fetch_all(pool)
    .await
    {
        Ok(_keys) => {
            if let Some(cache) = r2 {
                let _ = cache.drain_delete_queue_once(32).await;
            }
        }
        Err(err) => tracing::warn!(error = %err, "invalidate_mail_assets_for_account failed"),
    }
}

pub async fn invalidate_message_assets(
    pool: &PgPool,
    r2: Option<&R2MailAssetCache>,
    workspace_id: Uuid,
    account_id: Uuid,
    external_message_id: &str,
) {
    match sqlx::query_scalar::<_, String>(
        "SELECT object_key FROM facai.invalidate_mail_assets_for_message($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(account_id)
    .bind(external_message_id)
    .fetch_all(pool)
    .await
    {
        Ok(_keys) => {
            if let Some(cache) = r2 {
                let _ = cache.drain_delete_queue_once(32).await;
            }
        }
        Err(err) => tracing::warn!(error = %err, "invalidate_mail_assets_for_message failed"),
    }
}

pub fn spawn_r2_cleanup_worker(cache: Arc<R2MailAssetCache>) {
    tokio::spawn(async move {
        let mut tick: u64 = 0;
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            interval.tick().await;
            tick = tick.wrapping_add(1);
            if tick % 15 == 1 {
                let _ = cache.reclaim_expired_pointers_once(200).await;
            }
            let _ = cache.drain_delete_queue_once(32).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r2_production_endpoint_and_bucket_are_strict() {
        assert!(valid_r2_endpoint("https://id.r2.cloudflarestorage.com"));
        for url in [
            "http://example.test",
            "https://user:secret@example.test",
            "https://example.test/bucket",
            "https://example.test/?secret=key",
        ] {
            assert!(!valid_r2_endpoint(url));
        }
        assert!(valid_r2_bucket("getrich-storage"));
        assert!(!valid_r2_bucket("wrong/path"));
    }

    #[test]
    fn config_debug_redacts_secrets() {
        let cfg = MailR2Config {
            enabled: true,
            bucket: "getrich-storage".to_string(),
            endpoint: "https://r2.example.test".to_string(),
            region: "auto".to_string(),
            access_key_id: "AKIA_SECRET_KEY_ID".to_string(),
            secret_access_key: "SUPER_SECRET_ACCESS_KEY".to_string(),
            request_timeout: Duration::from_secs(10),
        };
        let formatted = format!("{cfg:?}");
        assert!(!formatted.contains("AKIA_SECRET_KEY_ID"));
        assert!(!formatted.contains("SUPER_SECRET_ACCESS_KEY"));
        assert!(formatted.contains("[REDACTED]"));
    }

    #[test]
    fn object_keys_match_contract_without_raw_metadata() {
        let ws = Uuid::nil();
        let acct = Uuid::from_u128(1);
        let asset = Uuid::from_u128(2);
        let gen_id = Uuid::from_u128(3);
        assert_eq!(
            build_mail_object_key(MailObjectKind::Attachment, ws, acct, asset, gen_id, false),
            format!("mail/att/{ws}/{acct}/{asset}/{gen_id}")
        );
        assert_eq!(
            build_mail_object_key(MailObjectKind::Cid, ws, acct, asset, gen_id, false),
            format!("mail/cid/{ws}/{acct}/{asset}/{gen_id}")
        );
        assert_eq!(
            build_mail_object_key(MailObjectKind::Cid, ws, acct, asset, gen_id, true),
            format!("mail/th/{ws}/{acct}/{asset}/{gen_id}/s320-v1.webp")
        );
    }

    #[test]
    fn logical_expiration_rejects_expired_at_day_30_boundary() {
        let written_at = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let expires_at = compute_mail_cache_expires_at(written_at);
        // 29d 23:59:59 is valid
        assert!(is_cache_entry_valid(
            expires_at,
            written_at + ChronoDuration::days(29) + ChronoDuration::seconds(86_399)
        ));
        // Exact 30d boundary and day 31 are expired
        assert!(!is_cache_entry_valid(expires_at, expires_at));
        assert!(!is_cache_entry_valid(
            expires_at,
            written_at + ChronoDuration::days(31)
        ));
    }
}
