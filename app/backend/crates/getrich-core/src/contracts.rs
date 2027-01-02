use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

pub use crate::crm_contracts::*;
pub use crate::mail_conversation_contracts::*;

use crate::validation::{
    CONTACT_EMAIL_RE, is_opaque_id, is_preference_text, is_thread_id, is_uuid, is_valid_content_id,
    is_valid_currency_code, is_valid_time, normalize_login_email,
};

/// Ephemeral presentation returned by an authorized external directory.
/// The external ID has meaning only within the source account.
#[derive(Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExternalContactProfile {
    pub external_id: String,
    pub display_name: Option<String>,
    pub username: Option<String>,
    pub avatar_url: Option<String>,
}

pub const MAX_BLOCKED_SENDERS: usize = 500;
pub const PREFERENCES_PATCH_BODY_LIMIT: usize =
    MAX_BLOCKED_SENDERS * (6 * (254 + 128 + 64) + 64) + 8192;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct EmptyObject {}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ApiErrorResponse {
    #[schema(min_length = 1)]
    pub error: String,
    #[serde(rename = "retryAfter", skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub retry_after: Option<u64>,
}

impl ApiErrorResponse {
    pub fn new(error: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            retry_after: None,
        }
    }

    pub fn with_retry_after(error: impl Into<String>, retry_after: u64) -> Self {
        Self {
            error: error.into(),
            retry_after: Some(retry_after),
        }
    }
}

// ============================================================================
// Account & Session
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SessionResponse {
    pub email: String,
    #[serde(rename = "isSuperAdmin")]
    pub is_super_admin: bool,
    #[serde(
        rename = "vaultwardenOrigin",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub vaultwarden_origin: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct VaultwardenConfigurationResponse {
    pub revision: Option<String>,
    pub origin: Option<String>,
    pub enabled: bool,
    pub verified_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_email: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_pin: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultwardenUpdateRequest {
    pub revision: Option<String>,
    pub origin: String,
    pub enabled: bool,
    #[serde(default)]
    pub vault_email: Option<String>,
    #[serde(default)]
    pub master_password: Option<String>,
    #[schema(write_only = true)]
    pub pin: Option<String>,
}
impl Drop for VaultwardenUpdateRequest {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.master_password.zeroize();
        self.pin.zeroize();
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultwardenUnlockRequest {
    pub origin: String,
    pub challenge: Option<String>,
    #[schema(write_only = true)]
    pub account_password: Option<String>,
    #[schema(write_only = true)]
    pub pin: Option<String>,
}
impl Drop for VaultwardenUnlockRequest {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.account_password.zeroize();
        self.pin.zeroize();
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultwardenPinRequest {
    pub revision: String,
    pub origin: String,
    pub challenge: String,
    pub vault_email: String,
    #[schema(write_only = true)]
    pub master_password: String,
    #[schema(write_only = true)]
    pub pin: String,
}
impl Drop for VaultwardenPinRequest {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.master_password.zeroize();
        self.pin.zeroize();
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct VaultwardenUnlockResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub challenge: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub master_password: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultwardenTestRequest {
    pub origin: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct VaultwardenTestResponse {
    pub origin: String,
    pub version: String,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    #[schema(max_length = 254, pattern = r"^[^@\s]+@[^@\s]+$")]
    pub email: String,
    #[schema(min_length = 1, max_length = 128, write_only = true)]
    pub password: String,
}

impl std::fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginRequest")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

impl Drop for LoginRequest {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.password);
    }
}

impl LoginRequest {
    pub fn validate_and_normalize(&self) -> Option<(String, &str)> {
        let email = normalize_login_email(&self.email)?;
        if self.password.is_empty() || self.password.len() > 128 {
            return None;
        }
        Some((email, &self.password))
    }
}

// ============================================================================
// Account Mail Preferences
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum RemoteImagesMode {
    Manual,
    Always,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum ReplyMode {
    #[serde(rename = "reply")]
    Reply,
    #[serde(rename = "replyAll")]
    ReplyAll,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct BlockedSender {
    #[schema(max_length = 254, pattern = "@")]
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(max_length = 128, nullable = false)]
    pub name: Option<String>,
    #[serde(rename = "blockedAt", skip_serializing_if = "Option::is_none")]
    #[schema(max_length = 64, nullable = false)]
    pub blocked_at: Option<String>,
}

impl BlockedSender {
    pub fn is_valid(&self) -> bool {
        if self.email.len() > 254 || !self.email.trim().contains('@') {
            return false;
        }
        if let Some(ref name) = self.name
            && name.len() > 128
        {
            return false;
        }
        if let Some(ref blocked_at) = self.blocked_at
            && blocked_at.len() > 64
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailPreferences {
    #[serde(rename = "mailRemoteImagesEnabled")]
    pub mail_remote_images_enabled: bool,
    #[serde(rename = "mailRemoteImagesMode")]
    pub mail_remote_images_mode: RemoteImagesMode,
    #[serde(rename = "mailOpenTrackingEnabled")]
    pub mail_open_tracking_enabled: bool,
    #[serde(rename = "mailBlockTrackersEnabled")]
    pub mail_block_trackers_enabled: bool,
    #[serde(rename = "mailNotificationsEnabled")]
    pub mail_notifications_enabled: bool,
    #[serde(rename = "chatNotificationsEnabled", default = "default_true_pref")]
    pub chat_notifications_enabled: bool,
    #[serde(rename = "taskNotificationsEnabled", default = "default_true_pref")]
    pub task_notifications_enabled: bool,
    #[serde(rename = "mailNotificationScope")]
    #[schema(max_length = 128, pattern = r"\S")]
    pub mail_notification_scope: String,
    #[serde(rename = "mailNotificationPreview")]
    pub mail_notification_preview: bool,
    #[serde(rename = "mailNotificationSound")]
    pub mail_notification_sound: bool,
    #[serde(rename = "quietHoursEnabled")]
    pub quiet_hours_enabled: bool,
    #[serde(rename = "quietHoursStart")]
    #[schema(pattern = r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
    pub quiet_hours_start: String,
    #[serde(rename = "quietHoursEnd")]
    #[schema(pattern = r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
    pub quiet_hours_end: String,
    #[serde(rename = "browserNotificationsEnabled")]
    pub browser_notifications_enabled: bool,
    #[serde(rename = "mailDefaultSendAccount")]
    #[schema(max_length = 128, pattern = r"\S")]
    pub mail_default_send_account: String,
    #[serde(rename = "mailDefaultReplyMode")]
    pub mail_default_reply_mode: ReplyMode,
    #[serde(rename = "mailUndoSendSeconds")]
    #[schema(minimum = 0, maximum = 10)]
    pub mail_undo_send_seconds: i32,
    #[serde(rename = "mailAutoArchiveOnSend")]
    pub mail_auto_archive_on_send: bool,
    #[serde(rename = "mailBlockedSenders")]
    #[schema(max_items = 500)]
    pub mail_blocked_senders: Vec<BlockedSender>,
}

fn default_true_pref() -> bool {
    true
}

fn deserialize_non_null_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailPreferencesPatch {
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailRemoteImagesEnabled"
    )]
    #[schema(nullable = false)]
    pub mail_remote_images_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailRemoteImagesMode"
    )]
    #[schema(nullable = false)]
    pub mail_remote_images_mode: Option<RemoteImagesMode>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailOpenTrackingEnabled"
    )]
    #[schema(nullable = false)]
    pub mail_open_tracking_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailBlockTrackersEnabled"
    )]
    #[schema(nullable = false)]
    pub mail_block_trackers_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailNotificationsEnabled"
    )]
    #[schema(nullable = false)]
    pub mail_notifications_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailNotificationScope"
    )]
    #[schema(max_length = 128, pattern = r"\S", nullable = false)]
    pub mail_notification_scope: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailNotificationPreview"
    )]
    #[schema(nullable = false)]
    pub mail_notification_preview: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailNotificationSound"
    )]
    #[schema(nullable = false)]
    pub mail_notification_sound: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "quietHoursEnabled"
    )]
    #[schema(nullable = false)]
    pub quiet_hours_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "quietHoursStart"
    )]
    #[schema(pattern = r"^(?:[01]\d|2[0-3]):[0-5]\d$", nullable = false)]
    pub quiet_hours_start: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "quietHoursEnd"
    )]
    #[schema(pattern = r"^(?:[01]\d|2[0-3]):[0-5]\d$", nullable = false)]
    pub quiet_hours_end: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "browserNotificationsEnabled"
    )]
    #[schema(nullable = false)]
    pub browser_notifications_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailDefaultSendAccount"
    )]
    #[schema(max_length = 128, pattern = r"\S", nullable = false)]
    pub mail_default_send_account: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailDefaultReplyMode"
    )]
    #[schema(nullable = false)]
    pub mail_default_reply_mode: Option<ReplyMode>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailUndoSendSeconds"
    )]
    #[schema(minimum = 0, maximum = 10, nullable = false)]
    pub mail_undo_send_seconds: Option<i32>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailAutoArchiveOnSend"
    )]
    #[schema(nullable = false)]
    pub mail_auto_archive_on_send: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "mailBlockedSenders"
    )]
    #[schema(max_items = 500, nullable = false)]
    pub mail_blocked_senders: Option<Vec<BlockedSender>>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "chatNotificationsEnabled"
    )]
    #[schema(nullable = false)]
    pub chat_notifications_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_non_null_option",
        rename = "taskNotificationsEnabled"
    )]
    #[schema(nullable = false)]
    pub task_notifications_enabled: Option<bool>,
}

impl MailPreferencesPatch {
    pub fn is_valid(&self) -> bool {
        let has_any = self.mail_remote_images_enabled.is_some()
            || self.mail_remote_images_mode.is_some()
            || self.mail_open_tracking_enabled.is_some()
            || self.mail_block_trackers_enabled.is_some()
            || self.mail_notifications_enabled.is_some()
            || self.mail_notification_scope.is_some()
            || self.mail_notification_preview.is_some()
            || self.mail_notification_sound.is_some()
            || self.quiet_hours_enabled.is_some()
            || self.quiet_hours_start.is_some()
            || self.quiet_hours_end.is_some()
            || self.browser_notifications_enabled.is_some()
            || self.mail_default_send_account.is_some()
            || self.mail_default_reply_mode.is_some()
            || self.mail_undo_send_seconds.is_some()
            || self.mail_auto_archive_on_send.is_some()
            || self.mail_blocked_senders.is_some()
            || self.chat_notifications_enabled.is_some()
            || self.task_notifications_enabled.is_some();
        if !has_any {
            return false;
        }
        if let Some(ref scope) = self.mail_notification_scope
            && !is_preference_text(scope)
        {
            return false;
        }
        if let Some(ref start) = self.quiet_hours_start
            && !is_valid_time(start)
        {
            return false;
        }
        if let Some(ref end) = self.quiet_hours_end
            && !is_valid_time(end)
        {
            return false;
        }
        if let Some(ref acc) = self.mail_default_send_account
            && !is_preference_text(acc)
        {
            return false;
        }
        if let Some(sec) = self.mail_undo_send_seconds
            && ![0, 3, 5, 10].contains(&sec)
        {
            return false;
        }
        if let Some(ref list) = self.mail_blocked_senders
            && (list.len() > MAX_BLOCKED_SENDERS || list.iter().any(|item| !item.is_valid()))
        {
            return false;
        }
        true
    }
}

// ============================================================================
// Zernio & Frankfurter
// ============================================================================

mod nullable_field {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<String>::deserialize(deserializer).map(Some)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IntegrationWebhookState {
    #[default]
    Disabled,
    PendingSecret,
    Enabled,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationGmailUpdateRequest {
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, required = true, nullable = true)]
    pub revision: Option<Option<String>>,
    pub client_id: String,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub pubsub_project_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub pubsub_topic: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub pubsub_subscription: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub pubsub_audience: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub pubsub_service_account_email: Option<Option<String>>,
    pub pubsub_enabled: Option<bool>,
    pub sync_enabled: Option<bool>,
    pub tracking_enabled: Option<bool>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationGmailTestRequest {
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub revision: Option<Option<String>>,
    pub client_id: String,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    pub pubsub_project_id: Option<String>,
    pub pubsub_topic: Option<String>,
    pub pubsub_subscription: Option<String>,
    pub pubsub_audience: Option<String>,
    pub pubsub_service_account_email: Option<String>,
    pub pubsub_enabled: Option<bool>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IntegrationGmailTestState {
    Verified,
    InvalidClientId,
    MissingSecret,
    InvalidPubsubConfig,
    Unavailable,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GmailIntegrationConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub revision: Option<String>,
    pub client_id: Option<String>,
    pub has_client_secret: bool,
    pub pubsub_project_id: Option<String>,
    pub pubsub_topic: Option<String>,
    pub pubsub_subscription: Option<String>,
    pub pubsub_audience: Option<String>,
    pub pubsub_service_account_email: Option<String>,
    pub pubsub_enabled: bool,
    pub sync_enabled: bool,
    pub tracking_enabled: bool,
    pub tracking_available: bool,
    pub callback_url: String,
    pub pubsub_webhook_url: String,
    pub required_scopes: Vec<String>,
    /// Additional consent requested for contact avatars. Older servers omit this field.
    #[schema(required = false)]
    pub optional_scopes: Vec<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GmailIntegrationTestResponse {
    pub state: IntegrationGmailTestState,
    pub callback_url: String,
    pub pubsub_webhook_url: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GmailAuthorizeRequest {
    #[serde(rename = "returnTo")]
    pub return_to: Option<String>,
    #[serde(rename = "reauthorizeEmail")]
    pub reauthorize_email: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GmailAuthorizeResponse {
    pub url: String,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationZernioDraft {
    #[schema(write_only = true)]
    pub api_key: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationZernioUpdateRequest {
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, required = true, nullable = true)]
    pub revision: Option<Option<String>>,
    #[schema(write_only = true)]
    pub api_key: Option<String>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true, write_only = true)]
    pub webhook_secret: Option<Option<String>>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ZernioIntegrationConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub revision: Option<String>,
    pub has_api_key: bool,
    pub has_webhook_secret: bool,
    pub webhook_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationCapabilities {
    pub can_configure: bool,
    pub can_toggle: bool,
    pub can_authorize: bool,
    pub can_sync: bool,
    pub can_webhook: bool,
    pub can_health_check: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationLifecycleSummary {
    pub provider_id: String,
    pub enabled: bool,
    pub configured: bool,
    pub health: String,
    pub runtime_state: String,
    pub connected_accounts: Option<i64>,
    pub last_checked_at: Option<String>,
    pub updated_at: Option<String>,
    pub revision: Option<String>,
    pub capabilities: IntegrationCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationLifecycleListResponse {
    pub integrations: Vec<IntegrationLifecycleSummary>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationToggleRequest {
    pub enabled: bool,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationToggleResponse {
    pub integration: IntegrationLifecycleSummary,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WechatBotStatus {
    pub enabled: bool,
    pub revision: uuid::Uuid,
    pub accounts: Vec<WechatBotAccount>,
    pub protocol_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WechatBotAccount {
    pub connection_id: uuid::Uuid,
    pub display_name: String,
    pub owner_hint: String,
    pub enabled: bool,
    pub state: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WechatBotLogin {
    pub id: uuid::Uuid,
    pub state: String,
    pub qr_data_url: Option<String>,
    pub owner_hint: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
pub enum WechatBotBindRequest {
    Add(WechatBotAddRequest),
    Reauthorize(WechatBotReauthorizeRequest),
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WechatBotAddRequest {
    pub display_name: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WechatBotReauthorizeRequest {
    pub connection_id: uuid::Uuid,
    pub revision: uuid::Uuid,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct WechatBotPollRequest {
    pub id: uuid::Uuid,
    pub pin: Option<String>,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct WechatBotCancelRequest {
    pub id: uuid::Uuid,
}

#[derive(Serialize, ToSchema)]
pub struct WechatBotCancelled {
    pub ok: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WechatBotManageRequest {
    pub connection_id: uuid::Uuid,
    pub revision: uuid::Uuid,
    pub action: WechatBotAction,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum WechatBotAction {
    Enable,
    Disable,
    Unbind,
}

#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IntegrationCredential {
    GmailClientSecret,
    ZernioApiKey,
    ZernioWebhookSecret,
    GoogleTranslateApiKey,
    AmazonSpClientSecret,
    AmazonSpRefreshToken,
    AmazonAdsClientSecret,
    AmazonAdsRefreshToken,
    EtsySharedSecret,
    MedusaSecretApiKey,
    FedexApiKey,
    FedexSecretKey,
    UpsClientSecret,
    YuntuAppSecret,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct IntegrationCredentialRevealRequest {
    pub authorization_id: Option<String>,
    pub credential: IntegrationCredential,
    pub revision: String,
    #[schema(write_only = true)]
    pub account_password: Option<String>,
}
impl Drop for IntegrationCredentialRevealRequest {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.account_password.zeroize();
    }
}

#[derive(Serialize, ToSchema)]
pub struct IntegrationCredentialRevealResponse {
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTranslateConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub default_target_language: String,
    pub api_key_masked: Option<String>,
    pub revision: Option<String>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoogleTranslateUpdateRequest {
    #[schema(write_only = true)]
    pub api_key: Option<String>,
    pub default_target_language: Option<String>,
    pub revision: Option<Option<String>>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoogleTranslateTestRequest {
    #[schema(write_only = true)]
    pub api_key: Option<String>,
    pub target_language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTranslateTestResponse {
    pub state: String,
    pub detected_source_language: Option<String>,
    pub translated_text: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoogleTranslateTextRequest {
    pub texts: Vec<String>,
    pub source: Option<String>,
    pub target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTranslateTextItem {
    pub translated_text: String,
    pub detected_source_language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTranslateTextResponse {
    pub target_language: String,
    pub translations: Vec<GoogleTranslateTextItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum CommerceAmazonRegion {
    Na,
    Eu,
    Fe,
}

/// Optional display slot. The seller authorization ID remains the only identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum AmazonSpApiPreset {
    Na,
    Eu,
    Jp,
    Au,
}

impl AmazonSpApiPreset {
    pub fn region(self) -> CommerceAmazonRegion {
        match self {
            Self::Na => CommerceAmazonRegion::Na,
            Self::Eu => CommerceAmazonRegion::Eu,
            Self::Jp | Self::Au => CommerceAmazonRegion::Fe,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonMarketplaceInfo {
    pub marketplace_id: String,
    pub name: String,
    pub country_code: String,
    pub default_currency_code: Option<String>,
    pub is_participating: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonSpApiAuthorization {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<AmazonSpApiPreset>,
    pub name: String,
    pub region: CommerceAmazonRegion,
    pub seller_id: Option<String>,
    pub has_refresh_token: bool,
    pub selected_marketplace_id: Option<String>,
    pub marketplaces: Vec<AmazonMarketplaceInfo>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonSpApiConfigurationResponse {
    pub authorizations: Vec<AmazonSpApiAuthorization>,
    pub default_authorization_id: Option<String>,
    pub configured: bool,
    pub enabled: bool,
    pub region: CommerceAmazonRegion,
    pub client_id: Option<String>,
    pub has_client_secret: bool,
    pub has_refresh_token: bool,
    pub selected_marketplace_id: Option<String>,
    pub marketplaces: Vec<AmazonMarketplaceInfo>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AmazonSpApiUpdateRequest {
    pub authorization_id: Option<String>,
    pub preset: Option<AmazonSpApiPreset>,
    #[serde(default)]
    pub new_authorization: bool,
    pub name: Option<String>,
    pub seller_id: Option<String>,
    #[serde(default)]
    pub make_default: bool,
    pub region: CommerceAmazonRegion,
    pub client_id: String,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    #[schema(write_only = true)]
    pub refresh_token: Option<String>,
    pub selected_marketplace_id: Option<String>,
    pub revision: Option<Option<String>>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AmazonSpApiTestRequest {
    pub authorization_id: Option<String>,
    #[serde(default)]
    pub new_authorization: bool,
    pub region: CommerceAmazonRegion,
    pub client_id: Option<String>,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    #[schema(write_only = true)]
    pub refresh_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonSpApiTestResponse {
    pub state: String,
    pub marketplaces: Vec<AmazonMarketplaceInfo>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonAdsProfileInfo {
    pub profile_id: String,
    pub country_code: String,
    pub currency_code: Option<String>,
    pub account_name: String,
    pub account_type: Option<String>,
    pub marketplace_string_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonAdsConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub authorized: bool,
    pub region: CommerceAmazonRegion,
    pub client_id: Option<String>,
    pub has_client_secret: bool,
    pub callback_url: String,
    pub selected_profile_id: Option<String>,
    pub profiles: Vec<AmazonAdsProfileInfo>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AmazonAdsUpdateRequest {
    pub region: CommerceAmazonRegion,
    pub client_id: String,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    #[schema(write_only = true)]
    pub refresh_token: Option<String>,
    pub selected_profile_id: Option<Option<String>>,
    pub revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonAdsOAuthStartResponse {
    pub authorization_url: String,
    pub callback_url: String,
    pub expires_in_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AmazonAdsVerifyResponse {
    pub state: String,
    pub profiles: Vec<AmazonAdsProfileInfo>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EtsyShopInfo {
    pub shop_id: String,
    pub shop_name: String,
    pub currency_code: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EtsyConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub authorized: bool,
    pub keystring: Option<String>,
    pub has_shared_secret: bool,
    /// Scopes requested by the next explicit OAuth authorization.
    pub scopes: Vec<String>,
    /// Actual scopes reported by Etsy; absent for existing unverified grants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granted_scopes: Option<Vec<String>>,
    pub callback_url: String,
    pub selected_shop_id: Option<String>,
    pub shops: Vec<EtsyShopInfo>,
    pub token_expires_at: Option<String>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EtsyUpdateRequest {
    pub keystring: String,
    pub shared_secret: Option<String>,
    /// Legacy field retained for older clients. New Etsy authorizations request all supported scopes.
    pub scopes: Option<Vec<String>>,
    pub selected_shop_id: Option<Option<String>>,
    pub revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EtsyOAuthStartResponse {
    pub authorization_url: String,
    pub callback_url: String,
    pub scopes: Vec<String>,
    pub expires_in_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EtsyVerifyResponse {
    pub state: String,
    pub refreshed: bool,
    pub shops: Vec<EtsyShopInfo>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationDisconnectResponse {
    pub disconnected: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MedusaStoreInfo {
    pub id: String,
    pub name: String,
    pub default_currency_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MedusaConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub base_url: Option<String>,
    pub has_secret_api_key: bool,
    pub secret_key_masked: Option<String>,
    pub selected_store_id: Option<String>,
    pub stores: Vec<MedusaStoreInfo>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MedusaUpdateRequest {
    pub base_url: String,
    pub secret_api_key: Option<String>,
    pub selected_store_id: Option<Option<String>>,
    pub revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MedusaTestRequest {
    pub base_url: String,
    pub secret_api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MedusaTestResponse {
    pub state: String,
    pub normalized_origin: Option<String>,
    pub stores: Vec<MedusaStoreInfo>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ShippingEnvironment {
    Sandbox,
    Production,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ShippingWeightUnit {
    Kg,
    Lb,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ShippingDimensionUnit {
    Cm,
    In,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FedExConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub account_number: Option<String>,
    pub api_key_masked: Option<String>,
    pub has_secret_key: bool,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FedExUpdateRequest {
    pub environment: ShippingEnvironment,
    pub account_number: String,
    #[schema(write_only = true)]
    pub api_key: Option<String>,
    #[schema(write_only = true)]
    pub secret_key: Option<String>,
    pub revision: Option<Option<String>>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FedExTestRequest {
    pub environment: ShippingEnvironment,
    pub account_number: Option<String>,
    #[schema(write_only = true)]
    pub api_key: Option<String>,
    #[schema(write_only = true)]
    pub secret_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub account_number: Option<String>,
    pub client_id: Option<String>,
    pub has_client_secret: bool,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsUpdateRequest {
    pub environment: ShippingEnvironment,
    pub account_number: String,
    pub client_id: String,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
    pub revision: Option<Option<String>>,
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsTestRequest {
    pub environment: ShippingEnvironment,
    pub account_number: Option<String>,
    pub client_id: Option<String>,
    #[schema(write_only = true)]
    pub client_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct YunTuConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub environment: ShippingEnvironment,
    pub app_id: Option<String>,
    pub has_app_secret: bool,
    pub source_key: Option<String>,
    pub origin_code: Option<String>,
    pub health: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct YunTuUpdateRequest {
    pub environment: ShippingEnvironment,
    pub app_id: String,
    pub app_secret: Option<String>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub source_key: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub origin_code: Option<Option<String>>,
    pub revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct YunTuTestRequest {
    pub environment: ShippingEnvironment,
    pub app_id: Option<String>,
    pub app_secret: Option<String>,
    pub source_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingTestResponse {
    pub state: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ShippingDutiesPayer {
    Sender,
    Recipient,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShippingCustomsDeclaration {
    pub description: String,
    pub country_of_manufacture: String,
    pub quantity: u32,
    pub net_weight_kg: f64,
    pub declared_value: f64,
    pub declared_currency: String,
    pub duties_payer: ShippingDutiesPayer,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShippingRateQuoteRequest {
    pub origin_country: Option<String>,
    pub origin_postal_code: Option<String>,
    pub origin_city: Option<String>,
    pub origin_state_province: Option<String>,
    pub destination_country: String,
    pub destination_postal_code: Option<String>,
    pub destination_city: Option<String>,
    pub destination_state_province: Option<String>,
    pub weight: f64,
    pub weight_unit: Option<ShippingWeightUnit>,
    pub length: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub dimension_unit: Option<ShippingDimensionUnit>,
    pub ship_date: Option<String>,
    pub providers: Option<Vec<String>>,
    pub customs_declaration: Option<ShippingCustomsDeclaration>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingToolProvider {
    pub provider_id: String,
    pub carrier_name: String,
    pub environment: ShippingEnvironment,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolsSettingsResponse {
    pub enabled: bool,
    pub available: bool,
    pub effective_enabled: bool,
    pub can_manage: bool,
    pub origin_country: Option<String>,
    pub origin_postal_code: Option<String>,
    pub origin_city: Option<String>,
    pub origin_state_province: Option<String>,
    pub revision: Option<String>,
    pub available_providers: Vec<ShippingToolProvider>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolsSettingsUpdateRequest {
    pub enabled: bool,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    pub origin_country: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    pub origin_postal_code: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    pub origin_city: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    pub origin_state_province: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_field::deserialize")]
    pub revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShippingToolQuoteRequest {
    pub destination_country: String,
    pub destination_postal_code: Option<String>,
    pub destination_city: Option<String>,
    pub destination_state_province: Option<String>,
    pub weight: f64,
    pub weight_unit: Option<ShippingWeightUnit>,
    pub length: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub dimension_unit: Option<ShippingDimensionUnit>,
    pub ship_date: Option<String>,
    pub providers: Option<Vec<String>>,
    pub customs_declaration: Option<ShippingCustomsDeclaration>,
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingFeeBreakdown {
    pub label: String,
    pub amount: Option<String>,
    pub currency: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingQuoteOption {
    pub provider_id: String,
    pub carrier_name: String,
    pub service_name: String,
    pub service_code: Option<String>,
    pub rate_kind: String,
    pub total_amount: Option<String>,
    pub currency: Option<String>,
    pub transit_days: Option<String>,
    pub delivery_date: Option<String>,
    pub billed_weight: Option<String>,
    pub billed_weight_unit: Option<String>,
    pub surcharges: Vec<ShippingFeeBreakdown>,
    pub is_sandbox: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingCarrierQuoteOutcome {
    pub warning: Option<String>,
    pub provider_id: String,
    pub carrier_name: String,
    pub success: bool,
    pub error: Option<String>,
    pub duration_ms: u64,
    pub quotes: Vec<ShippingQuoteOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingRateQuoteResponse {
    pub carriers: Vec<ShippingCarrierQuoteOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<ShippingQuoteSnapshot>,
}

/// Metadata for a complete, successful tool rate snapshot.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShippingQuoteSnapshot {
    pub captured_at: String,
    pub expires_at: String,
    pub hit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ZernioChannelAuthorization {
    pub connected_count: u64,
    pub reconnect_count: u64,
    pub parked_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ZernioAuthorizedAccount {
    pub platform: String,
    pub label: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Ord, PartialOrd, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SocialInboxChannel {
    Instagram,
    Facebook,
    Whatsapp,
}

impl SocialInboxChannel {
    pub const ALL: [Self; 3] = [Self::Instagram, Self::Facebook, Self::Whatsapp];
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxAccount {
    pub id: String,
    pub channel: SocialInboxChannel,
    pub label: String,
}

#[derive(Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxChannelState {
    pub channel: SocialInboxChannel,
    pub configured_enabled: bool,
    pub effective_enabled: bool,
    pub selected_account_count: usize,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxConfiguration {
    pub configured: bool,
    pub service_enabled: bool,
    pub accounts_unavailable: bool,
    pub revision: Option<String>,
    pub accounts: Vec<SocialInboxAccount>,
    pub selected_account_ids: Vec<String>,
    pub channel_settings: Vec<SocialInboxChannelState>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SocialInboxConfigurationUpdate {
    pub revision: String,
    pub account_ids: Vec<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SocialInboxChannelUpdateRequest {
    pub revision: String,
    pub channel: SocialInboxChannel,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub account_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxConversation {
    pub id: String,
    pub account_id: String,
    pub channel: SocialInboxChannel,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participant_username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participant_picture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_username: Option<String>,
    pub preview: String,
    pub updated_at: String,
    pub archived: bool,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_count: Option<u64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxList {
    pub accounts: Vec<SocialInboxAccount>,
    pub conversations: Vec<SocialInboxConversation>,
    pub failed_account_ids: Vec<String>,
    pub truncated: bool,
    pub webhook_change_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxPageQuery {
    pub cursor: Option<String>,
    pub archived: Option<bool>,
    pub account_id: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SocialInboxMessageQuery {
    pub account_id: String,
    pub conversation_id: String,
    pub cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxMessage {
    #[serde(skip)]
    pub attachments: Vec<crate::chat::ChatAttachmentMeta>,
    #[serde(skip)]
    pub media_unavailable: bool,
    #[serde(skip)]
    pub interaction: Option<crate::chat::ChatInteraction>,
    pub id: String,
    pub text: String,
    pub sent_at: Option<String>,
    pub outgoing: bool,
    pub delivery_status: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxMessages {
    pub messages: Vec<SocialInboxMessage>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SocialInboxReplyRequest {
    pub account_id: String,
    pub conversation_id: String,
    pub idempotency_key: String,
    pub text: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxReplyResponse {
    pub conversation_id: String,
    pub message_id: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInboxWebhookStatus {
    pub configured: bool,
    pub change_token: String,
    pub last_event_at: Option<String>,
    pub last_test_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ZernioStatusResponse {
    Verified {
        #[serde(rename = "accountCount")]
        account_count: u64,
        #[serde(rename = "connectedCount")]
        connected_count: u64,
        #[serde(rename = "reconnectCount")]
        reconnect_count: u64,
        #[serde(rename = "parkedCount")]
        parked_count: u64,
        #[schema(required = false)]
        channels: std::collections::BTreeMap<String, ZernioChannelAuthorization>,
        #[serde(rename = "authorizedAccounts")]
        #[schema(required = false)]
        authorized_accounts: Vec<ZernioAuthorizedAccount>,
    },
    NotConfigured,
    Disabled,
    Unavailable,
    InvalidKey,
    InsufficientAccess,
    BillingRequired,
    RateLimited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum FrankfurterSyncFrequency {
    #[serde(rename = "15m")]
    Every15m,
    #[serde(rename = "hourly")]
    Hourly,
    #[serde(rename = "6h")]
    Every6h,
    #[serde(rename = "daily")]
    Daily,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FrankfurterLastStatus {
    Healthy,
    Error,
    Unverified,
}

pub const FRANKFURTER_PUBLIC_API: &str = "https://api.frankfurter.dev/v2";

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FrankfurterSettings {
    #[serde(rename = "apiUrl")]
    #[schema(required = false)]
    pub api_url: String,
    pub enabled: bool,
    #[serde(rename = "baseCurrency")]
    #[schema(pattern = r"^[A-Z0-9]{2,10}$")]
    pub base_currency: String,
    #[serde(rename = "enabledAssets")]
    #[schema(max_items = 32)]
    pub enabled_assets: Vec<String>,
    #[serde(rename = "syncFrequency")]
    pub sync_frequency: FrankfurterSyncFrequency,
    #[serde(rename = "lastStatus")]
    pub last_status: FrankfurterLastStatus,
    #[serde(rename = "lastCheckedAt")]
    #[schema(required = true)]
    pub last_checked_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FrankfurterUpdateRequest {
    #[serde(rename = "apiUrl")]
    pub api_url: Option<String>,
    pub enabled: Option<bool>,
    #[serde(rename = "baseCurrency")]
    #[schema(pattern = r"^[A-Z0-9]{2,10}$")]
    pub base_currency: Option<String>,
    #[serde(rename = "enabledAssets")]
    #[schema(max_items = 32)]
    pub enabled_assets: Option<Vec<String>>,
    #[serde(rename = "syncFrequency")]
    pub sync_frequency: Option<FrankfurterSyncFrequency>,
}

impl FrankfurterUpdateRequest {
    pub fn is_valid(&self) -> bool {
        if let Some(ref base) = self.base_currency
            && !is_valid_currency_code(base)
        {
            return false;
        }
        if let Some(ref assets) = self.enabled_assets
            && (assets.len() > 32 || assets.iter().any(|a| !is_valid_currency_code(a)))
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FrankfurterTestRequest {
    #[serde(rename = "apiUrl")]
    pub api_url: Option<String>,
    #[serde(rename = "baseCurrency")]
    #[schema(pattern = r"^[A-Z0-9]{2,10}$")]
    pub base_currency: Option<String>,
    #[serde(rename = "enabledAssets")]
    #[schema(max_items = 32)]
    pub enabled_assets: Option<Vec<String>>,
}

impl FrankfurterTestRequest {
    pub fn is_valid(&self) -> bool {
        if let Some(ref base) = self.base_currency
            && !is_valid_currency_code(base)
        {
            return false;
        }
        if let Some(ref assets) = self.enabled_assets
            && (assets.len() > 32 || assets.iter().any(|a| !is_valid_currency_code(a)))
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FrankfurterSampleRate {
    #[schema(pattern = r"^[A-Z0-9]{2,10}$")]
    pub quote: String,
    pub rate: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FrankfurterTestState {
    Healthy,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FrankfurterTestResponse {
    pub state: FrankfurterTestState,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
    #[serde(rename = "sampleDate")]
    pub sample_date: String,
    #[serde(rename = "sampleRates")]
    #[schema(max_items = 10)]
    pub sample_rates: Vec<FrankfurterSampleRate>,
    pub message: String,
}

// ============================================================================
// Web Push & Foreground SSE
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushStatusResponse {
    #[serde(rename = "publicKey")]
    pub public_key: String,
    #[serde(rename = "endpointHash")]
    #[schema(required = true)]
    pub endpoint_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushSubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushSubscription {
    #[schema(max_length = 2048)]
    pub endpoint: String,
    #[serde(rename = "expirationTime")]
    pub expiration_time: Option<f64>,
    pub keys: PushSubscriptionKeys,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushSubscribeRequest {
    pub subscription: PushSubscription,
    #[serde(rename = "timeZone")]
    #[schema(max_length = 128, nullable = false)]
    pub time_zone: Option<String>,
}

impl PushSubscribeRequest {
    pub fn is_valid(&self) -> bool {
        if self.subscription.endpoint.len() > 2048 {
            return false;
        }
        if let Some(ref tz) = self.time_zone
            && tz.len() > 128
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushTestRequest {
    #[serde(rename = "testId")]
    #[schema(pattern = r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")]
    pub test_id: String,
}

impl PushTestRequest {
    pub fn is_valid(&self) -> bool {
        is_uuid(&self.test_id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushTestResponse {
    pub result: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushAckRequest {
    #[schema(pattern = r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")]
    pub receipt: String,
}

impl PushAckRequest {
    pub fn is_valid(&self) -> bool {
        is_uuid(&self.receipt)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PushAckResponse {
    pub accepted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ForegroundMailEvent {
    #[schema(pattern = r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")]
    pub receipt: String,
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub description: String,
    pub account: String,
    #[schema(pattern = r"^/app/mail(?:[?/#]|$)")]
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NotificationKind {
    MailNew,
    ChatMessage,
    TaskReminder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailNotice {
    SendFailed,
    MutationFailed,
    Health,
    Disconnected,
    SyncFailed,
    SendUnconfirmed,
    Recovered,
    Opened,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NotificationClient {
    Foreground,
    Windows,
    Browser,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationWaitRequest {
    pub surface: NotificationClient,
    #[schema(min_length = 1, max_length = 80, pattern = r"^[A-Za-z0-9_+/-]+$")]
    pub time_zone: String,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationWaitResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<WorkspaceNotificationEvent>,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NotificationClaimRequest {
    pub receipt: uuid::Uuid,
    pub accept: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NotificationTarget {
    MailThread {
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    ChatConversation {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "conversationId")]
        conversation_id: String,
        channel: SocialInboxChannel,
    },
    ChatInbox {
        #[serde(skip_serializing_if = "Option::is_none")]
        channel: Option<SocialInboxChannel>,
    },
    ChatConnectionConversation {
        #[serde(rename = "connectionId")]
        connection_id: uuid::Uuid,
        #[serde(rename = "externalThreadKey")]
        external_thread_key: String,
        channel: crate::chat::ChatChannel,
    },
    TaskDetail {
        #[serde(rename = "taskId")]
        task_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceNotificationEvent {
    pub id: String,
    pub receipt: String,
    pub kind: NotificationKind,
    pub workspace_scope: String,
    pub recipient: String,
    pub source_account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<crate::chat::ChatChannel>,
    pub created_at: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mail_notice: Option<MailNotice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub description: String,
    pub preview_redacted: bool,
    pub target: NotificationTarget,
    pub path: String,
}

/// Reserved transport-agnostic endpoint description for future desktop/Windows native
/// notification adapters. No Tauri plugin or Windows background push is implemented yet.
#[derive(Debug, Clone)]
pub enum NotificationDeliveryEndpoint {
    WebPush {
        device_id: String,
        subscription: PushSubscription,
    },
    DesktopNativeReserved {
        device_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationDeliveryOutcome {
    Sent,
    Retry,
    Gone,
    Unsupported,
}

/// Future desktop/Windows clients will implement this trait to forward authorized,
/// preference-redacted `WorkspaceNotificationEvent` payloads to OS native notification APIs.
pub trait NotificationDeliveryAdapter: Send + Sync {
    fn deliver<'a>(
        &'a self,
        event: &'a WorkspaceNotificationEvent,
        endpoint: &'a NotificationDeliveryEndpoint,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = NotificationDeliveryOutcome> + Send + 'a>>;
}

// ============================================================================
// Mail Integration & Mail API
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SystemCapabilitiesResponse {
    #[serde(rename = "serverVersion")]
    pub server_version: String,
    #[serde(rename = "apiVersion")]
    pub api_version: String,
    #[serde(rename = "minDesktopVersion")]
    pub min_desktop_version: String,
    #[serde(rename = "recommendedDesktopVersion")]
    pub recommended_desktop_version: String,
    #[serde(rename = "accountApiEnabled")]
    pub account_api_enabled: bool,
    #[serde(rename = "mailEnabled")]
    pub mail_enabled: bool,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Mailbox {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub id: String,
    pub email: String,
    pub provider: String,
    #[serde(rename = "canWrite", skip_serializing_if = "Option::is_none")]
    pub can_write: Option<bool>,
    #[serde(rename = "canDisconnect", skip_serializing_if = "Option::is_none")]
    pub can_disconnect: Option<bool>,
    #[serde(rename = "canSetSenderName", skip_serializing_if = "Option::is_none")]
    pub can_set_sender_name: Option<bool>,
    #[serde(rename = "senderName", skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    #[serde(rename = "signatureHtml", skip_serializing_if = "Option::is_none")]
    pub signature_html: Option<String>,
    #[serde(rename = "canSetSignature", skip_serializing_if = "Option::is_none")]
    pub can_set_signature: Option<bool>,
    #[serde(rename = "replyTo", skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(
        rename = "defaultNewSignature",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_new_signature: Option<bool>,
    #[serde(
        rename = "defaultReplySignature",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_reply_signature: Option<bool>,
    #[serde(
        rename = "canSetSenderDefaults",
        skip_serializing_if = "Option::is_none"
    )]
    pub can_set_sender_defaults: Option<bool>,
    #[serde(rename = "canTrack", skip_serializing_if = "Option::is_none")]
    pub can_track: Option<bool>,
    #[serde(rename = "authStatus", skip_serializing_if = "Option::is_none")]
    pub auth_status: Option<String>,
    #[serde(rename = "reauthReason", skip_serializing_if = "Option::is_none")]
    pub reauth_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailAccountsResponse {
    pub accounts: Vec<Mailbox>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailContact {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailTrackingState {
    Opened,
    Pending,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct BaseThread {
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub id: String,
    pub subject: String,
    pub unread: bool,
    pub starred: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailThread {
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub id: String,
    pub subject: String,
    pub unread: bool,
    pub starred: bool,
    pub snippet: String,
    #[schema(max_items = 8)]
    pub participants: Vec<MailContact>,
    #[serde(rename = "representativeFrom", skip_serializing_if = "Option::is_none")]
    #[schema(max_items = 8, nullable = false)]
    pub representative_from: Option<Vec<MailContact>>,
    #[serde(rename = "representativeTo", skip_serializing_if = "Option::is_none")]
    #[schema(max_items = 8, nullable = false)]
    pub representative_to: Option<Vec<MailContact>>,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
    #[schema(required = true)]
    pub timestamp: Option<u64>,
    #[schema(required = true)]
    pub count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracking: Option<MailTrackingState>,
    #[serde(
        rename = "trackingOpenedAt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tracking_opened_at: Option<String>,
    #[serde(
        rename = "trackingMessageId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(pattern = r"^[a-f0-9]{64}$", nullable = false)]
    pub tracking_message_id: Option<String>,
    #[serde(
        rename = "originalThreadIds",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(nullable = false)]
    pub original_thread_ids: Option<Vec<String>>,
    #[serde(
        rename = "conversationId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub conversation_id: Option<String>,
    #[serde(rename = "isMerged", default, skip_serializing_if = "Option::is_none")]
    pub is_merged: Option<bool>,
    #[serde(
        rename = "providerThreadCount",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub provider_thread_count: Option<u32>,
    #[serde(
        rename = "customSubject",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub custom_subject: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailInboxResponse {
    pub threads: Vec<MailThread>,
    #[serde(rename = "nextCursor")]
    #[schema(required = true)]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(pattern = "^archive$", nullable = false)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailInlineAssetRef {
    pub cid: String,
    #[serde(rename = "assetRef")]
    pub asset_ref: String,
    #[serde(rename = "sourceRevision")]
    pub source_revision: String,
    #[serde(
        rename = "authGeneration",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub auth_generation: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailAttachmentMeta {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub id: String,
    pub filename: String,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "byteSize")]
    #[schema(required = true)]
    pub byte_size: Option<u64>,
    #[serde(rename = "assetRef", default, skip_serializing_if = "Option::is_none")]
    pub asset_ref: Option<String>,
    #[serde(
        rename = "sourceRevision",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub source_revision: Option<String>,
    #[serde(
        rename = "authGeneration",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub auth_generation: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailMessageDetail {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub id: String,
    pub from: Vec<MailContact>,
    pub to: Vec<MailContact>,
    pub cc: Vec<MailContact>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<MailContact>,
    pub subject: String,
    #[schema(required = true)]
    pub timestamp: Option<u64>,
    pub snippet: String,
    pub body: String,
    #[serde(rename = "bodyMissing")]
    pub body_missing: bool,
    /// Confirmed membership in this mailbox's Sent folder, not inferred from From.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<bool>,
    /// Mailbox-authoritative per-message state; omitted for legacy/unknown rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread: Option<bool>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracking: Option<MailTrackingState>,
    #[serde(
        rename = "trackingOpenedAt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub tracking_opened_at: Option<String>,
    #[serde(rename = "inlineIds")]
    pub inline_ids: Vec<String>,
    #[serde(
        rename = "inlineAssetRefs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub inline_asset_refs: Option<Vec<MailInlineAssetRef>>,
    pub attachments: Vec<MailAttachmentMeta>,
    pub files: Vec<String>,
    #[serde(
        rename = "originalThreadId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(
        pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$",
        nullable = false
    )]
    pub original_thread_id: Option<String>,
    #[serde(
        rename = "conversationId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(
        pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$",
        nullable = false
    )]
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailThreadResponse {
    pub messages: Vec<MailMessageDetail>,
    #[serde(rename = "nextCursor")]
    #[schema(required = true)]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(pattern = "^archive$", nullable = false)]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refreshing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<MailConversationMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailThreadRouteResponse {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    pub thread: BaseThread,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailMessageResponse {
    pub message: MailMessageDetail,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DesktopMailSyncItem {
    /// Stable archive identity for desktop storage; not a message action handle.
    #[serde(rename = "cacheMessageId")]
    pub cache_message_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    #[serde(
        rename = "conversationId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub conversation_id: Option<String>,
    #[serde(
        rename = "customSubject",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub custom_subject: Option<String>,
    #[serde(rename = "threadSubject")]
    pub thread_subject: String,
    #[serde(rename = "threadLastActivityAt")]
    pub thread_last_activity_at: Option<u64>,
    pub timestamp: Option<u64>,
    pub subject: String,
    pub snippet: String,
    pub from: Vec<MailContact>,
    pub to: Vec<MailContact>,
    pub cc: Vec<MailContact>,
    pub bcc: Vec<MailContact>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<MailContact>,
    pub unread: bool,
    pub starred: bool,
    #[serde(rename = "deletedAt")]
    pub deleted_at: Option<String>,
    pub body: Option<String>,
    #[serde(rename = "bodyMissing")]
    pub body_missing: bool,
    pub truncated: bool,
    pub folders: Vec<String>,
    #[serde(rename = "inlineIds")]
    pub inline_ids: Vec<String>,
    #[serde(
        rename = "inlineAssetRefs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub inline_asset_refs: Option<Vec<MailInlineAssetRef>>,
    pub attachments: Vec<MailAttachmentMeta>,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DesktopMailSyncResponse {
    #[serde(rename = "archiveReady")]
    pub archive_ready: bool,
    #[serde(rename = "serverTime")]
    pub server_time: String,
    #[serde(rename = "hasMore")]
    pub has_more: bool,
    #[serde(rename = "nextCursorTs")]
    pub next_cursor_ts: Option<String>,
    #[serde(rename = "nextCursorId")]
    pub next_cursor_id: Option<String>,
    pub items: Vec<DesktopMailSyncItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailContactPictureResponse {
    #[schema(required = true)]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailInlineImageResponse {
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailUnreadCountResponse {
    #[serde(rename = "unreadCount")]
    #[schema(required = true)]
    pub unread_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailTotalCountResponse {
    #[serde(rename = "totalCount")]
    #[schema(required = true)]
    pub total_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailSidebarCountsResponse {
    #[schema(required = true)]
    pub all_count: Option<u64>,
    #[serde(rename = "importantCount")]
    #[schema(required = true)]
    pub important_count: Option<u64>,
    #[serde(rename = "junkUnreadCount")]
    #[schema(required = true)]
    pub junk_unread_count: Option<u64>,
    #[serde(rename = "trashUnreadCount")]
    #[schema(required = true)]
    pub trash_unread_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailPreviewItem {
    pub id: String,
    pub timestamp: u64,
    pub sender: String,
    #[serde(rename = "senderEmail")]
    pub sender_email: String,
    pub subject: String,
    pub snippet: String,
    #[serde(rename = "threadId", skip_serializing_if = "Option::is_none")]
    #[schema(
        pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$",
        nullable = false
    )]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailNotificationPreviewResponse {
    pub messages: Vec<MailPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSyncStatus {
    pub enabled: bool,
    pub state: String,
    #[serde(rename = "syncedCount")]
    pub synced_count: u64,
    #[serde(rename = "totalCount")]
    #[schema(required = true)]
    pub total_count: Option<u64>,
    #[serde(rename = "lastCompletedAt")]
    #[schema(required = true)]
    pub last_completed_at: Option<String>,
    #[serde(
        rename = "lastManualCompletedAt",
        skip_serializing_if = "Option::is_none"
    )]
    pub last_manual_completed_at: Option<String>,
    #[serde(rename = "lastSyncedAt", skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<String>,
    /// Gmail internal receipt date of the newest locally saved inbound message.
    /// Not the History check time or local insertion timestamp.
    #[serde(rename = "lastReceivedAt", skip_serializing_if = "Option::is_none")]
    pub last_received_at: Option<String>,
    /// Monotonic, mailbox-scoped committed content revision (decimal microseconds).
    #[serde(rename = "dataRevision", skip_serializing_if = "Option::is_none")]
    pub data_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(rename = "finishedAt", skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested: Option<bool>,
    #[serde(rename = "processedHistoryId", skip_serializing_if = "Option::is_none")]
    pub processed_history_id: Option<String>,
    #[serde(
        rename = "observedLatestHistoryId",
        skip_serializing_if = "Option::is_none"
    )]
    pub observed_latest_history_id: Option<String>,
    #[serde(rename = "lastObservedAt", skip_serializing_if = "Option::is_none")]
    pub last_observed_at: Option<String>,
    #[serde(
        rename = "unresolvedBadMessages",
        skip_serializing_if = "Option::is_none"
    )]
    pub unresolved_bad_messages: Option<u64>,
}

pub const MAIL_SYNC_BATCH_LIMIT: usize = 16;

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailSyncBatchQuery {
    /// Comma-separated distinct opaque mailbox IDs (1–16).
    pub accounts: String,
}

impl MailSyncBatchQuery {
    pub fn account_ids(&self) -> Option<Vec<&str>> {
        if self.accounts.len() > MAIL_SYNC_BATCH_LIMIT * 65 {
            return None;
        }
        let ids: Vec<_> = self.accounts.split(',').collect();
        let unique: std::collections::HashSet<_> = ids.iter().copied().collect();
        (!ids.is_empty()
            && ids.len() <= MAIL_SYNC_BATCH_LIMIT
            && unique.len() == ids.len()
            && ids.iter().all(|id| is_opaque_id(id)))
        .then_some(ids)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
pub enum MailSyncBatchItem {
    Ok {
        account: String,
        status: Box<MailSyncStatus>,
    },
    Error {
        account: String,
        error: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSyncBatchResponse {
    pub items: Vec<MailSyncBatchItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailHealthState {
    Connected,
    Reauthorize,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailConnectionCheckResponse {
    pub state: MailHealthState,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailConnectionDetailsResponse {
    pub state: MailHealthState,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
    pub scopes: Option<Vec<String>>,
    #[serde(rename = "createdAt")]
    pub created_at: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailConnectionTestResponse {
    pub state: MailHealthState,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
    pub readable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailWebhookStatusResponse {
    pub state: String,
    #[serde(rename = "messageEvents")]
    pub message_events: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailAccountHealthSummary {
    pub account_id: String,
    pub address: String,
    pub provider: String,
    pub connected: bool,
    pub disconnected_at: Option<String>,
    pub sync_state: String,
    pub sync_error: Option<String>,
    #[schema(minimum = 0)]
    pub sync_attempts: i64,
    #[schema(minimum = 0)]
    pub local_message_count: i64,
    pub last_synced_at: Option<String>,
    pub last_full_at: Option<String>,
    pub last_repair_at: Option<String>,
    pub last_completed_at: Option<String>,
    pub next_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailWebhookFailureSummary {
    pub address: String,
    pub error_code: String,
    pub attempts: i64,
    pub status: String,
    pub last_attempt_at: String,
    pub reconciled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailHealthSummaryResponse {
    pub overall_status: String,
    pub window_description: String,
    #[schema(minimum = 0)]
    pub webhook_pending: i64,
    #[schema(minimum = 0, required = false)]
    pub webhook_retrying: i64,
    #[schema(minimum = 0, required = false)]
    pub webhook_exhausted_7d: i64,
    #[schema(minimum = 0)]
    pub webhook_errors_7d: i64,
    #[schema(required = false)]
    pub webhook_recent_failures: Vec<MailWebhookFailureSummary>,
    pub latest_webhook_received_at: Option<String>,
    pub latest_webhook_finished_at: Option<String>,
    #[schema(minimum = 0)]
    pub send_succeeded_7d: i64,
    #[schema(minimum = 0)]
    pub send_unconfirmed: i64,
    #[schema(minimum = 0)]
    pub send_failed_7d: i64,
    pub accounts: Vec<MailAccountHealthSummary>,
    /// Added only when the client opts in to mail health response version 2.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notifications: Option<MailNotificationHealthSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailNotificationHealthSummary {
    #[schema(minimum = 0)]
    pub queued: i64,
    pub oldest_due_at: Option<String>,
    #[schema(minimum = 0)]
    pub failed_jobs_7d: i64,
    #[schema(minimum = 0)]
    pub processed_without_delivery_7d: i64,
    #[schema(minimum = 0)]
    pub foreground_acknowledged_7d: i64,
    #[schema(minimum = 0)]
    pub push_service_accepted_7d: i64,
    #[schema(minimum = 0, required = false)]
    pub active_subscriptions: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MailSendAsProfile {
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailAliasesResponse {
    pub aliases: Vec<String>,
    #[serde(rename = "providerSenderName")]
    #[schema(required = true)]
    pub provider_sender_name: Option<String>,
    #[serde(default, rename = "sendAsProfiles")]
    pub send_as_profiles: Vec<MailSendAsProfile>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailUnreadRequest {
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    pub unread: bool,
    #[serde(default)]
    #[schema(pattern = r"^[a-f0-9]{64}$", nullable = false)]
    pub message: Option<String>,
}

impl MailUnreadRequest {
    pub fn is_valid(&self) -> bool {
        is_thread_id(&self.thread)
            && self
                .message
                .as_ref()
                .is_none_or(|message| is_opaque_id(message))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailUnreadResponse {
    pub unread: bool,
    /// Present only when a newer client explicitly requests asynchronous admission.
    #[serde(
        default,
        rename = "mutationId",
        skip_serializing_if = "Option::is_none"
    )]
    pub mutation_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailStarRequest {
    pub thread: String,
    pub starred: bool,
}

impl MailStarRequest {
    pub fn is_valid(&self) -> bool {
        is_thread_id(&self.thread)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailStarResponse {
    pub starred: bool,
    /// Present only when a newer client explicitly requests asynchronous admission.
    #[serde(
        default,
        rename = "mutationId",
        skip_serializing_if = "Option::is_none"
    )]
    pub mutation_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailThreadActionRequest {
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
}

impl MailThreadActionRequest {
    pub fn is_valid(&self) -> bool {
        is_thread_id(&self.thread)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailTrashRequest {
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(nullable = false)]
    pub restore: Option<bool>,
}

impl MailTrashRequest {
    pub fn is_valid(&self) -> bool {
        is_thread_id(&self.thread)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailArchivedResponse {
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSpammedResponse {
    pub spammed: bool,
    /// Present only when a newer client explicitly requests asynchronous admission.
    #[serde(
        default,
        rename = "mutationId",
        skip_serializing_if = "Option::is_none"
    )]
    pub mutation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum MailTrashResponse {
    Restored {
        restored: bool,
        #[serde(
            default,
            rename = "mutationId",
            skip_serializing_if = "Option::is_none"
        )]
        mutation_id: Option<String>,
    },
    Trashed {
        trashed: bool,
        #[serde(
            default,
            rename = "mutationId",
            skip_serializing_if = "Option::is_none"
        )]
        mutation_id: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendRecipient {
    #[schema(max_length = 320)]
    pub email: String,
    #[schema(max_length = 400)]
    pub name: Option<String>,
}

pub(crate) fn is_valid_single_email(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 320
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, ',' | ';' | '<' | '>'))
    {
        return false;
    }
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !(local.is_empty()
        || local.len() > 64
        || domain.is_empty()
        || domain.len() > 255
        || domain.contains('@')
        || !domain.contains('.')
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains(".."))
}

impl MailSendRecipient {
    pub fn is_valid(&self) -> bool {
        if !is_valid_single_email(&self.email) {
            return false;
        }
        if let Some(ref name) = self.name
            && (name.len() > 400 || name.chars().any(char::is_control))
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendFile {
    #[schema(max_length = 255)]
    pub filename: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub content_type: Option<String>,
    pub content_id: Option<String>,
}

impl MailSendFile {
    pub fn is_valid(&self) -> bool {
        !self.filename.is_empty()
            && self.filename.len() <= 255
            && !self.filename.chars().any(char::is_control)
            && self
                .content_id
                .as_deref()
                .is_none_or(|cid| cid.len() <= 255 && !cid.chars().any(char::is_control))
    }
}

pub const MAIL_SEND_MAX_RAW_BYTES: usize = 18_000_000;
pub const MAIL_SEND_MAX_FILES: usize = 40;
pub const MAIL_SEND_MAX_MIME_BYTES: usize = 25_500_000;
pub const MAIL_SEND_MAX_GMAIL_RAW_B64_BYTES: usize = 34_500_000;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailStagedAttachmentRef {
    pub id: uuid::Uuid,
    #[schema(pattern = r"^[a-fA-F0-9]{64}$")]
    pub sha256: String,
    #[schema(maximum = 18000000)]
    pub byte_size: u64,
}

impl MailStagedAttachmentRef {
    pub fn is_valid(&self) -> bool {
        self.byte_size <= MAIL_SEND_MAX_RAW_BYTES as u64
            && self.sha256.len() == 64
            && self.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailStagedAttachmentMeta {
    pub id: uuid::Uuid,
    pub filename: String,
    pub content_type: String,
    pub content_id: Option<String>,
    #[schema(required = true)]
    pub byte_size: u64,
    pub sha256: String,
    #[schema(minimum = 0)]
    pub auth_generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailStagedAttachmentListResponse {
    pub attachments: Vec<MailStagedAttachmentMeta>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailStageSourcePartType {
    Attachment,
    Cid,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailDraftAttachmentFromMessageRequest {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    pub draft_local_id: uuid::Uuid,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub message: String,
    pub part_type: MailStageSourcePartType,
    #[schema(min_length = 1, max_length = 512)]
    pub part_id: String,
    #[schema(max_length = 128, nullable = false)]
    pub client_upload_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailSendKind {
    New,
    Reply,
    Forward,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailSendDraftSource {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub mailbox: String,
    #[schema(value_type = uuid::Uuid)]
    pub local_id: String,
    #[schema(min_length = 1, max_length = 1024, nullable = false)]
    pub id: Option<String>,
    #[schema(pattern = r"^[a-fA-F0-9]{64}$", nullable = false)]
    pub revision: Option<String>,
}

impl MailSendDraftSource {
    pub fn is_valid(&self) -> bool {
        AccountQuery {
            account: self.mailbox.clone(),
        }
        .is_valid()
            && uuid::Uuid::parse_str(&self.local_id).is_ok()
            && self.id.is_some() == self.revision.is_some()
            && self.id.as_deref().is_none_or(|id| {
                !id.is_empty()
                    && id.len() <= 1024
                    && id != "."
                    && id != ".."
                    && !id.chars().any(char::is_control)
            })
            && self.revision.as_deref().is_none_or(|revision| {
                revision.len() == 64 && revision.bytes().all(|b| b.is_ascii_hexdigit())
            })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendRequest {
    pub kind: MailSendKind,
    #[schema(max_length = 998)]
    pub subject: String,
    #[schema(min_length = 1)]
    pub body: String,
    #[serde(rename = "requestKey")]
    pub request_key: String,
    #[schema(min_items = 1, max_items = 50)]
    pub to: Vec<MailSendRecipient>,
    #[schema(max_items = 50)]
    pub cc: Option<Vec<MailSendRecipient>>,
    #[schema(max_items = 50)]
    pub bcc: Option<Vec<MailSendRecipient>>,
    #[serde(rename = "fromEmail")]
    #[schema(max_length = 320, nullable = false)]
    pub from_email: Option<String>,
    #[schema(
        pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$",
        nullable = false
    )]
    pub thread: Option<String>,
    #[schema(pattern = r"^[a-f0-9]{64}$", nullable = false)]
    pub message: Option<String>,
    #[schema(nullable = false)]
    pub tracking: Option<bool>,
    #[serde(rename = "delaySeconds")]
    #[schema(minimum = 0, maximum = 30, nullable = false)]
    pub delay_seconds: Option<u8>,
    // Omit for existing clients: the serialized intent is also their replay digest.
    #[serde(
        rename = "scheduledAt",
        default,
        deserialize_with = "deserialize_non_null_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(max_length = 40, nullable = false)]
    pub scheduled_at: Option<String>,
    #[serde(rename = "archiveAfterSend")]
    #[schema(nullable = false)]
    pub archive_after_send: Option<bool>,
    #[schema(max_items = 40, nullable = false)]
    pub files: Option<Vec<MailSendFile>>,
    #[serde(
        rename = "stagedAttachments",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(max_items = 40, nullable = false)]
    pub staged_attachments: Option<Vec<MailStagedAttachmentRef>>,
    #[schema(nullable = false)]
    pub draft: Option<MailSendDraftSource>,
}

impl MailSendRequest {
    pub fn is_valid(&self) -> bool {
        self.is_valid_at(chrono::Utc::now())
    }

    pub fn is_valid_at(&self, now: chrono::DateTime<chrono::Utc>) -> bool {
        if let Some(at) = &self.scheduled_at
            && (self.delay_seconds.is_some() || scheduled_send::deadline(at, now).is_none())
        {
            return false;
        }
        if self.draft.as_ref().is_some_and(|draft| !draft.is_valid()) {
            return false;
        }
        if self.archive_after_send == Some(true)
            && (self.kind != MailSendKind::Reply || self.thread.is_none() || self.message.is_none())
        {
            return false;
        }
        if self.subject.len() > 998
            || self.subject.chars().any(char::is_control)
            || self.body.is_empty()
        {
            return false;
        }
        if self.to.is_empty() || self.to.len() > 50 || self.to.iter().any(|r| !r.is_valid()) {
            return false;
        }
        if let Some(ref cc) = self.cc
            && (cc.len() > 50 || cc.iter().any(|r| !r.is_valid()))
        {
            return false;
        }
        if let Some(ref bcc) = self.bcc
            && (bcc.len() > 50 || bcc.iter().any(|r| !r.is_valid()))
        {
            return false;
        }
        if let Some(ref from_email) = self.from_email
            && !is_valid_single_email(from_email)
        {
            return false;
        }
        if let Some(ref thread) = self.thread
            && !is_thread_id(thread)
        {
            return false;
        }
        if let Some(ref message) = self.message
            && !is_opaque_id(message)
        {
            return false;
        }
        let files_count = self.files.as_ref().map_or(0, Vec::len);
        let staged_count = self.staged_attachments.as_ref().map_or(0, Vec::len);
        if files_count + staged_count > MAIL_SEND_MAX_FILES {
            return false;
        }
        if let Some(ref files) = self.files
            && files.iter().any(|f| !f.is_valid())
        {
            return false;
        }
        if let Some(ref staged) = self.staged_attachments {
            if !staged.is_empty() && self.draft.is_none() {
                return false;
            }
            let mut total_staged: u64 = 0;
            for item in staged {
                if !item.is_valid() {
                    return false;
                }
                total_staged = total_staged.saturating_add(item.byte_size);
            }
            if total_staged > MAIL_SEND_MAX_RAW_BYTES as u64 {
                return false;
            }
        }
        if let Some(delay) = self.delay_seconds
            && delay > 30
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailSendState {
    Pending,
    Running,
    Sent,
    Cancelled,
    Failed,
    Unconfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSentResponse {
    pub sent: bool,
    #[serde(rename = "errorCode", skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(rename = "jobId", skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<MailSendState>,
    #[serde(rename = "undoUntil", skip_serializing_if = "Option::is_none")]
    pub undo_until: Option<String>,
    /// Present and true only when a durable tombstone prevents this intent
    /// from ever entering the send queue. Requires send protocol 4.
    #[serde(
        rename = "admissionRejected",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub admission_rejected: Option<bool>,
    #[serde(
        rename = "rejectedRequestKey",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub rejected_request_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendStatusResponse {
    #[serde(rename = "jobId")]
    pub job_id: String,
    pub state: MailSendState,
    #[serde(rename = "errorCode", skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(rename = "undoUntil", skip_serializing_if = "Option::is_none")]
    pub undo_until: Option<String>,
    #[serde(rename = "messageId", default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Local list identity after the accepted message is materialized.
    #[serde(rename = "threadId", default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailSendHistoryEntry {
    pub job_id: String,
    pub state: MailSendState,
    pub submitted_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo_until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_copy_confirmed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_failure: Option<MailSendDeliveryFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailSendDeliveryFailure {
    pub smtp_code: i16,
    pub reported_at: String,
    /// Local folder-list identities. Never exposes an upstream grant or thread ID.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    #[schema(max_items = 2)]
    pub thread_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendHistoryResponse {
    #[schema(max_items = 40)]
    pub items: Vec<MailSendHistoryEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendCancelResponse {
    #[serde(rename = "jobId")]
    pub job_id: String,
    pub cancelled: bool,
    pub state: MailSendState,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendReleaseResponse {
    pub released: bool,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSendReleaseRequest {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSenderNameRequest {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSenderNameResponse {
    #[serde(rename = "senderName")]
    pub sender_name: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSignatureRequest {
    #[serde(rename = "signatureHtml")]
    pub signature_html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSignatureResponse {
    #[serde(rename = "signatureHtml")]
    pub signature_html: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSenderDefaults {
    #[serde(rename = "senderName", skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    #[serde(rename = "replyTo")]
    pub reply_to: String,
    #[schema(max_items = 10)]
    pub aliases: Vec<String>,
    #[serde(rename = "defaultNewSignature")]
    pub default_new_signature: bool,
    #[serde(rename = "defaultReplySignature")]
    pub default_reply_signature: bool,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailSenderDefaultsPatch {
    #[serde(rename = "senderName")]
    #[schema(nullable = false)]
    pub sender_name: Option<String>,
    #[serde(rename = "replyTo")]
    #[schema(nullable = false)]
    pub reply_to: Option<String>,
    #[schema(max_items = 10, nullable = false)]
    pub aliases: Option<Vec<String>>,
    #[serde(rename = "defaultNewSignature")]
    #[schema(nullable = false)]
    pub default_new_signature: Option<bool>,
    #[serde(rename = "defaultReplySignature")]
    #[schema(nullable = false)]
    pub default_reply_signature: Option<bool>,
}

impl MailSenderDefaultsPatch {
    pub fn is_valid(&self) -> bool {
        if let Some(ref aliases) = self.aliases
            && aliases.len() > 10
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailDisconnectRequest {
    #[serde(rename = "confirmEmail")]
    pub confirm_email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailDisconnectedResponse {
    pub disconnected: bool,
}

// ============================================================================
// Query Structs
// ============================================================================

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct AccountQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
}

impl AccountQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
    }
}

/// Explicit client opt-in preserves the response contract for old desktop clients.
#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailMutationQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[serde(default, rename = "async")]
    pub async_mode: Option<bool>,
}
impl MailMutationQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailMutationStatusQuery {
    pub account: String,
    pub job_id: String,
}
impl MailMutationStatusQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && uuid::Uuid::parse_str(&self.job_id).is_ok()
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailMutationState {
    Pending,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailMutationStatusResponse {
    pub state: MailMutationState,
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailSendHistoryQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    /// Legacy desktop clients reject unknown response fields.
    pub include_thread_refs: Option<bool>,
}

impl MailSendHistoryQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MailView {
    Inbox,
    Important,
    Other,
    Unread,
    Starred,
    Sent,
    All,
    Archive,
    Junk,
    Trash,
}

impl MailView {
    pub fn as_str(&self) -> &'static str {
        match self {
            MailView::Inbox => "inbox",
            MailView::Important => "important",
            MailView::Other => "other",
            MailView::Unread => "unread",
            MailView::Starred => "starred",
            MailView::Sent => "sent",
            MailView::All => "all",
            MailView::Archive => "archive",
            MailView::Junk => "junk",
            MailView::Trash => "trash",
        }
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailTrackingQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    /// Up to 50 comma-separated archive message handles.
    #[schema(min_length = 1, max_length = 3249)]
    #[param(min_length = 1, max_length = 3249)]
    pub refs: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MailTrackingResponse {
    pub pending: Vec<String>,
    /// Only confirmed opens, keyed by the requested reference. Values are RFC 3339.
    pub opened: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailInboxQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub cursor: Option<String>,
    pub view: Option<MailView>,
    #[serde(default)]
    #[schema(max_length = 200)]
    #[param(max_length = 200)]
    pub search: Option<String>,
}

impl MailInboxQuery {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) {
            return false;
        }
        if let Some(ref cursor) = self.cursor
            && !is_opaque_id(cursor)
        {
            return false;
        }
        if let Some(ref search) = self.search
            && (search.len() > 200 || search.chars().any(|c| c.is_control()))
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailThreadQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    #[param(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub cursor: Option<String>,
    /// Only read the local archive; never fall back to an external provider.
    pub cache: Option<MailThreadCacheMode>,
    #[serde(default)]
    pub scope: Option<MailThreadScopeMode>,
}

#[derive(Debug, Clone, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MailThreadCacheMode {
    Archive,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct DesktopMailSyncQuery {
    pub account: String,
    #[serde(rename = "sinceAt")]
    pub since_at: Option<String>,
    #[serde(rename = "updatedAfter")]
    pub updated_after: Option<String>,
    #[serde(rename = "cursorTs")]
    pub cursor_ts: Option<String>,
    #[serde(rename = "cursorId")]
    pub cursor_id: Option<String>,
    pub limit: Option<u8>,
}

impl DesktopMailSyncQuery {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) {
            return false;
        }
        if let Some(lim) = self.limit
            && (lim == 0 || lim > 50)
        {
            return false;
        }
        if self.cursor_id.is_some() != self.cursor_ts.is_some() {
            return false;
        }
        if let Some(ref cid) = self.cursor_id
            && !is_thread_id(cid)
        {
            return false;
        }
        true
    }
}

impl MailThreadQuery {
    pub fn is_valid(&self) -> bool {
        if !is_opaque_id(&self.account) || !is_thread_id(&self.thread) {
            return false;
        }
        if let Some(ref cursor) = self.cursor
            && !is_opaque_id(cursor)
        {
            return false;
        }
        !(self.cache.is_some() && self.cursor.is_some())
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailThreadRouteQuery {
    #[schema(pattern = r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")]
    #[param(pattern = r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")]
    pub thread: String,
}

impl MailThreadRouteQuery {
    pub fn is_valid(&self) -> bool {
        is_uuid(&self.thread)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailMessageQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    #[param(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub message: String,
}

impl MailMessageQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && is_thread_id(&self.thread) && is_opaque_id(&self.message)
    }
}

#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailMessagePurpose {
    Compose,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct MailMessageReadQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    #[param(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub message: String,
    pub purpose: Option<MailMessagePurpose>,
}

impl MailMessageReadQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account) && is_thread_id(&self.thread) && is_opaque_id(&self.message)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailContactPictureQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(max_length = 320, pattern = r"^[^\s@]+@[^\s@]+\.[^\s@]+$")]
    #[param(max_length = 320, pattern = r"^[^\s@]+@[^\s@]+\.[^\s@]+$")]
    pub email: String,
}

impl MailContactPictureQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
            && self.email.len() <= 320
            && CONTACT_EMAIL_RE.is_match(&self.email)
    }
}

#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MailInlineImagePurpose {
    Forward,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailInlineImageQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    #[param(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub message: String,
    #[schema(pattern = r"^[\w.@+-]{1,256}$")]
    #[param(pattern = r"^[\w.@+-]{1,256}$")]
    pub cid: String,
    pub purpose: Option<MailInlineImagePurpose>,
}

impl MailInlineImageQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
            && is_thread_id(&self.thread)
            && is_opaque_id(&self.message)
            && is_valid_content_id(&self.cid)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct MailAttachmentQuery {
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[schema(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    #[param(pattern = r"^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$")]
    pub thread: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub message: String,
    #[schema(pattern = r"^[a-f0-9]{64}$")]
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub attachment: String,
    #[schema(pattern = "^(?:pdf|thumb)$")]
    #[param(pattern = "^(?:pdf|thumb)$")]
    pub preview: Option<String>,
    #[serde(rename = "maxBytes")]
    #[schema(minimum = 1, maximum = 33554432)]
    #[param(minimum = 1, maximum = 33554432)]
    pub max_bytes: Option<u32>,
}

impl MailAttachmentQuery {
    pub fn is_valid(&self) -> bool {
        is_opaque_id(&self.account)
            && is_thread_id(&self.thread)
            && is_opaque_id(&self.message)
            && is_opaque_id(&self.attachment)
            && self
                .preview
                .as_deref()
                .is_none_or(|mode| matches!(mode, "pdf" | "thumb"))
            && self
                .max_bytes
                .is_none_or(|size| (1..=32 * 1024 * 1024).contains(&size))
    }
}

// ============================================================================
// Notification Content Builder
// ============================================================================

pub const GENERIC_MAIL_TITLE: &str = "收到新邮件";
pub const GENERIC_MAIL_BODY: &str = "您有一封新邮件。";

fn preview_text(value: Option<&str>, limit: usize) -> String {
    let Some(raw) = value else {
        return String::new();
    };
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(limit).collect()
}

pub struct NotificationContentResult {
    pub title: String,
    pub subtitle: String,
    pub description: String,
    pub body: String,
}

pub fn build_mail_notification_content(
    preview_enabled: bool,
    sender: Option<&str>,
    subject: Option<&str>,
    snippet: Option<&str>,
) -> NotificationContentResult {
    if !preview_enabled {
        return NotificationContentResult {
            title: GENERIC_MAIL_TITLE.to_string(),
            subtitle: String::new(),
            description: GENERIC_MAIL_BODY.to_string(),
            body: GENERIC_MAIL_BODY.to_string(),
        };
    }
    let title_raw = preview_text(sender, 120);
    let title = if title_raw.is_empty() {
        GENERIC_MAIL_TITLE.to_string()
    } else {
        title_raw
    };
    let subtitle = preview_text(subject, 180);
    let summary = preview_text(snippet, 240);
    let description = if summary.is_empty() {
        GENERIC_MAIL_BODY.to_string()
    } else {
        summary.clone()
    };
    let body = match (subtitle.is_empty(), summary.is_empty()) {
        (true, true) => GENERIC_MAIL_BODY.to_string(),
        (false, true) => subtitle.clone(),
        (true, false) => summary,
        (false, false) => format!("{subtitle}\n{summary}"),
    };
    NotificationContentResult {
        title,
        subtitle,
        description,
        body,
    }
}

/// Shared by scheduled outbound channels. UTC is authoritative, even if
/// the user later opens a client in another time zone.
pub mod scheduled_send {
    use chrono::{DateTime, Duration, Utc};
    use serde::Deserialize;
    use utoipa::ToSchema;

    pub fn instant(raw: &str) -> Option<DateTime<Utc>> {
        if raw.len() > 40 {
            return None;
        }
        Some(DateTime::parse_from_rfc3339(raw).ok()?.with_timezone(&Utc))
    }

    pub fn deadline(raw: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let at = instant(raw)?;
        (at > now && at <= now + Duration::days(365)).then_some(at)
    }

    #[test]
    fn scheduled_send_requires_a_future_instant_with_explicit_zone() {
        let now = DateTime::parse_from_rfc3339("2026-12-31T23:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            deadline("2027-01-01T08:00:00+08:00", now),
            Some(now + Duration::hours(1))
        );
        for invalid in [
            "2026-12-31T23:00:00Z",
            "2027-01-01T08:00:00",
            "2028-01-01T00:00:00Z",
            "2027-02-29T08:00:00Z",
        ] {
            assert_eq!(deadline(invalid, now), None);
        }
    }

    #[derive(Debug, Deserialize, ToSchema)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct ScheduledSendChange {
        pub job_id: String,
        pub revision: String,
        pub action: ScheduledSendAction,
        #[serde(default, deserialize_with = "super::deserialize_non_null_option")]
        #[schema(max_length = 40, nullable = false)]
        pub scheduled_at: Option<String>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
    #[serde(rename_all = "camelCase")]
    pub enum ScheduledSendAction {
        Cancel,
        SendNow,
        Reschedule,
    }

    #[derive(Debug, Clone, Copy)]
    pub enum Change {
        Cancel,
        SendNow,
        Reschedule(DateTime<Utc>),
    }

    impl ScheduledSendChange {
        pub fn validated(&self, now: DateTime<Utc>) -> Option<(uuid::Uuid, uuid::Uuid, Change)> {
            let action = match (self.action, self.scheduled_at.as_deref()) {
                (ScheduledSendAction::Cancel, None) => Change::Cancel,
                (ScheduledSendAction::SendNow, None) => Change::SendNow,
                (ScheduledSendAction::Reschedule, Some(raw)) => {
                    Change::Reschedule(deadline(raw, now)?)
                }
                _ => return None,
            };
            Some((
                self.job_id.parse().ok()?,
                self.revision.parse().ok()?,
                action,
            ))
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledMailItem {
    pub job_id: String,
    pub request_key: String,
    pub revision: String,
    pub scheduled_at: String,
    pub subject: String,
    pub to: Vec<String>,
    pub kind: MailSendKind,
    pub file_count: u32,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledMailList {
    pub items: Vec<ScheduledMailItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema, IntoParams)]
#[serde(deny_unknown_fields)]
pub struct ScheduledMailQuery {
    #[param(pattern = r"^[a-f0-9]{64}$")]
    pub account: String,
    #[param(max_length = 100)]
    pub cursor: Option<String>,
}

pub mod job_queue {
    use chrono::{DateTime, Utc};
    use serde::{Deserialize, Serialize};
    use std::future::Future;
    use std::pin::Pin;
    use uuid::Uuid;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum JobStatus {
        Pending,
        Running,
        Succeeded,
        Failed,
        Blocked,
        Cancelled,
    }

    impl JobStatus {
        pub fn as_str(self) -> &'static str {
            match self {
                Self::Pending => "pending",
                Self::Running => "running",
                Self::Succeeded => "succeeded",
                Self::Failed => "failed",
                Self::Blocked => "blocked",
                Self::Cancelled => "cancelled",
            }
        }

        pub fn parse(raw: &str) -> Option<Self> {
            match raw {
                "pending" => Some(Self::Pending),
                "running" => Some(Self::Running),
                "succeeded" => Some(Self::Succeeded),
                "failed" => Some(Self::Failed),
                "blocked" => Some(Self::Blocked),
                "cancelled" => Some(Self::Cancelled),
                _ => None,
            }
        }
    }

    #[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JobCorrelation {
        pub workflow_instance_id: Option<String>,
        pub workflow_step_id: Option<String>,
        pub integration_provider: Option<String>,
        pub trace_id: Option<String>,
    }

    #[derive(Debug, Clone)]
    pub struct JobSubmission {
        pub kind: String,
        pub subject_ref: String,
        pub dedupe_key: String,
        pub run_at: DateTime<Utc>,
        pub max_attempts: i16,
        pub correlation: JobCorrelation,
    }

    #[derive(Debug, Clone)]
    pub struct JobDescriptor {
        pub id: Uuid,
        pub workspace_id: Uuid,
        pub queue: String,
        pub kind: String,
        pub subject_ref: String,
        pub status: JobStatus,
        pub attempts: i32,
        pub max_attempts: i16,
        pub run_at: DateTime<Utc>,
        pub lease_token: Option<Uuid>,
        pub lease_until: Option<DateTime<Utc>>,
    }

    #[derive(Debug, Clone)]
    pub struct JobEnqueueOutcome {
        pub created: bool,
        pub job: JobDescriptor,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum JobOutcome {
        Succeeded,
        Retry { delay_secs: u64, error_code: String },
        Failed { error_code: String },
        Blocked { error_code: String },
    }

    #[derive(Debug, thiserror::Error)]
    pub enum JobQueueError {
        #[error("invalid job input: {0}")]
        InvalidInput(String),
        #[error("dedupe key conflict")]
        DedupeConflict,
        #[error("job queue storage unavailable")]
        Unavailable,
    }

    pub fn compute_backoff_secs(attempt: i32, base_secs: u64, max_secs: u64) -> u64 {
        let shift = attempt.saturating_sub(1).clamp(0, 16) as u32;
        base_secs
            .saturating_mul(1u64.checked_shl(shift).unwrap_or(u64::MAX))
            .min(max_secs.max(base_secs))
    }

    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

    /// Storage-agnostic job queue boundary. Current production runs on PostgreSQL
    /// `BackgroundJobQueue`; business modules depend on this contract rather than SQLx/Redis.
    pub trait JobQueueStore: Send + Sync {
        fn enqueue<'a>(
            &'a self,
            submission: &'a JobSubmission,
        ) -> BoxFuture<'a, Result<JobEnqueueOutcome, JobQueueError>>;

        fn claim<'a>(
            &'a self,
            kinds: &'a [&'a str],
            lease_ms: i64,
        ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>>;

        fn renew<'a>(
            &'a self,
            id: Uuid,
            lease_token: Uuid,
            lease_ms: i64,
        ) -> BoxFuture<'a, Result<bool, JobQueueError>>;

        fn finish<'a>(
            &'a self,
            id: Uuid,
            lease_token: Uuid,
            outcome: &'a JobOutcome,
        ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>>;

        fn cancel<'a>(
            &'a self,
            id: Uuid,
        ) -> BoxFuture<'a, Result<Option<JobDescriptor>, JobQueueError>>;
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn backoff_grows_exponentially_and_caps() {
            assert_eq!(compute_backoff_secs(1, 5, 300), 5);
            assert_eq!(compute_backoff_secs(2, 5, 300), 10);
            assert_eq!(compute_backoff_secs(3, 5, 300), 20);
            assert_eq!(compute_backoff_secs(10, 5, 300), 300);
        }

        #[test]
        fn status_roundtrip_matches_db_states() {
            for status in [
                JobStatus::Pending,
                JobStatus::Running,
                JobStatus::Succeeded,
                JobStatus::Failed,
                JobStatus::Blocked,
                JobStatus::Cancelled,
            ] {
                assert_eq!(JobStatus::parse(status.as_str()), Some(status));
            }
            assert_eq!(JobStatus::parse("unknown"), None);
        }

        #[test]
        fn mail_send_request_omits_none_staged_attachments_for_legacy_digest_parity() {
            use crate::contracts::{MailSendKind, MailSendRecipient, MailSendRequest};
            let req = MailSendRequest {
                kind: MailSendKind::New,
                subject: "Hello".to_string(),
                body: "<p>Body</p>".to_string(),
                request_key: "1700000000.req-1".to_string(),
                to: vec![MailSendRecipient {
                    email: "to@example.test".to_string(),
                    name: None,
                }],
                cc: None,
                bcc: None,
                from_email: None,
                thread: None,
                message: None,
                tracking: None,
                delay_seconds: None,
                scheduled_at: None,
                archive_after_send: None,
                files: None,
                staged_attachments: None,
                draft: None,
            };
            let json = serde_json::to_string(&req).unwrap();
            assert!(!json.contains("stagedAttachments"));
        }
    }
}

#[cfg(test)]
mod login_request_debug_tests {
    use super::LoginRequest;
    #[test]
    fn login_request_debug_never_exposes_password() {
        let req = LoginRequest {
            email: "fixture@example.test".to_owned(),
            password: "PASSWORD_MARKER".to_owned(),
        };
        let debug = format!("{req:?}");
        assert!(!debug.contains("PASSWORD_MARKER"));
        assert!(req.validate_and_normalize().is_some());
    }
}
