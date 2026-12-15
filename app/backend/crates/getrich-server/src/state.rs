use getrich_core::contracts::ForegroundMailEvent;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::frankfurter::FrankfurterStore;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::nylas_bindings::PostgresNylasStore;
use getrich_db::push::MailPushStore;
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use getrich_integrations::web_push::VapidConfig;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot, watch};
use uuid::Uuid;

use crate::auth::SharedSessionStore;
use crate::config::AppConfig;
use crate::integration_settings::{IntegrationAdministration, SavedNylasSettings};

#[derive(Debug, Clone)]
pub struct PendingOAuthState {
    pub state: String,
    pub origin: String,
    pub session_id: Option<String>,
    pub expires_ms: i64,
    pub revision: String,
    pub return_to: Option<String>,
    pub grant_ref: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PendingNylasDraft {
    pub test_id: String,
    pub expires_ms: i64,
    pub settings: NylasSettings,
    pub name: String,
    pub environment: Option<String>,
    pub callback_state: String,
}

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

struct ForegroundStream {
    id: Uuid,
    session: String,
    tx: mpsc::Sender<ForegroundMailEvent>,
}

pub struct PendingAck {
    pub device: String,
    pub session: String,
    pub tx: oneshot::Sender<bool>,
}

pub struct MailForegroundHub {
    closing: AtomicBool,
    streams: Mutex<HashMap<String, ForegroundStream>>,
    pending: Mutex<HashMap<String, PendingAck>>,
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
        }
    }

    pub async fn register(
        &self,
        device: String,
        session: String,
    ) -> (Uuid, mpsc::Receiver<ForegroundMailEvent>) {
        let (tx, rx) = mpsc::channel(8);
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
        let stream_tx_and_session = {
            let streams = self.streams.lock().await;
            streams
                .get(device)
                .map(|s| (s.tx.clone(), s.session.clone()))
        };
        let Some((tx, session)) = stream_tx_and_session else {
            return false;
        };
        let receipt = event.receipt.clone();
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
        if tx.try_send(event).is_err() {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalNylasJsonAccount {
    pub id: String,
    pub email: Option<String>,
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalNylasJsonConfig {
    pub name: String,
    #[serde(rename = "applicationId")]
    pub application_id: String,
    pub region: getrich_core::contracts::NylasRegion,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub environment: Option<String>,
    pub callback: Option<String>,
    pub revision: String,
    pub accounts: Vec<LocalNylasJsonAccount>,
}

pub struct NylasRuntime {
    pub client: NylasClient,
    pub managed: bool,
    pub write_enabled: bool,
    pub tracking_available: bool,
    pub sync_available: bool,
    pub persisted: Option<PersistedNylasRuntime>,
    pub archive: Option<MailArchiveStore>,
    pub local_json_path: std::path::PathBuf,
    pub draft: Mutex<Option<PendingNylasDraft>>,
    pub authorization: Mutex<Option<PendingOAuthState>>,
    pub op_lock: Mutex<()>,
    pub handles: RwLock<HashMap<String, HandleEntry>>,
    pub handle_secret: [u8; 32],
    pub picture_cache: Mutex<HashMap<String, (i64, Option<String>)>>,
}

pub struct PersistedNylasRuntime {
    pub pool: PgPool,
    pub settings: watch::Receiver<Option<SavedNylasSettings>>,
    pub api_origin_override: Option<String>,
}

impl NylasRuntime {
    pub fn saved_configuration(
        &self,
    ) -> Option<(SavedNylasSettings, NylasSettings, PostgresNylasStore)> {
        let persisted = self.persisted.as_ref()?;
        let stored = persisted.settings.borrow().clone()?;
        let settings = stored.settings(persisted.api_origin_override.clone());
        let bindings = PostgresNylasStore::new(
            persisted.pool.clone(),
            &settings.application_id,
            settings.region_str(),
            &settings.api_key,
            true,
        );
        Some((stored, settings, bindings))
    }

    pub fn opaque_handle(&self, parts: &[&str]) -> String {
        use hmac::{Hmac, Mac};
        type HmacSha256 = Hmac<Sha256>;
        let json = serde_json::to_string(parts).unwrap_or_default();
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.handle_secret).unwrap();
        mac.update(json.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub async fn keep_handle(&self, id: String, entry: HandleEntry) -> String {
        let mut handles = self.handles.write().await;
        if handles.len() > 1000 {
            handles.clear();
        }
        handles.insert(id.clone(), entry);
        id
    }

    pub fn new_random_id() -> String {
        Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string()
    }
}

pub struct PushRuntime {
    pub store: MailPushStore,
    pub vapid: VapidConfig,
    pub foreground: Arc<MailForegroundHub>,
}

pub struct AppState {
    pub config: AppConfig,
    pub crypto: Option<CredentialCrypto>,
    pub sessions: Option<SharedSessionStore>,
    pub prefs_store: Option<AccountMailPreferencesStore>,
    pub frankfurter_store: Option<FrankfurterStore>,
    pub frankfurter_mem: Mutex<HashMap<String, getrich_core::contracts::FrankfurterSettings>>,
    pub http_client: reqwest::Client,
    pub nylas: Option<Arc<NylasRuntime>>,
    pub push: Option<Arc<PushRuntime>>,
    pub integrations: Option<IntegrationAdministration>,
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
}
