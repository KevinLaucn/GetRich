use super::client::{
    META_GRAPH_VERSION, MetaGraphErrorEnvelope, build_meta_http_client, map_meta_error,
    read_bounded_json,
};
use async_trait::async_trait;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConnectionState, ConversationPage,
    MessageDeliveryStatus, MessageDirection, MessagePage, MessageVisibility,
    ProviderAccountSummary, ProviderAuthContext, ProviderCapabilities, SendMessageCommand,
    SendMessageReceipt,
};
use serde::Deserialize;

const IG_OAUTH_AUTHORIZE_URL: &str = "https://www.instagram.com/oauth/authorize";
const IG_OAUTH_TOKEN_URL: &str = "https://api.instagram.com/oauth/access_token";
const IG_GRAPH_BASE: &str = "https://graph.instagram.com";

/// Instagram API with Instagram Login 最小必要权限集。
/// 严禁与 Facebook Login 权限混用。
pub const INSTAGRAM_REQUIRED_SCOPES: &[&str] = &[
    "instagram_business_basic",
    "instagram_business_manage_messages",
];

/// 构造 Instagram Business Login 官方 OAuth 授权 URL。
pub fn build_instagram_oauth_url(app_id: &str, redirect_uri: &str, state: &str) -> String {
    let scopes = INSTAGRAM_REQUIRED_SCOPES.join(",");
    let mut url = reqwest::Url::parse(IG_OAUTH_AUTHORIZE_URL).expect("valid static ig oauth url");
    url.query_pairs_mut()
        .append_pair("enable_fb_login", "false")
        .append_pair("force_reauth", "true")
        .append_pair("client_id", app_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &scopes)
        .append_pair("state", state);
    url.into()
}

#[derive(Deserialize)]
pub struct InstagramShortTokenResponse {
    pub access_token: String,
    pub user_id: Option<serde_json::Value>,
}

#[derive(Deserialize)]
pub struct InstagramLongTokenResponse {
    pub access_token: String,
    pub token_type: Option<String>,
    pub expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct InstagramProfile {
    pub user_id: Option<String>,
    pub id: Option<String>,
    pub username: Option<String>,
    pub name: Option<String>,
    pub profile_picture_url: Option<String>,
}

#[derive(Deserialize)]
struct IgList<T> {
    data: Vec<T>,
    paging: Option<IgPaging>,
}

#[derive(Deserialize)]
struct IgPaging {
    cursors: Option<IgCursors>,
    next: Option<String>,
}

#[derive(Deserialize)]
struct IgCursors {
    after: Option<String>,
}

#[derive(Deserialize)]
struct IgConversation {
    #[serde(rename = "id")]
    _id: String,
    updated_time: Option<String>,
    participants: Option<IgList<IgParticipant>>,
    messages: Option<IgList<IgMessage>>,
}

#[derive(Deserialize)]
struct IgParticipant {
    id: String,
    username: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
struct IgMessage {
    id: String,
    message: Option<String>,
    created_time: Option<String>,
    from: Option<IgParticipant>,
}

#[derive(Deserialize)]
struct IgSendResponse {
    message_id: Option<String>,
    recipient_id: Option<String>,
}

/// 第一步：用授权码换取 Instagram 短期 Token；第二步：换取 60 天长期 Token。
pub async fn exchange_instagram_code_for_long_token(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<InstagramLongTokenResponse, ChatCoreError> {
    let resp = http
        .post(IG_OAUTH_TOKEN_URL)
        .form(&[
            ("client_id", app_id),
            ("client_secret", app_secret),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri),
            ("code", code),
        ])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let err = read_bounded_json::<MetaGraphErrorEnvelope>(resp)
            .await
            .ok()
            .map(|e| e.error);
        return Err(map_meta_error(status, err));
    }
    let short: InstagramShortTokenResponse = read_bounded_json(resp).await?;

    let long_resp = http
        .get(format!("{IG_GRAPH_BASE}/access_token"))
        .query(&[
            ("grant_type", "ig_exchange_token"),
            ("client_secret", app_secret),
            ("access_token", short.access_token.as_str()),
        ])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !long_resp.status().is_success() {
        let status = long_resp.status().as_u16();
        let err = read_bounded_json::<MetaGraphErrorEnvelope>(long_resp)
            .await
            .ok()
            .map(|e| e.error);
        return Err(map_meta_error(status, err));
    }
    read_bounded_json(long_resp).await
}

/// Instagram Login refresh requires an unexpired long-lived token at least
/// 24h old. Call only towards the end of its lifetime; never blindly retry.
pub async fn refresh_instagram_access_token(
    http: &reqwest::Client,
    token: &str,
) -> Result<InstagramLongTokenResponse, ChatCoreError> {
    let resp = http
        .get(format!("{IG_GRAPH_BASE}/refresh_access_token"))
        .query(&[("grant_type", "ig_refresh_token"), ("access_token", token)])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        return Err(map_meta_error(
            status,
            read_bounded_json::<MetaGraphErrorEnvelope>(resp)
                .await
                .ok()
                .map(|e| e.error),
        ));
    }
    read_bounded_json(resp).await
}

pub async fn subscribe_instagram_account(
    http: &reqwest::Client,
    ig_id: &str,
    token: &str,
) -> Result<(), ChatCoreError> {
    super::client::probe_conversations(http, IG_GRAPH_BASE, ig_id, token, "instagram").await?;
    super::client::subscribe_account(http, IG_GRAPH_BASE, ig_id, token, "messages,messaging_seen")
        .await
}

/// 读取当前授权的 Instagram 专业账号资料。
pub async fn fetch_instagram_profile(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<InstagramProfile, ChatCoreError> {
    let resp = http
        .get(format!("{IG_GRAPH_BASE}/{META_GRAPH_VERSION}/me"))
        .bearer_auth(access_token)
        .query(&[("fields", "user_id,username,name,profile_picture_url")])
        .send()
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let err = read_bounded_json::<MetaGraphErrorEnvelope>(resp)
            .await
            .ok()
            .map(|e| e.error);
        return Err(map_meta_error(status, err));
    }
    read_bounded_json(resp).await
}

/// Instagram 官方 `ChatProviderAdapter`（基于 Instagram API with Instagram Login）。
pub struct MetaInstagramChatAdapter {
    http: reqwest::Client,
    graph_base: String,
}

impl MetaInstagramChatAdapter {
    pub fn new(override_base: Option<String>) -> Result<Self, ChatCoreError> {
        Ok(Self {
            http: build_meta_http_client()?,
            graph_base: override_base.unwrap_or_else(|| IG_GRAPH_BASE.to_owned()),
        })
    }

    pub fn with_client(http: reqwest::Client, override_base: Option<String>) -> Self {
        Self {
            http,
            graph_base: override_base.unwrap_or_else(|| IG_GRAPH_BASE.to_owned()),
        }
    }
    async fn resolve_peer_conversation(
        &self,
        auth: &ProviderAuthContext,
        ig_id: &str,
        external_thread_key: &str,
    ) -> Result<String, ChatCoreError> {
        if !super::client::valid_meta_peer_id(external_thread_key) {
            return Err(ChatCoreError::InvalidTarget);
        }
        // Provider participant IDs are stable across list, webhook and reply. Resolve
        // Graph conversation ID only for the history endpoint, scoped to this account.
        let lookup = self
            .http
            .get(format!(
                "{}/{META_GRAPH_VERSION}/{ig_id}/conversations",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .query(&[
                ("platform", "instagram"),
                ("user_id", external_thread_key),
                ("fields", "id,participants"),
            ])
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !lookup.status().is_success() {
            let status = lookup.status().as_u16();
            let detail = read_bounded_json::<MetaGraphErrorEnvelope>(lookup)
                .await
                .ok()
                .map(|e| e.error);
            return Err(map_meta_error(status, detail));
        }
        #[derive(Deserialize)]
        struct ConversationLookup {
            id: String,
            participants: IgList<IgParticipant>,
        }
        let conversations: IgList<ConversationLookup> = read_bounded_json(lookup).await?;
        let mut matches = conversations.data.into_iter().filter(|c| {
            c.participants
                .data
                .iter()
                .any(|p| p.id == external_thread_key)
                && c.participants.data.iter().any(|p| p.id == ig_id)
        });
        let conversation = matches.next().ok_or(ChatCoreError::InvalidTarget)?;
        if matches.next().is_some() {
            return Err(ChatCoreError::InvalidTarget);
        }
        Ok(conversation.id)
    }
}

#[async_trait]
impl ChatProviderAdapter for MetaInstagramChatAdapter {
    fn provider_kind(&self) -> ChatProviderKind {
        ChatProviderKind::Meta
    }

    fn supported_channels(&self) -> &'static [ChatChannel] {
        &[ChatChannel::Instagram]
    }

    fn capabilities_for(&self, channel: ChatChannel) -> ProviderCapabilities {
        match channel {
            ChatChannel::Instagram => ProviderCapabilities::meta_instagram(),
            _ => ProviderCapabilities::none(),
        }
    }

    async fn list_accessible_accounts(
        &self,
        auth: &ProviderAuthContext,
    ) -> Result<Vec<ProviderAccountSummary>, ChatCoreError> {
        let profile = fetch_instagram_profile(&self.http, &auth.access_token).await?;
        let ig_id = profile
            .user_id
            .or(profile.id)
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        let display_name = profile
            .name
            .or_else(|| profile.username.clone())
            .unwrap_or_else(|| "Instagram Professional".to_owned());
        Ok(vec![ProviderAccountSummary {
            provider: ChatProviderKind::Meta,
            channel: ChatChannel::Instagram,
            provider_account_id: ig_id.clone(),
            native_account_ref: Some(ig_id),
            display_name,
            username: profile.username,
            avatar_url: profile.profile_picture_url,
            connection_state: ConnectionState::Connected,
        }])
    }

    async fn check_authorization(
        &self,
        auth: &ProviderAuthContext,
    ) -> Result<AuthorizationState, ChatCoreError> {
        match fetch_instagram_profile(&self.http, &auth.access_token).await {
            Ok(_) => Ok(AuthorizationState::Authorized),
            Err(ChatCoreError::Unauthorized) => Ok(AuthorizationState::Expired),
            Err(_) => Ok(AuthorizationState::Unavailable),
        }
    }

    async fn list_conversations(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError> {
        // Meta has no GetRich archive operation. An archive query must not
        // issue an indistinguishable second upstream list request.
        if archived {
            return Ok(ConversationPage {
                items: Vec::new(),
                next_cursor: None,
                has_more: false,
            });
        }
        if connection.channel != ChatChannel::Instagram {
            return Err(ChatCoreError::CapabilityUnsupported(
                "non_instagram_channel",
            ));
        }
        let ig_id = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        let limit_str = limit.clamp(1, 50).to_string();
        let mut query = vec![
            ("platform", "instagram"),
            (
                "fields",
                "id,updated_time,participants,messages.limit(1){message,from,created_time}",
            ),
            ("limit", &limit_str),
        ];
        if let Some(after) = cursor.filter(|c| !c.is_empty()) {
            query.push(("after", after));
        }
        let resp = self
            .http
            .get(format!(
                "{}/{META_GRAPH_VERSION}/{ig_id}/conversations",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .query(&query)
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let err = read_bounded_json::<MetaGraphErrorEnvelope>(resp)
                .await
                .ok()
                .map(|e| e.error);
            return Err(map_meta_error(status, err));
        }
        let list: IgList<IgConversation> = read_bounded_json(resp).await?;
        let next_cursor = super::client::validated_next_cursor(
            list.paging.as_ref().is_some_and(|p| p.next.is_some()),
            list.paging
                .as_ref()
                .and_then(|p| p.cursors.as_ref())
                .and_then(|c| c.after.clone()),
            cursor,
        )?;
        let has_more = next_cursor.is_some();
        let items = list
            .data
            .into_iter()
            .map(|c| {
                let participant = c
                    .participants
                    .and_then(|p| p.data.into_iter().find(|u| u.id != ig_id))
                    .ok_or(ChatCoreError::UpstreamUnavailable)?;
                let peer_id = participant.id.clone();
                let preview = c
                    .messages
                    .and_then(|m| m.data.into_iter().next())
                    .and_then(|m| m.message);
                Ok(ChatConversation {
                    connection_id: connection.connection_id,
                    conversation_id: None,
                    display_number: None,
                    channel: ChatChannel::Instagram,
                    provider: ChatProviderKind::Meta,
                    external_account_id: ig_id.to_owned(),
                    external_thread_key: peer_id,
                    account_display_name: Some(connection.display_name.clone()),
                    participant_name: participant.name,
                    participant_username: participant.username,
                    participant_avatar: None,
                    last_message_preview: preview,
                    updated_at: c.updated_time.unwrap_or_default(),
                    archived: false,
                    unread_count: 0,
                    presence: None,
                })
            })
            .collect::<Result<Vec<_>, ChatCoreError>>()?;
        Ok(ConversationPage {
            items,
            next_cursor,
            has_more,
        })
    }

    async fn list_messages(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, ChatCoreError> {
        if cursor.is_some() {
            return Err(ChatCoreError::CapabilityUnsupported(
                "instagram_older_history",
            ));
        }
        let ig_id = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        let graph_conversation_id = self
            .resolve_peer_conversation(auth, ig_id, external_thread_key)
            .await?;
        // Official Instagram Conversations guide: only the latest 20 messages
        // offer detailed retrieval. Older IDs may still exist but querying their
        // details returns a deletion error. Never fabricate older content.
        let fields = format!(
            "messages.limit({}){{id,message,from,created_time}}",
            limit.clamp(1, 20)
        );
        let resp = self
            .http
            .get(super::client::graph_object_url(
                &self.graph_base,
                &graph_conversation_id,
                None,
            )?)
            .bearer_auth(&auth.access_token)
            .query(&[("fields", fields)])
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let err = read_bounded_json::<MetaGraphErrorEnvelope>(resp)
                .await
                .ok()
                .map(|e| e.error);
            return Err(map_meta_error(status, err));
        }
        #[derive(Deserialize)]
        struct History {
            messages: IgList<IgMessage>,
        }
        let History { messages: list } = read_bounded_json(resp).await?;
        // Deliberately do not expose Graph's older ID-only pagination.
        let next_cursor = None;
        let has_more = false;
        let mut items: Vec<ChatMessage> = list
            .data
            .into_iter()
            .map(|m| {
                let from = m.from.as_ref().ok_or(ChatCoreError::UpstreamUnavailable)?;
                if from.id != ig_id && from.id != external_thread_key {
                    return Err(ChatCoreError::InvalidTarget);
                }
                let outgoing = from.id == ig_id;
                Ok(ChatMessage {
                    connection_id: connection.connection_id,
                    message_id: None,
                    external_message_id: m.id,
                    external_thread_key: external_thread_key.to_owned(),
                    channel: ChatChannel::Instagram,
                    provider: ChatProviderKind::Meta,
                    direction: if outgoing {
                        MessageDirection::Outbound
                    } else {
                        MessageDirection::Inbound
                    },
                    visibility: MessageVisibility::Public,
                    text: m
                        .message
                        .unwrap_or_else(|| "此消息的内容当前无法从平台读取".to_owned()),
                    sent_at: m.created_time.ok_or(ChatCoreError::UpstreamUnavailable)?,
                    delivery_status: MessageDeliveryStatus::Sent,
                    attachments: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, ChatCoreError>>()?;
        items.sort_by(|a, b| a.sent_at.cmp(&b.sent_at));
        Ok(MessagePage {
            items,
            next_cursor,
            has_more,
        })
    }

    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        if !super::client::valid_meta_peer_id(&command.external_thread_key) {
            return Err(ChatCoreError::InvalidTarget);
        }
        let ig_id = connection
            .native_account_ref
            .as_deref()
            .ok_or(ChatCoreError::InvalidTarget)?;
        self.resolve_peer_conversation(auth, ig_id, &command.external_thread_key)
            .await
            .map_err(super::client::preflight_send_error)?;
        let resp = self
            .http
            .post(format!(
                "{}/{META_GRAPH_VERSION}/{ig_id}/messages",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .json(&serde_json::json!({
                "recipient": { "id": command.external_thread_key },
                "message": { "text": command.text }
            }))
            .send()
            .await
            .map_err(|_| ChatCoreError::UncertainDelivery)?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            if status >= 500 || status == 408 {
                return Err(ChatCoreError::UncertainDelivery);
            }
            let err = read_bounded_json::<MetaGraphErrorEnvelope>(resp)
                .await
                .ok()
                .map(|e| e.error);
            return Err(map_meta_error(status, err));
        }
        let sent: IgSendResponse = read_bounded_json(resp)
            .await
            .map_err(|_| ChatCoreError::UncertainDelivery)?;
        if sent.recipient_id.as_deref() != Some(&command.external_thread_key) {
            return Err(ChatCoreError::UncertainDelivery);
        }
        let message_id = sent
            .message_id
            .filter(|id| !id.is_empty())
            .ok_or(ChatCoreError::UncertainDelivery)?;
        Ok(SendMessageReceipt {
            external_thread_key: command.external_thread_key.clone(),
            external_message_id: Some(message_id),
            delivery_status: MessageDeliveryStatus::Accepted,
        })
    }
}
