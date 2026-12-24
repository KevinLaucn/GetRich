use getrich_core::contracts::{
    SocialInboxAccount, SocialInboxChannel, SocialInboxConversation, SocialInboxMessage,
    SocialInboxMessages, SocialInboxReplyResponse, ZernioAuthorizedAccount,
    ZernioChannelAuthorization, ZernioStatusResponse,
};
use reqwest::redirect::Policy;
use serde::{Deserialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

const ZERNIO_BASE_URL: &str = "https://api.zernio.com/v2";
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum ZernioReadError {
    Http(u16),
    Unavailable,
}

#[derive(Debug)]
pub enum ZernioSendError {
    WindowClosed,
    NotSent(u16),
    Uncertain,
}

pub struct ZernioClient<'a> {
    client: reqwest::Client,
    api_key: &'a str,
    base: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    platform: String,
    status: String,
    username: Option<String>,
    display_name: Option<String>,
    needs_reconnection: Option<bool>,
    is_enabled: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pagination {
    has_more: bool,
    next_cursor: Option<String>,
}

impl Pagination {
    fn next(self) -> Result<Option<String>, ZernioReadError> {
        if !self.has_more {
            return Ok(None);
        }
        self.next_cursor
            .filter(|cursor| !cursor.is_empty() && cursor.len() <= 2048)
            .map(Some)
            .ok_or(ZernioReadError::Unavailable)
    }
}

#[derive(Deserialize)]
struct Page<T> {
    data: Vec<T>,
    pagination: Pagination,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamConversation {
    id: Option<String>,
    account_id: String,
    platform: String,
    account_username: Option<String>,
    participant_name: Option<String>,
    participant_username: Option<String>,
    participant_picture: Option<String>,
    last_message: Option<String>,
    updated_time: String,
    status: String,
    unread_count: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationList {
    data: Vec<UpstreamConversation>,
    pagination: Pagination,
    meta: ConversationMeta,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationMeta {
    accounts_failed: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamMessage {
    id: String,
    account_id: String,
    conversation_id: String,
    platform: String,
    direction: String,
    message: Option<String>,
    created_at: Option<String>,
    sent_at: Option<String>,
    #[serde(default)]
    attachments: Vec<serde::de::IgnoredAny>,
    is_deleted: Option<bool>,
    content_not_retained: Option<bool>,
    delivery_status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyConversation {
    id: String,
    account_id: String,
    platform: String,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentReply {
    conversation_id: String,
    message_id: Option<String>,
}

#[derive(Deserialize)]
struct SendFailure {
    error: SendFailureDetail,
}

#[derive(Deserialize)]
struct SendFailureDetail {
    code: String,
    details: Option<serde_json::Value>,
}

pub fn valid_zernio_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn platform(channel: SocialInboxChannel) -> &'static str {
    match channel {
        SocialInboxChannel::Instagram => "instagram",
        SocialInboxChannel::Facebook => "facebook",
        SocialInboxChannel::Whatsapp => "whatsapp",
    }
}

pub fn matches_inbox_platform(channel: SocialInboxChannel, value: &str) -> bool {
    platform(channel) == value
}

fn channel(platform: &str) -> Option<SocialInboxChannel> {
    match platform {
        "instagram" => Some(SocialInboxChannel::Instagram),
        "facebook" => Some(SocialInboxChannel::Facebook),
        "whatsapp" => Some(SocialInboxChannel::Whatsapp),
        _ => None,
    }
}

fn compact(text: Option<String>, limit: usize) -> Option<String> {
    text.map(|value| value.trim().chars().take(limit).collect::<String>())
        .filter(|value| !value.is_empty())
}

fn safe_picture_url(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_owned();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let parsed = reqwest::Url::parse(&trimmed).ok()?;
    (parsed.scheme() == "https" && parsed.host_str().is_some()).then_some(trimmed)
}

fn timestamp(value: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| {
            time.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
}

impl Account {
    fn effective_status(&self) -> &str {
        if self.status == "connected" && self.needs_reconnection == Some(true) {
            "disconnected"
        } else {
            &self.status
        }
    }

    fn inbox_account(self) -> Option<SocialInboxAccount> {
        if self.effective_status() != "connected" || self.is_enabled == Some(false) {
            return None;
        }
        let channel = channel(&self.platform)?;
        let label = compact(self.display_name, 120)
            .or_else(|| compact(self.username, 120))
            .unwrap_or_else(|| platform(channel).to_owned());
        Some(SocialInboxAccount {
            id: self.id,
            channel,
            label,
        })
    }
}

impl<'a> ZernioClient<'a> {
    pub fn with_client(
        client: reqwest::Client,
        api_key: &'a str,
        override_base: Option<&'a str>,
    ) -> Self {
        Self {
            client,
            api_key,
            base: override_base.unwrap_or(ZERNIO_BASE_URL),
        }
    }

    pub fn new(api_key: &'a str, override_base: Option<&'a str>) -> Result<Self, ZernioReadError> {
        let client = crate::http_client_builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| ZernioReadError::Unavailable)?;
        Ok(Self::with_client(client, api_key, override_base))
    }

    async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<T, ZernioReadError> {
        let response = self
            .client
            .get(format!("{}{path}", self.base))
            .timeout(Duration::from_secs(8))
            .bearer_auth(self.api_key)
            .header("Accept", "application/json")
            .query(query)
            .send()
            .await
            .map_err(|_| ZernioReadError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ZernioReadError::Http(response.status().as_u16()));
        }
        Self::read_json(response).await
    }

    async fn read_json<T: DeserializeOwned>(
        mut response: reqwest::Response,
    ) -> Result<T, ZernioReadError> {
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ZernioReadError::Unavailable)?
        {
            if body.len() + chunk.len() > MAX_BODY {
                return Err(ZernioReadError::Unavailable);
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| ZernioReadError::Unavailable)
    }

    pub async fn verify_reply_target(
        &self,
        account: &SocialInboxAccount,
        id: &str,
    ) -> Result<(), ZernioReadError> {
        if !valid_zernio_id(id) {
            return Err(ZernioReadError::Http(404));
        }
        let target: ReplyConversation = self
            .get(
                &format!("/conversations/{id}"),
                &[("accountId", &account.id)],
            )
            .await?;
        if target.id != id
            || target.account_id != account.id
            || target.platform != platform(account.channel)
            || target.status != "active"
        {
            return Err(ZernioReadError::Http(404));
        }
        Ok(())
    }

    pub async fn send_text_reply(
        &self,
        account: &SocialInboxAccount,
        id: &str,
        text: &str,
        key: &str,
    ) -> Result<SocialInboxReplyResponse, ZernioSendError> {
        let response = self.client.post(format!("{}/messages", self.base))
            .bearer_auth(self.api_key).header("Idempotency-Key", key)
            .json(&serde_json::json!({ "conversationId": id, "accountId": account.id, "message": text }))
            .send().await.map_err(|_| ZernioSendError::Uncertain)?;
        let status = response.status();
        if !status.is_success() {
            if status.is_server_error() || status.as_u16() == 408 {
                return Err(ZernioSendError::Uncertain);
            }
            let failure = Self::read_json::<SendFailure>(response).await.ok();
            let expired = failure.is_some_and(|failure| {
                let code = failure.error.code;
                code.eq_ignore_ascii_case("template_required")
                    || failure
                        .error
                        .details
                        .as_ref()
                        .and_then(|details| details.pointer("/platformError/code"))
                        .is_some_and(|code| {
                            code.as_u64() == Some(131047) || code.as_str() == Some("131047")
                        })
            });
            return Err(if expired {
                ZernioSendError::WindowClosed
            } else {
                ZernioSendError::NotSent(status.as_u16())
            });
        }
        let sent: SentReply = Self::read_json(response)
            .await
            .map_err(|_| ZernioSendError::Uncertain)?;
        if sent.conversation_id != id {
            return Err(ZernioSendError::Uncertain);
        }
        Ok(SocialInboxReplyResponse {
            conversation_id: sent.conversation_id,
            message_id: sent
                .message_id
                .filter(|value| !value.is_empty() && value.len() <= 256),
        })
    }

    async fn accounts(&self) -> Result<Vec<Account>, ZernioReadError> {
        let mut accounts = BTreeMap::new();
        let mut seen_cursors = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let mut query = vec![("limit", "100"), ("includeSandbox", "false")];
            if let Some(cursor) = cursor.as_deref() {
                query.push(("cursor", cursor));
            }
            let page: Page<Account> = self.get("/accounts", &query).await?;
            for account in page.data {
                if !valid_zernio_id(&account.id)
                    || account.platform.is_empty()
                    || !["connected", "disconnected", "parked"].contains(&account.status.as_str())
                {
                    return Err(ZernioReadError::Unavailable);
                }
                accounts.insert(account.id.clone(), account);
            }
            cursor = page.pagination.next()?;
            match &cursor {
                None => return Ok(accounts.into_values().collect()),
                Some(next) if seen_cursors.insert(next.clone()) => (),
                _ => return Err(ZernioReadError::Unavailable),
            }
        }
        Err(ZernioReadError::Unavailable)
    }

    pub async fn inbox_accounts(&self) -> Result<Vec<SocialInboxAccount>, ZernioReadError> {
        Ok(self
            .accounts()
            .await?
            .into_iter()
            .filter_map(Account::inbox_account)
            .collect())
    }

    pub async fn inbox_conversations(
        &self,
        account: &SocialInboxAccount,
        archived: bool,
        cursor: Option<&str>,
    ) -> Result<(Vec<SocialInboxConversation>, Option<String>), ZernioReadError> {
        let platform = platform(account.channel);
        let status = if archived { "archived" } else { "active" };
        let mut query = vec![
            ("accountId", account.id.as_str()),
            ("platform", platform),
            ("status", status),
            ("limit", "50"),
            ("sort", "last-message-desc"),
            ("include", "unreadCount"),
        ];
        if let Some(c) = cursor.filter(|s| !s.is_empty() && s.len() <= 2048) {
            query.push(("cursor", c));
        }
        let page: ConversationList = self.get("/conversations", &query).await?;
        if page.meta.accounts_failed > 0
            || page.data.iter().any(|item| {
                item.account_id != account.id || item.platform != platform || item.status != status
            })
        {
            return Err(ZernioReadError::Unavailable);
        }
        let data = page
            .data
            .into_iter()
            .take(50)
            .filter_map(|item| {
                let participant_username = compact(item.participant_username, 160);
                let name = compact(item.participant_name, 160)
                    .or_else(|| participant_username.clone())
                    .unwrap_or_else(|| "未命名联系人".to_owned());
                Some(SocialInboxConversation {
                    id: item.id.filter(|id| valid_zernio_id(id))?,
                    account_id: account.id.clone(),
                    channel: account.channel,
                    name,
                    participant_username,
                    participant_picture: safe_picture_url(item.participant_picture),
                    account_username: compact(item.account_username, 160),
                    preview: compact(item.last_message, 500).unwrap_or_default(),
                    updated_at: timestamp(&item.updated_time)?,
                    archived,
                    unread: item.unread_count.unwrap_or_default() > 0,
                })
            })
            .collect();
        Ok((data, page.pagination.next()?))
    }

    pub async fn inbox_messages(
        &self,
        account: &SocialInboxAccount,
        id: &str,
        cursor: Option<&str>,
    ) -> Result<SocialInboxMessages, ZernioReadError> {
        if !valid_zernio_id(id) {
            return Err(ZernioReadError::Http(404));
        }
        let mut query = vec![
            ("accountId", account.id.as_str()),
            ("limit", "50"),
            ("sort", "sent-desc"),
        ];
        if let Some(cursor) = cursor {
            query.push(("cursor", cursor));
        }
        let page: Page<UpstreamMessage> = self
            .get(&format!("/conversations/{id}/messages"), &query)
            .await?;
        let platform = platform(account.channel);
        if page.data.iter().any(|item| {
            item.account_id != account.id
                || item.platform != platform
                || item.conversation_id != id
                || !["incoming", "outgoing"].contains(&item.direction.as_str())
        }) {
            return Err(ZernioReadError::Unavailable);
        }
        let mut seen = HashSet::new();
        let mut messages: Vec<_> = page
            .data
            .into_iter()
            .take(50)
            .filter(|item| {
                !item.id.is_empty() && item.id.len() <= 256 && seen.insert(item.id.clone())
            })
            .map(|item| {
                let text = if item.is_deleted == Some(true) {
                    "消息已删除".to_owned()
                } else if item.content_not_retained == Some(true) {
                    "服务商未保留消息正文".to_owned()
                } else {
                    compact(item.message, 16_000).unwrap_or_else(|| {
                        if item.attachments.is_empty() {
                            "此消息没有可显示的文本".to_owned()
                        } else {
                            format!("{} 个附件（暂不支持预览）", item.attachments.len())
                        }
                    })
                };
                let sent_at = item
                    .sent_at
                    .as_deref()
                    .and_then(timestamp)
                    .or_else(|| item.created_at.as_deref().and_then(timestamp));
                SocialInboxMessage {
                    id: item.id,
                    text,
                    sent_at,
                    outgoing: item.direction == "outgoing",
                    delivery_status: item.delivery_status.filter(|status| {
                        matches!(
                            status.as_str(),
                            "pending"
                                | "queued"
                                | "sent"
                                | "delivered"
                                | "read"
                                | "played"
                                | "failed"
                                | "deleted"
                        )
                    }),
                }
            })
            .collect();
        messages.sort_by(|a, b| a.sent_at.cmp(&b.sent_at));
        let next_cursor = page
            .pagination
            .next()?
            .filter(|next| Some(next.as_str()) != cursor);
        Ok(SocialInboxMessages {
            messages,
            next_cursor,
        })
    }
}

pub async fn check_zernio_connection(
    api_key: &str,
    base_url: Option<&str>,
) -> ZernioStatusResponse {
    match ZernioClient::new(api_key, base_url) {
        Ok(client) => check_zernio_with_client(&client).await,
        Err(_) => ZernioStatusResponse::Unavailable,
    }
}

pub async fn check_zernio_connection_with_client(
    http_client: &reqwest::Client,
    api_key: &str,
    base_url: Option<&str>,
) -> ZernioStatusResponse {
    let client = ZernioClient::with_client(http_client.clone(), api_key, base_url);
    check_zernio_with_client(&client).await
}

async fn check_zernio_with_client(client: &ZernioClient<'_>) -> ZernioStatusResponse {
    let result = client.accounts().await;
    let accounts = match result {
        Ok(accounts) => accounts,
        Err(ZernioReadError::Http(401)) => return ZernioStatusResponse::InvalidKey,
        Err(ZernioReadError::Http(403)) => return ZernioStatusResponse::InsufficientAccess,
        Err(ZernioReadError::Http(402)) => return ZernioStatusResponse::BillingRequired,
        Err(ZernioReadError::Http(429)) => return ZernioStatusResponse::RateLimited,
        Err(_) => return ZernioStatusResponse::Unavailable,
    };
    let mut connected_count = 0;
    let mut reconnect_count = 0;
    let mut parked_count = 0;
    let mut channels = BTreeMap::new();
    let mut authorized_accounts = Vec::new();
    for account in &accounts {
        let summary = channel(&account.platform).map(|_| {
            channels
                .entry(account.platform.clone())
                .or_insert(ZernioChannelAuthorization {
                    connected_count: 0,
                    reconnect_count: 0,
                    parked_count: 0,
                })
        });
        match account.effective_status() {
            "connected" => {
                connected_count += 1;
                if account.is_enabled != Some(false) {
                    authorized_accounts.push(ZernioAuthorizedAccount {
                        platform: account.platform.clone(),
                        label: compact(account.display_name.clone(), 120)
                            .or_else(|| compact(account.username.clone(), 120))
                            .unwrap_or_else(|| account.platform.clone()),
                    });
                }
                if let Some(summary) = summary {
                    summary.connected_count += 1;
                }
            }
            "disconnected" => {
                reconnect_count += 1;
                if let Some(summary) = summary {
                    summary.reconnect_count += 1;
                }
            }
            "parked" => {
                parked_count += 1;
                if let Some(summary) = summary {
                    summary.parked_count += 1;
                }
            }
            _ => {}
        }
    }
    ZernioStatusResponse::Verified {
        account_count: accounts.len() as u64,
        connected_count,
        reconnect_count,
        parked_count,
        channels,
        authorized_accounts,
    }
}
