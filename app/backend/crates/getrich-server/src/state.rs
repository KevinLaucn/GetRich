use getrich_agent::policy::AgentExecutionPolicy;
use getrich_agent::registry::ProviderRegistry;
use getrich_agent::runtime::AgentRuntime;
use getrich_core::agent::CODEX_PROVIDER_ID;
pub use getrich_core::contracts::NotificationClient as NotificationSurface;
use getrich_core::contracts::{ForegroundMailEvent, WorkspaceNotificationEvent};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::agent::AgentStore;
use getrich_db::crm::CrmStore;
use getrich_db::frankfurter::FrankfurterStore;
use getrich_db::gmail::PostgresGmailStore;
use getrich_db::labels::WorkspaceLabelStore;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::mail_translation::MailTranslationStore;
use getrich_db::notifications::UnifiedNotificationStore;
use getrich_db::push::MailPushStore;
use getrich_db::tasks::TaskStore;
use getrich_infra::{CacheKeyBuilder, InfraRuntime, InfraSignal};
use getrich_integrations::codex::CodexRuntimeManager;
use getrich_integrations::gmail::GmailClient;
use getrich_integrations::web_push::VapidConfig;
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use uuid::Uuid;

use crate::auth::SharedSessionStore;
use crate::config::AppConfig;
use crate::gmail_auth::GmailTokenManager;
use crate::integration_settings::IntegrationAdministration;

#[derive(Debug, Clone)]
pub enum HandleEntry {
    Thread {
        scope: String,
        provider_id: String,
        expires_ms: i64,
    },
    Message {
        scope: String,
        provider_id: String,
        provider_thread: String,
        expires_ms: i64,
    },
    Page {
        kind: String,
        scope: String,
        thread: Option<String>,
        folder: Option<String>,
        page_token: Option<String>,
        before_sort_at: Option<i64>,
        before_local_id: Option<String>,
        expires_ms: i64,
    },
}

impl HandleEntry {
    pub fn expires_ms(&self) -> i64 {
        match self {
            Self::Thread { expires_ms, .. }
            | Self::Message { expires_ms, .. }
            | Self::Page { expires_ms, .. } => *expires_ms,
        }
    }
}

const MAX_HANDLE_ENTRIES: usize = 4096;

#[derive(Debug, Clone)]
struct StoredHandle {
    entry: HandleEntry,
    last_used_ms: i64,
    seq: u64,
}

pub struct HandleStore {
    entries: std::sync::Mutex<HashMap<String, StoredHandle>>,
    seq: AtomicU64,
}

impl Default for HandleStore {
    fn default() -> Self {
        Self {
            entries: std::sync::Mutex::new(HashMap::new()),
            seq: AtomicU64::new(0),
        }
    }
}

impl HandleStore {
    pub fn insert(&self, id: String, entry: HandleEntry, now_ms: i64) -> String {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|_, stored| stored.entry.expires_ms() >= now_ms);
        if entries.len() >= MAX_HANDLE_ENTRIES
            && !entries.contains_key(&id)
            && let Some(lru_key) = entries
                .iter()
                .min_by_key(|(_, stored)| (stored.last_used_ms, stored.seq))
                .map(|(key, _)| key.clone())
        {
            entries.remove(&lru_key);
        }
        entries.insert(
            id.clone(),
            StoredHandle {
                entry,
                last_used_ms: now_ms,
                seq,
            },
        );
        id
    }

    pub fn get(&self, id: &str, now_ms: i64) -> Option<HandleEntry> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let mut entries = self.entries.lock().unwrap();
        let expired = entries
            .get(id)
            .is_some_and(|stored| stored.entry.expires_ms() < now_ms);
        if expired {
            entries.remove(id);
            return None;
        }
        if let Some(stored) = entries.get_mut(id) {
            stored.last_used_ms = now_ms;
            stored.seq = seq;
            return Some(stored.entry.clone());
        }
        None
    }
}

const MAX_PICTURE_CACHE_ENTRIES: usize = 2048;
// Domain illustrations hold small raster data rather than just a URL.
const MAX_BRAND_CACHE_ENTRIES: usize = 128;
const PICTURE_POSITIVE_TTL_MS: i64 = 6 * 3600 * 1000;
const PICTURE_NEGATIVE_TTL_MS: i64 = 5 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PictureCacheKey {
    pub provider: &'static str,
    pub config_scope: String,
    pub account_id: String,
    pub email: String,
}

#[derive(Debug, Clone)]
struct PictureCacheEntry {
    url: Option<String>,
    expires_ms: i64,
    last_used_ms: i64,
    seq: u64,
}

const MAX_PICTURE_IN_FLIGHT: usize = 256;
const PICTURE_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(12);

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum PictureCacheError {
    #[error("picture lookup concurrency limit reached")]
    AtCapacity,
    #[error("optional avatar permission unavailable")]
    UnavailableScope,
    #[error("picture lookup failed upstream")]
    Upstream,
    #[error("picture lookup cancelled")]
    Cancelled,
    #[error("timed out waiting for picture lookup")]
    WaitTimeout,
}

type PictureResult = Result<Option<String>, PictureCacheError>;
type PictureWaiter = Arc<watch::Sender<Option<PictureResult>>>;

struct InFlightGuard<'a> {
    in_flight: &'a std::sync::Mutex<HashMap<PictureCacheKey, PictureWaiter>>,
    key: Option<PictureCacheKey>,
    tx: PictureWaiter,
}

impl<'a> InFlightGuard<'a> {
    fn finish(&mut self, value: PictureResult) {
        if let Some(key) = self.key.take() {
            let mut map = self.in_flight.lock().unwrap();
            if map.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, &self.tx)) {
                map.remove(&key);
            }
        }
        let _ = self.tx.send(Some(value));
    }
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if self.key.is_some() {
            self.finish(Err(PictureCacheError::Cancelled));
        }
    }
}

pub struct PictureCache {
    entries: std::sync::Mutex<HashMap<PictureCacheKey, PictureCacheEntry>>,
    in_flight: std::sync::Mutex<HashMap<PictureCacheKey, PictureWaiter>>,
    seq: AtomicU64,
    generation: AtomicU64,
}

impl Default for PictureCache {
    fn default() -> Self {
        Self {
            entries: std::sync::Mutex::new(HashMap::new()),
            in_flight: std::sync::Mutex::new(HashMap::new()),
            seq: AtomicU64::new(0),
            generation: AtomicU64::new(0),
        }
    }
}

impl PictureCache {
    pub fn get_fresh(&self, key: &PictureCacheKey, now_ms: i64) -> Option<Option<String>> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let mut entries = self.entries.lock().unwrap();
        if entries
            .get(key)
            .is_some_and(|entry| entry.expires_ms <= now_ms)
        {
            entries.remove(key);
            return None;
        }
        if let Some(entry) = entries.get_mut(key) {
            entry.last_used_ms = now_ms;
            entry.seq = seq;
            return Some(entry.url.clone());
        }
        None
    }

    pub fn invalidate_all(&self) {
        self.generation.fetch_add(1, Ordering::Release);
        self.entries.lock().unwrap().clear();
    }

    pub fn invalidate_account(&self, provider: &str, account_id: &str) {
        self.generation.fetch_add(1, Ordering::Release);
        self.entries
            .lock()
            .unwrap()
            .retain(|key, _| !(key.provider == provider && key.account_id == account_id));
    }

    fn insert(&self, key: PictureCacheKey, url: Option<String>, now_ms: i64) {
        let ttl = if let Some(ref raw_url) = url {
            let max_exp = now_ms + PICTURE_POSITIVE_TTL_MS;
            parse_url_expiry_ms(raw_url)
                .map(|exp| exp.min(max_exp))
                .unwrap_or(max_exp)
        } else {
            now_ms + PICTURE_NEGATIVE_TTL_MS
        };
        if ttl <= now_ms {
            return;
        }
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|_, entry| entry.expires_ms > now_ms);
        if key.provider == "brand"
            && !entries.contains_key(&key)
            && entries.keys().filter(|key| key.provider == "brand").count()
                >= MAX_BRAND_CACHE_ENTRIES
            && let Some(lru_key) = entries
                .iter()
                .filter(|(key, _)| key.provider == "brand")
                .min_by_key(|(_, entry)| (entry.last_used_ms, entry.seq))
                .map(|(key, _)| key.clone())
        {
            entries.remove(&lru_key);
        }
        if entries.len() >= MAX_PICTURE_CACHE_ENTRIES
            && !entries.contains_key(&key)
            && let Some(lru_key) = entries
                .iter()
                .min_by_key(|(_, entry)| (entry.last_used_ms, entry.seq))
                .map(|(k, _)| k.clone())
        {
            entries.remove(&lru_key);
        }
        entries.insert(
            key,
            PictureCacheEntry {
                url,
                expires_ms: ttl,
                last_used_ms: now_ms,
                seq,
            },
        );
    }

    pub async fn lookup_or_fetch<F, Fut>(
        &self,
        key: PictureCacheKey,
        now_ms: i64,
        fetcher: F,
    ) -> PictureResult
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = PictureResult>,
    {
        if let Some(cached) = self.get_fresh(&key, now_ms) {
            return Ok(cached);
        }
        let start_gen = self.generation.load(Ordering::Acquire);
        enum Slot<'a> {
            Waiter(watch::Receiver<Option<PictureResult>>),
            Leader(InFlightGuard<'a>),
        }
        let slot = {
            let mut in_flight = self.in_flight.lock().unwrap();
            if let Some(tx) = in_flight.get(&key) {
                Slot::Waiter(tx.subscribe())
            } else if in_flight.len() >= MAX_PICTURE_IN_FLIGHT {
                return Err(PictureCacheError::AtCapacity);
            } else {
                let (tx, _) = watch::channel(None);
                let tx = Arc::new(tx);
                in_flight.insert(key.clone(), Arc::clone(&tx));
                Slot::Leader(InFlightGuard {
                    in_flight: &self.in_flight,
                    key: Some(key.clone()),
                    tx,
                })
            }
        };

        match slot {
            Slot::Waiter(mut rx) => {
                tokio::time::timeout(PICTURE_WAIT_TIMEOUT, rx.changed())
                    .await
                    .map_err(|_| PictureCacheError::WaitTimeout)?
                    .map_err(|_| PictureCacheError::Cancelled)?;
                rx.borrow().clone().ok_or(PictureCacheError::Cancelled)?
            }
            Slot::Leader(mut guard) => {
                let result = fetcher().await;
                let finish_now_ms = chrono::Utc::now().timestamp_millis().max(now_ms);
                let same_generation = self.generation.load(Ordering::Acquire) == start_gen;
                if let Ok(url) = &result
                    && same_generation
                {
                    self.insert(key, url.clone(), finish_now_ms);
                }
                guard.finish(result.clone());
                result
            }
        }
    }
}

fn parse_url_expiry_ms(raw_url: &str) -> Option<i64> {
    let parsed = reqwest::Url::parse(raw_url).ok()?;
    for (k, v) in parsed.query_pairs() {
        if (k.eq_ignore_ascii_case("exp") || k.eq_ignore_ascii_case("expires"))
            && let Ok(num) = v.parse::<i64>()
        {
            return Some(if num > 10_000_000_000 {
                num
            } else {
                num.saturating_mul(1000)
            });
        }
    }
    None
}

#[derive(Debug, Clone, serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub enum ForegroundNotificationItem {
    Mail(ForegroundMailEvent),
    Unified(WorkspaceNotificationEvent),
}

struct ForegroundStream {
    id: Uuid,
    session: String,
    tx: mpsc::Sender<ForegroundNotificationItem>,
}

pub struct PendingAck {
    pub device: String,
    pub session: String,
    pub tx: oneshot::Sender<bool>,
}

struct WaitingClient {
    id: Uuid,
    subject: String,
    session: String,
    surface: NotificationSurface,
    time_zone: String,
    tx: oneshot::Sender<WorkspaceNotificationEvent>,
}

struct PendingClaim {
    subject: String,
    session: String,
    // The client must wait for the worker's durable decision before showing anything.
    tx: oneshot::Sender<oneshot::Sender<bool>>,
}

pub(crate) enum OnlineOffer {
    Replaced,
    Declined,
    Accepted(oneshot::Sender<bool>),
}

#[derive(Default)]
struct NotificationWaiters {
    clients: Vec<WaitingClient>,
    claims: HashMap<String, PendingClaim>,
    renewing: VecDeque<(String, NotificationSurface, tokio::time::Instant)>,
}

const HANDOFF_WINDOW: std::time::Duration = std::time::Duration::from_millis(350);

impl NotificationWaiters {
    fn mark_renewing(&mut self, subject: &str, surface: NotificationSurface) {
        // A long poll is single-shot. Keep the previous priority briefly
        // while that same client opens its next HTTP request during a burst.
        if self.renewing.len() >= 1024 {
            self.renewing.pop_front();
        }
        self.renewing.push_back((
            subject.to_owned(),
            surface,
            tokio::time::Instant::now() + HANDOFF_WINDOW,
        ));
    }
}

pub struct MailForegroundHub {
    closing: AtomicBool,
    streams: Mutex<HashMap<String, ForegroundStream>>,
    pending: Mutex<HashMap<String, PendingAck>>,
    online: Mutex<NotificationWaiters>,
    client_registered: tokio::sync::Notify,
}

impl Default for MailForegroundHub {
    fn default() -> Self {
        Self::new()
    }
}

impl MailForegroundHub {
    pub fn new() -> Self {
        Self {
            closing: AtomicBool::new(false),
            streams: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            online: Mutex::default(),
            client_registered: tokio::sync::Notify::new(),
        }
    }

    pub async fn wait_notification(
        &self,
        subject: String,
        session: String,
        surface: NotificationSurface,
        time_zone: String,
    ) -> Option<WorkspaceNotificationEvent> {
        let (tx, rx) = oneshot::channel();
        let id = Uuid::new_v4();
        {
            let mut online = self.online.lock().await;
            if self.closing.load(Ordering::Acquire) {
                return None;
            }
            online.clients.retain(|c| !c.tx.is_closed());
            // Keep parallel tabs independent, but bound overlapping HTTP requests.
            if online.clients.len() >= 1024
                || online
                    .clients
                    .iter()
                    .filter(|c| c.session == session)
                    .count()
                    >= 16
            {
                return None;
            }
            online.clients.push(WaitingClient {
                id,
                subject,
                session,
                surface,
                time_zone,
                tx,
            });
        }
        self.client_registered.notify_waiters();
        let result = tokio::time::timeout(std::time::Duration::from_secs(10), rx).await;
        let mut online = self.online.lock().await;
        if let Some(i) = online.clients.iter().position(|c| c.id == id) {
            let expired = online.clients.remove(i);
            online.mark_renewing(&expired.subject, expired.surface);
        }
        result.ok()?.ok()
    }

    pub(crate) async fn online_candidates(
        &self,
        subject: &str,
        surface: NotificationSurface,
    ) -> Vec<(Uuid, String)> {
        let limit = tokio::time::Instant::now() + HANDOFF_WINDOW;
        loop {
            let registered = self.client_registered.notified();
            let deadline = {
                let mut online = self.online.lock().await;
                let available: Vec<_> = online
                    .clients
                    .iter()
                    .rev()
                    .filter(|c| c.subject == subject && c.surface == surface && !c.tx.is_closed())
                    .map(|c| (c.id, c.time_zone.clone()))
                    .collect();
                if !available.is_empty() {
                    return available;
                }
                let now = tokio::time::Instant::now();
                while online.renewing.front().is_some_and(|entry| entry.2 <= now) {
                    online.renewing.pop_front();
                }
                let Some(entry) = online
                    .renewing
                    .iter()
                    .rev()
                    .find(|entry| entry.0 == subject && entry.1 == surface)
                else {
                    return Vec::new();
                };
                entry.2.min(limit)
            };
            if tokio::time::Instant::now() >= deadline
                || tokio::time::timeout_at(deadline, registered).await.is_err()
            {
                return Vec::new();
            }
        }
    }

    /// A cancelled poll may be replaced by a different surface. Wait only
    /// at the end of dispatch, with no DB connection or client lock held.
    pub(crate) async fn wait_for_handoff(&self, subject: &str, foreground_only: bool) -> bool {
        let deadline = tokio::time::Instant::now() + HANDOFF_WINDOW;
        loop {
            let registered = self.client_registered.notified();
            if self.closing.load(Ordering::Acquire) {
                return false;
            }
            if self.online.lock().await.clients.iter().any(|client| {
                client.subject == subject
                    && !client.tx.is_closed()
                    && (!foreground_only || client.surface == NotificationSurface::Foreground)
            }) {
                return true;
            }
            if tokio::time::Instant::now() >= deadline
                || tokio::time::timeout_at(deadline, registered).await.is_err()
            {
                return false;
            }
        }
    }

    pub(crate) async fn offer_online(
        &self,
        id: Uuid,
        event: WorkspaceNotificationEvent,
    ) -> OnlineOffer {
        let receipt = event.receipt.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut online = self.online.lock().await;
            online.claims.retain(|_, claim| !claim.tx.is_closed());
            let Some(index) = online
                .clients
                .iter()
                .position(|c| c.id == id && c.subject == event.recipient)
            else {
                return OnlineOffer::Replaced;
            };
            let client = online.clients.remove(index);
            if client.tx.send(event).is_err() {
                return OnlineOffer::Replaced;
            }
            online.mark_renewing(&client.subject, client.surface);
            online.claims.insert(
                receipt.clone(),
                PendingClaim {
                    subject: client.subject,
                    session: client.session,
                    tx,
                },
            );
        }
        // A timeout drops the decision channel. A concurrent late claimant can
        // never receive permission if dispatch has already moved to a fallback.
        let decision = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
        self.online.lock().await.claims.remove(&receipt);
        match decision {
            Ok(Ok(tx)) if !tx.is_closed() => OnlineOffer::Accepted(tx),
            _ => OnlineOffer::Declined,
        }
    }

    pub async fn claim_notification(
        &self,
        subject: &str,
        session: &str,
        receipt: &str,
        accept: bool,
    ) -> bool {
        let (tx, rx) = oneshot::channel();
        {
            let mut online = self.online.lock().await;
            let Some(claim) = online.claims.get(receipt) else {
                return false;
            };
            if claim.subject != subject || claim.session != session {
                return false;
            }
            let claim = online.claims.remove(receipt).unwrap();
            if !accept || claim.tx.send(tx).is_err() {
                return false;
            }
        }
        rx.await.unwrap_or(false)
    }

    pub(crate) async fn has_stream(&self, device: &str) -> bool {
        self.streams
            .lock()
            .await
            .get(device)
            .is_some_and(|stream| !stream.tx.is_closed())
    }

    pub async fn register(
        &self,
        device: String,
        session: String,
    ) -> (Uuid, mpsc::Receiver<ForegroundNotificationItem>) {
        let (tx, rx) = mpsc::channel(16);
        let id = Uuid::new_v4();
        let mut streams = self.streams.lock().await;
        if self.closing.load(Ordering::Acquire) {
            return (id, rx);
        }
        // HTTP streams can finish out of order during reloads.
        streams.retain(|_, stream| !stream.tx.is_closed());
        streams.insert(device, ForegroundStream { id, session, tx });
        (id, rx)
    }

    pub async fn close(&self) {
        self.closing.store(true, Ordering::Release);
        self.streams.lock().await.clear();
        self.pending.lock().await.clear();
        *self.online.lock().await = NotificationWaiters::default();
        self.client_registered.notify_waiters();
    }

    pub async fn unregister_stream(&self, device: &str, id: Uuid) {
        let mut streams = self.streams.lock().await;
        if streams.get(device).is_some_and(|stream| stream.id == id) {
            streams.remove(device);
        }
    }

    pub async fn unregister(&self, device: &str) {
        self.streams.lock().await.remove(device);
    }

    pub async fn acknowledge(&self, device: &str, session: &str, receipt: &str) -> bool {
        let mut pending = self.pending.lock().await;
        if let Some(entry) = pending.get(receipt)
            && entry.device == device
            && entry.session == session
        {
            let entry = pending.remove(receipt).unwrap();
            let _ = entry.tx.send(true);
            return true;
        }
        false
    }

    pub async fn offer(&self, device: &str, event: ForegroundMailEvent) -> bool {
        let receipt = event.receipt.clone();
        self.offer_item(device, receipt, ForegroundNotificationItem::Mail(event))
            .await
    }

    pub async fn offer_unified(&self, device: &str, event: WorkspaceNotificationEvent) -> bool {
        let receipt = event.receipt.clone();
        self.offer_item(device, receipt, ForegroundNotificationItem::Unified(event))
            .await
    }

    async fn offer_item(
        &self,
        device: &str,
        receipt: String,
        item: ForegroundNotificationItem,
    ) -> bool {
        let stream_tx_and_session = {
            let streams = self.streams.lock().await;
            streams
                .get(device)
                .map(|s| (s.tx.clone(), s.session.clone()))
        };
        let Some((tx, session)) = stream_tx_and_session else {
            return false;
        };
        let (ack_tx, ack_rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            pending.insert(
                receipt.clone(),
                PendingAck {
                    device: device.to_string(),
                    session,
                    tx: ack_tx,
                },
            );
        }
        if tx.try_send(item).is_err() {
            self.pending.lock().await.remove(&receipt);
            return false;
        }
        match tokio::time::timeout(std::time::Duration::from_secs(2), ack_rx).await {
            Ok(Ok(true)) => true,
            _ => {
                self.pending.lock().await.remove(&receipt);
                false
            }
        }
    }
}

pub struct MailRuntime {
    pub archive: Option<MailArchiveStore>,
    pub handles: HandleStore,
    pub handle_secret: [u8; 32],
    pub picture_cache: PictureCache,
}

impl MailRuntime {
    pub fn opaque_handle(&self, parts: &[&str]) -> String {
        use hmac::{Hmac, Mac};
        type HmacSha256 = Hmac<Sha256>;
        let json = serde_json::to_string(parts).unwrap_or_default();
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.handle_secret).unwrap();
        mac.update(json.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub async fn keep_handle(&self, id: String, entry: HandleEntry) -> String {
        let now_ms = chrono::Utc::now().timestamp_millis();
        self.handles.insert(id, entry, now_ms)
    }

    pub fn new_random_id() -> String {
        Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string()
    }
}

pub struct PushRuntime {
    pub store: MailPushStore,
    pub vapid: VapidConfig,
    pub foreground: Arc<MailForegroundHub>,
    pub http_client: reqwest::Client,
}

pub fn notification_subject(config: &AppConfig, email: &str) -> String {
    if config.dev_mode {
        format!("local-preview:{email}")
    } else {
        format!("production-admin:{email}")
    }
}

pub fn push_encryption_workspace(config: &AppConfig) -> &'static str {
    if config.dev_mode {
        "local-preview"
    } else {
        "production-admin"
    }
}

pub struct NotificationRuntime {
    pub store: UnifiedNotificationStore,
    pub foreground: Arc<MailForegroundHub>,
}

pub struct AppState {
    pub config: AppConfig,
    pub crypto: Option<CredentialCrypto>,
    pub sessions: Option<SharedSessionStore>,
    pub prefs_store: Option<AccountMailPreferencesStore>,
    pub mail_translation: Option<MailTranslationStore>,
    pub crm_store: Option<CrmStore>,
    pub frankfurter_store: Option<FrankfurterStore>,
    pub frankfurter_mem: Mutex<HashMap<String, getrich_core::contracts::FrankfurterSettings>>,
    pub http_client: reqwest::Client,
    pub gmail_client: GmailClient,
    pub gmail_store: Option<PostgresGmailStore>,
    pub gmail_token_manager: GmailTokenManager,
    pub mail: Option<Arc<MailRuntime>>,
    pub push: Option<Arc<PushRuntime>>,
    pub notifications: Option<Arc<NotificationRuntime>>,
    pub tasks: Option<TaskStore>,
    pub integrations: Option<IntegrationAdministration>,
    pub codex: Arc<CodexRuntimeManager>,
    pub codex_enabled: Arc<AtomicBool>,
    pub agent_runtime: Arc<AgentRuntime>,
    pub agent_store: Option<AgentStore>,
    pub infra: Arc<InfraRuntime>,
    pub webdav: Arc<crate::webdav_dav::WebDavRuntime>,
}

impl AppState {
    pub fn label_store(&self) -> Option<WorkspaceLabelStore> {
        self.crm_store
            .as_ref()
            .map(|crm| WorkspaceLabelStore::new(crm.pool().clone()))
    }
}

pub async fn invalidate_mail_scope_with_infra(
    infra: &getrich_infra::InfraRuntime,
    app_id: &str,
    region: &str,
    account_id: &str,
) -> bool {
    if !infra.client.mode().cache_enabled() {
        return false;
    }
    let scope = CacheKeyBuilder::mail_scope(app_id, region, account_id);
    // Await all three domain bumps; never acknowledge a partial failure.
    let (counts, inbox, thread) = tokio::join!(
        infra.cache.bump_epoch("mail_counts", &scope),
        infra.cache.bump_epoch("mail_inbox", &scope),
        infra.cache.bump_epoch("mail_thread", &scope),
    );
    if infra.client.mode().queue_enabled() {
        let _ = infra
            .events
            .publish(&InfraSignal::MailInvalidated { scope })
            .await;
    }
    counts.is_some() && inbox.is_some() && thread.is_some()
}

/// Capture only the already committed revision, bump all domains, and
/// acknowledge that exact revision. Newer commits remain pending for recovery.
pub async fn invalidate_mail_scope_durable(
    infra: &getrich_infra::InfraRuntime,
    pool: &sqlx::PgPool,
    app_id: &str,
    region: &str,
    account_id: &str,
) {
    invalidate_mail_scope_durable_inner(infra, pool, app_id, region, account_id, false).await;
}

/// A status read may have observed a pending clock that a concurrent worker
/// already acknowledged. Skip an unnecessary second bump when that is proven.
pub async fn flush_mail_scope_if_pending(
    infra: &getrich_infra::InfraRuntime,
    pool: &sqlx::PgPool,
    app_id: &str,
    region: &str,
    account_id: &str,
) {
    invalidate_mail_scope_durable_inner(infra, pool, app_id, region, account_id, true).await;
}

async fn invalidate_mail_scope_durable_inner(
    infra: &getrich_infra::InfraRuntime,
    pool: &sqlx::PgPool,
    app_id: &str,
    region: &str,
    account_id: &str,
    only_pending: bool,
) {
    if !infra.client.mode().cache_enabled() {
        return;
    }
    let revision = sqlx::query_as::<_,(uuid::Uuid,uuid::Uuid,chrono::DateTime<chrono::Utc>)>(
        "SELECT workspace_id,account_id,revision FROM facai.gmail_cache_revision_for_scope($1,$2,$3)"
    ).bind(app_id).bind(region).bind(account_id).fetch_optional(pool).await;
    if only_pending && matches!(&revision, Ok(None)) {
        return;
    }
    // Even a failed revision query must fence the old cache in this runtime.
    if invalidate_mail_scope_with_infra(infra, app_id, region, account_id).await
        && let Ok(Some((ws, acct, revision))) = revision
        && let Err(err) = sqlx::query("SELECT facai.gmail_ack_cache_revision($1,$2,$3)")
            .bind(ws)
            .bind(acct)
            .bind(revision)
            .execute(pool)
            .await
    {
        tracing::warn!(error=%err,"Gmail cache revision acknowledgment failed; pending recovery retained");
    }
}

impl AppState {
    pub async fn invalidate_mail_scope(&self, app_id: &str, region: &str, account_id: &str) {
        if let Some(store) = self.gmail_store.as_ref() {
            invalidate_mail_scope_durable(&self.infra, store.pool(), app_id, region, account_id)
                .await;
        } else {
            invalidate_mail_scope_with_infra(&self.infra, app_id, region, account_id).await;
        }
    }
}

pub fn build_agent_subsystems(
    app_data_dir: &std::path::Path,
    codex_enabled_initial: bool,
) -> (Arc<CodexRuntimeManager>, Arc<AtomicBool>, Arc<AgentRuntime>) {
    let codex = Arc::new(CodexRuntimeManager::new(app_data_dir));
    let codex_enabled = Arc::new(AtomicBool::new(codex_enabled_initial));
    let registry = ProviderRegistry::new();
    let provider = Arc::new(crate::codex_provider::CodexAiProvider::new(
        Arc::clone(&codex),
        Arc::clone(&codex_enabled),
    ));
    registry.register(provider);
    let _ = CODEX_PROVIDER_ID;
    let runtime = Arc::new(AgentRuntime::new(registry, AgentExecutionPolicy::default()));
    (codex, codex_enabled, runtime)
}

#[cfg(test)]
mod foreground_shutdown_tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_ends_existing_streams_and_declines_new_ones() {
        let hub = MailForegroundHub::new();
        let (_, mut existing) = hub.register("existing".into(), "session".into()).await;
        hub.close().await;
        assert!(existing.recv().await.is_none());
        let (_, mut late) = hub.register("late".into(), "session".into()).await;
        assert!(late.recv().await.is_none());
    }

    #[test]
    fn handle_store_evicts_expired_and_lru_without_clearing_active_handles() {
        let store = HandleStore::default();
        store.insert(
            "expired".into(),
            HandleEntry::Thread {
                scope: "s".into(),
                provider_id: "p0".into(),
                expires_ms: 99,
            },
            50,
        );
        for i in 0..MAX_HANDLE_ENTRIES {
            store.insert(
                format!("h-{i}"),
                HandleEntry::Thread {
                    scope: "s".into(),
                    provider_id: format!("p-{i}"),
                    expires_ms: 10_000,
                },
                100 + i as i64,
            );
        }
        assert!(store.get("expired", 100).is_none());
        assert!(store.get("h-0", 1000).is_some());
        store.insert(
            "newest".into(),
            HandleEntry::Thread {
                scope: "s".into(),
                provider_id: "p-new".into(),
                expires_ms: 10_000,
            },
            5000,
        );
        // h-0 was touched at 1000, so h-1 (last_used 101) should be evicted instead of h-0 or clearing all.
        assert!(store.get("h-0", 5001).is_some());
        assert!(store.get("h-1", 5001).is_none());
        assert!(store.get("newest", 5001).is_some());
    }

    #[tokio::test]
    async fn picture_cache_dedupes_isolates_and_does_not_poison_on_upstream_error() {
        use std::sync::atomic::AtomicUsize;
        let cache = PictureCache::default();
        let key_a = PictureCacheKey {
            provider: "gmail",
            config_scope: "app-1:us".into(),
            account_id: "acc-a".into(),
            email: "alice@example.com".into(),
        };
        let key_b = PictureCacheKey {
            provider: "gmail",
            config_scope: "app-1:us".into(),
            account_id: "acc-b".into(),
            email: "alice@example.com".into(),
        };

        let calls = Arc::new(AtomicUsize::new(0));
        let (r1, r2) = tokio::join!(
            cache.lookup_or_fetch(key_a.clone(), 1000, || {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    Ok(Some("https://cdn.example.com/a.jpg?exp=5000".into()))
                }
            }),
            cache.lookup_or_fetch(key_a.clone(), 1000, || {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(Some("https://cdn.example.com/should-not-run.jpg".into()))
                }
            })
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            r1.unwrap().as_deref(),
            Some("https://cdn.example.com/a.jpg?exp=5000")
        );
        assert_eq!(
            r2.unwrap().as_deref(),
            Some("https://cdn.example.com/a.jpg?exp=5000")
        );
        // Account isolation: key_b has no cache entry.
        assert!(cache.get_fresh(&key_b, 1000).is_none());

        // Upstream error does not write negative cache.
        let (leader, waiter) = tokio::join!(
            biased;
            cache.lookup_or_fetch(key_b.clone(), 1000, || async {
                tokio::task::yield_now().await;
                Err(PictureCacheError::Upstream)
            }),
            cache.lookup_or_fetch(key_b.clone(), 1000, || async {
                panic!("waiter must share the upstream result")
            }),
        );
        assert_eq!(leader, Err(PictureCacheError::Upstream));
        assert_eq!(waiter, leader);
        assert!(cache.get_fresh(&key_b, 1000).is_none());

        // Confirmed no-avatar writes short negative cache.
        let none_res = cache
            .lookup_or_fetch(key_b.clone(), 1000, || async { Ok(None) })
            .await;
        assert_eq!(none_res.unwrap(), None);
        assert_eq!(cache.get_fresh(&key_b, 1000), Some(None));

        // Account invalidation removes only acc-a.
        cache.invalidate_account("gmail", "acc-a");
        assert!(cache.get_fresh(&key_a, 1000).is_none());
        assert_eq!(cache.get_fresh(&key_b, 1000), Some(None));
    }

    #[tokio::test]
    async fn picture_cache_rejects_excess_lookups_without_caching_the_error() {
        let cache = PictureCache::default();
        let key = |i: usize| PictureCacheKey {
            provider: "gmail",
            config_scope: "app-1:us".into(),
            account_id: "acc-a".into(),
            email: format!("person{i}@example.com"),
        };
        let mut pending = Vec::new();
        for i in 0..MAX_PICTURE_IN_FLIGHT {
            let mut lookup = Box::pin(cache.lookup_or_fetch(key(i), 1000, std::future::pending));
            assert!(futures::poll!(&mut lookup).is_pending());
            pending.push(lookup);
        }
        let extra = key(MAX_PICTURE_IN_FLIGHT);
        let result = cache
            .lookup_or_fetch(extra.clone(), 1000, || async { Ok(None) })
            .await;
        assert_eq!(result, Err(PictureCacheError::AtCapacity));
        assert!(cache.get_fresh(&extra, 1000).is_none());
        drop(pending);
        assert!(cache.in_flight.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn picture_cache_cleans_up_on_cancellation_and_ignores_stale_generation() {
        let cache = Arc::new(PictureCache::default());
        let key = PictureCacheKey {
            provider: "gmail",
            config_scope: "app-1:us".into(),
            account_id: "acc-1".into(),
            email: "bob@example.com".into(),
        };

        let started = Arc::new(tokio::sync::Notify::new());
        let started_clone = Arc::clone(&started);
        let cache_clone = Arc::clone(&cache);
        let key_clone = key.clone();
        let leader = tokio::spawn(async move {
            cache_clone
                .lookup_or_fetch(key_clone, 1000, || async move {
                    started_clone.notify_one();
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    Ok(Some("https://cdn.example.com/never.jpg".into()))
                })
                .await
        });
        started.notified().await;

        let cache_waiter = Arc::clone(&cache);
        let key_waiter = key.clone();
        let waiter = tokio::spawn(async move {
            cache_waiter
                .lookup_or_fetch(key_waiter, 1000, || async {
                    Ok(Some("https://cdn.example.com/fallback.jpg".into()))
                })
                .await
        });
        tokio::task::yield_now().await;
        leader.abort();
        let waiter_res = waiter.await.unwrap();
        assert_eq!(waiter_res, Err(PictureCacheError::Cancelled));
        assert!(cache.in_flight.lock().unwrap().is_empty());

        // Generation isolation: invalidation during an in-flight fetch prevents stale write-back.
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_clone = Arc::clone(&gate);
        let started2 = Arc::new(tokio::sync::Notify::new());
        let started2_clone = Arc::clone(&started2);
        let cache_gen = Arc::clone(&cache);
        let key_gen = key.clone();
        let inflight = tokio::spawn(async move {
            cache_gen
                .lookup_or_fetch(key_gen, 2000, || async move {
                    started2_clone.notify_one();
                    gate_clone.notified().await;
                    Ok(Some("https://cdn.example.com/stale.jpg".into()))
                })
                .await
        });
        started2.notified().await;
        cache.invalidate_all();
        gate.notify_one();
        let _ = inflight.await.unwrap();
        assert!(cache.get_fresh(&key, 2000).is_none());
    }
}
