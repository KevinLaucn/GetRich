use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use chrono::{DateTime, Utc};
use futures::StreamExt;
use getrich_core::contracts::{
    MailAliasesResponse, MailConnectionDetailsResponse, MailHealthState, MailWebhookStatusResponse,
    NylasRegion,
};
use regex::Regex;
use reqwest::Method;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use thiserror::Error;
use url::Url;

pub const MAX_RAW_MIME_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_RAW_MIME_ENVELOPE_BYTES: usize = MAX_RAW_MIME_BYTES.div_ceil(3) * 4 + 32768;

static VALID_CLIENT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$").unwrap());
static VALID_API_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\x21-\x7e]{1,4096}$").unwrap());
static SCOPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$").unwrap());
static ALIAS_EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$").unwrap());
static DIGITS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{1,64}$").unwrap());
static WEBHOOK_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,128}$").unwrap());

#[derive(Debug)]
pub struct VerifiedArchiveMessage {
    pub provider_id: String,
    pub observed_at: DateTime<Utc>,
}

#[derive(Debug, Default)]
pub struct ArchiveThreadOutcome {
    pub confirmed: Vec<VerifiedArchiveMessage>,
    pub error: Option<NylasError>,
}

pub const CORROBORATE_MESSAGE_ABSENCE: &str = "provider_resource_not_found";

fn valid_archive_ref(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
}

fn archive_reply_grant_matches(data: &Value, grant: &str) -> bool {
    data.get("grant_id")
        .is_none_or(|value| value.as_str() == Some(grant))
}

fn message_lookup_404(body: &Value) -> &'static str {
    match body.pointer("/error/type").and_then(Value::as_str) {
        Some("grant.not_found") => "provider_auth",
        Some("api.not_found_error")
            if body
                .get("request_id")
                .and_then(Value::as_str)
                .is_some_and(valid_archive_ref) =>
        {
            CORROBORATE_MESSAGE_ABSENCE
        }
        // Partial results, endpoint/proxy failures, and unknown objects never
        // establish that this message disappeared.
        _ => "invalid_response",
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct NylasSettings {
    pub application_id: String,
    pub region: NylasRegion,
    pub api_key: String,
    #[serde(skip)]
    pub base_url_override: Option<String>,
}

impl std::fmt::Debug for NylasSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NylasSettings")
            .field("application_id", &self.application_id)
            .field("region", &self.region)
            .field("api_key", &"[REDACTED]")
            .field("base_url_override", &self.base_url_override)
            .finish()
    }
}

pub fn validate_isolated_test_api_origin(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).map_err(|_| "invalid_test_origin")?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.port() == Some(0)
    {
        return Err("invalid_test_origin");
    }
    let host_ok = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost"
                || lower == "mock"
                || lower.ends_with(".test")
                || lower.ends_with(".invalid")
        }
        None => false,
    };
    if !host_ok {
        return Err("invalid_test_origin");
    }
    Ok(trimmed.to_string())
}

pub fn resolve_isolated_test_nylas_origin(
    isolated_test_mode: bool,
    raw_test_origin: Option<&str>,
) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw_test_origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if !isolated_test_mode {
        return Err("test_origin_forbidden");
    }
    validate_isolated_test_api_origin(raw).map(Some)
}

impl NylasSettings {
    pub fn origin(&self) -> &'static str {
        match self.region {
            NylasRegion::Us => "https://api.us.nylas.com",
            NylasRegion::Eu => "https://api.eu.nylas.com",
        }
    }

    pub fn effective_origin(&self) -> &str {
        self.base_url_override
            .as_deref()
            .unwrap_or_else(|| self.origin())
    }

    pub fn region_str(&self) -> &'static str {
        match self.region {
            NylasRegion::Us => "us",
            NylasRegion::Eu => "eu",
        }
    }

    /// Loads Nylas credentials from environment variables. Legacy
    /// `NYLAS_API_ORIGIN_OVERRIDE` is ignored so residual environment keys can
    /// never redirect production traffic. Mock origins require explicit
    /// `GETRICH_ISOLATED_TEST_MODE=1` plus `GETRICH_TEST_NYLAS_API_ORIGIN`.
    pub fn from_env() -> Result<Self, NylasError> {
        let direct = std::env::var("NYLAS_API_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let file = std::env::var("NYLAS_API_KEY_FILE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let api_key = match (direct, file) {
            (Some(k), None) => k,
            (None, Some(path)) => std::fs::read_to_string(path)
                .map_err(|_| NylasError::new("invalid_input", None))?
                .trim()
                .to_string(),
            _ => return Err(NylasError::new("invalid_input", None)),
        };

        let application_id = std::env::var("NYLAS_CLIENT_ID")
            .unwrap_or_default()
            .trim()
            .to_string();
        let region_str = std::env::var("NYLAS_REGION")
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let region = match region_str.as_str() {
            "us" => NylasRegion::Us,
            "eu" => NylasRegion::Eu,
            _ => return Err(NylasError::new("invalid_input", None)),
        };

        if !VALID_CLIENT_ID_RE.is_match(&application_id) || !VALID_API_KEY_RE.is_match(&api_key) {
            return Err(NylasError::new("invalid_input", None));
        }

        let isolated_test_mode =
            std::env::var("GETRICH_ISOLATED_TEST_MODE").ok().as_deref() == Some("1");
        let raw_test_origin = std::env::var("GETRICH_TEST_NYLAS_API_ORIGIN").ok();
        let base_url_override =
            resolve_isolated_test_nylas_origin(isolated_test_mode, raw_test_origin.as_deref())
                .map_err(|_| NylasError::new("invalid_input", None))?;

        Ok(Self {
            application_id,
            region,
            api_key,
            base_url_override,
        })
    }
}

#[derive(Debug, Error, Clone)]
#[error("{code}")]
pub struct NylasError {
    pub code: &'static str,
    pub retry_after: Option<String>,
    mail_read_transport_failure: bool,
}

impl NylasError {
    pub fn new(code: &'static str, retry_after: Option<String>) -> Self {
        Self {
            code,
            retry_after,
            mail_read_transport_failure: false,
        }
    }

    pub fn mail_read_transport_failure(&self) -> bool {
        self.mail_read_transport_failure
    }
}

#[derive(Debug, Clone)]
pub struct DecodedRawMime {
    pub bytes: Vec<u8>,
    pub kind: &'static str,
}

pub fn decode_raw_mime(encoded: &str) -> Result<DecodedRawMime, NylasError> {
    if encoded.len() > MAX_RAW_MIME_BYTES.div_ceil(3) * 4 {
        return Err(NylasError::new("mail_size_limit", None));
    }
    if encoded.is_empty() {
        return Err(NylasError::new("invalid_response", None));
    }
    let unpadded = encoded.trim_end_matches('=');
    let padding = encoded.len() - unpadded.len();
    if padding > 2
        || !unpadded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(NylasError::new("invalid_response", None));
    }
    if unpadded.len() % 4 == 1 || (padding > 0 && !encoded.len().is_multiple_of(4)) {
        return Err(NylasError::new("invalid_response", None));
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(unpadded)
        .map_err(|_| NylasError::new("invalid_response", None))?;
    if bytes.is_empty() || URL_SAFE_NO_PAD.encode(&bytes) != unpadded {
        return Err(NylasError::new("invalid_response", None));
    }
    if bytes.len() > MAX_RAW_MIME_BYTES {
        return Err(NylasError::new("mail_size_limit", None));
    }

    let prefix_len = bytes.len().min(262_144);
    let prefix: String = bytes[..prefix_len].iter().map(|&b| b as char).collect();
    let boundary = prefix
        .find("\r\n\r\n")
        .or_else(|| prefix.find("\n\n"))
        .ok_or_else(|| NylasError::new("invalid_response", None))?;
    let headers = &prefix[..boundary];

    let has_header = |name: &str| {
        let lower_name = name.to_ascii_lowercase();
        headers.lines().any(|line| {
            let trimmed = line.trim_end_matches('\r');
            if let Some((k, v)) = trimmed.split_once(':') {
                k.trim().to_ascii_lowercase() == lower_name && !v.trim().is_empty()
            } else {
                false
            }
        })
    };

    if !has_header("MIME-Version")
        && !has_header("Content-Type")
        && !has_header("From")
        && !has_header("Message-ID")
    {
        return Err(NylasError::new("invalid_response", None));
    }

    let kind = if has_header("From") && has_header("Date") {
        "message"
    } else {
        "mime"
    };

    Ok(DecodedRawMime { bytes, kind })
}

#[derive(Debug, Clone)]
pub struct NylasAppInfo {
    pub application_id: String,
    pub region: NylasRegion,
    pub environment: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NylasGrantRecord {
    pub id: String,
    pub email: Option<String>,
    pub provider: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NylasProfileHint {
    pub sub: Option<String>,
    pub email: Option<String>,
    pub picture: Option<String>,
    pub capture_status: String,
}

const FOLDER_CACHE_TTL: Duration = Duration::from_secs(300);
const FOLDER_MISS_REFRESH_COOLDOWN: Duration = Duration::from_secs(15);
const NYLAS_MAX_CONCURRENT_PER_MAILBOX: usize = 3;
const NYLAS_MAX_CONCURRENT_PER_APP: usize = 8;
const NYLAS_MIN_INTERVAL_PER_MAILBOX: Duration = Duration::from_millis(40);
const NYLAS_MIN_INTERVAL_PER_APP: Duration = Duration::from_millis(25);
const NYLAS_DEFAULT_COOLDOWN_SECONDS: i64 = 15;

struct RateLimitSlot {
    semaphore: Arc<tokio::sync::Semaphore>,
    pacing: tokio::sync::Mutex<Option<Instant>>,
    cooldown_until: std::sync::Mutex<Option<DateTime<Utc>>>,
}

impl RateLimitSlot {
    fn new(permits: usize) -> Self {
        Self {
            semaphore: Arc::new(tokio::sync::Semaphore::new(permits)),
            pacing: tokio::sync::Mutex::new(None),
            cooldown_until: std::sync::Mutex::new(None),
        }
    }

    fn pause_until(&self, until: DateTime<Utc>) {
        let mut deadline = self
            .cooldown_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *deadline = Some(deadline.map_or(until, |previous| previous.max(until)));
    }

    fn remaining(&self, now: DateTime<Utc>) -> Option<i64> {
        let deadline = *self
            .cooldown_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        deadline.filter(|until| *until > now).map(|until| {
            let delta = until - now;
            // Round up so a caller never retries before the provider deadline.
            delta.num_seconds() + i64::from(delta.subsec_nanos() > 0)
        })
    }

    async fn pace(&self, min_interval: Duration) {
        let mut last = self.pacing.lock().await;
        if let Some(prev) = *last {
            let elapsed = prev.elapsed();
            if elapsed < min_interval {
                tokio::time::sleep(min_interval - elapsed).await;
            }
        }
        *last = Some(Instant::now());
    }
}

#[derive(Default)]
struct NylasRateLimiter {
    app_slots: std::sync::Mutex<HashMap<(String, String), Arc<RateLimitSlot>>>,
    mailbox_slots: std::sync::Mutex<HashMap<(String, String, String), Arc<RateLimitSlot>>>,
}

// All independently constructed clients in one application process share
// admission and cooldowns. The effective origin isolates local test providers
// from live credentials, and distinct applications/grants remain independent.
static NYLAS_RATE_LIMITER: LazyLock<Arc<NylasRateLimiter>> =
    LazyLock::new(|| Arc::new(NylasRateLimiter::default()));

impl NylasRateLimiter {
    fn app_slot(&self, app_id: &str, origin: &str) -> Arc<RateLimitSlot> {
        let mut map = self.app_slots.lock().unwrap_or_else(|e| e.into_inner());
        map.entry((app_id.to_owned(), origin.to_owned()))
            .or_insert_with(|| Arc::new(RateLimitSlot::new(NYLAS_MAX_CONCURRENT_PER_APP)))
            .clone()
    }

    fn mailbox_slot(&self, app_id: &str, origin: &str, grant: &str) -> Arc<RateLimitSlot> {
        let mut map = self.mailbox_slots.lock().unwrap_or_else(|e| e.into_inner());
        map.entry((app_id.to_owned(), origin.to_owned(), grant.to_owned()))
            .or_insert_with(|| Arc::new(RateLimitSlot::new(NYLAS_MAX_CONCURRENT_PER_MAILBOX)))
            .clone()
    }

    fn slots(
        &self,
        settings: &NylasSettings,
        path: &str,
    ) -> (Arc<RateLimitSlot>, Option<Arc<RateLimitSlot>>) {
        let origin = settings.effective_origin().trim_end_matches('/');
        let grant = path
            .strip_prefix("/v3/grants/")
            .and_then(|rest| rest.split(['/', '?']).next())
            .filter(|value| !value.is_empty());
        (
            self.app_slot(&settings.application_id, origin),
            grant.map(|value| self.mailbox_slot(&settings.application_id, origin, value)),
        )
    }
}

fn nylas_cooldown_deadline(retry_after: Option<&str>, now: DateTime<Utc>) -> DateTime<Utc> {
    match retry_after.map(str::trim) {
        Some(value) if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => value
            .parse::<i64>()
            .ok()
            .and_then(chrono::Duration::try_seconds)
            .and_then(|duration| now.checked_add_signed(duration))
            .unwrap_or(DateTime::<Utc>::MAX_UTC),
        Some(value) => DateTime::parse_from_rfc2822(value).map_or_else(
            |_| now + chrono::Duration::seconds(NYLAS_DEFAULT_COOLDOWN_SECONDS),
            |time| time.with_timezone(&Utc).max(now),
        ),
        _ => now + chrono::Duration::seconds(NYLAS_DEFAULT_COOLDOWN_SECONDS),
    }
}

fn check_nylas_cooldown(
    app: &RateLimitSlot,
    mailbox: Option<&RateLimitSlot>,
) -> Result<(), NylasError> {
    let now = Utc::now();
    if let Some(seconds) = app
        .remaining(now)
        .max(mailbox.and_then(|slot| slot.remaining(now)))
    {
        return Err(NylasError::new("provider_limit", Some(seconds.to_string())));
    }
    Ok(())
}

fn safe_nylas_rate_limit_type(body: &Value) -> &'static str {
    match body.pointer("/error/type").and_then(Value::as_str) {
        Some("nylas_rate_limit_exceeded") => "nylas_rate_limit_exceeded",
        Some("rate_limit_error" | "api.rate_limit_error") => "rate_limit_error",
        Some("quota_exceeded_error") => "quota_exceeded_error",
        _ => "unknown_rate_limit",
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderRoleEntry {
    pub id: String,
    pub attributes: Vec<String>,
}

#[derive(Clone)]
struct FolderRoleSnapshot {
    entries: Vec<FolderRoleEntry>,
    fetched_at: Instant,
}

#[derive(Default)]
struct FolderCacheSlot {
    refresh_lock: tokio::sync::Mutex<()>,
    snapshot: std::sync::Mutex<Option<FolderRoleSnapshot>>,
}

type FolderCacheKey = (String, String, String);

#[derive(Default)]
struct FolderRoleCache {
    slots: std::sync::Mutex<HashMap<FolderCacheKey, Arc<FolderCacheSlot>>>,
}

impl FolderRoleCache {
    fn key(app_id: &str, region: &str, grant: &str) -> FolderCacheKey {
        (app_id.to_owned(), region.to_owned(), grant.to_owned())
    }

    fn slot(&self, key: &FolderCacheKey) -> Arc<FolderCacheSlot> {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(FolderCacheSlot::default()))
            .clone()
    }

    fn get_fresh(&self, key: &FolderCacheKey, ttl: Duration) -> Option<Vec<FolderRoleEntry>> {
        let slot = self.slot(key);
        let guard = slot.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .and_then(|snap| (snap.fetched_at.elapsed() < ttl).then(|| snap.entries.clone()))
    }

    fn set(&self, key: &FolderCacheKey, entries: Vec<FolderRoleEntry>) {
        let slot = self.slot(key);
        let mut guard = slot.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(FolderRoleSnapshot {
            entries,
            fetched_at: Instant::now(),
        });
    }

    fn set_if_empty(&self, key: &FolderCacheKey, entries: Vec<FolderRoleEntry>) {
        let slot = self.slot(key);
        let mut guard = slot.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = Some(FolderRoleSnapshot {
                entries,
                fetched_at: Instant::now(),
            });
        }
    }

    fn invalidate(&self, key: &FolderCacheKey) {
        let slot = self.slot(key);
        let mut guard = slot.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

#[derive(Clone)]
pub struct NylasClient {
    http: reqwest::Client,
    folder_cache: Arc<FolderRoleCache>,
    rate_limiter: Arc<NylasRateLimiter>,
    last_successful_mail_read_ms: Arc<AtomicI64>,
}

/// A validated immediate-send acknowledgement; this is not recipient delivery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NylasSendReceipt {
    pub message_id: String,
    pub thread_id: Option<String>,
}

impl NylasSendReceipt {
    fn parse(body: &Value, expected_grant: &str) -> Result<Self, NylasError> {
        fn id(value: &Value) -> Option<String> {
            value
                .as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 512
                        && s.trim() == *s
                        && !s.chars().any(char::is_control)
                })
                .map(str::to_owned)
        }
        let invalid = || NylasError::new("invalid_response", None);
        if body.get("error").is_some_and(|value| !value.is_null()) {
            return Err(invalid());
        }
        let data = body["data"].as_object().ok_or_else(invalid)?;
        // Some connectors omit optional fields. Contradictory explicit values
        // are evidence of neither acceptance nor failure.
        if data
            .get("grant_id")
            .is_some_and(|v| v.as_str() != Some(expected_grant))
            || data
                .get("object")
                .is_some_and(|v| v.as_str() != Some("message"))
            || data.get("schedule_id").is_some_and(|v| !v.is_null())
            || data
                .get("send_at")
                .is_some_and(|v| !v.is_null() && v.as_i64() != Some(0))
        {
            return Err(invalid());
        }
        let message_id = data.get("id").and_then(id).ok_or_else(invalid)?;
        let thread_id = data
            .get("thread_id")
            .filter(|v| !v.is_null())
            .map(|v| id(v).ok_or_else(invalid))
            .transpose()?;
        Ok(Self {
            message_id,
            thread_id,
        })
    }
}

struct NylasRequestPermits {
    _app: tokio::sync::OwnedSemaphorePermit,
    _mailbox: Option<tokio::sync::OwnedSemaphorePermit>,
}

/// One prepared provider send. Holds the exact scoped request slots already
/// granted; consuming this value cannot acquire another slot or queue again.
pub struct NylasSendAdmission<'a> {
    client: &'a NylasClient,
    settings: &'a NylasSettings,
    grant: &'a str,
    _permits: NylasRequestPermits,
}

impl NylasSendAdmission<'_> {
    pub async fn send(
        self,
        body: &Value,
        idempotency_key: &str,
    ) -> Result<NylasSendReceipt, NylasError> {
        self.client
            .send_admitted_message(self.settings, self.grant, body, idempotency_key)
            .await
    }
}

#[derive(Default)]
struct RequestOpts<'a> {
    method: Option<Method>,
    idempotency_key: Option<&'a str>,
    binary_limit: Option<usize>,
    json_limit: Option<usize>,
    sync_cursor: bool,
    expected_success_status: Option<u16>,
    revoke_grant: bool,
    message_lookup: bool,
    sent_evidence_lookup: bool,
    limits_prepared: bool,
}

impl Default for NylasClient {
    fn default() -> Self {
        Self::new()
    }
}

impl NylasClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .expect("reqwest client");
        Self {
            http,
            folder_cache: Arc::new(FolderRoleCache::default()),
            rate_limiter: NYLAS_RATE_LIMITER.clone(),
            last_successful_mail_read_ms: Arc::new(AtomicI64::new(0)),
        }
    }

    pub fn last_successful_mail_read_at(&self) -> Option<DateTime<Utc>> {
        let millis = self.last_successful_mail_read_ms.load(Ordering::Relaxed);
        (millis > 0)
            .then(|| DateTime::from_timestamp_millis(millis))
            .flatten()
    }

    pub fn parse_folder_role_entries(data: &[Value]) -> Vec<FolderRoleEntry> {
        let mut entries = Vec::new();
        for folder in data {
            let fid = folder.get("id").and_then(Value::as_str).unwrap_or("");
            if fid.is_empty() {
                continue;
            }
            let attrs = folder
                .get("attributes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_ascii_lowercase))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if !attrs.is_empty() {
                entries.push(FolderRoleEntry {
                    id: fid.to_owned(),
                    attributes: attrs,
                });
            }
        }
        entries
    }

    pub fn find_folder_id_in_entries(
        entries: &[FolderRoleEntry],
        attribute: &str,
    ) -> Option<String> {
        let target_attr = format!("\\{}", attribute.to_ascii_lowercase());
        entries
            .iter()
            .find(|entry| {
                entry.attributes.iter().any(|a| a == &target_attr)
                    || entry.id.eq_ignore_ascii_case(attribute)
            })
            .map(|entry| entry.id.clone())
    }

    pub fn has_fresh_folder_cache(&self, settings: &NylasSettings, grant: &str) -> bool {
        let key = FolderRoleCache::key(&settings.application_id, settings.region_str(), grant);
        self.folder_cache
            .get_fresh(&key, FOLDER_CACHE_TTL)
            .is_some()
    }

    pub fn seed_folder_roles(
        &self,
        settings: &NylasSettings,
        grant: &str,
        entries: Vec<FolderRoleEntry>,
    ) {
        let key = FolderRoleCache::key(&settings.application_id, settings.region_str(), grant);
        self.folder_cache.set(&key, entries);
    }

    pub fn seed_folder_roles_if_empty(
        &self,
        settings: &NylasSettings,
        grant: &str,
        entries: Vec<FolderRoleEntry>,
    ) {
        let key = FolderRoleCache::key(&settings.application_id, settings.region_str(), grant);
        self.folder_cache.set_if_empty(&key, entries);
    }

    pub fn invalidate_folder_cache(&self, app_id: &str, region: &str, grant: &str) {
        let key = FolderRoleCache::key(app_id, region, grant);
        self.folder_cache.invalidate(&key);
    }

    // Integration tests may advance their disposable database clock. Never
    // clear an actual provider's cooldown when testing/syncing live accounts.
    pub fn clear_rate_limit_cooldown(&self, settings: &NylasSettings, grant: &str) {
        if settings
            .base_url_override
            .as_deref()
            .is_some_and(|origin| validate_isolated_test_api_origin(origin).is_ok())
        {
            let path = Self::mailbox_path(grant, "messages", &[]);
            let (_, mailbox) = self.rate_limiter.slots(settings, &path);
            if let Some(slot) = mailbox {
                *slot
                    .cooldown_until
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = None;
            }
        }
    }

    pub async fn cached_folder_roles(
        &self,
        settings: &NylasSettings,
        grant: &str,
        allow_cooldown_refresh: bool,
    ) -> Result<Vec<FolderRoleEntry>, NylasError> {
        let key = FolderRoleCache::key(&settings.application_id, settings.region_str(), grant);
        let ttl = if allow_cooldown_refresh {
            FOLDER_MISS_REFRESH_COOLDOWN
        } else {
            FOLDER_CACHE_TTL
        };
        if let Some(entries) = self.folder_cache.get_fresh(&key, ttl) {
            return Ok(entries);
        }

        let slot = self.folder_cache.slot(&key);
        let _guard = slot.refresh_lock.lock().await;
        if let Some(entries) = self.folder_cache.get_fresh(&key, ttl) {
            return Ok(entries);
        }

        let mut page_token: Option<String> = None;
        let mut all_entries = Vec::new();
        for _ in 0..10 {
            let page = self.folders(settings, grant, page_token.as_deref()).await?;
            let data = page
                .get("data")
                .and_then(|v| v.as_array())
                .ok_or_else(|| NylasError::new("invalid_response", None))?;
            all_entries.extend(Self::parse_folder_role_entries(data));
            let next = page
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if next.is_none() || next == page_token {
                break;
            }
            page_token = next;
        }

        self.folder_cache.set(&key, all_entries.clone());
        Ok(all_entries)
    }

    async fn acquire_request_permits(
        &self,
        settings: &NylasSettings,
        path: &str,
    ) -> Result<NylasRequestPermits, NylasError> {
        let unavailable = |_| NylasError::new("provider_unavailable", None);
        let (app_slot, mailbox_slot) = self.rate_limiter.slots(settings, path);
        check_nylas_cooldown(&app_slot, mailbox_slot.as_deref())?;
        // Wait for capacity in this mailbox first. Requests waiting behind a
        // busy mailbox must not occupy application-wide slots.
        let mailbox = if let Some(slot) = &mailbox_slot {
            let permit = slot
                .semaphore
                .clone()
                .acquire_owned()
                .await
                .map_err(unavailable)?;
            Some(permit)
        } else {
            None
        };
        check_nylas_cooldown(&app_slot, mailbox_slot.as_deref())?;
        let app = app_slot
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(unavailable)?;
        app_slot.pace(NYLAS_MIN_INTERVAL_PER_APP).await;
        if let Some(slot) = &mailbox_slot {
            slot.pace(NYLAS_MIN_INTERVAL_PER_MAILBOX).await;
        }
        // A 429 may arrive while an earlier request waits for a permit.
        check_nylas_cooldown(&app_slot, mailbox_slot.as_deref())?;
        Ok(NylasRequestPermits {
            _app: app,
            _mailbox: mailbox,
        })
    }

    async fn request_raw(
        &self,
        settings: &NylasSettings,
        path: &str,
        payload: Option<&Value>,
        opts: RequestOpts<'_>,
    ) -> Result<Bytes, NylasError> {
        let origin = settings.effective_origin().trim_end_matches('/');
        let url = format!("{origin}{path}");
        let method = opts.method.unwrap_or_else(|| {
            if payload.is_some() {
                Method::POST
            } else {
                Method::GET
            }
        });

        let mail_read = method == Method::GET && path.starts_with("/v3/grants/");
        let mut req = self
            .http
            .request(method, &url)
            .header(
                "Accept",
                if opts.binary_limit.is_some() {
                    "application/octet-stream"
                } else {
                    "application/json"
                },
            )
            .bearer_auth(&settings.api_key);

        if let Some(key) = opts.idempotency_key {
            req = req.header("Idempotency-Key", key);
        }
        if let Some(body) = payload {
            req = req.json(body);
        }

        let _permits = if opts.limits_prepared {
            None
        } else {
            Some(self.acquire_request_permits(settings, path).await?)
        };

        let res = req.send().await.map_err(|error| {
            let mut failure = NylasError::new("provider_unavailable", None);
            // Only failed transport on a real GET can unlock an early
            // reconciliation probe. HTTP status, payload and sends cannot.
            failure.mail_read_transport_failure =
                mail_read && (error.is_connect() || error.is_timeout());
            failure
        })?;

        let status = res.status().as_u16();
        let retry_after = if matches!(status, 403 | 429)
            || (opts.sent_evidence_lookup && (500..=599).contains(&status))
        {
            res.headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string)
        } else {
            None
        };

        if matches!(status, 403 | 429) {
            let (app_slot, mailbox_slot) = self.rate_limiter.slots(settings, path);
            let deadline = nylas_cooldown_deadline(retry_after.as_deref(), Utc::now());
            // Set the shared gate before reading an untrusted error body. An
            // error for a grant must not stop another mailbox.
            let slot = mailbox_slot.as_deref().unwrap_or(&app_slot);
            if status == 429 {
                slot.pause_until(deadline);
            }
            let number_header = |name| {
                res.headers()
                    .get(name)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<u64>().ok())
            };
            let gmail_quota_units = number_header("nylas-gmail-quota-usage");
            let provider_request_count = number_header("nylas-provider-request-count");
            let mut stream = res.bytes_stream();
            let mut body = Vec::new();
            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(chunk) if body.len() + chunk.len() <= 16 * 1024 => {
                        body.extend_from_slice(&chunk)
                    }
                    _ => {
                        body.clear();
                        break;
                    }
                }
            }
            let error = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
            let error_type = safe_nylas_rate_limit_type(&error);
            // Nylas normally translates Google throttles to 429. If a typed
            // throttle is returned as 403, do not falsely revoke the grant.
            // A normal permission/authorization 403 remains terminal.
            if status == 403 {
                if error_type == "unknown_rate_limit" {
                    return Err(NylasError::new("provider_auth", None));
                }
                slot.pause_until(deadline);
            }
            // Log only an allowlisted type and numeric diagnostics, never
            // provider error messages, URLs, tokens, or mail data.
            tracing::error!(
                error_type,
                mailbox_scoped = mailbox_slot.is_some(),
                ?gmail_quota_units,
                ?provider_request_count,
                %deadline,
                "Nylas request rate limited"
            );
            return Err(NylasError::new("provider_limit", retry_after));
        }
        if !res.status().is_success() {
            if opts.revoke_grant && status == 404 {
                let err_body: Option<Value> = res.json().await.ok();
                let err_type = err_body
                    .as_ref()
                    .and_then(|v| v.pointer("/error/type"))
                    .and_then(|v| v.as_str());
                if err_type == Some("grant.not_found") {
                    return Ok(Bytes::new());
                }
                return Err(NylasError::new("provider_rejected", None));
            }
            if opts.message_lookup && status == 404 {
                let mut stream = res.bytes_stream();
                let mut body = Vec::new();
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|_| NylasError::new("invalid_response", None))?;
                    if body.len() + chunk.len() > 16 * 1024 {
                        return Err(NylasError::new("invalid_response", None));
                    }
                    body.extend_from_slice(&chunk);
                }
                let body = serde_json::from_slice::<Value>(&body)
                    .map_err(|_| NylasError::new("invalid_response", None))?;
                return Err(NylasError::new(message_lookup_404(&body), None));
            }
            let code = match status {
                401 | 403 => "provider_auth",
                404 => "provider_not_found",
                500..=599 if opts.sent_evidence_lookup => "provider_unavailable",
                400 if opts.sync_cursor => "mail_cursor_expired",
                _ => "provider_rejected",
            };
            return Err(NylasError::new(code, retry_after));
        }

        if opts
            .expected_success_status
            .is_some_and(|expected| status != expected)
        {
            return Err(NylasError::new("invalid_response", None));
        }

        if opts.revoke_grant {
            if status == 204 {
                return Ok(Bytes::new());
            }
            let body: Value = res
                .json()
                .await
                .map_err(|_| NylasError::new("invalid_response", None))?;
            if status == 200
                && body
                    .get("request_id")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.is_empty())
            {
                return Ok(Bytes::new());
            }
            return Err(NylasError::new("invalid_response", None));
        }

        let limit = opts.binary_limit.or(opts.json_limit);
        if let Some(max_bytes) = limit {
            let mut buf = Vec::new();
            let mut stream = res.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|_| NylasError::new("invalid_response", None))?;
                if buf.len() + chunk.len() > max_bytes {
                    return Err(NylasError::new("mail_size_limit", None));
                }
                buf.extend_from_slice(&chunk);
            }
            return Ok(Bytes::from(buf));
        }

        res.bytes()
            .await
            .map_err(|_| NylasError::new("invalid_response", None))
    }

    async fn request_json(
        &self,
        settings: &NylasSettings,
        path: &str,
        payload: Option<&Value>,
        opts: RequestOpts<'_>,
    ) -> Result<Value, NylasError> {
        let mail_read = payload.is_none()
            && opts.method.as_ref().is_none_or(|m| *m == Method::GET)
            && path.starts_with("/v3/grants/");
        let bytes = self.request_raw(settings, path, payload, opts).await?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| NylasError::new("invalid_response", None))?;
        if mail_read
            && value
                .get("data")
                .is_some_and(|data| data.is_array() || data.is_object())
        {
            self.last_successful_mail_read_ms
                .fetch_max(Utc::now().timestamp_millis(), Ordering::Relaxed);
        }
        Ok(value)
    }

    fn mailbox_path(grant: &str, resource: &str, params: &[(&str, &str)]) -> String {
        let encoded_grant: String =
            url::form_urlencoded::byte_serialize(grant.as_bytes()).collect();
        let mut qs = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in params {
            qs.append_pair(k, v);
        }
        let query = qs.finish();
        if query.is_empty() {
            format!("/v3/grants/{encoded_grant}/{resource}")
        } else {
            format!("/v3/grants/{encoded_grant}/{resource}?{query}")
        }
    }

    pub async fn application(&self, settings: &NylasSettings) -> Result<NylasAppInfo, NylasError> {
        let res = self
            .request_json(settings, "/v3/applications", None, RequestOpts::default())
            .await?;
        let data = res
            .get("data")
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        let app_id = data
            .get("application_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        let region_matches = data
            .get("region")
            .and_then(|v| v.as_str())
            .is_some_and(|r| r.eq_ignore_ascii_case(settings.region_str()));
        if !region_matches {
            return Err(NylasError::new("invalid_response", None));
        }
        let environment = data
            .get("environment")
            .and_then(|v| v.as_str())
            .filter(|e| matches!(*e, "sandbox" | "staging" | "production"))
            .map(ToString::to_string);

        Ok(NylasAppInfo {
            application_id: app_id.to_string(),
            region: settings.region,
            environment,
        })
    }

    pub async fn webhook_destination_status(
        &self,
        settings: &NylasSettings,
        id: &str,
    ) -> Result<MailWebhookStatusResponse, NylasError> {
        if !WEBHOOK_ID_RE.is_match(id) {
            return Err(NylasError::new("invalid_input", None));
        }
        let encoded_id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let res = self
            .request_json(
                settings,
                &format!("/v3/webhooks/{encoded_id}"),
                None,
                RequestOpts::default(),
            )
            .await?;
        let data = res
            .get("data")
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        if data.get("id").and_then(|v| v.as_str()) != Some(id)
            || data.get("type").and_then(|v| v.as_str()) != Some("webhook")
        {
            return Err(NylasError::new("invalid_response", None));
        }
        let trigger_types = data
            .get("trigger_types")
            .and_then(|v| v.as_array())
            .ok_or_else(|| NylasError::new("invalid_response", None))?;

        let state = match data.get("status").and_then(|v| v.as_str()) {
            Some("active") => "active",
            Some("failing") => "failing",
            Some("failed") => "failed",
            Some("pause") => "inactive",
            _ => "unknown",
        }
        .to_string();

        let known_events = ["message.created", "message.updated", "message.deleted"];
        let message_events: Vec<String> = known_events
            .iter()
            .filter(|ev| trigger_types.iter().any(|t| t.as_str() == Some(**ev)))
            .map(|s| (*s).to_string())
            .collect();

        Ok(MailWebhookStatusResponse {
            state,
            message_events,
        })
    }

    pub async fn grant_details(
        &self,
        settings: &NylasSettings,
        id: &str,
    ) -> Result<MailConnectionDetailsResponse, NylasError> {
        let encoded_id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let res = self
            .request_json(
                settings,
                &format!("/v3/grants/{encoded_id}"),
                None,
                RequestOpts::default(),
            )
            .await?;
        let data = res
            .get("data")
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        if data.get("id").and_then(|v| v.as_str()) != Some(id) {
            return Err(NylasError::new("invalid_response", None));
        }

        let state = match data.get("grant_status").and_then(|v| v.as_str()) {
            Some("valid") => MailHealthState::Connected,
            Some("invalid") => MailHealthState::Reauthorize,
            _ => MailHealthState::Unknown,
        };

        let scopes = data.get("scope").and_then(|v| v.as_array()).map(|arr| {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|s| SCOPE_RE.is_match(s) && seen.insert((*s).to_string()))
                .take(100)
                .map(ToString::to_string)
                .collect()
        });

        let ts_to_iso = |key: &str| {
            data.get(key)
                .and_then(|v| v.as_i64())
                .filter(|&v| v > 0 && v < 253_402_300_800)
                .and_then(|sec| DateTime::<Utc>::from_timestamp(sec, 0))
                .map(|dt| dt.to_rfc3339())
        };

        Ok(MailConnectionDetailsResponse {
            state,
            checked_at: Utc::now().to_rfc3339(),
            scopes,
            created_at: ts_to_iso("created_at"),
            updated_at: ts_to_iso("updated_at"),
        })
    }

    pub async fn grant_aliases(
        &self,
        settings: &NylasSettings,
        id: &str,
    ) -> Result<Vec<String>, NylasError> {
        let encoded_id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let res = self
            .request_json(
                settings,
                &format!("/v3/grants/{encoded_id}?expose_aliases=true"),
                None,
                RequestOpts::default(),
            )
            .await?;
        let data = res
            .get("data")
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        if data.get("id").and_then(|v| v.as_str()) != Some(id) {
            return Err(NylasError::new("invalid_response", None));
        }

        let primary = data
            .get("email")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .unwrap_or_default();

        let mut seen = HashSet::new();
        let mut aliases = Vec::new();
        if let Some(arr) = data.get("email_aliases").and_then(|v| v.as_array()) {
            for entry in arr {
                let Some(email) = entry.as_str().map(|s| s.trim().to_lowercase()) else {
                    continue;
                };
                if email.is_empty()
                    || email.len() > 320
                    || email.bytes().any(|b| b < 0x20 || b == 0x7f)
                    || !ALIAS_EMAIL_RE.is_match(&email)
                    || email == primary
                    || !seen.insert(email.clone())
                {
                    continue;
                }
                aliases.push(email);
                if aliases.len() >= 50 {
                    break;
                }
            }
        }
        Ok(aliases)
    }

    pub async fn provider_sender_name(
        &self,
        settings: &NylasSettings,
        grant_id: &str,
        account_email: Option<&str>,
    ) -> Result<Option<String>, NylasError> {
        let Some(target) = account_email
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let path = Self::mailbox_path(
            grant_id,
            "messages",
            &[("in", "SENT"), ("limit", "5"), ("select", "from")],
        );
        let res = self
            .request_json(settings, &path, None, RequestOpts::default())
            .await?;
        let Some(data) = res.get("data").and_then(|v| v.as_array()) else {
            return Ok(None);
        };
        for message in data {
            let Some(from_list) = message.get("from").and_then(|v| v.as_array()) else {
                continue;
            };
            for sender in from_list {
                let matches = sender
                    .get("email")
                    .and_then(|v| v.as_str())
                    .is_some_and(|e| e.trim().to_lowercase() == target);
                if !matches {
                    continue;
                }
                if let Some(name) = sender.get("name").and_then(|v| v.as_str()).map(str::trim)
                    && !name.is_empty()
                    && name.len() <= 200
                    && !name
                        .chars()
                        .any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
                {
                    return Ok(Some(name.to_string()));
                }
            }
        }
        Ok(None)
    }

    pub async fn grant_aliases_full(
        &self,
        settings: &NylasSettings,
        grant_id: &str,
        account_email: Option<&str>,
    ) -> Result<MailAliasesResponse, NylasError> {
        let aliases = self.grant_aliases(settings, grant_id).await?;
        let provider_sender_name = self
            .provider_sender_name(settings, grant_id, account_email)
            .await
            .unwrap_or(None);
        Ok(MailAliasesResponse {
            aliases,
            provider_sender_name,
        })
    }

    pub async fn revoke_grant(&self, settings: &NylasSettings, id: &str) -> Result<(), NylasError> {
        if id.is_empty() || id == "." || id == ".." {
            return Err(NylasError::new("invalid_input", None));
        }
        if self.application(settings).await?.application_id != settings.application_id {
            return Err(NylasError::new("application_mismatch", None));
        }
        let encoded_id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        self.request_raw(
            settings,
            &format!("/v3/grants/{encoded_id}"),
            None,
            RequestOpts {
                method: Some(Method::DELETE),
                revoke_grant: true,
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    }

    pub async fn probe_mailbox_read(
        &self,
        settings: &NylasSettings,
        id: &str,
    ) -> Result<(), NylasError> {
        let path = Self::mailbox_path(id, "messages", &[("limit", "1"), ("select", "id")]);
        let res = self
            .request_json(settings, &path, None, RequestOpts::default())
            .await?;
        if !res.get("data").is_some_and(|v| v.is_array()) {
            return Err(NylasError::new("invalid_response", None));
        }
        Ok(())
    }

    pub async fn grant(
        &self,
        settings: &NylasSettings,
        id: &str,
    ) -> Result<NylasGrantRecord, NylasError> {
        let encoded_id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let res = self
            .request_json(
                settings,
                &format!("/v3/grants/{encoded_id}"),
                None,
                RequestOpts::default(),
            )
            .await?;
        let data = res.get("data");
        Ok(NylasGrantRecord {
            id: id.to_string(),
            email: data
                .and_then(|d| d.get("email"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            provider: data
                .and_then(|d| d.get("provider"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
        })
    }

    pub async fn callback_registered(
        &self,
        settings: &NylasSettings,
        callback: &str,
    ) -> Result<bool, NylasError> {
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        for _ in 0..50 {
            let path = match cursor.as_deref() {
                Some(token) => {
                    let mut qs = url::form_urlencoded::Serializer::new(String::new());
                    qs.append_pair("page_token", token);
                    format!("/v3/applications/redirect-uris?{}", qs.finish())
                }
                None => "/v3/applications/redirect-uris".to_string(),
            };
            let res = self
                .request_json(settings, &path, None, RequestOpts::default())
                .await?;
            let arr = res
                .get("data")
                .and_then(|v| v.as_array())
                .ok_or_else(|| NylasError::new("invalid_response", None))?;
            if arr
                .iter()
                .any(|entry| entry.get("url").and_then(|u| u.as_str()) == Some(callback))
            {
                return Ok(true);
            }
            let next = res
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            match next {
                Some(token) if seen.insert(token.clone()) => cursor = Some(token),
                _ => break,
            }
        }
        Ok(false)
    }

    pub fn authorization_url(
        &self,
        settings: &NylasSettings,
        callback: &str,
        state: &str,
        provider: Option<&str>,
        login_hint: Option<&str>,
    ) -> Result<String, NylasError> {
        let base = format!(
            "{}/v3/connect/auth",
            settings.effective_origin().trim_end_matches('/')
        );
        let mut url = Url::parse(&base).map_err(|_| NylasError::new("invalid_input", None))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("client_id", &settings.application_id);
            pairs.append_pair("redirect_uri", callback);
            pairs.append_pair("response_type", "code");
            pairs.append_pair("state", state);
            if let Some(p) = provider {
                pairs.append_pair("provider", p);
                if p == "imap" {
                    pairs.append_pair("options", "smtp_required");
                }
            }
            if let Some(hint) = login_hint {
                pairs.append_pair("login_hint", hint);
            }
        }
        Ok(url.into())
    }

    pub async fn exchange(
        &self,
        settings: &NylasSettings,
        callback: &str,
        code: &str,
    ) -> Result<(String, Option<NylasProfileHint>), NylasError> {
        let body = serde_json::json!({
            "client_id": settings.application_id,
            "client_secret": settings.api_key,
            "redirect_uri": callback,
            "grant_type": "authorization_code",
            "code": code,
        });
        let data = self
            .request_json(
                settings,
                "/v3/connect/token",
                Some(&body),
                RequestOpts::default(),
            )
            .await?;
        let grant_id = data
            .get("grant_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| NylasError::new("invalid_response", None))?
            .to_string();

        let mut profile = NylasProfileHint {
            sub: Some(grant_id.clone()),
            email: data
                .get("email")
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            picture: None,
            capture_status: "missing_id_token".to_string(),
        };

        if let Some(id_token) = data.get("id_token").and_then(|v| v.as_str())
            && id_token.len() < 16384
        {
            let mut parts = id_token.split('.');
            if let (Some(_), Some(payload_b64), Some(_)) =
                (parts.next(), parts.next(), parts.next())
                && let Ok(decoded) = URL_SAFE_NO_PAD.decode(payload_b64)
                && let Ok(claims) = serde_json::from_slice::<Value>(&decoded)
            {
                let picture = claims
                    .get("picture")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                profile = NylasProfileHint {
                    sub: claims
                        .get("sub")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string),
                    email: claims
                        .get("email")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string),
                    capture_status: if picture.is_some() {
                        "received".to_string()
                    } else {
                        "missing_picture".to_string()
                    },
                    picture,
                };
            } else {
                profile.capture_status = "invalid_id_token".to_string();
            }
        }

        Ok((grant_id, Some(profile)))
    }

    pub async fn message(
        &self,
        settings: &NylasSettings,
        grant: &str,
        message_id: &str,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(message_id.as_bytes()).collect();
        let path = Self::mailbox_path(
            grant,
            &format!("messages/{enc}"),
            &[("fields", "include_basic_headers")],
        );
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                message_lookup: true,
                ..Default::default()
            },
        )
        .await
    }

    pub async fn raw_message(
        &self,
        settings: &NylasSettings,
        grant: &str,
        message_id: &str,
    ) -> Result<DecodedRawMime, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(message_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("messages/{enc}"), &[("fields", "raw_mime")]);
        let res = self
            .request_json(
                settings,
                &path,
                None,
                RequestOpts {
                    message_lookup: true,
                    json_limit: Some(MAX_RAW_MIME_ENVELOPE_BYTES),
                    ..Default::default()
                },
            )
            .await?;
        let data = res
            .get("data")
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        if data.get("id").and_then(|v| v.as_str()) != Some(message_id)
            || data.get("grant_id").and_then(|v| v.as_str()) != Some(grant)
            || data.get("object").and_then(|v| v.as_str()) != Some("message")
        {
            return Err(NylasError::new("invalid_response", None));
        }
        let raw_mime = data
            .get("raw_mime")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| NylasError::new("raw_mime_unavailable", None))?;
        decode_raw_mime(raw_mime)
    }

    pub async fn download_attachment(
        &self,
        settings: &NylasSettings,
        grant: &str,
        message_id: &str,
        attachment_id: &str,
        binary_limit: usize,
    ) -> Result<Bytes, NylasError> {
        let enc_att: String =
            url::form_urlencoded::byte_serialize(attachment_id.as_bytes()).collect();
        let path = Self::mailbox_path(
            grant,
            &format!("attachments/{enc_att}/download"),
            &[("message_id", message_id)],
        );
        self.request_raw(
            settings,
            &path,
            None,
            RequestOpts {
                binary_limit: Some(binary_limit),
                ..Default::default()
            },
        )
        .await
    }

    /// The provider returns the cleaned plain text as `conversation`.
    /// Match by message ID rather than response position; missing rows retry later.
    pub async fn clean_messages(
        &self,
        settings: &NylasSettings,
        grant: &str,
        message_ids: &[String],
    ) -> Result<std::collections::HashMap<String, String>, NylasError> {
        if message_ids.is_empty() || message_ids.len() > 20 {
            return Err(NylasError::new("invalid_input", None));
        }
        let path = Self::mailbox_path(
            grant,
            "messages/clean",
            &[("select", "id,grant_id,conversation")],
        );
        let payload = serde_json::json!({
            "message_id": message_ids,
            "ignore_links": true,
            "ignore_images": true,
            "images_as_markdown": false,
            "ignore_tables": true,
            "remove_conclusion_phrases": true,
            "html_as_markdown": false,
        });
        let value = self
            .request_json(
                settings,
                &path,
                Some(&payload),
                RequestOpts {
                    method: Some(Method::PUT),
                    json_limit: Some(12 * 1024 * 1024),
                    ..Default::default()
                },
            )
            .await?;
        let rows = value
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| NylasError::new("invalid_response", None))?;
        if rows.len() > message_ids.len() {
            return Err(NylasError::new("invalid_response", None));
        }
        let mut cleaned = std::collections::HashMap::new();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let id = row
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| message_ids.iter().any(|requested| requested == id))
                .ok_or_else(|| NylasError::new("invalid_response", None))?;
            if !seen.insert(id)
                || row
                    .get("grant_id")
                    .is_some_and(|id| id.as_str() != Some(grant))
            {
                return Err(NylasError::new("invalid_response", None));
            }
            if let Some(text) = row
                .get("conversation")
                .and_then(Value::as_str)
                .filter(|s| s.len() <= 1024 * 1024 && !s.contains('\0'))
            {
                cleaned.insert(id.to_owned(), text.to_owned());
            }
        }
        Ok(cleaned)
    }

    pub async fn folders(
        &self,
        settings: &NylasSettings,
        grant: &str,
        page_token: Option<&str>,
    ) -> Result<Value, NylasError> {
        let mut params = vec![("select", "id,attributes,unread_count"), ("limit", "15")];
        if let Some(pt) = page_token {
            params.push(("page_token", pt));
        }
        let path = Self::mailbox_path(grant, "folders", &params);
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn thread(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(thread_id.as_bytes()).collect();
        let path = Self::mailbox_path(
            grant,
            &format!("threads/{enc}"),
            &[("select", "id,subject,unread,starred")],
        );
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn inbox_threads(
        &self,
        settings: &NylasSettings,
        grant: &str,
        folder: Option<&str>,
        page_token: Option<&str>,
        filters: &[(&str, &str)],
    ) -> Result<Value, NylasError> {
        let mut params = Vec::new();
        if let Some(f) = folder {
            params.push(("in", f));
        }
        params.extend_from_slice(filters);
        params.push(("limit", "50"));
        params.push((
            "select",
            "id,subject,snippet,unread,starred,has_attachments,latest_message_received_date,latest_message_sent_date,participants,message_ids,latest_draft_or_message",
        ));
        if let Some(pt) = page_token {
            params.push(("page_token", pt));
        }
        let path = Self::mailbox_path(grant, "threads", &params);
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn message_ids(
        &self,
        settings: &NylasSettings,
        grant: &str,
        page_token: Option<&str>,
    ) -> Result<Value, NylasError> {
        let mut params = vec![("select", "id"), ("limit", "200")];
        if let Some(pt) = page_token {
            params.push(("page_token", pt));
        }
        let path = Self::mailbox_path(grant, "messages", &params);
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn thread_messages(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        page_token: Option<&str>,
        metadata_only: bool,
    ) -> Result<Value, NylasError> {
        let select = if metadata_only {
            "id,thread_id,from,to,cc,reply_to,subject,date,snippet,attachments,unread,starred,folders"
        } else {
            "id,thread_id,from,to,cc,reply_to,subject,date,snippet,attachments,unread,starred,folders,body"
        };
        let mut params = vec![
            ("thread_id", thread_id),
            ("limit", "15"),
            ("select", select),
        ];
        if let Some(pt) = page_token {
            params.push(("page_token", pt));
        }
        let path = Self::mailbox_path(grant, "messages", &params);
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn archive_messages(
        &self,
        settings: &NylasSettings,
        grant: &str,
        cursor: Option<&str>,
        folder: Option<&str>,
        received_after: Option<i64>,
        query_imap: bool,
    ) -> Result<Value, NylasError> {
        let mut params: Vec<(&str, String)> = vec![
            ("limit", "10".to_string()),
            (
                "select",
                "id,thread_id,from,to,cc,bcc,reply_to,subject,date,snippet,attachments,folders,unread,starred".to_string(),
            ),
        ];
        if let Some(f) = folder {
            params.push(("in", f.to_string()));
            if query_imap {
                params.push(("query_imap", "true".to_string()));
            }
        }
        if let Some(ra) = received_after {
            params.push(("received_after", ra.to_string()));
        }
        if let Some(c) = cursor {
            params.push(("page_token", c.to_string()));
        }
        let param_refs: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let path = Self::mailbox_path(grant, "messages", &param_refs);
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                sync_cursor: cursor.is_some(),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn archive_message_ids(
        &self,
        settings: &NylasSettings,
        grant: &str,
        cursor: Option<&str>,
        folder: Option<&str>,
    ) -> Result<Value, NylasError> {
        let mut params = vec![("limit", "200"), ("select", "id")];
        if let Some(f) = folder {
            params.push(("in", f));
            params.push(("query_imap", "true"));
        }
        if let Some(c) = cursor {
            params.push(("page_token", c));
        }
        let path = Self::mailbox_path(grant, "messages", &params);
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                sync_cursor: cursor.is_some(),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn update_unread(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        unread: bool,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(thread_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("threads/{enc}"), &[]);
        let body = serde_json::json!({ "unread": unread });
        self.request_json(
            settings,
            &path,
            Some(&body),
            RequestOpts {
                method: Some(Method::PUT),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn update_thread_starred(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        starred: bool,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(thread_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("threads/{enc}"), &[]);
        let body = serde_json::json!({ "starred": starred });
        let result = self
            .request_json(
                settings,
                &path,
                Some(&body),
                RequestOpts {
                    method: Some(Method::PUT),
                    ..Default::default()
                },
            )
            .await?;
        if result["data"]["id"].as_str() != Some(thread_id)
            || result["data"]["starred"].as_bool() != Some(starred)
        {
            return Err(NylasError::new("invalid_response", None));
        }
        Ok(result)
    }

    pub async fn update_message_unread(
        &self,
        settings: &NylasSettings,
        grant: &str,
        message_id: &str,
        unread: bool,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(message_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("messages/{enc}"), &[]);
        let body = serde_json::json!({ "unread": unread });
        self.request_json(
            settings,
            &path,
            Some(&body),
            RequestOpts {
                method: Some(Method::PUT),
                ..Default::default()
            },
        )
        .await
    }

    /// Archive only the enumerated inbox membership, never a thread-wide label union.
    /// Gmail keeps its other labels; a single-folder provider receives its verified Archive folder.
    pub async fn archive_inbox_messages(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        inbox: &str,
        archive_folder: Option<&str>,
    ) -> ArchiveThreadOutcome {
        self.archive_selected_inbox_messages(
            settings,
            grant,
            thread_id,
            inbox,
            archive_folder,
            None,
        )
        .await
    }

    pub async fn snapshot_inbox_archive_members(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        inbox: &str,
        gmail: bool,
    ) -> Result<Vec<String>, NylasError> {
        self.list_archive_candidates(settings, grant, thread_id, inbox, gmail)
            .await
            .map(|rows| rows.into_iter().map(|(id, _)| id).collect())
    }

    pub async fn archive_selected_inbox_messages(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        inbox: &str,
        archive_folder: Option<&str>,
        allowed: Option<&HashSet<String>>,
    ) -> ArchiveThreadOutcome {
        if allowed.is_some_and(HashSet::is_empty) {
            return ArchiveThreadOutcome::default();
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let candidates = tokio::time::timeout_at(
            deadline,
            self.list_archive_candidates(
                settings,
                grant,
                thread_id,
                inbox,
                archive_folder.is_none(),
            ),
        )
        .await;
        let mut report = ArchiveThreadOutcome::default();
        let candidates = match candidates {
            Ok(Ok(candidates)) => candidates,
            other => {
                report.error = Some(match other {
                    Ok(Err(error)) => error,
                    _ => NylasError::new("provider_unavailable", None),
                });
                return report;
            }
        };
        let gmail = archive_folder.is_none();
        let is_inbox =
            |folder: &str| folder == inbox || (gmail && folder.eq_ignore_ascii_case("INBOX"));
        for (id, current) in candidates {
            if allowed.is_some_and(|ids| !ids.contains(&id)) {
                continue;
            }
            let preserve: Vec<&str> = current
                .iter()
                .map(String::as_str)
                .filter(|f| !is_inbox(f))
                .collect();
            let folders: Vec<&str> = if let Some(archive) = archive_folder {
                vec![archive]
            } else {
                // Gmail owns SENT. Nylas rejects it in writes, but it must remain in the reply.
                preserve
                    .iter()
                    .copied()
                    .filter(|label| *label != "SENT")
                    .collect()
            };
            let encoded: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
            let path = Self::mailbox_path(
                grant,
                &format!("messages/{encoded}"),
                &[("select", "id,thread_id,grant_id,folders")],
            );
            let body = serde_json::json!({ "folders": folders });
            let observed_at = Utc::now();
            let result = tokio::time::timeout_at(
                deadline,
                self.request_json(
                    settings,
                    &path,
                    Some(&body),
                    RequestOpts {
                        method: Some(Method::PUT),
                        json_limit: Some(32 * 1024),
                        expected_success_status: Some(200),
                        ..Default::default()
                    },
                ),
            )
            .await;
            let reply = match result {
                Ok(Ok(reply)) => reply,
                other => {
                    report.error = Some(match other {
                        Ok(Err(error)) => error,
                        _ => NylasError::new("provider_unavailable", None),
                    });
                    break;
                }
            };
            let data = &reply["data"];
            let confirmed = data["id"].as_str() == Some(id.as_str())
                && data["thread_id"].as_str() == Some(thread_id)
                && archive_reply_grant_matches(data, grant)
                && data["folders"].as_array().is_some_and(|labels| {
                    labels.iter().all(|label| {
                        label
                            .as_str()
                            .is_some_and(|s| valid_archive_ref(s) && !is_inbox(s))
                    }) && if let Some(archive) = archive_folder {
                        labels.len() == 1 && labels[0].as_str() == Some(archive)
                    } else {
                        preserve.iter().all(|expected| {
                            labels.iter().any(|label| label.as_str() == Some(*expected))
                        })
                    }
                });
            if !confirmed {
                report.error = Some(NylasError::new("invalid_response", None));
                break;
            }
            report.confirmed.push(VerifiedArchiveMessage {
                provider_id: id,
                observed_at,
            });
        }
        report
    }

    /// Restore an archived thread back into Inbox when the user replies to it without
    /// requesting archive-after-send. Never pulls Trash/Spam threads into Inbox.
    #[allow(clippy::too_many_arguments)]
    pub async fn restore_archived_thread_to_inbox(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        preferred_message_id: Option<&str>,
        inbox: &str,
        archive_folder: Option<&str>,
        gmail: bool,
    ) -> Result<Option<(Value, DateTime<Utc>)>, NylasError> {
        let archive_folder = archive_folder.map(str::trim).filter(|s| !s.is_empty());
        if !gmail && archive_folder.is_none() {
            return Ok(None);
        }
        let invalid = || NylasError::new("invalid_response", None);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let mut messages: Vec<(String, Vec<String>)> = Vec::new();
        let mut cursor = None;
        let mut cursors = HashSet::new();
        let mut seen_ids = HashSet::new();
        loop {
            let mut params = vec![
                ("thread_id", thread_id),
                ("limit", "50"),
                ("select", "id,thread_id,grant_id,folders"),
            ];
            if let Some(value) = cursor.as_deref() {
                params.push(("page_token", value));
            }
            let path = Self::mailbox_path(grant, "messages", &params);
            let page = tokio::time::timeout_at(
                deadline,
                self.request_json(
                    settings,
                    &path,
                    None,
                    RequestOpts {
                        json_limit: Some(512 * 1024),
                        expected_success_status: Some(200),
                        ..Default::default()
                    },
                ),
            )
            .await
            .map_err(|_| NylasError::new("provider_unavailable", None))??;
            let rows = page["data"]
                .as_array()
                .filter(|rows| rows.len() <= 50)
                .ok_or_else(invalid)?;
            for message in rows {
                if message["thread_id"].as_str() != Some(thread_id)
                    || !archive_reply_grant_matches(message, grant)
                {
                    return Err(invalid());
                }
                let id = message["id"]
                    .as_str()
                    .filter(|id| valid_archive_ref(id))
                    .ok_or_else(invalid)?;
                let labels = message["folders"]
                    .as_array()
                    .ok_or_else(invalid)?
                    .iter()
                    .map(|l| {
                        l.as_str()
                            .filter(|s| valid_archive_ref(s))
                            .map(ToOwned::to_owned)
                            .ok_or_else(invalid)
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                if seen_ids.insert(id.to_owned()) {
                    messages.push((id.to_owned(), labels));
                }
            }
            let next = page
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty());
            match next {
                Some(next) if next.len() <= 8192 && cursors.insert(next.to_owned()) => {
                    cursor = Some(next.to_owned());
                }
                _ => break,
            }
        }
        let is_inbox = |f: &str| f == inbox || (gmail && f.eq_ignore_ascii_case("INBOX"));
        let is_isolated = |f: &str| {
            f.eq_ignore_ascii_case("TRASH")
                || f.eq_ignore_ascii_case("SPAM")
                || f.eq_ignore_ascii_case("JUNK")
        };
        if messages
            .iter()
            .any(|(_, labels)| labels.iter().any(|l| is_inbox(l) || is_isolated(l)))
        {
            return Ok(None);
        }
        let is_archived_non_gmail =
            |labels: &[String]| archive_folder.is_some_and(|arch| labels.iter().any(|l| l == arch));
        if !gmail
            && !messages
                .iter()
                .any(|(_, labels)| is_archived_non_gmail(labels))
        {
            return Ok(None);
        }
        let is_sent_or_draft = |labels: &[String]| {
            labels.iter().any(|l| {
                l.eq_ignore_ascii_case("SENT")
                    || l.eq_ignore_ascii_case("DRAFT")
                    || l.eq_ignore_ascii_case("DRAFTS")
            })
        };
        let is_draft = |labels: &[String]| {
            labels
                .iter()
                .any(|l| l.eq_ignore_ascii_case("DRAFT") || l.eq_ignore_ascii_case("DRAFTS"))
        };
        let candidate = if gmail {
            preferred_message_id
                .and_then(|pref| {
                    messages
                        .iter()
                        .find(|(id, labels)| id == pref && !is_sent_or_draft(labels))
                })
                .or_else(|| {
                    messages
                        .iter()
                        .rev()
                        .find(|(_, labels)| !is_sent_or_draft(labels))
                })
                .or_else(|| {
                    preferred_message_id.and_then(|pref| {
                        messages
                            .iter()
                            .find(|(id, labels)| id == pref && !is_draft(labels))
                    })
                })
                .or_else(|| messages.iter().rev().find(|(_, labels)| !is_draft(labels)))
        } else {
            preferred_message_id
                .and_then(|pref| {
                    messages.iter().find(|(id, labels)| {
                        id == pref && !is_sent_or_draft(labels) && is_archived_non_gmail(labels)
                    })
                })
                .or_else(|| {
                    messages.iter().rev().find(|(_, labels)| {
                        !is_sent_or_draft(labels) && is_archived_non_gmail(labels)
                    })
                })
                .or_else(|| {
                    preferred_message_id.and_then(|pref| {
                        messages.iter().find(|(id, labels)| {
                            id == pref && !is_draft(labels) && is_archived_non_gmail(labels)
                        })
                    })
                })
                .or_else(|| {
                    messages
                        .iter()
                        .rev()
                        .find(|(_, labels)| !is_draft(labels) && is_archived_non_gmail(labels))
                })
        };
        let Some((target_id, current_labels)) = candidate else {
            return Ok(None);
        };
        let mut next_folders: Vec<&str> = if gmail {
            current_labels
                .iter()
                .map(String::as_str)
                .filter(|l| !l.eq_ignore_ascii_case("SENT") && !is_inbox(l))
                .collect()
        } else {
            let arch = archive_folder.unwrap_or_default();
            current_labels
                .iter()
                .map(String::as_str)
                .filter(|l| *l != arch && !is_inbox(l))
                .collect()
        };
        next_folders.push(inbox);
        let encoded: String = url::form_urlencoded::byte_serialize(target_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("messages/{encoded}"), &[]);
        let body = serde_json::json!({ "folders": next_folders });
        let observed_at = Utc::now();
        let reply = tokio::time::timeout_at(
            deadline,
            self.request_json(
                settings,
                &path,
                Some(&body),
                RequestOpts {
                    method: Some(Method::PUT),
                    json_limit: Some(512 * 1024),
                    expected_success_status: Some(200),
                    ..Default::default()
                },
            ),
        )
        .await
        .map_err(|_| NylasError::new("provider_unavailable", None))??;
        let data = &reply["data"];
        let confirmed = data["id"].as_str() == Some(target_id.as_str())
            && data["thread_id"].as_str() == Some(thread_id)
            && archive_reply_grant_matches(data, grant)
            && data["folders"]
                .as_array()
                .is_some_and(|labels| labels.iter().any(|l| l.as_str().is_some_and(is_inbox)));
        if !confirmed {
            return Err(invalid());
        }
        Ok(Some((data.clone(), observed_at)))
    }

    async fn list_archive_candidates(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        inbox: &str,
        gmail: bool,
    ) -> Result<Vec<(String, Vec<String>)>, NylasError> {
        let invalid = || NylasError::new("invalid_response", None);
        let mut updates = Vec::new();
        let mut cursor = None;
        let mut cursors = HashSet::new();
        let mut message_ids = HashSet::new();
        loop {
            let mut params = vec![
                ("thread_id", thread_id),
                ("in", inbox),
                ("limit", "50"),
                ("select", "id,thread_id,grant_id,folders"),
            ];
            if let Some(value) = cursor.as_deref() {
                params.push(("page_token", value));
            }
            let path = Self::mailbox_path(grant, "messages", &params);
            let page = self
                .request_json(
                    settings,
                    &path,
                    None,
                    RequestOpts {
                        json_limit: Some(512 * 1024),
                        expected_success_status: Some(200),
                        ..Default::default()
                    },
                )
                .await?;
            let rows = page["data"]
                .as_array()
                .filter(|rows| rows.len() <= 50)
                .ok_or_else(invalid)?;
            for message in rows {
                if message["thread_id"].as_str() != Some(thread_id)
                    || !archive_reply_grant_matches(message, grant)
                {
                    return Err(invalid());
                }
                let id = message["id"]
                    .as_str()
                    .filter(|id| valid_archive_ref(id))
                    .ok_or_else(invalid)?;
                let labels = message["folders"].as_array().ok_or_else(invalid)?;
                let labels = labels
                    .iter()
                    .map(|label| {
                        label
                            .as_str()
                            .filter(|s| valid_archive_ref(s))
                            .map(ToOwned::to_owned)
                    })
                    .collect::<Option<Vec<_>>>()
                    .ok_or_else(invalid)?;
                if labels
                    .iter()
                    .any(|f| f == inbox || (gmail && f.eq_ignore_ascii_case("INBOX")))
                {
                    if !message_ids.insert(id.to_owned()) {
                        return Err(invalid());
                    }
                    updates.push((id.to_owned(), labels));
                }
            }
            match page.get("next_cursor") {
                None | Some(Value::Null) => break,
                Some(Value::String(token)) if token.is_empty() => break,
                Some(Value::String(token))
                    if token.len() <= 8192
                        && cursors.len() < 20
                        && cursors.insert(token.clone()) =>
                {
                    cursor = Some(token.clone())
                }
                _ => return Err(invalid()),
            }
        }
        Ok(updates)
    }

    pub async fn move_thread_to_folder(
        &self,
        settings: &NylasSettings,
        grant: &str,
        thread_id: &str,
        folder_id: &str,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(thread_id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("threads/{enc}"), &[]);
        let body = serde_json::json!({ "folders": [folder_id] });
        self.request_json(
            settings,
            &path,
            Some(&body),
            RequestOpts {
                method: Some(Method::PUT),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn mail_drafts(
        &self,
        settings: &NylasSettings,
        grant: &str,
        cursor: Option<&str>,
        local_key: Option<&str>,
    ) -> Result<Value, NylasError> {
        let mut params = vec![("limit", "25")];
        let pair = local_key.map(|key| format!("key1:getrich-draft:{key}"));
        if let Some(cursor) = cursor {
            params.push(("page_token", cursor));
        }
        if let Some(pair) = &pair {
            params.push(("metadata_pair", pair));
        }
        let path = Self::mailbox_path(grant, "drafts", &params);
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                json_limit: Some(8 * 1024 * 1024),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn mail_draft(
        &self,
        settings: &NylasSettings,
        grant: &str,
        id: &str,
    ) -> Result<Value, NylasError> {
        let id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("drafts/{id}"), &[]);
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                json_limit: Some(2 * 1024 * 1024),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn save_mail_draft(
        &self,
        settings: &NylasSettings,
        grant: &str,
        id: Option<&str>,
        input: &Value,
    ) -> Result<Value, NylasError> {
        let resource = id.map_or_else(
            || "drafts".to_string(),
            |id| {
                let id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
                format!("drafts/{id}")
            },
        );
        let path = Self::mailbox_path(grant, &resource, &[]);
        self.request_json(
            settings,
            &path,
            Some(input),
            RequestOpts {
                method: Some(if id.is_some() {
                    Method::PUT
                } else {
                    Method::POST
                }),
                json_limit: Some(2 * 1024 * 1024),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn discard_mail_draft(
        &self,
        settings: &NylasSettings,
        grant: &str,
        id: &str,
    ) -> Result<(), NylasError> {
        let id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
        let path = Self::mailbox_path(grant, &format!("drafts/{id}"), &[]);
        self.request_raw(
            settings,
            &path,
            None,
            RequestOpts {
                method: Some(Method::DELETE),
                ..Default::default()
            },
        )
        .await
        .map(|_| ())
    }

    /// Metadata lookup is a separate, side-effect-free request. Nylas does
    /// not allow combining metadata_pair with provider folder filters.
    pub async fn messages_by_send_marker(
        &self,
        settings: &NylasSettings,
        grant: &str,
        marker: &str,
    ) -> Result<Value, NylasError> {
        let pair = format!("key1:{marker}");
        let path = Self::mailbox_path(
            grant,
            "messages",
            &[
                ("metadata_pair", &pair),
                ("limit", "2"),
                ("select", "id,thread_id,grant_id,folders,metadata,date"),
            ],
        );
        self.request_json(
            settings,
            &path,
            None,
            RequestOpts {
                json_limit: Some(64 * 1024),
                sent_evidence_lookup: true,
                ..Default::default()
            },
        )
        .await
    }

    pub async fn admit_send<'a>(
        &'a self,
        settings: &'a NylasSettings,
        grant: &'a str,
    ) -> Result<NylasSendAdmission<'a>, NylasError> {
        let path = Self::mailbox_path(grant, "messages/send", &[]);
        let permits = self.acquire_request_permits(settings, &path).await?;
        Ok(NylasSendAdmission {
            client: self,
            settings,
            grant,
            _permits: permits,
        })
    }

    pub async fn send_message(
        &self,
        settings: &NylasSettings,
        grant: &str,
        body: &Value,
        idempotency_key: &str,
    ) -> Result<NylasSendReceipt, NylasError> {
        self.admit_send(settings, grant)
            .await?
            .send(body, idempotency_key)
            .await
    }

    async fn send_admitted_message(
        &self,
        settings: &NylasSettings,
        grant: &str,
        body: &Value,
        idempotency_key: &str,
    ) -> Result<NylasSendReceipt, NylasError> {
        let path = Self::mailbox_path(grant, "messages/send", &[]);
        let response = self
            .request_json(
                settings,
                &path,
                Some(body),
                RequestOpts {
                    idempotency_key: Some(idempotency_key),
                    limits_prepared: true,
                    expected_success_status: Some(200),
                    json_limit: Some(4 * 1024 * 1024),
                    ..Default::default()
                },
            )
            .await?;
        NylasSendReceipt::parse(&response, grant)
    }

    pub async fn contacts(
        &self,
        settings: &NylasSettings,
        grant: &str,
        email: &str,
        source: &str,
        page_token: Option<&str>,
    ) -> Result<Value, NylasError> {
        let mut params = vec![("email", email), ("source", source), ("limit", "50")];
        if let Some(pt) = page_token {
            params.push(("page_token", pt));
        }
        let path = Self::mailbox_path(grant, "contacts", &params);
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn contact_picture(
        &self,
        settings: &NylasSettings,
        grant: &str,
        contact_id: &str,
    ) -> Result<Value, NylasError> {
        let enc: String = url::form_urlencoded::byte_serialize(contact_id.as_bytes()).collect();
        let path = Self::mailbox_path(
            grant,
            &format!("contacts/{enc}"),
            &[("profile_picture", "true")],
        );
        self.request_json(settings, &path, None, RequestOpts::default())
            .await
    }

    pub async fn own_contact_picture(
        &self,
        settings: &NylasSettings,
        grant: &str,
        account_email: Option<&str>,
    ) -> Result<Value, NylasError> {
        let enc_grant: String = url::form_urlencoded::byte_serialize(grant.as_bytes()).collect();
        let res = self
            .request_json(
                settings,
                &format!("/v3/grants/{enc_grant}"),
                None,
                RequestOpts::default(),
            )
            .await?;
        let data = res.get("data");
        let is_google = data
            .and_then(|d| d.get("provider"))
            .and_then(|v| v.as_str())
            == Some("google");
        let email_matches = data
            .and_then(|d| d.get("email"))
            .and_then(|v| v.as_str())
            .zip(account_email)
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
        let user_id = data
            .and_then(|d| d.get("provider_user_id"))
            .and_then(|v| v.as_str())
            .filter(|s| DIGITS_RE.is_match(s));

        let (true, true, Some(uid)) = (is_google, email_matches, user_id) else {
            return Ok(Value::Object(Map::from_iter([(
                "data".to_string(),
                Value::Null,
            )])));
        };
        self.contact_picture(settings, grant, uid).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_test_origin_requires_explicit_test_mode_and_safe_host() {
        assert_eq!(resolve_isolated_test_nylas_origin(false, None), Ok(None));
        assert_eq!(
            resolve_isolated_test_nylas_origin(false, Some("http://127.0.0.1:9033")),
            Err("test_origin_forbidden")
        );
        assert_eq!(
            resolve_isolated_test_nylas_origin(true, Some("http://127.0.0.1:9033/")),
            Ok(Some("http://127.0.0.1:9033".to_string()))
        );
        assert_eq!(
            resolve_isolated_test_nylas_origin(true, Some("http://mock:9033")),
            Ok(Some("http://mock:9033".to_string()))
        );
        assert_eq!(
            resolve_isolated_test_nylas_origin(true, Some("https://evil.example.com")),
            Err("invalid_test_origin")
        );
    }

    #[tokio::test]
    async fn immediate_send_requires_http_200_and_consistent_mailbox() {
        use serde_json::json;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn round_trip(status: u16, body: Value) -> Result<NylasSendReceipt, NylasError> {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let root = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                loop {
                    let mut buf = [0u8; 1024];
                    let count = socket.read(&mut buf).await.unwrap();
                    assert!(count > 0 && request.len() < 4096);
                    request.extend_from_slice(&buf[..count]);
                    if request.ends_with(b"{}") {
                        break;
                    }
                }
                assert!(request.starts_with(b"POST /v3/grants/test-grant/messages/send "));
                let body = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
            });
            let config = NylasSettings {
                application_id: "fixture".into(),
                region: NylasRegion::Us,
                api_key: "test-only".into(),
                base_url_override: Some(root),
            };
            let result = NylasClient::new()
                .send_message(&config, "test-grant", &json!({}), "fixture-key")
                .await;
            server.await.unwrap();
            result
        }
        let valid = json!({"data":{"grant_id":"test-grant","id":"fixture-message","thread_id":"thread","object":"message"}});
        assert_eq!(
            round_trip(200, valid.clone()).await.unwrap().message_id,
            "fixture-message"
        );
        for (status, body) in [
            (202, valid.clone()),
            (201, valid),
            (200, json!({"data":{"id":"message","grant_id":"other"}})),
            (200, json!({"data":{"id":"message","object":"draft"}})),
            (
                200,
                json!({"data":{"id":"message"},"error":{"type":"fixture"}}),
            ),
            (200, json!({"data":{"id":"message","send_at":1700000000}})),
            (
                200,
                json!({"data":{"id":"message","schedule_id":"provider-scheduled"}}),
            ),
            (200, json!({"data":{"id":"\n"}})),
            (200, json!({"data":{"id":"message","thread_id":5}})),
        ] {
            assert_eq!(
                round_trip(status, body).await.unwrap_err().code,
                "invalid_response"
            );
        }
        assert_eq!(
            round_trip(200, json!({"data":{"id":"message"}}))
                .await
                .unwrap()
                .thread_id,
            None
        );
    }

    #[test]
    fn nylas_settings_debug_redacts_api_key() {
        let settings = NylasSettings {
            application_id: "app-1".into(),
            region: NylasRegion::Us,
            api_key: "secret-api-key-value".into(),
            base_url_override: None,
        };
        let rendered = format!("{settings:?}");
        assert!(!rendered.contains("secret-api-key-value"));
        assert!(rendered.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn folder_role_cache_coalesces_concurrent_misses_isolates_mailboxes_and_handles_429() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let return_429 = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let calls_srv = calls.clone();
        let flag_429 = return_429.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let calls_srv = calls_srv.clone();
                let flag_429 = flag_429.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let count = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    let (status, body) = if flag_429.load(Ordering::SeqCst) {
                        (
                            "429 Too Many Requests",
                            serde_json::json!({"error":{"type":"rate_limit","message":"slow down"}}).to_string(),
                        )
                    } else if req.contains("grant-b") {
                        (
                            "200 OK",
                            serde_json::json!({"data":[{"id":"b-inbox","attributes":["\\Inbox"]},{"id":"b-archive","attributes":["\\Archive"]}]}).to_string(),
                        )
                    } else {
                        // Small delay to ensure concurrent callers overlap in flight.
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        (
                            "200 OK",
                            serde_json::json!({"data":[{"id":format!("a-inbox-{count}"),"attributes":["\\Inbox"]},{"id":"a-archive","attributes":["\\Archive"]}]}).to_string(),
                        )
                    };
                    let reply = format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(reply.as_bytes()).await;
                });
            }
        });

        let client = NylasClient::new();
        let settings = NylasSettings {
            application_id: "app-folder-test".into(),
            region: NylasRegion::Us,
            api_key: "secret-key".into(),
            base_url_override: Some(format!("http://{addr}")),
        };

        // 1. 10 concurrent misses for grant-a must coalesce into 1 HTTP call.
        let futs = (0..10).map(|_| client.cached_folder_roles(&settings, "grant-a", false));
        let results = futures::future::join_all(futs).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for res in results {
            let entries = res.unwrap();
            assert_eq!(
                NylasClient::find_folder_id_in_entries(&entries, "inbox").as_deref(),
                Some("a-inbox-1")
            );
        }

        // 2. Repeated hot reads for grant-a make 0 additional HTTP calls.
        for _ in 0..5 {
            let entries = client
                .cached_folder_roles(&settings, "grant-a", false)
                .await
                .unwrap();
            assert_eq!(
                NylasClient::find_folder_id_in_entries(&entries, "archive").as_deref(),
                Some("a-archive")
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // 3. Second mailbox grant-b does not cross-contaminate grant-a.
        let b_entries = client
            .cached_folder_roles(&settings, "grant-b", false)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            NylasClient::find_folder_id_in_entries(&b_entries, "inbox").as_deref(),
            Some("b-inbox")
        );

        // 4. Invalidation (rename / re-auth) forces fresh fetch without touching grant-b.
        client.invalidate_folder_cache(&settings.application_id, settings.region_str(), "grant-a");
        let refreshed = client
            .cached_folder_roles(&settings, "grant-a", false)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            NylasClient::find_folder_id_in_entries(&refreshed, "inbox").as_deref(),
            Some("a-inbox-3")
        );

        // 5. 429 on uncached mailbox returns error instead of guessing.
        return_429.store(true, Ordering::SeqCst);
        let err = client
            .cached_folder_roles(&settings, "grant-429", false)
            .await
            .unwrap_err();
        assert_eq!(err.code, "provider_limit");
    }

    #[tokio::test]
    async fn mailbox_capacity_wait_does_not_hold_application_slots() {
        let client = NylasClient::new();
        let settings = NylasSettings {
            application_id: "fixture-capacity".into(),
            api_key: "fixture".into(),
            region: NylasRegion::Us,
            base_url_override: None,
        };
        let mut occupied = Vec::new();
        for _ in 0..NYLAS_MAX_CONCURRENT_PER_MAILBOX {
            occupied.push(client.admit_send(&settings, "busy").await.unwrap());
        }
        let independent_client = NylasClient::new();
        let mut queued = Vec::new();
        for _ in 0..NYLAS_MAX_CONCURRENT_PER_APP {
            let mut pending = Box::pin(independent_client.admit_send(&settings, "busy"));
            assert!(futures::poll!(pending.as_mut()).is_pending());
            queued.push(pending);
        }
        let other =
            tokio::time::timeout(Duration::from_secs(1), client.admit_send(&settings, "free"))
                .await
                .expect("mailbox with available capacity must bypass same-mailbox waiters")
                .unwrap();
        let app = client
            .rate_limiter
            .app_slot(&settings.application_id, settings.effective_origin());
        assert_eq!(
            app.semaphore.available_permits(),
            NYLAS_MAX_CONCURRENT_PER_APP - NYLAS_MAX_CONCURRENT_PER_MAILBOX - 1
        );
        drop((queued, occupied, other));
        assert_eq!(
            app.semaphore.available_permits(),
            NYLAS_MAX_CONCURRENT_PER_APP
        );
    }

    #[tokio::test]
    async fn rate_limiter_caps_per_mailbox_concurrency_and_paces_requests() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));

        let active_srv = active.clone();
        let peak_srv = peak.clone();
        let calls_srv = calls.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let active_srv = active_srv.clone();
                let peak_srv = peak_srv.clone();
                let calls_srv = calls_srv.clone();
                tokio::spawn(async move {
                    let cur = active_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    peak_srv.fetch_max(cur, Ordering::SeqCst);
                    let mut buf = [0u8; 4096];
                    let _ = socket.read(&mut buf).await;
                    calls_srv.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    let body = serde_json::json!({"data":[]}).to_string();
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(reply.as_bytes()).await;
                    active_srv.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });

        let client = NylasClient::new();
        let settings = NylasSettings {
            application_id: "app-rate-test".into(),
            region: NylasRegion::Us,
            api_key: "secret-key".into(),
            base_url_override: Some(format!("http://{addr}")),
        };

        // 12 concurrent requests on one mailbox must stay <= NYLAS_MAX_CONCURRENT_PER_MAILBOX (3)
        // and be paced by NYLAS_MIN_INTERVAL_PER_MAILBOX.
        let started = Instant::now();
        let independent_client = NylasClient::new();
        let futs = (0..12).map(|i| {
            let client = if i % 2 == 0 {
                &client
            } else {
                &independent_client
            };
            client.folders(&settings, "grant-burst", None)
        });
        let results = futures::future::join_all(futs).await;
        for res in results {
            res.unwrap();
        }
        assert_eq!(calls.load(Ordering::SeqCst), 12);
        assert!(
            peak.load(Ordering::SeqCst) <= NYLAS_MAX_CONCURRENT_PER_MAILBOX,
            "peak concurrency {} exceeded limit {}",
            peak.load(Ordering::SeqCst),
            NYLAS_MAX_CONCURRENT_PER_MAILBOX
        );
        assert!(
            started.elapsed() >= NYLAS_MIN_INTERVAL_PER_MAILBOX * 5,
            "expected paced burst, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn shared_cooldown_blocks_other_clients_before_network_and_recovers() {
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let limited_calls = Arc::new(AtomicUsize::new(0));
        let healthy_calls = Arc::new(AtomicUsize::new(0));
        let counts = (limited_calls.clone(), healthy_calls.clone());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0; 4096];
                let size = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..size]);
                let limited = request.starts_with("GET /v3/grants/limited/");
                let first = if limited {
                    counts.0.fetch_add(1, Ordering::SeqCst) == 0
                } else {
                    counts.1.fetch_add(1, Ordering::SeqCst);
                    false
                };
                let (status, headers, body) = if request.starts_with("GET /v3/grants/typed-rate/") {
                    (
                        "403 Forbidden",
                        "Retry-After: 2\r\n",
                        r#"{"error":{"type":"rate_limit_error"}}"#,
                    )
                } else if request.starts_with("GET /v3/grants/auth/") {
                    ("403 Forbidden", "", r#"{"error":{"type":"access_denied"}}"#)
                } else if first {
                    (
                        "429 Too Many Requests",
                        "Retry-After: 1\r\nNylas-Gmail-Quota-Usage: 65\r\nNylas-Provider-Request-Count: 2\r\n",
                        r#"{"error":{"type":"rate_limit_error","provider_error":{"code":403}}}"#,
                    )
                } else {
                    ("200 OK", "", r#"{"data":[]}"#)
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let settings = NylasSettings {
            application_id: "app-cooldown-test".into(),
            region: NylasRegion::Us,
            api_key: "fixture".into(),
            base_url_override: Some(format!("http://{addr}")),
        };
        let client = NylasClient::new();
        let other = NylasClient::new();
        let first = client
            .folders(&settings, "limited", None)
            .await
            .unwrap_err();
        assert_eq!(first.code, "provider_limit");
        assert_eq!(first.retry_after.as_deref(), Some("1"));
        let gated = other.folders(&settings, "limited", None).await.unwrap_err();
        assert_eq!(gated.code, "provider_limit");
        assert_eq!(gated.retry_after.as_deref(), Some("1"));
        // The send fence must not even be reached by an admission blocked
        // by another independent client's 429.
        assert!(matches!(other.admit_send(&settings, "limited").await,
            Err(error) if error.code == "provider_limit"));
        assert_eq!(limited_calls.load(Ordering::SeqCst), 1);
        other.folders(&settings, "healthy", None).await.unwrap();
        assert_eq!(healthy_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            other
                .folders(&settings, "typed-rate", None)
                .await
                .unwrap_err()
                .code,
            "provider_limit"
        );
        assert_eq!(
            other
                .folders(&settings, "auth", None)
                .await
                .unwrap_err()
                .code,
            "provider_auth"
        );
        tokio::time::sleep(Duration::from_millis(1100)).await;
        other.folders(&settings, "limited", None).await.unwrap();
        assert_eq!(limited_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn cooldown_respects_provider_deadline_and_safe_diagnostics() {
        let now = Utc::now().with_timezone(&Utc);
        assert_eq!(
            nylas_cooldown_deadline(Some("120"), now),
            now + chrono::Duration::seconds(120)
        );
        assert_eq!(
            nylas_cooldown_deadline(None, now),
            now + chrono::Duration::seconds(15)
        );
        let date = (now + chrono::Duration::seconds(120)).to_rfc2822();
        assert!(nylas_cooldown_deadline(Some(&date), now) > now + chrono::Duration::seconds(118));
        assert_eq!(
            safe_nylas_rate_limit_type(
                &serde_json::json!({"error":{"type":"nylas_rate_limit_exceeded"}})
            ),
            "nylas_rate_limit_exceeded"
        );
        assert_eq!(
            safe_nylas_rate_limit_type(
                &serde_json::json!({"error":{"type":"private arbitrary content"}})
            ),
            "unknown_rate_limit"
        );
        let slot = RateLimitSlot::new(1);
        slot.pause_until(now + chrono::Duration::seconds(120));
        slot.pause_until(now + chrono::Duration::seconds(15));
        assert_eq!(slot.remaining(now), Some(120));
        let app = RateLimitSlot::new(1);
        assert!(check_nylas_cooldown(&app, None).is_ok());
        app.pause_until(now + chrono::Duration::seconds(120));
        assert!(
            matches!(check_nylas_cooldown(&app, None), Err(error) if error.code == "provider_limit")
        );
    }
}
