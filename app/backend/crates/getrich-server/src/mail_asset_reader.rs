use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tokio::sync::watch;
use uuid::Uuid;

use crate::gmail_mail_ops::fetch_attachment_bytes;
use crate::state::AppState;
use getrich_db::gmail::StoredGmailAccount;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AssetReadPurpose {
    InlineBody,
    AttachmentDownload,
    PdfPreview,
    Thumbnail,
    Forward,
}

impl AssetReadPurpose {
    pub fn default_max_bytes(self) -> usize {
        match self {
            Self::InlineBody => 1024 * 1024,
            Self::Forward => getrich_core::contracts::MAIL_SEND_MAX_RAW_BYTES,
            Self::PdfPreview => 16 * 1024 * 1024,
            Self::Thumbnail | Self::AttachmentDownload => 32 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailAssetReadError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

impl MailAssetReadError {
    pub fn new(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
        }
    }
}

pub fn compute_part_source_revision(
    part_ref: &str,
    mime: &str,
    byte_size: Option<u64>,
    cid: Option<&str>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(part_ref.as_bytes());
    hasher.update(b"\0");
    hasher.update(mime.as_bytes());
    hasher.update(b"\0");
    hasher.update(byte_size.unwrap_or(0).to_le_bytes());
    if let Some(c) = cid {
        hasher.update(b"\0");
        hasher.update(c.as_bytes());
    }
    let digest = hex::encode(hasher.finalize());
    format!("r_{}_{}", &digest[..16], byte_size.unwrap_or(0))
}

#[derive(Debug, Clone)]
pub struct MailAssetCacheKey {
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub auth_generation: i64,
    pub asset_id: Option<Uuid>,
    pub external_message_id: String,
    pub part_ref: String,
    pub cid: Option<String>,
    pub source_revision: String,
    pub is_inline_only: bool,
}

#[async_trait::async_trait]
pub trait MailAssetCachePort: Send + Sync {
    async fn get_original(&self, _key: &MailAssetCacheKey) -> Option<Vec<u8>> {
        None
    }

    async fn put_original_async(
        &self,
        _key: MailAssetCacheKey,
        _mime: String,
        _bytes: Arc<Vec<u8>>,
    ) {
    }

    async fn invalidate_asset(&self, _workspace_id: Uuid, _account_id: Uuid, _asset_id: Uuid) {}

    fn avatar_cache_enabled(&self) -> bool {
        false
    }
    async fn get_avatar(&self, _account_id: Uuid, _digest: &str) -> Option<Vec<u8>> {
        None
    }
    async fn put_avatar(&self, _account_id: Uuid, _digest: &str, _bytes: &[u8]) {}
}

pub struct NoopMailAssetCache;

#[async_trait::async_trait]
impl MailAssetCachePort for NoopMailAssetCache {}

static CACHE_PORT: OnceLock<Arc<dyn MailAssetCachePort>> = OnceLock::new();
static FLIGHT_COORDINATOR: OnceLock<Arc<MailAssetFlightCoordinator>> = OnceLock::new();

pub fn mail_asset_cache() -> Arc<dyn MailAssetCachePort> {
    CACHE_PORT
        .get_or_init(|| Arc::new(NoopMailAssetCache))
        .clone()
}

pub fn set_mail_asset_cache(
    cache: Arc<dyn MailAssetCachePort>,
) -> Result<(), Arc<dyn MailAssetCachePort>> {
    CACHE_PORT.set(cache)
}

pub fn mail_asset_flights() -> Arc<MailAssetFlightCoordinator> {
    FLIGHT_COORDINATOR
        .get_or_init(|| Arc::new(MailAssetFlightCoordinator::new()))
        .clone()
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FlightKey {
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub auth_generation: i64,
    pub external_message_id: String,
    pub part_ref: String,
    pub source_revision: String,
}

type FlightOutcome = Result<Arc<Vec<u8>>, MailAssetReadError>;

struct ActiveFlight {
    rx: watch::Receiver<Option<FlightOutcome>>,
    waiters: usize,
    abort_handle: Option<tokio::task::AbortHandle>,
}

pub struct MailAssetFlightCoordinator {
    flights: StdMutex<HashMap<FlightKey, ActiveFlight>>,
}

impl Default for MailAssetFlightCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl MailAssetFlightCoordinator {
    pub fn new() -> Self {
        Self {
            flights: StdMutex::new(HashMap::new()),
        }
    }

    /// Deduplicate concurrent reads of the same `(workspace, account, auth_generation, message, part, revision)`.
    /// Cancelling one caller only drops its waiter; the underlying upstream task aborts only when the last waiter leaves.
    pub async fn run_shared<F, Fut>(&self, key: FlightKey, loader: F) -> FlightOutcome
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = FlightOutcome> + Send + 'static,
    {
        let mut rx = {
            let mut guard = self.flights.lock().expect("flight mutex poisoned");
            if let Some(existing) = guard.get_mut(&key) {
                existing.waiters += 1;
                existing.rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                let coordinator_key = key.clone();
                let handle = tokio::spawn(async move {
                    let result = loader().await;
                    let _ = tx.send(Some(result));
                });
                guard.insert(
                    coordinator_key,
                    ActiveFlight {
                        rx: rx.clone(),
                        waiters: 1,
                        abort_handle: Some(handle.abort_handle()),
                    },
                );
                rx
            }
        };

        struct WaiterGuard<'a> {
            coordinator: &'a MailAssetFlightCoordinator,
            key: FlightKey,
        }
        impl Drop for WaiterGuard<'_> {
            fn drop(&mut self) {
                let mut guard = self
                    .coordinator
                    .flights
                    .lock()
                    .expect("flight mutex poisoned");
                if let Some(entry) = guard.get_mut(&self.key) {
                    entry.waiters = entry.waiters.saturating_sub(1);
                    if entry.waiters == 0 {
                        if let Some(abort) = entry.abort_handle.take() {
                            abort.abort();
                        }
                        guard.remove(&self.key);
                    }
                }
            }
        }

        let _waiter_guard = WaiterGuard {
            coordinator: self,
            key: key.clone(),
        };

        loop {
            if let Some(outcome) = rx.borrow().clone() {
                return outcome;
            }
            if rx.changed().await.is_err() {
                return Err(MailAssetReadError::new(
                    "provider_unavailable",
                    "Asset read task terminated before producing a result",
                    true,
                ));
            }
        }
    }
}

/// Decode percent-encoding once without turning `+` into space (RFC 2392 CID semantics).
pub fn decode_cid_reference_once(raw: &str) -> String {
    let trimmed = raw.trim();
    let unwrapped = trimmed
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(trimmed)
        .trim();
    let bytes = unwrapped.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    let decoded = String::from_utf8_lossy(&out);
    decoded
        .trim()
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(decoded.trim())
        .trim()
        .to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn normalize_header_cid(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CidLookupError {
    NotFound,
    Ambiguous,
}

/// Match a requested `cid:` reference against candidate MIME parts in the same message:
/// 1) Exact match after single percent-decoding (preserving `+`).
/// 2) If none exact, unique case-insensitive match. Ambiguous matches fail closed.
pub fn resolve_cid_candidate<'a, T>(
    candidates: impl IntoIterator<Item = (&'a str, T)>,
    requested_cid: &str,
) -> Result<T, CidLookupError> {
    let target = decode_cid_reference_once(requested_cid);
    if target.is_empty() {
        return Err(CidLookupError::NotFound);
    }
    let mut exact: Vec<T> = Vec::new();
    let mut ci: Vec<T> = Vec::new();
    for (raw_header_cid, item) in candidates {
        let normalized = normalize_header_cid(raw_header_cid);
        if normalized.is_empty() {
            continue;
        }
        if normalized == target {
            exact.push(item);
        } else if exact.is_empty() && normalized.eq_ignore_ascii_case(&target) {
            ci.push(item);
        }
    }
    if exact.len() == 1 {
        return Ok(exact.into_iter().next().expect("checked len == 1"));
    }
    if exact.len() > 1 {
        return Err(CidLookupError::Ambiguous);
    }
    if ci.len() == 1 {
        return Ok(ci.into_iter().next().expect("checked len == 1"));
    }
    if ci.len() > 1 {
        return Err(CidLookupError::Ambiguous);
    }
    Err(CidLookupError::NotFound)
}

pub fn validate_asset_bytes(
    purpose: AssetReadPurpose,
    mime: &str,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), MailAssetReadError> {
    if bytes.len() > max_bytes {
        return Err(MailAssetReadError::new(
            "mail_size_limit",
            "Attachment exceeds caller size limit",
            false,
        ));
    }
    match purpose {
        AssetReadPurpose::InlineBody | AssetReadPurpose::Thumbnail => {
            if !validate_image_magic_bytes(mime, bytes) {
                return Err(MailAssetReadError::new(
                    "invalid_response",
                    "Image bytes failed magic header verification",
                    false,
                ));
            }
        }
        AssetReadPurpose::PdfPreview => {
            if !bytes.starts_with(b"%PDF-") {
                return Err(MailAssetReadError::new(
                    "attachment_preview_unavailable",
                    "PDF preview failed %PDF- signature check",
                    false,
                ));
            }
        }
        AssetReadPurpose::Forward => {
            if mime.starts_with("image/") && !validate_image_magic_bytes(mime, bytes) {
                return Err(MailAssetReadError::new(
                    "invalid_response",
                    "Forwarded inline image failed magic header verification",
                    false,
                ));
            }
        }
        AssetReadPurpose::AttachmentDownload => {}
    }
    Ok(())
}

pub fn validate_image_magic_bytes(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn read_mail_asset_bytes(
    state: &Arc<AppState>,
    account: &StoredGmailAccount,
    workspace_id: Uuid,
    account_uuid: Uuid,
    auth_generation: i64,
    external_message_id: &str,
    part_ref: &str,
    cid: Option<&str>,
    source_revision: &str,
    mime: &str,
    is_inline_only: bool,
    purpose: AssetReadPurpose,
    max_bytes: usize,
) -> Result<Arc<Vec<u8>>, MailAssetReadError> {
    let flight_key = FlightKey {
        workspace_id,
        account_id: account_uuid,
        auth_generation,
        external_message_id: external_message_id.to_string(),
        part_ref: part_ref.to_string(),
        source_revision: source_revision.to_string(),
    };

    let state_clone = Arc::clone(state);
    let account_clone = account.clone();
    let ext_msg_id = external_message_id.to_string();
    let part_id = part_ref.to_string();
    let cid_owned = cid.map(ToString::to_string);
    let rev_owned = source_revision.to_string();
    let mime_owned = mime.to_string();

    let bytes = mail_asset_flights()
        .run_shared(flight_key, move || async move {
            let cache = mail_asset_cache();
            let cache_key = MailAssetCacheKey {
                workspace_id,
                account_id: account_uuid,
                auth_generation,
                asset_id: None,
                external_message_id: ext_msg_id.clone(),
                part_ref: part_id.clone(),
                cid: cid_owned.clone(),
                source_revision: rev_owned.clone(),
                is_inline_only,
            };
            if let Some(cached) = cache.get_original(&cache_key).await
                && validate_asset_bytes(
                    AssetReadPurpose::AttachmentDownload,
                    &mime_owned,
                    &cached,
                    32 * 1024 * 1024,
                )
                .is_ok()
            {
                return Ok(Arc::new(cached));
            }

            let fetched = fetch_attachment_bytes(
                &state_clone,
                &account_clone,
                workspace_id,
                account_uuid,
                auth_generation,
                &ext_msg_id,
                &part_id,
            )
            .await
            .map_err(|err| {
                let retryable = matches!(
                    err.kind,
                    getrich_integrations::gmail::types::GmailErrorKind::RateLimited
                        | getrich_integrations::gmail::types::GmailErrorKind::Unavailable
                        | getrich_integrations::gmail::types::GmailErrorKind::TransportTimeout
                );
                MailAssetReadError::new(err.code, err.message, retryable)
            })?;
            let shared = Arc::new(fetched);
            if validate_asset_bytes(purpose, &mime_owned, &shared, max_bytes).is_ok() {
                let shared_for_put = Arc::clone(&shared);
                tokio::spawn(async move {
                    cache
                        .put_original_async(cache_key, mime_owned, shared_for_put)
                        .await;
                });
            }
            Ok(shared)
        })
        .await;

    let bytes = bytes?;
    validate_asset_bytes(purpose, mime, &bytes, max_bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn cid_decoding_preserves_plus_and_rejects_ambiguity() {
        assert_eq!(
            decode_cid_reference_once("<img%2B1@test.com>"),
            "img+1@test.com"
        );
        assert_eq!(
            resolve_cid_candidate(
                vec![("img+1@test.com", 1), ("other@test.com", 2)],
                "img%2B1@test.com"
            ),
            Ok(1)
        );
        assert_eq!(
            resolve_cid_candidate(vec![("Logo@Test.com", 1)], "logo@test.com"),
            Ok(1)
        );
        assert_eq!(
            resolve_cid_candidate(
                vec![("Logo@Test.com", 1), ("logo@test.com", 2)],
                "LOGO@test.com"
            ),
            Err(CidLookupError::Ambiguous)
        );
    }

    #[tokio::test]
    async fn concurrent_reads_coalesce_and_respect_caller_limits() {
        let coordinator = Arc::new(MailAssetFlightCoordinator::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let key = FlightKey {
            workspace_id: Uuid::new_v4(),
            account_id: Uuid::new_v4(),
            auth_generation: 1,
            external_message_id: "msg-1".to_string(),
            part_ref: "part-1".to_string(),
            source_revision: "rev-1".to_string(),
        };

        let mut handles = Vec::new();
        for _ in 0..10 {
            let coord = Arc::clone(&coordinator);
            let k = key.clone();
            let c = Arc::clone(&calls);
            handles.push(tokio::spawn(async move {
                coord
                    .run_shared(k, move || async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                        let mut data = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
                        data.resize(1_500_000, 0);
                        Ok(Arc::new(data))
                    })
                    .await
            }));
        }

        let mut results = Vec::new();
        for h in handles {
            results.push(h.await.unwrap().unwrap());
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(results.len(), 10);

        // Forward (2.1 MiB) succeeds, while InlineBody (1 MiB) rejects the same cached bytes.
        assert!(
            validate_asset_bytes(
                AssetReadPurpose::Forward,
                "image/png",
                &results[0],
                AssetReadPurpose::Forward.default_max_bytes()
            )
            .is_ok()
        );
        assert!(
            validate_asset_bytes(
                AssetReadPurpose::InlineBody,
                "image/png",
                &results[0],
                AssetReadPurpose::InlineBody.default_max_bytes()
            )
            .is_err()
        );
    }
}
