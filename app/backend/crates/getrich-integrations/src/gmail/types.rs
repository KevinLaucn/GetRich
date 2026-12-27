use serde::{Deserialize, Deserializer, Serialize};
use std::time::Duration;
use thiserror::Error;

pub const GMAIL_API_BASE_URL: &str = "https://gmail.googleapis.com/gmail/v1";
pub const GOOGLE_PEOPLE_API_BASE_URL: &str = "https://people.googleapis.com/v1";
pub const GOOGLE_OAUTH_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const GOOGLE_OAUTH_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_OAUTH_REVOKE_URL: &str = "https://oauth2.googleapis.com/revoke";
pub const GOOGLE_OAUTH_CERTS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
pub const GOOGLE_USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v3/userinfo";

/// Minimum necessary Gmail OAuth scopes.
pub const GMAIL_REQUIRED_SCOPES: &[&str] = &[
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/gmail.settings.basic",
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
];

/// Requested by default, but not required to connect or sync a mailbox.
pub const GMAIL_AVATAR_SCOPES: &[&str] = &[
    "https://www.googleapis.com/auth/contacts.readonly",
    "https://www.googleapis.com/auth/contacts.other.readonly",
];

pub const MAX_RAW_MIME_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailEndpointOverrides {
    pub gmail_api_base: String,
    pub people_api_base: String,
    pub oauth_auth_url: String,
    pub oauth_token_url: String,
    pub oauth_revoke_url: String,
    pub oauth_certs_url: String,
    pub userinfo_url: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct GmailSettings {
    pub client_id: String,
    pub client_secret: String,
    pub pubsub_project_id: Option<String>,
    pub pubsub_topic: Option<String>,
    pub pubsub_subscription: Option<String>,
    pub pubsub_audience: Option<String>,
    #[serde(default)]
    pub pubsub_service_account_email: Option<String>,
    #[serde(skip)]
    pub base_url_override: Option<String>,
}

impl std::fmt::Debug for GmailSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GmailSettings")
            .field("client_id", &self.client_id)
            .field("client_secret", &"[REDACTED]")
            .field("pubsub_project_id", &self.pubsub_project_id)
            .field("pubsub_topic", &self.pubsub_topic)
            .field("pubsub_subscription", &self.pubsub_subscription)
            .field("pubsub_audience", &self.pubsub_audience)
            .field(
                "pubsub_service_account_email",
                &self.pubsub_service_account_email,
            )
            .field("base_url_override", &self.base_url_override)
            .finish()
    }
}

impl GmailSettings {
    pub fn endpoints(&self) -> GmailEndpointOverrides {
        if let Some(ref base) = self.base_url_override {
            let b = base.trim_end_matches('/');
            GmailEndpointOverrides {
                gmail_api_base: format!("{b}/gmail/v1"),
                people_api_base: format!("{b}/people/v1"),
                oauth_auth_url: format!("{b}/o/oauth2/v2/auth"),
                oauth_token_url: format!("{b}/token"),
                oauth_revoke_url: format!("{b}/revoke"),
                oauth_certs_url: format!("{b}/oauth2/v3/certs"),
                userinfo_url: format!("{b}/oauth2/v3/userinfo"),
            }
        } else {
            GmailEndpointOverrides {
                gmail_api_base: GMAIL_API_BASE_URL.to_string(),
                people_api_base: GOOGLE_PEOPLE_API_BASE_URL.to_string(),
                oauth_auth_url: GOOGLE_OAUTH_AUTH_URL.to_string(),
                oauth_token_url: GOOGLE_OAUTH_TOKEN_URL.to_string(),
                oauth_revoke_url: GOOGLE_OAUTH_REVOKE_URL.to_string(),
                oauth_certs_url: GOOGLE_OAUTH_CERTS_URL.to_string(),
                userinfo_url: GOOGLE_USERINFO_URL.to_string(),
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GmailErrorKind {
    AuthRevoked,
    InsufficientScope,
    RateLimited,
    QuotaExceeded,
    NotFound,
    HistoryExpired,
    BadRequest,
    PayloadTooLarge,
    Unavailable,
    TransportTimeout,
    InvalidResponse,
}

#[derive(Debug, Error)]
#[error("Gmail error ({code}): {message}")]
pub struct GmailError {
    pub kind: GmailErrorKind,
    pub code: &'static str,
    pub status: Option<u16>,
    pub retry_after: Option<Duration>,
    pub message: String,
    pub uncertain_submission: bool,
}

impl GmailError {
    pub fn new(kind: GmailErrorKind, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            code,
            status: None,
            retry_after: None,
            message: message.into(),
            uncertain_submission: false,
        }
    }

    pub fn is_retryable_read(&self) -> bool {
        matches!(
            self.kind,
            GmailErrorKind::RateLimited
                | GmailErrorKind::QuotaExceeded
                | GmailErrorKind::Unavailable
                | GmailErrorKind::TransportTimeout
        )
    }

    pub fn is_auth_failure(&self) -> bool {
        matches!(self.kind, GmailErrorKind::AuthRevoked)
    }
}

fn deserialize_optional_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StringOrU64 {
        U64(u64),
        Str(String),
    }

    let opt = Option::<StringOrU64>::deserialize(deserializer)?;
    match opt {
        None => Ok(None),
        Some(StringOrU64::U64(n)) => Ok(Some(n)),
        Some(StringOrU64::Str(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                trimmed
                    .parse::<u64>()
                    .map(Some)
                    .map_err(serde::de::Error::custom)
            }
        }
    }
}

fn deserialize_optional_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StringOrI64 {
        I64(i64),
        Str(String),
    }

    let opt = Option::<StringOrI64>::deserialize(deserializer)?;
    match opt {
        None => Ok(None),
        Some(StringOrI64::I64(n)) => Ok(Some(n)),
        Some(StringOrI64::Str(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                trimmed
                    .parse::<i64>()
                    .map(Some)
                    .map_err(serde::de::Error::custom)
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailUserProfile {
    pub email_address: String,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub messages_total: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub threads_total: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailSendAs {
    pub send_as_email: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub reply_to_address: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default)]
    pub is_primary: Option<bool>,
    #[serde(default)]
    pub is_default: Option<bool>,
    #[serde(default)]
    pub treat_as_alias: Option<bool>,
    #[serde(default)]
    pub verification_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSendAsResponse {
    #[serde(default)]
    pub send_as: Vec<GmailSendAs>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailLabel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub r#type: Option<String>,
    #[serde(default)]
    pub messages_total: Option<i64>,
    #[serde(default)]
    pub messages_unread: Option<i64>,
    #[serde(default)]
    pub threads_total: Option<i64>,
    #[serde(default)]
    pub threads_unread: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListLabelsResponse {
    #[serde(default)]
    pub labels: Vec<GmailLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRef {
    pub id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMessagesResponse {
    #[serde(default)]
    pub messages: Vec<MessageRef>,
    #[serde(default)]
    pub next_page_token: Option<String>,
    #[serde(default)]
    pub result_size_estimate: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePartBody {
    #[serde(default)]
    pub attachment_id: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub data: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePart {
    #[serde(default)]
    pub part_id: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub filename: Option<String>,
    #[serde(default)]
    pub headers: Vec<MessageHeader>,
    #[serde(default)]
    pub body: Option<MessagePartBody>,
    #[serde(default)]
    pub parts: Vec<MessagePart>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageResource {
    pub id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub label_ids: Vec<String>,
    #[serde(default)]
    pub snippet: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_i64")]
    pub internal_date: Option<i64>,
    #[serde(default)]
    pub payload: Option<MessagePart>,
    #[serde(default)]
    pub size_estimate: Option<i64>,
    #[serde(default)]
    pub raw: Option<String>,
}

/// Label-only response deliberately distinguishes missing labelIds from an
/// authoritative empty set. History ID must also be present before applying.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageLabelSnapshot {
    pub id: String,
    #[serde(default)]
    pub label_ids: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResource {
    pub id: String,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
    #[serde(default)]
    pub messages: Vec<MessageResource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentResource {
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub data: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessageAdded {
    pub message: MessageResource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessageDeleted {
    pub message: MessageResource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryLabelChange {
    pub message: MessageResource,
    #[serde(default)]
    pub label_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRecord {
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub id: Option<u64>,
    #[serde(default)]
    pub messages: Vec<MessageResource>,
    #[serde(default)]
    pub messages_added: Vec<HistoryMessageAdded>,
    #[serde(default)]
    pub messages_deleted: Vec<HistoryMessageDeleted>,
    #[serde(default)]
    pub labels_added: Vec<HistoryLabelChange>,
    #[serde(default)]
    pub labels_removed: Vec<HistoryLabelChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryListResponse {
    #[serde(default)]
    pub history: Vec<HistoryRecord>,
    #[serde(default)]
    pub next_page_token: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchRequest {
    pub topic_name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub label_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label_filter_behavior: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchResponse {
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_i64")]
    pub expiration: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftMessagePayload {
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftResource {
    pub id: String,
    #[serde(default)]
    pub message: Option<MessageResource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftListItem {
    pub id: String,
    #[serde(default)]
    pub message: Option<MessageRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftListResponse {
    #[serde(default)]
    pub drafts: Vec<DraftListItem>,
    #[serde(default)]
    pub next_page_token: Option<String>,
    #[serde(default)]
    pub result_size_estimate: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModifyLabelsRequest {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub add_label_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub remove_label_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchModifyMessagesRequest {
    pub ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub add_label_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub remove_label_ids: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct OAuthTokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub expires_in: Option<i64>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub token_type: Option<String>,
    #[serde(default)]
    pub id_token: Option<String>,
}

impl std::fmt::Debug for OAuthTokenResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthTokenResponse")
            .field("access_token", &"[redacted]")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[redacted]"),
            )
            .field("id_token", &self.id_token.as_ref().map(|_| "[redacted]"))
            .field("expires_in", &self.expires_in)
            .field("scope", &self.scope)
            .field("token_type", &self.token_type)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleUserInfo {
    pub sub: String,
    pub email: String,
    #[serde(default)]
    pub email_verified: Option<bool>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub picture: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubPushEnvelope {
    pub message: PubSubPushMessage,
    #[serde(default)]
    pub subscription: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubPushMessage {
    pub data: String,
    pub message_id: String,
    #[serde(default)]
    pub publish_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GmailPushPayload {
    pub email_address: String,
    #[serde(deserialize_with = "deserialize_optional_u64")]
    pub history_id: Option<u64>,
}
