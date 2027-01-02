use axum::http::StatusCode;
use getrich_core::contracts::{
    AmazonAdsProfileInfo, AmazonAdsVerifyResponse, AmazonMarketplaceInfo, CommerceAmazonRegion,
    EtsyShopInfo, EtsyVerifyResponse, MedusaStoreInfo, ShippingEnvironment,
};
use getrich_db::integration_settings::{
    IntegrationSettingsError, IntegrationSettingsStore, Provider,
};
use getrich_integrations::gmail::GmailSettings;
use getrich_integrations::shipping::ShippingTokenCache;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    sync::{Arc, Weak},
};
use tokio::sync::{Mutex, Semaphore, watch};
use uuid::Uuid;

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedWhatsAppSettings {
    pub enabled: bool,
    pub verified: bool,
    pub waba_id: String,
    pub phone_id: String,
    pub display_number: String,
    pub test_recipient: String,
    pub access_token: String,
    pub app_secret: String,
    pub verify_token: String,
    pub webhook_generation: Uuid,
}

fn default_true() -> bool {
    true
}

// Secret-bearing types deliberately do not implement Debug.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedGmailSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub client_id: String,
    pub client_secret: String,
    #[serde(default)]
    pub pubsub_project_id: Option<String>,
    #[serde(default)]
    pub pubsub_topic: Option<String>,
    #[serde(default)]
    pub pubsub_subscription: Option<String>,
    #[serde(default)]
    pub pubsub_audience: Option<String>,
    #[serde(default)]
    pub pubsub_service_account_email: Option<String>,
    #[serde(default)]
    pub pubsub_enabled: bool,
    #[serde(default = "default_true")]
    pub sync_enabled: bool,
    #[serde(default = "default_true")]
    pub tracking_enabled: bool,
}

impl SavedGmailSettings {
    pub fn settings(&self, override_origin: Option<String>) -> GmailSettings {
        GmailSettings {
            client_id: self.client_id.clone(),
            client_secret: self.client_secret.clone(),
            pubsub_project_id: self.pubsub_project_id.clone(),
            pubsub_topic: self.pubsub_topic.clone(),
            pubsub_subscription: self.pubsub_subscription.clone(),
            pubsub_audience: self.pubsub_audience.clone(),
            pubsub_service_account_email: self.pubsub_service_account_email.clone(),
            base_url_override: override_origin,
        }
    }

    pub fn full_topic_name(&self) -> Option<String> {
        let topic = self.pubsub_topic.as_deref()?.trim();
        if topic.is_empty() {
            return None;
        }
        if let Some(rest) = topic.strip_prefix("projects/") {
            let (proj, tail) = rest.split_once("/topics/")?;
            if proj.is_empty() || tail.is_empty() {
                return None;
            }
            if let Some(expected_proj) = self
                .pubsub_project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && proj != expected_proj
            {
                return None;
            }
            return Some(topic.to_string());
        }
        let project = self.pubsub_project_id.as_deref()?.trim();
        if project.is_empty() {
            return None;
        }
        Some(format!("projects/{project}/topics/{topic}"))
    }

    pub fn full_subscription_name(&self) -> Option<String> {
        let sub = self.pubsub_subscription.as_deref()?.trim();
        if sub.is_empty() {
            return None;
        }
        if let Some(rest) = sub.strip_prefix("projects/") {
            let (proj, tail) = rest.split_once("/subscriptions/")?;
            if proj.is_empty() || tail.is_empty() {
                return None;
            }
            if let Some(expected_proj) = self
                .pubsub_project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && proj != expected_proj
            {
                return None;
            }
            return Some(sub.to_string());
        }
        let project = self.pubsub_project_id.as_deref()?.trim();
        if project.is_empty() {
            return None;
        }
        Some(format!("projects/{project}/subscriptions/{sub}"))
    }

    pub fn pubsub_push_config_complete(&self) -> bool {
        let aud_ok = self
            .pubsub_audience
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let sa_ok = self
            .pubsub_service_account_email
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| s.contains('@') && !s.contains(char::is_whitespace));
        self.full_topic_name().is_some()
            && self.full_subscription_name().is_some()
            && aud_ok
            && sa_ok
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct SavedSocialChannelSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedMetaFacebookSettings {
    pub enabled: bool,
    pub app_id: Option<String>,
    pub config_id: Option<String>,
    pub app_secret: Option<String>,
    pub verify_token: Option<String>,
    pub user_access_token: Option<String>,
    pub user_access_token_expires_at_ms: Option<i64>,
    pub page_tokens: BTreeMap<String, String>,
    pub webhook_generation: Option<Uuid>,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedMetaInstagramSettings {
    pub enabled: bool,
    pub app_id: Option<String>,
    pub config_id: Option<String>,
    pub confirm_non_expiring: bool,
    pub app_secret: Option<String>,
    pub verify_token: Option<String>,
    /// Keyed by client_business_id. A BISU grant covers all accounts shared by this business.
    pub grants: BTreeMap<String, InstagramBusinessGrant>,
    /// Legacy Instagram Login credentials are never sent to Facebook Graph.
    pub access_token: Option<String>,
    pub ig_user_id: Option<String>,
    pub access_token_expires_at_ms: Option<i64>,
    pub webhook_generation: Option<Uuid>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstagramBusinessGrant {
    pub access_token: String,
    pub account_ids: Vec<String>,
    pub granted_scopes: Vec<String>,
    pub expires_at_ms: Option<i64>,
    pub non_expiring: bool,
}

impl InstagramBusinessGrant {
    pub fn usable(&self, now: i64) -> bool {
        !self.access_token.trim().is_empty()
            && self
                .expires_at_ms
                .map_or(self.non_expiring, |expiry| expiry > now)
            && getrich_integrations::meta::instagram::INSTAGRAM_REQUIRED_SCOPES
                .iter()
                .all(|scope| self.granted_scopes.iter().any(|value| value == scope))
    }
}

impl SavedMetaInstagramSettings {
    pub fn grant(&self, account: &str) -> Option<&InstagramBusinessGrant> {
        self.config_id.as_ref()?;
        let mut matches = self
            .grants
            .values()
            .filter(|grant| grant.account_ids.iter().any(|id| id == account));
        let grant = matches.next()?;
        matches.next().is_none().then_some(grant)
    }

    pub fn bind_grant(&mut self, business: String, grant: InstagramBusinessGrant) {
        // Assets can be moved to another portfolio. Never leave two authorities for one account.
        self.grants.retain(|_, prior| {
            prior
                .account_ids
                .retain(|id| !grant.account_ids.contains(id));
            !prior.account_ids.is_empty()
        });
        self.grants.insert(business, grant);
        self.ig_user_id = None;
        self.access_token = None;
        self.access_token_expires_at_ms = None;
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedZernioSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub api_key: String,
    #[serde(default)]
    pub webhook_secret: Option<String>,
    #[serde(default)]
    pub webhook_generation: Option<uuid::Uuid>,
    #[serde(default)]
    pub inbox_accounts: Vec<getrich_core::contracts::SocialInboxAccount>,
    #[serde(default)]
    pub channel_settings: std::collections::BTreeMap<
        getrich_core::contracts::SocialInboxChannel,
        SavedSocialChannelSettings,
    >,
}

impl SavedZernioSettings {
    pub fn configured_channel_enabled(
        &self,
        channel: getrich_core::contracts::SocialInboxChannel,
    ) -> bool {
        self.channel_settings
            .get(&channel)
            .map(|entry| entry.enabled)
            .unwrap_or_else(|| self.inbox_accounts.iter().any(|acc| acc.channel == channel))
    }

    pub fn effective_channel_enabled(
        &self,
        channel: getrich_core::contracts::SocialInboxChannel,
    ) -> bool {
        self.enabled && self.configured_channel_enabled(channel)
    }

    pub fn active_inbox_accounts(&self) -> Vec<getrich_core::contracts::SocialInboxAccount> {
        self.inbox_accounts
            .iter()
            .filter(|acc| self.effective_channel_enabled(acc.channel))
            .cloned()
            .collect()
    }

    pub fn channel_states(&self) -> Vec<getrich_core::contracts::SocialInboxChannelState> {
        getrich_core::contracts::SocialInboxChannel::ALL
            .into_iter()
            .map(|channel| {
                let configured_enabled = self.configured_channel_enabled(channel);
                let selected_account_count = self
                    .inbox_accounts
                    .iter()
                    .filter(|acc| acc.channel == channel)
                    .count();
                getrich_core::contracts::SocialInboxChannelState {
                    channel,
                    configured_enabled,
                    effective_enabled: self.enabled && configured_enabled,
                    selected_account_count,
                }
            })
            .collect()
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedGoogleTranslateSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub api_key: String,
    #[serde(default = "default_target_lang")]
    pub default_target_language: String,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_target_lang() -> String {
    "zh-CN".to_owned()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum AmazonSpApiStored {
    Current(AmazonSpApiCurrent),
    Legacy(AmazonSpApiLegacy),
}

#[derive(Clone, Serialize, Deserialize)]
struct AmazonSpApiLegacy {
    #[serde(default = "default_true")]
    enabled: bool,
    region: CommerceAmazonRegion,
    client_id: String,
    client_secret: String,
    refresh_token: String,
    #[serde(default)]
    selected_marketplace_id: Option<String>,
    #[serde(default)]
    marketplaces: Vec<AmazonMarketplaceInfo>,
    #[serde(default)]
    last_health: Option<String>,
    #[serde(default)]
    last_checked_at: Option<String>,
    #[serde(default)]
    last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(from = "AmazonSpApiStored")]
pub struct SavedAmazonSpApiSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub client_id: String,
    pub client_secret: String,
    pub default_authorization_id: String,
    pub authorizations: Vec<SavedAmazonSpApiAuthorization>,
}

// A single encrypted settings record owns the shared app secret and seller grants.
#[derive(Clone, Serialize, Deserialize)]
struct AmazonSpApiCurrent {
    #[serde(default = "default_true")]
    enabled: bool,
    client_id: String,
    client_secret: String,
    default_authorization_id: String,
    authorizations: Vec<SavedAmazonSpApiAuthorization>,
}
impl From<AmazonSpApiStored> for SavedAmazonSpApiSettings {
    fn from(value: AmazonSpApiStored) -> Self {
        match value {
            AmazonSpApiStored::Current(c) => Self {
                enabled: c.enabled,
                client_id: c.client_id,
                client_secret: c.client_secret,
                default_authorization_id: c.default_authorization_id,
                authorizations: c.authorizations,
            },
            AmazonSpApiStored::Legacy(c) => {
                let selected_marketplace_id = c
                    .selected_marketplace_id
                    .filter(|id| {
                        c.marketplaces
                            .iter()
                            .any(|m| m.is_participating && &m.marketplace_id == id)
                    })
                    .or_else(|| {
                        c.marketplaces
                            .iter()
                            .find(|m| m.is_participating)
                            .map(|m| m.marketplace_id.clone())
                    });
                // The old single-record route could mark an authorization healthy even when
                // the returned marketplace list had no participating site.
                let last_health = c.last_health.map(|health| {
                    if health == "healthy" && selected_marketplace_id.is_none() {
                        "unverified".to_owned()
                    } else {
                        health
                    }
                });
                Self {
                    enabled: c.enabled,
                    client_id: c.client_id,
                    client_secret: c.client_secret,
                    default_authorization_id: "legacy".to_owned(),
                    authorizations: vec![SavedAmazonSpApiAuthorization {
                        id: "legacy".to_owned(),
                        preset: None,
                        name: "默认授权".to_owned(),
                        seller_id: None,
                        region: c.region,
                        refresh_token: c.refresh_token,
                        selected_marketplace_id,
                        marketplaces: c.marketplaces,
                        last_health,
                        last_checked_at: c.last_checked_at,
                        last_error: c.last_error,
                    }],
                }
            }
        }
    }
}
impl SavedAmazonSpApiSettings {
    pub fn authorization(&self, id: Option<&str>) -> Option<&SavedAmazonSpApiAuthorization> {
        let id = id.unwrap_or(&self.default_authorization_id);
        self.authorizations.iter().find(|a| a.id == id)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedAmazonSpApiAuthorization {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<getrich_core::contracts::AmazonSpApiPreset>,
    pub name: String,
    pub seller_id: Option<String>,
    pub region: CommerceAmazonRegion,
    pub refresh_token: String,
    #[serde(default)]
    pub selected_marketplace_id: Option<String>,
    #[serde(default)]
    pub marketplaces: Vec<AmazonMarketplaceInfo>,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedAmazonAdsSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub region: CommerceAmazonRegion,
    pub client_id: String,
    pub client_secret: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub selected_profile_id: Option<String>,
    #[serde(default)]
    pub profiles: Vec<AmazonAdsProfileInfo>,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedEtsySettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub keystring: String,
    #[serde(default)]
    pub shared_secret: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub granted_scopes: Option<Vec<String>>,
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_expires_at: Option<String>,
    #[serde(default)]
    pub selected_shop_id: Option<String>,
    #[serde(default)]
    pub shops: Vec<EtsyShopInfo>,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedMedusaSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub base_url: String,
    pub secret_api_key: String,
    #[serde(default)]
    pub selected_store_id: Option<String>,
    #[serde(default)]
    pub stores: Vec<MedusaStoreInfo>,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedFedExSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub account_number: String,
    pub api_key: String,
    pub secret_key: String,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedUpsSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub account_number: String,
    pub client_id: String,
    pub client_secret: String,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedYunTuSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub app_id: String,
    pub app_secret: String,
    #[serde(default)]
    pub source_key: Option<String>,
    #[serde(default)]
    pub origin_code: Option<String>,
    #[serde(default)]
    pub last_health: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

pub type CommerceVerifyResult<T> = Result<T, (StatusCode, &'static str)>;

/// Share concurrent verification of the same committed configuration revision.
/// A task owns the flight until it has persisted any rotated refresh token, even
/// if every HTTP client disconnects. Never hold a settings lock during I/O.
type VerificationReceiver<T> = watch::Receiver<Option<CommerceVerifyResult<T>>>;

pub struct CommerceVerificationFlight<T> {
    active: Mutex<HashMap<Uuid, Weak<VerificationReceiver<T>>>>,
}

impl<T> Default for CommerceVerificationFlight<T> {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
        }
    }
}

impl<T: Clone + Send + Sync + 'static> CommerceVerificationFlight<T> {
    pub async fn run(
        &self,
        revision: Uuid,
        operation: impl Future<Output = CommerceVerifyResult<T>> + Send + 'static,
    ) -> CommerceVerifyResult<T> {
        let flight = {
            let mut active = self.active.lock().await;
            active.retain(|_, receiver| receiver.strong_count() > 0);
            if let Some(flight) = active.get(&revision).and_then(Weak::upgrade) {
                flight
            } else {
                let (sender, receiver) = watch::channel(None);
                let flight = Arc::new(receiver);
                active.insert(revision, Arc::downgrade(&flight));
                let owner = flight.clone();
                tokio::spawn(async move {
                    let result = operation.await;
                    sender.send_replace(Some(result));
                    drop(owner);
                });
                flight
            }
        };
        let mut receiver = (*flight).clone();
        let result = receiver.wait_for(|result| result.is_some()).await;
        match result {
            Ok(result) => result.as_ref().expect("verification completed").clone(),
            Err(_) => Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "integration_verification_interrupted",
            )),
        }
    }
}

pub struct VaultwardenUnlockChallenge {
    pub nonce: Uuid,
    pub session_digest: [u8; 32],
    pub revision: Uuid,
    pub pin_generation: Option<Uuid>,
    pub expires: std::time::Instant,
}

/// The stored record is authoritative. A watch snapshot fans committed changes
/// out immediately to the single app's mailbox, ingress and worker modules.
pub struct IntegrationAdministration {
    pub chat_media: Option<crate::chat::media::MediaStore>,
    pub store: IntegrationSettingsStore,
    pub vaultwarden_origin: watch::Sender<Option<String>>,
    pub vaultwarden_write: Mutex<()>,
    pub vaultwarden_unlock: Mutex<HashMap<[u8; 32], VaultwardenUnlockChallenge>>,
    pub gmail: watch::Sender<Option<SavedGmailSettings>>,
    pub gmail_write: Arc<Mutex<()>>,
    pub zernio_write: Mutex<()>,
    pub meta_write: Mutex<()>,
    pub codex_write: Mutex<()>,
    pub google_translate_write: Mutex<()>,
    pub amazon_sp_write: Mutex<()>,
    pub amazon_ads_write: Mutex<()>,
    pub amazon_ads_refresh_flight: CommerceVerificationFlight<AmazonAdsVerifyResponse>,
    pub etsy_write: Mutex<()>,
    pub etsy_refresh_flight: CommerceVerificationFlight<EtsyVerifyResponse>,
    pub medusa_write: Mutex<()>,
    pub fedex_write: Mutex<()>,
    pub ups_write: Mutex<()>,
    pub yuntu_write: Mutex<()>,
    pub shipping_token_cache: ShippingTokenCache,
    #[doc(hidden)]
    pub shipping_quote_snapshots: crate::shipping_quote_snapshot::ShippingQuoteSnapshots,
    /// Bounded workspace-wide live quotes (both tool and integration trial).
    pub shipping_quote_slots: Semaphore,
    pub gmail_origin_override: Option<String>,
    pub zernio_origin_override: Option<String>,
    pub google_translate_origin_override: Option<String>,
    pub amazon_lwa_origin_override: Option<String>,
    pub amazon_sp_origin_override: Option<String>,
    pub amazon_ads_origin_override: Option<String>,
    pub etsy_connect_origin_override: Option<String>,
    pub etsy_api_origin_override: Option<String>,
    pub medusa_origin_override: Option<String>,
    pub fedex_origin_override: Option<String>,
    pub ups_origin_override: Option<String>,
    pub yuntu_origin_override: Option<String>,
    pub tracking_available: bool,
    pub webhook_available: bool,
    pub sync_available: bool,
}

impl IntegrationAdministration {
    pub async fn new(
        store: IntegrationSettingsStore,
        tracking_available: bool,
        webhook_available: bool,
        sync_available: bool,
    ) -> Result<Self, IntegrationSettingsError> {
        let gmail = store.read(Provider::Gmail).await?.map(|(_, value)| value);
        // The optional vault never adds database work to account/session reads.
        // Like Gmail this single-app committed snapshot is updated by its writer.
        let vaultwarden_origin = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            store.read_vaultwarden(),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .filter(|cfg| cfg.enabled && cfg.verified_version.is_some())
        .and_then(|cfg| cfg.origin);
        let read_origin = |name| {
            std::env::var(name)
                .ok()
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .filter(|s| !s.is_empty())
        };
        let isolated_test_mode =
            std::env::var("GETRICH_ISOLATED_TEST_MODE").ok().as_deref() == Some("1");
        let allow_test_override = isolated_test_mode || std::env::var("FACAI_TEST_DB_URL").is_ok();
        let gmail_origin_override = if allow_test_override {
            read_origin("GETRICH_TEST_GMAIL_API_ORIGIN")
        } else {
            None
        };
        Ok(Self {
            store,
            chat_media: None,
            vaultwarden_origin: watch::channel(vaultwarden_origin).0,
            vaultwarden_write: Mutex::new(()),
            vaultwarden_unlock: Mutex::new(HashMap::new()),
            gmail: watch::channel(gmail).0,
            gmail_write: Arc::new(Mutex::new(())),
            zernio_write: Mutex::new(()),
            meta_write: Mutex::new(()),
            codex_write: Mutex::new(()),
            google_translate_write: Mutex::new(()),
            amazon_sp_write: Mutex::new(()),
            amazon_ads_write: Mutex::new(()),
            amazon_ads_refresh_flight: CommerceVerificationFlight::default(),
            etsy_write: Mutex::new(()),
            etsy_refresh_flight: CommerceVerificationFlight::default(),
            medusa_write: Mutex::new(()),
            fedex_write: Mutex::new(()),
            ups_write: Mutex::new(()),
            yuntu_write: Mutex::new(()),
            shipping_token_cache: ShippingTokenCache::new(),
            shipping_quote_snapshots: Default::default(),
            shipping_quote_slots: Semaphore::new(2),
            gmail_origin_override,
            // Zernio's mock URL is confined to explicitly isolated DB runs.
            zernio_origin_override: std::env::var("FACAI_TEST_DB_URL")
                .ok()
                .and_then(|_| read_origin("ZERNIO_TEST_API_ORIGIN")),
            google_translate_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_GOOGLE_TRANSLATE_API_ORIGIN"))
                .flatten(),
            amazon_lwa_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_AMAZON_LWA_ORIGIN"))
                .flatten(),
            amazon_sp_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_AMAZON_SP_ORIGIN"))
                .flatten(),
            amazon_ads_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_AMAZON_ADS_ORIGIN"))
                .flatten(),
            etsy_connect_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_ETSY_CONNECT_ORIGIN"))
                .flatten(),
            etsy_api_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_ETSY_API_ORIGIN"))
                .flatten(),
            medusa_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_MEDUSA_API_ORIGIN"))
                .flatten(),
            fedex_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_FEDEX_API_ORIGIN"))
                .flatten(),
            ups_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_UPS_API_ORIGIN"))
                .flatten(),
            yuntu_origin_override: allow_test_override
                .then(|| read_origin("GETRICH_TEST_YUNTU_API_ORIGIN"))
                .flatten(),
            tracking_available,
            webhook_available,
            sync_available,
        })
    }
}

pub fn valid_ident(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

pub fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

pub fn valid_webhook_secret(value: &str) -> bool {
    value.len() >= 16 && valid_key(value)
}

/// Owner-run, one-shot import: validate local inputs only and never replace a
/// saved configuration. No requests to a provider, no secret output.
pub async fn import_legacy_environment(
    store: &IntegrationSettingsStore,
) -> Result<usize, &'static str> {
    let mut imported = 0;
    if store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
        .map_err(|_| "Could not read saved Zernio settings.")?
        .is_none()
        && let Some(api_key) = read_secret("ZERNIO_API_KEY", "ZERNIO_API_KEY_FILE").await?
    {
        if !valid_key(&api_key) {
            return Err("Invalid legacy Zernio key.");
        }
        if store
            .write(
                Provider::Zernio,
                None,
                &SavedZernioSettings {
                    enabled: true,
                    api_key,
                    webhook_secret: None,
                    webhook_generation: None,
                    inbox_accounts: Vec::new(),
                    channel_settings: std::collections::BTreeMap::new(),
                },
            )
            .await
            .map_err(|_| "Could not import Zernio settings.")?
            .is_some()
        {
            imported += 1;
        }
    }
    Ok(imported)
}

fn env_value(name: &str) -> Result<Option<String>, &'static str> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value.trim().to_owned()).filter(|value| !value.is_empty())),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => Err("Invalid legacy integration configuration encoding."),
    }
}

async fn read_secret(direct: &str, file: &str) -> Result<Option<String>, &'static str> {
    match (env_value(direct)?, env_value(file)?) {
        (Some(_), Some(_)) => Err("Configure only one source for each integration secret."),
        (None, Some(path)) => tokio::fs::read_to_string(path)
            .await
            .map(|value| Some(value.trim().to_owned()).filter(|value| !value.is_empty()))
            .map_err(|_| "Could not read a legacy integration secret file."),
        (value, None) => Ok(value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn overlapping_commerce_verifications_share_one_operation_only() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let flight = Arc::new(CommerceVerificationFlight::default());
        let revision = Uuid::new_v4();
        let other_revision = Uuid::new_v4();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (complete, waiting) = tokio::sync::oneshot::channel();
        let count = Arc::new(AtomicUsize::new(0));
        let first = {
            let flight = flight.clone();
            let count = count.clone();
            tokio::spawn(async move {
                flight
                    .run(revision, async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        started.send(()).unwrap();
                        waiting.await.unwrap();
                        Ok(1)
                    })
                    .await
            })
        };
        ready.await.unwrap();
        // Cancel the HTTP waiter: the owner must still finish the first operation.
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        assert_eq!(flight.run(other_revision, async { Ok(2) }).await, Ok(2));
        let waiters = (0..100)
            .map(|_| {
                let flight = flight.clone();
                let count = count.clone();
                tokio::spawn(async move {
                    flight
                        .run(revision, async move {
                            count.fetch_add(1, Ordering::SeqCst);
                            Ok(99)
                        })
                        .await
                })
            })
            .collect::<Vec<_>>();
        // Each waiter should join before releasing the provider.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let active = flight.active.lock().await;
                if active
                    .get(&revision)
                    .is_some_and(|weak| weak.strong_count() >= 101)
                {
                    break;
                }
                drop(active);
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("all waiters joined the active flight");
        complete.send(()).unwrap();
        for waiter in waiters {
            assert_eq!(waiter.await.unwrap(), Ok(1));
        }
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(flight.run(revision, async { Ok(3) }).await, Ok(3));
    }
}

#[cfg(test)]
mod amazon_sp_authorization_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_sp_configuration_preserves_grant_without_reauthorization() {
        let legacy = json!({
            "region": "na", "client_id": "test-app", "client_secret": "test-secret",
            "refresh_token": "test-refresh", "selected_marketplace_id": "US",
            "marketplaces": [{"marketplaceId":"US","name":"US","countryCode":"US","defaultCurrencyCode":"USD","isParticipating":true}],
            "last_health": "healthy"
        });
        let saved: SavedAmazonSpApiSettings = serde_json::from_value(legacy).unwrap();
        let grant = saved.authorization(None).unwrap();
        assert_eq!(grant.refresh_token, "test-refresh");
        assert_eq!(grant.region, CommerceAmazonRegion::Na);
        assert_eq!(grant.selected_marketplace_id.as_deref(), Some("US"));
        let current = serde_json::to_value(saved).unwrap();
        assert!(current.get("refresh_token").is_none());
        assert_eq!(current["authorizations"].as_array().unwrap().len(), 1);
        let restored: SavedAmazonSpApiSettings = serde_json::from_value(current).unwrap();
        assert_eq!(restored.authorization(None).unwrap().id, "legacy");
    }
    #[test]
    fn legacy_sp_health_requires_a_participating_marketplace() {
        let legacy = json!({
            "region": "na", "client_id": "test-app", "client_secret": "test-secret",
            "refresh_token": "test-refresh", "selected_marketplace_id": "US",
            "marketplaces": [{"marketplaceId":"US","name":"US","countryCode":"US","defaultCurrencyCode":"USD","isParticipating":false}],
            "last_health": "healthy"
        });
        let saved: SavedAmazonSpApiSettings = serde_json::from_value(legacy).unwrap();
        let grant = saved.authorization(None).unwrap();
        assert_eq!(grant.refresh_token, "test-refresh");
        assert!(grant.selected_marketplace_id.is_none());
        assert_eq!(grant.last_health.as_deref(), Some("unverified"));
    }
}

#[cfg(test)]
mod instagram_binding_tests {
    use super::*;
    fn grant(ids: &[&str]) -> InstagramBusinessGrant {
        InstagramBusinessGrant {
            access_token: "fixture".into(),
            account_ids: ids.iter().map(|id| id.to_string()).collect(),
            granted_scopes: vec!["instagram_basic".into(), "instagram_manage_messages".into()],
            expires_at_ms: None,
            non_expiring: true,
        }
    }
    #[test]
    fn only_verified_expiry_and_granted_chat_permissions_enable_messaging() {
        let mut g = grant(&["1"]);
        assert!(g.usable(100));
        g.non_expiring = false;
        assert!(!g.usable(100));
        g.expires_at_ms = Some(101);
        assert!(g.usable(100));
        assert!(!g.usable(101));
        g.granted_scopes.pop();
        assert!(!g.usable(100));
    }
    #[test]
    fn moved_accounts_have_one_authority_and_refresh_preserves_other_businesses() {
        let mut cfg = SavedMetaInstagramSettings {
            config_id: Some("123".into()),
            ..Default::default()
        };
        cfg.bind_grant("a".into(), grant(&["1", "2"]));
        cfg.bind_grant("b".into(), grant(&["2", "3"]));
        assert_eq!(cfg.grants["a"].account_ids, ["1"]);
        assert!(cfg.grant("2").is_some());
        cfg.bind_grant("b".into(), grant(&["3"]));
        assert!(cfg.grant("2").is_none());
        assert!(cfg.grant("1").is_some());
        assert!(cfg.grant("3").is_some());
    }
}
