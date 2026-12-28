use super::client::{
    META_GRAPH_VERSION, MetaGraphErrorEnvelope, build_meta_http_client, map_meta_error,
    read_bounded_json,
};
use async_trait::async_trait;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConversationPage, MessageDeliveryStatus,
    MessagePage, MessageVisibility, ProviderAuthContext, SendMessageCommand, SendMessageReceipt,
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
    crate::oauth::authorization_url(
        IG_OAUTH_AUTHORIZE_URL,
        app_id,
        redirect_uri,
        state,
        &scopes,
        None,
        &[("enable_fb_login", "false"), ("force_reauth", "true")],
    )
    .expect("valid static ig oauth url")
}

#[derive(Deserialize)]
#[serde(untagged)]
enum InstagramId {
    Text(String),
    Number(u64),
}

impl InstagramId {
    fn into_valid_string(self) -> Result<String, ChatCoreError> {
        let id = match self {
            Self::Text(id) => id,
            Self::Number(id) => id.to_string(),
        };
        super::client::valid_meta_peer_id(&id)
            .then_some(id)
            .ok_or(ChatCoreError::InvalidTarget)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum GrantedScopes {
    Csv(String),
    List(Vec<String>),
}

impl GrantedScopes {
    fn contains_required(&self) -> bool {
        match self {
            Self::Csv(scopes) => INSTAGRAM_REQUIRED_SCOPES.iter().all(|required| {
                scopes
                    .split([',', ' '])
                    .any(|scope| scope.trim() == *required)
            }),
            Self::List(scopes) => INSTAGRAM_REQUIRED_SCOPES
                .iter()
                .all(|required| scopes.iter().any(|scope| scope == required)),
        }
    }
}

#[derive(Deserialize)]
struct InstagramShortTokenResponse {
    access_token: String,
    user_id: InstagramId,
    permissions: Option<GrantedScopes>,
}

// Official Business Login and /me examples use data:[{...}]. Some older
// responses are bare objects; accept either but never accept ambiguous or
// empty envelopes, and never derive a professional ID from an app-scoped ID.
#[derive(Deserialize)]
#[serde(untagged)]
enum SingleResponse<T> {
    Wrapped { data: Vec<T> },
    Bare(T),
}

impl<T> SingleResponse<T> {
    fn into_one(self) -> Result<(T, bool), ChatCoreError> {
        match self {
            Self::Wrapped { mut data } if data.len() == 1 => {
                Ok((data.pop().expect("one response"), true))
            }
            Self::Wrapped { .. } => Err(ChatCoreError::UpstreamUnavailable),
            Self::Bare(value) => Ok((value, false)),
        }
    }
}

#[derive(Deserialize)]
pub struct InstagramLongTokenResponse {
    pub access_token: String,
    pub token_type: Option<String>,
    pub expires_in: Option<u64>,
}

pub struct InstagramOAuthToken {
    pub token: InstagramLongTokenResponse,
    /// The authorization exchange's app-scoped ID. It is never the key by
    /// which webhook events/conversations are routed.
    pub authorization_subject: String,
    legacy_bare: bool,
}

impl InstagramOAuthToken {
    pub fn matches_profile(&self, profile: &InstagramProfile) -> bool {
        // Current Business Login uses app-scoped ID in the token response.
        // Older bare responses have also used the native ID; accept that only
        // when it equals the independently verified professional user_id.
        profile.app_scoped_id.as_deref() == Some(self.authorization_subject.as_str())
            || (self.legacy_bare && profile.user_id == self.authorization_subject)
    }
}

#[derive(Debug)]
pub struct InstagramProfile {
    pub user_id: String,
    pub app_scoped_id: Option<String>,
    pub username: Option<String>,
    pub name: Option<String>,
    pub profile_picture_url: Option<String>,
}

#[derive(Deserialize)]
struct InstagramProfileResponse {
    user_id: InstagramId,
    id: Option<InstagramId>,
    username: Option<String>,
    name: Option<String>,
    profile_picture_url: Option<String>,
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
    #[serde(default)]
    reply_to: serde_json::Value,
    #[serde(default)]
    quick_reply: serde_json::Value,
    #[serde(default)]
    attachments: serde_json::Value,
    id: String,
    message: Option<String>,
    created_time: Option<String>,
    from: Option<IgMessageActor>,
}

#[derive(Deserialize)]
struct IgMessageActor {
    id: Option<String>,
}

#[derive(Deserialize)]
struct IgSendResponse {
    message_id: Option<String>,
    recipient_id: Option<String>,
}

fn validate_short_response(
    response: SingleResponse<InstagramShortTokenResponse>,
) -> Result<(String, String, bool), ChatCoreError> {
    let (short, wrapped) = response.into_one()?;
    if short.access_token.trim().is_empty() {
        return Err(ChatCoreError::Unauthorized);
    }
    // Explicitly denied scopes must fail immediately. Historical bare responses
    // may omit the scope field: the callback still must verify profile access
    // AND successfully probe/subscribe the messaging edge before persisting.
    if short
        .permissions
        .as_ref()
        .is_some_and(|permissions| !permissions.contains_required())
        || (wrapped && short.permissions.is_none())
    {
        return Err(ChatCoreError::PermissionDenied);
    }
    let authorization_subject = short.user_id.into_valid_string()?;
    Ok((short.access_token, authorization_subject, !wrapped))
}

/// 第一步：用授权码换取 Instagram 短期 Token；第二步：换取 60 天长期 Token。
pub async fn exchange_instagram_code_for_long_token(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<InstagramOAuthToken, ChatCoreError> {
    let resp = http
        .post(IG_OAUTH_TOKEN_URL)
        .form(&crate::oauth::code_token_form(
            app_id,
            Some(app_secret),
            redirect_uri,
            code,
            None,
        ))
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
    let response = read_bounded_json::<SingleResponse<InstagramShortTokenResponse>>(resp).await?;
    let (short_access_token, authorization_subject, legacy_bare) =
        validate_short_response(response)?;

    let long_resp = http
        .get(format!("{IG_GRAPH_BASE}/access_token"))
        .query(&[
            ("grant_type", "ig_exchange_token"),
            ("client_secret", app_secret),
            ("access_token", short_access_token.as_str()),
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
    let token: InstagramLongTokenResponse = read_bounded_json(long_resp).await?;
    if token.access_token.trim().is_empty()
        || token
            .expires_in
            .is_none_or(|seconds| seconds <= 24 * 60 * 60)
    {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(InstagramOAuthToken {
        token,
        authorization_subject,
        legacy_bare,
    })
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

/// Verify the actual bound messaging account, not merely a generic profile.
pub async fn check_instagram_account_authorization(
    http: &reqwest::Client,
    ig_id: &str,
    token: &str,
) -> Result<AuthorizationState, ChatCoreError> {
    let result = async {
        let profile = fetch_instagram_profile(http, token).await?;
        if profile.user_id != ig_id {
            return Err(ChatCoreError::PermissionDenied);
        }
        super::client::probe_conversations(http, IG_GRAPH_BASE, ig_id, token, "instagram").await
    }
    .await;
    super::client::classify_scoped_health(result)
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
        .query(&[("fields", "id,user_id,username,name,profile_picture_url")])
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
    let response = read_bounded_json::<SingleResponse<InstagramProfileResponse>>(resp).await?;
    normalize_profile_response(response)
}

fn normalize_profile_response(
    response: SingleResponse<InstagramProfileResponse>,
) -> Result<InstagramProfile, ChatCoreError> {
    let (raw, _) = response.into_one()?;
    Ok(InstagramProfile {
        user_id: raw.user_id.into_valid_string()?,
        app_scoped_id: raw.id.map(InstagramId::into_valid_string).transpose()?,
        username: raw.username,
        name: raw.name,
        profile_picture_url: raw.profile_picture_url,
    })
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
            c.participants.data.len() == 2
                && c.participants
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
                let participants = c
                    .participants
                    .ok_or(ChatCoreError::UpstreamUnavailable)?
                    .data;
                if participants.iter().filter(|p| p.id == ig_id).count() != 1 {
                    return Err(ChatCoreError::InvalidTarget);
                }
                let mut peers = participants.into_iter().filter(|p| p.id != ig_id);
                let participant = peers.next().ok_or(ChatCoreError::UpstreamUnavailable)?;
                if peers.next().is_some() || !super::client::valid_meta_peer_id(&participant.id) {
                    return Err(ChatCoreError::InvalidTarget);
                }
                let peer_id = participant.id.clone();
                let preview = c
                    .messages
                    .and_then(|m| m.data.into_iter().next())
                    .and_then(|m| {
                        m.from
                            .as_ref()
                            .and_then(|a| a.id.as_deref())
                            .filter(|id| *id == ig_id || *id == peer_id)
                            .and(m.message)
                    });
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
                    participant_id: Some(participant.id),
                    participant_username: participant.username,
                    participant_avatar: None,
                    last_message_preview: preview,
                    updated_at: c
                        .updated_time
                        .filter(|time| !time.trim().is_empty())
                        .unwrap_or_default(),
                    archived: false,
                    unread_count: 0,
                    unread_count_known: Some(false),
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

    async fn participant_profile(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        thread: &str,
    ) -> Result<getrich_core::contracts::ExternalContactProfile, ChatCoreError> {
        let account = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        self.resolve_peer_conversation(auth, account, thread)
            .await?;
        super::client::peer_profile(
            &self.http,
            &self.graph_base,
            &auth.access_token,
            thread,
            true,
        )
        .await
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
            "messages.limit({}){{id,message,from,created_time,attachments}}",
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
                let attachments = super::client::history_media(&m.attachments);
                let (direction, text, sent_at, delivery_status) =
                    super::client::history_message_fields(
                        m.from.as_ref().and_then(|from| from.id.as_deref()),
                        ig_id,
                        external_thread_key,
                        m.message
                            .or_else(|| (!attachments.is_empty()).then(String::new)),
                        m.created_time,
                    );
                ChatMessage {
                    interaction: if direction == getrich_core::chat::MessageDirection::System {
                        None
                    } else {
                        super::client::interaction(&m.reply_to, &m.quick_reply)
                    },
                    echo: false,
                    can_quote: false,
                    connection_id: connection.connection_id,
                    message_id: None,
                    external_message_id: m.id,
                    external_thread_key: external_thread_key.to_owned(),
                    channel: ChatChannel::Instagram,
                    provider: ChatProviderKind::Meta,
                    direction,
                    visibility: MessageVisibility::Public,
                    text,
                    sent_at,
                    delivery_status,
                    deleted: false,
                    attachments: if direction == getrich_core::chat::MessageDirection::System {
                        Vec::new()
                    } else {
                        attachments
                    },
                }
            })
            .collect();
        super::client::sort_history(&mut items);
        Ok(MessagePage {
            reply_window: None,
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
                "{}/{}/{ig_id}/messages",
                self.graph_base,
                super::client::send_version(command)
            ))
            .bearer_auth(&auth.access_token)
            .json(&super::client::send_body(command, true)?)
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
            let error = map_meta_error(status, err);
            return Err(if matches!(error, ChatCoreError::UpstreamUnavailable) {
                ChatCoreError::UncertainDelivery
            } else {
                error
            });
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

#[cfg(test)]
mod oauth_contract_tests {
    use super::*;

    // Official Business Login data-array example; token contents are synthetic.
    #[test]
    fn official_token_and_profile_envelopes_preserve_distinct_identity() {
        let token: SingleResponse<InstagramShortTokenResponse> = serde_json::from_str(
            r#"{"data":[{"access_token":"fixture","user_id":"1020","permissions":"instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments"}]}"#).unwrap();
        let (access, subject, bare) = validate_short_response(token).unwrap();
        assert_eq!(access, "fixture");
        assert_eq!(subject, "1020");
        assert!(!bare);
        // The official /me user_id is the professional account identity and may
        // differ from the id field (the app-scoped ID).
        let profile = normalize_profile_response(
            serde_json::from_str(
                r#"{"data":[{"id":"1020","user_id":"17840001","username":"fixture"}]}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let grant = InstagramOAuthToken {
            token: InstagramLongTokenResponse {
                access_token: "long".to_owned(),
                token_type: Some("bearer".to_owned()),
                expires_in: Some(5183944),
            },
            authorization_subject: subject,
            legacy_bare: bare,
        };
        assert_eq!(profile.user_id, "17840001");
        assert!(grant.matches_profile(&profile));
        let wrong = normalize_profile_response(
            serde_json::from_str(r#"{"id":"888","user_id":"17840001"}"#).unwrap(),
        )
        .unwrap();
        assert!(!grant.matches_profile(&wrong));

        // Historical bare responses use numeric or string IDs. They never
        // permit falling back to an id-only profile or ignoring denied scopes.
        assert!(
            validate_short_response(
                serde_json::from_str(r#"{"access_token":"fixture","user_id":1020}"#).unwrap()
            )
            .unwrap()
            .2
        );
        assert!(
            serde_json::from_str::<SingleResponse<InstagramProfileResponse>>(r#"{"id":"1020"}"#)
                .is_err()
        );
        assert!(matches!(validate_short_response(serde_json::from_str(r#"{"data":[{"access_token":"fixture","user_id":"1020","permissions":"instagram_business_basic"}]}"#).unwrap()), Err(ChatCoreError::PermissionDenied)));
        assert!(matches!(
            validate_short_response(
                serde_json::from_str(r#"{"data":[{"access_token":"fixture","user_id":"1020"}]}"#)
                    .unwrap()
            ),
            Err(ChatCoreError::PermissionDenied)
        ));
        assert!(
            normalize_profile_response(
                serde_json::from_str(r#"{"data":[{"user_id":"100"},{"user_id":"200"}]}"#).unwrap()
            )
            .is_err()
        );
        let documented_profile = normalize_profile_response(
            serde_json::from_str(r#"{"data":[{"user_id":"17840001","username":"fixture"}]}"#)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(documented_profile.user_id, "17840001");
    }
}
