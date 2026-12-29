use super::client::{
    META_GRAPH_BASE as FB_GRAPH_BASE, META_GRAPH_VERSION, MetaGraphErrorEnvelope, app_access_token,
    build_meta_http_client, graph_json, map_meta_error, read_bounded_json,
};
use async_trait::async_trait;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConversationPage, MessageDeliveryStatus,
    MessagePage, MessageVisibility, ProviderAuthContext, SendMessageCommand, SendMessageReceipt,
};
use serde::Deserialize;

const FB_OAUTH_BASE: &str = "https://www.facebook.com";
const PAGE_FIELDS: &str = "messages,message_echoes,message_deliveries,message_reads";

/// Facebook Messenger 官方最小权限集。
pub const FACEBOOK_REQUIRED_SCOPES: &[&str] = &[
    "pages_messaging",
    "pages_manage_metadata",
    "pages_read_engagement",
    "pages_show_list",
];

/// 构造 Facebook Messenger OAuth 授权 URL。
pub fn build_facebook_oauth_url(
    app_id: &str,
    config_id: Option<&str>,
    redirect_uri: &str,
    state: &str,
) -> String {
    // Optional Facebook Login for Business configuration must request a User
    // token for Pages. Never substitute an Instagram system user config.
    let scopes = if config_id.is_some() {
        String::new()
    } else {
        FACEBOOK_REQUIRED_SCOPES.join(",")
    };
    let extras = config_id.map(|id| ("config_id", id));
    crate::oauth::authorization_url(
        &format!("{FB_OAUTH_BASE}/{META_GRAPH_VERSION}/dialog/oauth"),
        app_id,
        redirect_uri,
        state,
        &scopes,
        None,
        extras.as_slice(),
    )
    .expect("valid static facebook oauth url")
}

#[derive(Deserialize)]
pub struct FacebookTokenResponse {
    pub access_token: String,
    pub token_type: Option<String>,
    pub expires_in: Option<u64>,
}

#[derive(Deserialize)]
pub struct FacebookPageInfo {
    pub id: String,
    pub name: String,
    pub access_token: Option<String>,
    pub picture: Option<FacebookPictureData>,
    pub tasks: Option<Vec<String>>,
}

impl FacebookPageInfo {
    /// The Send API requires the MESSAGING page task. MODERATE alone
    /// may permit reading conversations but is not proof of reply authority.
    fn supports_messages(&self) -> bool {
        self.tasks
            .as_ref()
            .is_some_and(|tasks| tasks.iter().any(|task| task == "MESSAGING"))
    }
}

#[derive(Debug, Deserialize)]
pub struct FacebookPictureData {
    pub data: Option<FacebookPictureInner>,
}

#[derive(Debug, Deserialize)]
pub struct FacebookPictureInner {
    pub url: Option<String>,
}

#[derive(Deserialize)]
struct GraphList<T> {
    data: Vec<T>,
    paging: Option<GraphPaging>,
}

#[derive(Deserialize)]
struct GraphPaging {
    cursors: Option<GraphCursors>,
    next: Option<String>,
}

#[derive(Deserialize)]
struct GraphCursors {
    after: Option<String>,
}

#[derive(Deserialize)]
struct FbConversation {
    #[serde(rename = "id")]
    _id: String,
    updated_time: Option<String>,
    unread_count: Option<u64>,
    participants: Option<GraphList<FbParticipant>>,
    messages: Option<GraphList<FbMessage>>,
}

#[derive(Deserialize)]
struct FbParticipant {
    id: String,
    name: Option<String>,
}

#[derive(Deserialize)]
struct FbMessage {
    #[serde(default)]
    reply_to: serde_json::Value,
    #[serde(default)]
    quick_reply: serde_json::Value,
    #[serde(default)]
    attachments: serde_json::Value,
    id: String,
    message: Option<String>,
    created_time: Option<String>,
    from: Option<FbMessageActor>,
}

#[derive(Deserialize)]
struct FbMessageActor {
    id: Option<String>,
}

#[derive(Deserialize)]
struct FbSendResponse {
    message_id: Option<String>,
    recipient_id: Option<String>,
}

/// 用授权码换取 Facebook User Access Token。
pub async fn exchange_facebook_code(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<FacebookTokenResponse, ChatCoreError> {
    let resp = http
        .get(format!(
            "{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/oauth/access_token"
        ))
        .query(&[
            ("client_id", app_id),
            ("client_secret", app_secret),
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
    read_bounded_json(resp).await
}

/// Obtain the long-lived User token before asking for Page tokens.
pub async fn exchange_facebook_long_lived_token(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    short_token: &str,
) -> Result<FacebookTokenResponse, ChatCoreError> {
    let resp = http
        .get(format!(
            "{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/oauth/access_token"
        ))
        .query(&[
            ("grant_type", "fb_exchange_token"),
            ("client_id", app_id),
            ("client_secret", app_secret),
            ("fb_exchange_token", short_token),
        ])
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

#[derive(Deserialize)]
#[serde(untagged)]
enum SubscribedField {
    Name(String),
    Versioned { name: String },
}

impl SubscribedField {
    fn name(&self) -> &str {
        match self {
            Self::Name(name) | Self::Versioned { name } => name,
        }
    }
}

#[derive(Deserialize)]
struct AppSubscription {
    object: String,
    active: bool,
    callback_url: String,
    fields: Vec<SubscribedField>,
}

impl AppSubscription {
    fn matches(&self, callback: &str) -> bool {
        self.object == "page"
            && self.active
            && self.callback_url == callback
            && PAGE_FIELDS
                .split(',')
                .all(|required| self.fields.iter().any(|field| field.name() == required))
    }
}

async fn read_page_hook(
    http: &reqwest::Client,
    url: &str,
    app_token: &str,
) -> Result<Option<AppSubscription>, ChatCoreError> {
    let list: GraphList<AppSubscription> = graph_json(http.get(url).bearer_auth(app_token)).await?;
    let mut pages = list.data.into_iter().filter(|hook| hook.object == "page");
    let hook = pages.next();
    // A partial or ambiguous list cannot establish that the callback is free.
    if pages.next().is_some() || list.paging.is_some_and(|p| p.next.is_some()) {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(hook)
}

pub async fn page_webhook_matches(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    callback_url: &str,
) -> Result<bool, ChatCoreError> {
    let token = app_access_token(http, FB_GRAPH_BASE, app_id, app_secret).await?;
    let url = format!("{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/{app_id}/subscriptions");
    Ok(read_page_hook(http, &url, &token)
        .await?
        .is_some_and(|hook| hook.matches(callback_url)))
}

/// Explicit administrator action. Never repoint an existing app's callback
/// to a different deployment or apply this endpoint to Instagram.
pub async fn configure_page_webhook(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    callback_url: &str,
    verify_token: &str,
) -> Result<(), ChatCoreError> {
    if !callback_url.starts_with("https://") || verify_token.trim().is_empty() {
        return Err(ChatCoreError::InvalidTarget);
    }
    let token = app_access_token(http, FB_GRAPH_BASE, app_id, app_secret).await?;
    let url = format!("{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/{app_id}/subscriptions");
    set_page_hook(http, &url, &token, callback_url, verify_token).await
}

async fn set_page_hook(
    http: &reqwest::Client,
    url: &str,
    token: &str,
    callback_url: &str,
    verify_token: &str,
) -> Result<(), ChatCoreError> {
    let mut fields = PAGE_FIELDS.to_owned();
    if let Some(hook) = read_page_hook(http, url, token).await? {
        if hook.callback_url != callback_url {
            return Err(ChatCoreError::Conflict("meta_page_callback_conflict"));
        }
        if hook.matches(callback_url) {
            return Ok(());
        }
        // The same app may also receive unrelated Page events at this URL.
        for field in &hook.fields {
            let name = field.name();
            if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return Err(ChatCoreError::UpstreamUnavailable);
            }
            if !fields.split(',').any(|f| f == name) {
                fields.push(',');
                fields.push_str(name);
            }
        }
    }
    #[derive(Deserialize)]
    struct Confirmation {
        success: bool,
    }
    let confirmation: Confirmation = graph_json(http.post(url).bearer_auth(token).form(&[
        ("object", "page"),
        ("callback_url", callback_url),
        ("verify_token", verify_token),
        ("fields", fields.as_str()),
        ("include_values", "true"),
    ]))
    .await?;
    if !confirmation.success
        || !read_page_hook(http, url, token)
            .await?
            .is_some_and(|h| h.matches(callback_url))
    {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(())
}

/// Verify the actual bound messaging account, not merely a generic profile.
pub async fn check_facebook_page_authorization(
    http: &reqwest::Client,
    page_id: &str,
    token: &str,
) -> Result<AuthorizationState, ChatCoreError> {
    let result = async {
        let response = http
            .get(format!("{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/me"))
            .bearer_auth(token)
            .query(&[("fields", "id")])
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let error = read_bounded_json::<MetaGraphErrorEnvelope>(response)
                .await
                .ok()
                .map(|e| e.error);
            return Err(map_meta_error(status, error));
        }
        #[derive(Deserialize)]
        struct Identity {
            id: String,
        }
        let identity: Identity = read_bounded_json(response).await?;
        if identity.id != page_id {
            return Err(ChatCoreError::PermissionDenied);
        }
        super::client::probe_conversations(http, FB_GRAPH_BASE, page_id, token, "messenger").await
    }
    .await;
    super::client::classify_scoped_health(result)
}

pub async fn subscribe_facebook_page(
    http: &reqwest::Client,
    page_id: &str,
    token: &str,
) -> Result<(), ChatCoreError> {
    match check_facebook_page_authorization(http, page_id, token).await? {
        AuthorizationState::Authorized => {}
        AuthorizationState::Expired => return Err(ChatCoreError::Unauthorized),
        AuthorizationState::InsufficientPermissions => return Err(ChatCoreError::PermissionDenied),
        _ => return Err(ChatCoreError::UpstreamUnavailable),
    }
    super::client::subscribe_account(http, FB_GRAPH_BASE, page_id, token, PAGE_FIELDS).await
}

/// 获取用户可管理的 Facebook Pages 及对应的 Page Access Token。
pub async fn fetch_facebook_pages(
    http: &reqwest::Client,
    user_access_token: &str,
) -> Result<Vec<FacebookPageInfo>, ChatCoreError> {
    let mut pages = Vec::new();
    let mut after = None;
    let mut seen_cursors = std::collections::HashSet::new();
    loop {
        let mut query = vec![
            ("fields", "id,name,access_token,picture,tasks"),
            ("limit", "100"),
        ];
        if let Some(cursor) = after.as_deref() {
            query.push(("after", cursor));
        }
        let resp = http
            .get(format!("{FB_GRAPH_BASE}/{META_GRAPH_VERSION}/me/accounts"))
            .bearer_auth(user_access_token)
            .query(&query)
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
        let list: GraphList<FacebookPageInfo> = read_bounded_json(resp).await?;
        if list.data.iter().any(|page| page.tasks.is_none()) {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        pages.extend(
            list.data
                .into_iter()
                .filter(FacebookPageInfo::supports_messages),
        );
        let Some(paging) = list.paging.filter(|p| p.next.is_some()) else {
            break;
        };
        let cursor = paging
            .cursors
            .and_then(|c| c.after)
            .ok_or(ChatCoreError::UpstreamUnavailable)?;
        if !seen_cursors.insert(cursor.clone()) || seen_cursors.len() > 100 {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        after = Some(cursor);
    }
    validate_page_grants(&pages)?;
    Ok(pages)
}

// Never let a partial enumeration replace the previous working page set.
fn validate_page_grants(pages: &[FacebookPageInfo]) -> Result<(), ChatCoreError> {
    let mut ids = std::collections::HashSet::new();
    if pages.is_empty()
        || pages.iter().any(|page| {
            !super::client::valid_meta_peer_id(&page.id)
                || !ids.insert(&page.id)
                || page
                    .access_token
                    .as_deref()
                    .is_none_or(|token| token.trim().is_empty())
        })
    {
        return Err(ChatCoreError::UpstreamUnavailable);
    }
    Ok(())
}

/// Facebook Messenger 官方 `ChatProviderAdapter`。
pub struct MetaFacebookChatAdapter {
    http: reqwest::Client,
    graph_base: String,
}

impl MetaFacebookChatAdapter {
    pub fn new(override_base: Option<String>) -> Result<Self, ChatCoreError> {
        Ok(Self {
            http: build_meta_http_client()?,
            graph_base: override_base.unwrap_or_else(|| FB_GRAPH_BASE.to_owned()),
        })
    }

    pub fn with_client(http: reqwest::Client, override_base: Option<String>) -> Self {
        Self {
            http,
            graph_base: override_base.unwrap_or_else(|| FB_GRAPH_BASE.to_owned()),
        }
    }
    async fn resolve_peer_conversation(
        &self,
        auth: &ProviderAuthContext,
        page_id: &str,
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
                "{}/{META_GRAPH_VERSION}/{page_id}/conversations",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .query(&[
                ("platform", "messenger"),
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
            participants: GraphList<FbParticipant>,
        }
        let conversations: GraphList<ConversationLookup> = read_bounded_json(lookup).await?;
        let mut matches = conversations.data.into_iter().filter(|c| {
            c.participants.data.len() == 2
                && c.participants
                    .data
                    .iter()
                    .any(|p| p.id == external_thread_key)
                && c.participants.data.iter().any(|p| p.id == page_id)
        });
        let conversation = matches.next().ok_or(ChatCoreError::InvalidTarget)?;
        if matches.next().is_some() {
            return Err(ChatCoreError::InvalidTarget);
        }
        Ok(conversation.id)
    }
}

#[async_trait]
impl ChatProviderAdapter for MetaFacebookChatAdapter {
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
        if connection.channel != ChatChannel::Facebook {
            return Err(ChatCoreError::CapabilityUnsupported("non_facebook_channel"));
        }
        let page_id = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        let limit_str = limit.clamp(1, 50).to_string();
        let mut query = vec![
            ("platform", "messenger"),
            (
                "fields",
                "id,updated_time,unread_count,participants,messages.limit(1){message,from,created_time}",
            ),
            ("limit", &limit_str),
        ];
        if let Some(after) = cursor.filter(|c| !c.is_empty()) {
            query.push(("after", after));
        }
        let resp = self
            .http
            .get(format!(
                "{}/{META_GRAPH_VERSION}/{page_id}/conversations",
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
        let list: GraphList<FbConversation> = read_bounded_json(resp).await?;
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
                if participants.iter().filter(|p| p.id == page_id).count() != 1 {
                    return Err(ChatCoreError::InvalidTarget);
                }
                let mut peers = participants.into_iter().filter(|p| p.id != page_id);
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
                            .filter(|id| *id == page_id || *id == peer_id)
                            .and(m.message)
                    });
                Ok(ChatConversation {
                    starred: false,
                    connection_id: connection.connection_id,
                    conversation_id: None,
                    display_number: None,
                    channel: ChatChannel::Facebook,
                    provider: ChatProviderKind::Meta,
                    external_account_id: page_id.to_owned(),
                    external_thread_key: peer_id,
                    account_display_name: Some(connection.display_name.clone()),
                    participant_name: participant.name,
                    participant_id: Some(participant.id),
                    participant_username: None,
                    participant_avatar: None,
                    last_message_preview: preview,
                    updated_at: c
                        .updated_time
                        .filter(|time| !time.trim().is_empty())
                        .unwrap_or_default(),
                    archived: false,
                    unread_count: c.unread_count.unwrap_or(0),
                    unread_count_known: Some(c.unread_count.is_some()),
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
            false,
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
        let page_id = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        let graph_conversation_id = self
            .resolve_peer_conversation(auth, page_id, external_thread_key)
            .await?;
        let limit_str = limit.clamp(1, 50).to_string();
        let mut query = vec![
            ("fields", "id,message,from,created_time,attachments"),
            ("limit", &limit_str),
        ];
        if let Some(after) = cursor.filter(|c| !c.is_empty()) {
            query.push(("after", after));
        }
        let resp = self
            .http
            .get(super::client::graph_object_url(
                &self.graph_base,
                &graph_conversation_id,
                Some("messages"),
            )?)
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
        let list: GraphList<FbMessage> = read_bounded_json(resp).await?;
        let next_cursor = super::client::validated_next_cursor(
            list.paging.as_ref().is_some_and(|p| p.next.is_some()),
            list.paging
                .as_ref()
                .and_then(|p| p.cursors.as_ref())
                .and_then(|c| c.after.clone()),
            cursor,
        )?;
        let has_more = next_cursor.is_some();
        let mut items: Vec<ChatMessage> = list
            .data
            .into_iter()
            .map(|m| {
                let attachments = super::client::history_media(&m.attachments);
                let (direction, text, sent_at, delivery_status) =
                    super::client::history_message_fields(
                        m.from.as_ref().and_then(|from| from.id.as_deref()),
                        page_id,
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
                    channel: ChatChannel::Facebook,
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

    async fn mark_seen(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        thread: &str,
    ) -> Result<bool, ChatCoreError> {
        let page = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        if !super::client::valid_meta_peer_id(page) || !super::client::valid_meta_peer_id(thread) {
            return Err(ChatCoreError::InvalidTarget);
        }
        let response = self
            .http
            .post(format!(
                "{}/{META_GRAPH_VERSION}/{page}/messages",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .json(&serde_json::json!({"recipient":{"id":thread},"sender_action":"mark_seen"}))
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        if !response.status().is_success() {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        let result: serde_json::Value = read_bounded_json(response).await?;
        if result["recipient_id"].as_str() != Some(thread) {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        Ok(true)
    }

    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        let page_id = connection
            .native_account_ref
            .as_deref()
            .unwrap_or(&connection.provider_account_id);
        // `external_thread_key` 为 Facebook PSID 或先通过会话解析得到的参与者 PSID。
        if !super::client::valid_meta_peer_id(&command.external_thread_key) {
            return Err(ChatCoreError::InvalidTarget);
        }
        self.resolve_peer_conversation(auth, page_id, &command.external_thread_key)
            .await
            .map_err(super::client::preflight_send_error)?;
        let resp = self
            .http
            .post(format!(
                "{}/{META_GRAPH_VERSION}/{page_id}/messages",
                self.graph_base
            ))
            .bearer_auth(&auth.access_token)
            .json(&super::client::send_body(command, false)?)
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
        let sent: FbSendResponse = read_bounded_json(resp)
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
mod tests {
    use super::*;
    use crate::meta::tests::graph_fixture;

    #[tokio::test]
    async fn configure_page_uses_app_token_then_checks_active_fields() {
        let (base, fixture) = graph_fixture([
            r#"{"data":[]}"#,
            r#"{"success":true}"#,
            r#"{"data":[{"object":"page","callback_url":"https://example.test/webhooks/meta/facebook","active":true,"fields":[{"name":"messages","version":"v27.0"},"message_reads","message_echoes","message_deliveries"]}]}"#,
        ]).await;
        let http = build_meta_http_client().unwrap();
        let url = format!("{base}/v27.0/123/subscriptions");
        set_page_hook(
            &http,
            &url,
            "app-fixture",
            "https://example.test/webhooks/meta/facebook",
            "verify-fixture",
        )
        .await
        .unwrap();
        let requests = fixture.await.unwrap();
        assert!(requests[0].starts_with("GET /v27.0/123/subscriptions "));
        assert!(requests[1].starts_with("POST /v27.0/123/subscriptions "));
        assert!(requests[2].starts_with("GET /v27.0/123/subscriptions "));
        assert!(requests.iter().all(|r| r.contains("Bearer app-fixture")));
        let body = requests[1].split_once("\r\n\r\n").unwrap().1;
        let form: std::collections::HashMap<_, _> =
            url::form_urlencoded::parse(body.as_bytes()).collect();
        assert_eq!(form["fields"], PAGE_FIELDS);
        assert_eq!(form["object"], "page");
        assert_eq!(form["verify_token"], "verify-fixture");
        assert_eq!(form["include_values"], "true");
    }

    #[tokio::test]
    async fn adding_message_fields_keeps_existing_page_fields() {
        let (base, fixture) = graph_fixture([
            r#"{"data":[{"object":"page","callback_url":"https://example.test/cb","active":true,"fields":["feed","messages"]}]}"#,
            r#"{"success":true}"#,
            r#"{"data":[{"object":"page","callback_url":"https://example.test/cb","active":true,"fields":["feed","messages","message_reads","message_echoes","message_deliveries"]}]}"#,
        ]).await;
        set_page_hook(
            &build_meta_http_client().unwrap(),
            &base,
            "app-fixture",
            "https://example.test/cb",
            "verify-fixture",
        )
        .await
        .unwrap();
        let requests = fixture.await.unwrap();
        let body = requests[1].split_once("\r\n\r\n").unwrap().1;
        let form: std::collections::HashMap<_, _> =
            url::form_urlencoded::parse(body.as_bytes()).collect();
        assert_eq!(form["fields"], format!("{PAGE_FIELDS},feed"));
    }

    #[test]
    fn rejects_incomplete_or_duplicate_page_grants_before_subscribing() {
        let valid = || {
            serde_json::from_str::<FacebookPageInfo>(
                r#"{"id":"100","name":"Allowed","access_token":"fixture","tasks":["MESSAGING"]}"#,
            )
            .unwrap()
        };
        let missing = serde_json::from_str::<FacebookPageInfo>(
            r#"{"id":"101","name":"Incomplete","tasks":["MESSAGING"]}"#,
        )
        .unwrap();
        assert!(validate_page_grants(&[valid()]).is_ok());
        assert!(validate_page_grants(&[]).is_err());
        assert!(validate_page_grants(&[valid(), missing]).is_err());
        assert!(validate_page_grants(&[valid(), valid()]).is_err());
    }

    #[tokio::test]
    async fn configure_page_preserves_an_existing_different_callback() {
        let (base, fixture) = graph_fixture([
            r#"{"data":[{"object":"page","callback_url":"https://other.test","active":true,"fields":["messages"]}]}"#,
        ]).await;
        let http = build_meta_http_client().unwrap();
        assert!(matches!(
            set_page_hook(
                &http,
                &base,
                "app-fixture",
                "https://example.test/webhooks/meta/facebook",
                "fixture"
            )
            .await,
            Err(ChatCoreError::Conflict("meta_page_callback_conflict"))
        ));
        assert_eq!(fixture.await.unwrap().len(), 1);
    }
    #[test]
    fn page_messaging_task_is_required_for_reply_capability() {
        let messaging: FacebookPageInfo = serde_json::from_str(r#"{"id":"100","name":"Allowed","access_token":"fixture","tasks":["ANALYZE","MESSAGING"]}"#).unwrap();
        let moderate: FacebookPageInfo = serde_json::from_str(
            r#"{"id":"101","name":"Read only","access_token":"fixture","tasks":["MODERATE"]}"#,
        )
        .unwrap();
        let no_task: FacebookPageInfo =
            serde_json::from_str(r#"{"id":"102","name":"Unknown","access_token":"fixture"}"#)
                .unwrap();
        assert!(messaging.supports_messages());
        assert!(!moderate.supports_messages());
        assert!(!no_task.supports_messages());
    }
}
