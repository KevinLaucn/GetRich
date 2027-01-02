use super::client::{
    META_GRAPH_BASE as IG_GRAPH_BASE, META_GRAPH_VERSION, MetaGraphErrorEnvelope, app_access_token,
    build_meta_http_client, graph_json, map_meta_error, read_bounded_json, validated_next_cursor,
};
use async_trait::async_trait;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConversationPage, MessageDeliveryStatus,
    MessagePage, MessageVisibility, ProviderAuthContext, SendMessageCommand, SendMessageReceipt,
};
use serde::Deserialize;
use std::collections::HashSet;

/// Only the two scopes needed by the inbox. The configuration can contain
/// additional permissions, which do not enable any extra Chat capability.
pub const INSTAGRAM_REQUIRED_SCOPES: &[&str] = &["instagram_basic", "instagram_manage_messages"];

pub fn build_instagram_oauth_url(
    app_id: &str,
    config_id: &str,
    redirect_uri: &str,
    state: &str,
) -> String {
    crate::oauth::authorization_url(
        "https://www.facebook.com/dialog/oauth",
        app_id,
        redirect_uri,
        state,
        "",
        None,
        &[
            ("config_id", config_id),
            ("prompt", "login"),
            ("display", "popup"),
        ],
    )
    .expect("valid static Unified Login URL")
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
pub struct InstagramToken {
    pub access_token: String,
    pub expires_in: Option<u64>,
}

pub struct InstagramGrant {
    pub client_business_id: String,
    pub accounts: Vec<InstagramProfile>,
    pub granted_scopes: Vec<String>,
    pub expires_at_ms: Option<i64>,
    pub non_expiring: bool,
}

pub struct InstagramProfile {
    pub user_id: String,
    pub username: Option<String>,
    pub name: Option<String>,
    pub profile_picture_url: Option<String>,
}

#[derive(Deserialize)]
struct AssignedAccount {
    id: InstagramId,
    username: Option<String>,
    name: Option<String>,
    profile_picture_url: Option<String>,
}

#[derive(Deserialize)]
struct GranularScope {
    scope: String,
    target_ids: Option<Vec<InstagramId>>,
}

#[derive(Deserialize)]
struct TokenMetadata {
    is_valid: bool,
    app_id: Option<InstagramId>,
    expires_at: Option<u64>,
    data_access_expires_at: Option<u64>,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default)]
    granular_scopes: Vec<GranularScope>,
}

impl TokenMetadata {
    fn validate(&self, app_id: &str) -> Result<(Option<i64>, bool), ChatCoreError> {
        if !self.is_valid || !self.app_id.as_ref().is_some_and(|id| id.matches(app_id)) {
            return Err(ChatCoreError::Unauthorized);
        }
        if !INSTAGRAM_REQUIRED_SCOPES
            .iter()
            .all(|required| self.scopes.iter().any(|s| s == required))
        {
            return Err(ChatCoreError::PermissionDenied);
        }
        // Token lifetime and access to data can end independently. An absent
        // deadline is unknown. Only an explicit zero on a verified app token
        // can support the configured never-expiring policy.
        let deadline = [self.expires_at, self.data_access_expires_at]
            .into_iter()
            .flatten()
            .filter(|v| *v > 0)
            .min()
            .map(|seconds| {
                i64::try_from(seconds)
                    .ok()
                    .and_then(|s| s.checked_mul(1000))
                    .ok_or(ChatCoreError::UpstreamUnavailable)
            })
            .transpose()?;
        if deadline.is_some_and(|ms| ms <= chrono::Utc::now().timestamp_millis()) {
            return Err(ChatCoreError::Unauthorized);
        }
        Ok((deadline, self.expires_at == Some(0) && deadline.is_none()))
    }

    fn permits(&self, id: &str) -> bool {
        self.granular_scopes.iter().all(|entry| {
            !INSTAGRAM_REQUIRED_SCOPES.contains(&entry.scope.as_str())
                || entry
                    .target_ids
                    .as_ref()
                    .is_none_or(|ids| ids.iter().any(|target| target.matches(id)))
        })
    }
}

impl InstagramId {
    fn matches(&self, expected: &str) -> bool {
        match self {
            Self::Text(id) => id == expected,
            Self::Number(id) => id.to_string() == expected,
        }
    }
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
struct IgConversation<T = IgMessage> {
    #[serde(rename = "id")]
    _id: String,
    updated_time: Option<String>,
    participants: Option<IgList<IgParticipant>>,
    messages: Option<IgList<T>>,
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
    is_unsupported: Option<bool>,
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

/// Unified Login exchanges the code directly for a BISU credential. This
/// endpoint uses Meta app credentials, with no Instagram token exchange step.
pub async fn exchange_instagram_code(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<InstagramToken, ChatCoreError> {
    fetch_bisu(http, IG_GRAPH_BASE, app_id, app_secret, redirect_uri, code).await
}

async fn fetch_bisu(
    http: &reqwest::Client,
    base: &str,
    app_id: &str,
    app_secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<InstagramToken, ChatCoreError> {
    let token = super::oauth::Exchange::InstagramBisu { redirect_uri, code }
        .run(http, base, app_id, app_secret)
        .await?;
    Ok(InstagramToken {
        access_token: token.access_token,
        expires_in: token.expires_in,
    })
}

pub async fn inspect_instagram_grant(
    http: &reqwest::Client,
    app_id: &str,
    app_secret: &str,
    token: &str,
) -> Result<InstagramGrant, ChatCoreError> {
    inspect_bisu(http, IG_GRAPH_BASE, app_id, app_secret, token).await
}

async fn inspect_bisu(
    http: &reqwest::Client,
    base: &str,
    app_id: &str,
    app_secret: &str,
    token: &str,
) -> Result<InstagramGrant, ChatCoreError> {
    #[derive(Deserialize)]
    struct Inspection {
        data: TokenMetadata,
    }
    #[derive(Deserialize)]
    struct Business {
        client_business_id: InstagramId,
    }

    let app_token = app_access_token(http, base, app_id, app_secret).await?;
    let Inspection { data } = graph_json(
        http.get(format!("{base}/{META_GRAPH_VERSION}/debug_token"))
            .bearer_auth(app_token)
            .query(&[("input_token", token)]),
    )
    .await?;
    let (expires_at_ms, non_expiring) = data.validate(app_id)?;
    // /me.id is the system user, never the Instagram professional account.
    let business: Business = graph_json(
        http.get(format!("{base}/{META_GRAPH_VERSION}/me"))
            .bearer_auth(token)
            .query(&[("fields", "client_business_id")]),
    )
    .await?;
    let client_business_id = business.client_business_id.into_valid_string()?;
    let mut accounts = Vec::new();
    let mut seen_accounts = HashSet::new();
    let mut seen_cursors = HashSet::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut request = http
            .get(format!(
                "{base}/{META_GRAPH_VERSION}/me/assigned_instagram_accounts"
            ))
            .bearer_auth(token)
            .query(&[("fields", "id,username"), ("limit", "100")]);
        if let Some(after) = cursor.as_deref() {
            request = request.query(&[("after", after)]);
        }
        let list: IgList<AssignedAccount> = graph_json(request).await?;
        for account in list.data {
            let user_id = account.id.into_valid_string()?;
            if !data.permits(&user_id) {
                return Err(ChatCoreError::PermissionDenied);
            }
            if !seen_accounts.insert(user_id.clone()) {
                return Err(ChatCoreError::UpstreamUnavailable);
            }
            accounts.push(InstagramProfile {
                user_id,
                username: account.username,
                name: account.name,
                profile_picture_url: account.profile_picture_url,
            });
        }
        // Never follow paging.next. Graph may put credentials in its query.
        let Some(after) = validated_next_cursor(
            list.paging.as_ref().is_some_and(|p| p.next.is_some()),
            list.paging.and_then(|p| p.cursors).and_then(|c| c.after),
            cursor.as_deref(),
        )?
        else {
            break;
        };
        if !seen_cursors.insert(after.clone()) || seen_cursors.len() >= 100 {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        cursor = Some(after);
    }
    if accounts.is_empty() {
        return Err(ChatCoreError::PermissionDenied);
    }
    Ok(InstagramGrant {
        client_business_id,
        accounts,
        granted_scopes: data.scopes,
        expires_at_ms,
        non_expiring,
    })
}

pub async fn check_instagram_account_authorization(
    http: &reqwest::Client,
    ig_id: &str,
    token: &str,
) -> Result<AuthorizationState, ChatCoreError> {
    super::client::classify_scoped_health(
        super::client::probe_conversations(http, IG_GRAPH_BASE, ig_id, token, "instagram").await,
    )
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

impl IgMessage {
    fn from_row(row: serde_json::Value) -> Option<Self> {
        let msg: Self = serde_json::from_value(row).ok()?;
        (!msg.id.trim().is_empty()).then_some(msg)
    }

    fn into_chat(
        self,
        connection: &ChannelConnection,
        ig_id: &str,
        external_thread_key: &str,
    ) -> ChatMessage {
        let attachments = super::client::history_media(&self.attachments);
        let (direction, text, sent_at, delivery_status) = super::client::history_message_fields(
            self.from.as_ref().and_then(|from| from.id.as_deref()),
            ig_id,
            external_thread_key,
            super::client::message_text(self.message, self.is_unsupported)
                .or_else(|| (!attachments.is_empty()).then(String::new)),
            self.created_time,
        );
        ChatMessage {
            interaction: if direction == getrich_core::chat::MessageDirection::System {
                None
            } else {
                super::client::interaction(&self.reply_to, &self.quick_reply)
            },
            echo: false,
            can_quote: false,
            connection_id: connection.connection_id,
            message_id: None,
            external_message_id: self.id,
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
    }
}

impl<T> IgConversation<T> {
    fn peer(&self, account: &str) -> Result<&IgParticipant, ChatCoreError> {
        let participants = &self
            .participants
            .as_ref()
            .ok_or(ChatCoreError::UpstreamUnavailable)?
            .data;
        if participants.len() != 2 || !participants.iter().any(|p| p.id == account) {
            return Err(ChatCoreError::InvalidTarget);
        }
        participants
            .iter()
            .find(|p| p.id != account && super::client::valid_meta_peer_id(&p.id))
            .ok_or(ChatCoreError::InvalidTarget)
    }
}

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
    /// Repair missed deliveries without opening a thread, marking read or
    /// fetching a separate profile or attachment for every conversation.
    pub async fn recent_messages(
        &self,
        auth: &ProviderAuthContext,
        conn: &ChannelConnection,
        cursor: Option<&str>,
        since: chrono::DateTime<chrono::Utc>,
        include_media: bool,
    ) -> Result<(Vec<ChatMessage>, Option<String>), ChatCoreError> {
        let account = &conn.provider_account_id;
        if conn.channel != ChatChannel::Instagram
            || conn.provider != ChatProviderKind::Meta
            || conn.native_account_ref.as_ref() != Some(account)
            || !super::client::valid_meta_peer_id(account)
        {
            return Err(ChatCoreError::InvalidTarget);
        }
        let request = |media: bool| {
            let optional = if media { ",attachments" } else { "" };
            let fields = format!(
                "id,updated_time,participants,messages.limit(20){{id,message,from,created_time,reply_to,is_unsupported{optional}}}"
            );
            let mut request = self
                .http
                .get(format!(
                    "{}/{META_GRAPH_VERSION}/{account}/conversations",
                    self.graph_base
                ))
                .bearer_auth(&auth.access_token)
                .query(&[
                    ("platform", "instagram"),
                    ("fields", fields.as_str()),
                    ("limit", "10"),
                ]);
            if let Some(after) = cursor {
                request = request.query(&[("after", after)]);
            }
            request
        };
        // Keep text repair working if the nested attachment field is unavailable
        // or the expanded response exceeds the normal Graph response limit.
        let page: IgList<serde_json::Value> = match graph_json(request(include_media)).await {
            Err(
                ChatCoreError::Refused { status: 400, .. }
                | ChatCoreError::PermissionDenied
                | ChatCoreError::UpstreamUnavailable,
            ) if include_media => graph_json(request(false)).await?,
            result => result?,
        };
        let mut items = Vec::new();
        let mut continue_scan = page.data.is_empty();
        let mut skipped = 0;
        for row in page.data.into_iter().take(10) {
            let Ok(thread) = serde_json::from_value::<IgConversation<serde_json::Value>>(row)
            else {
                continue_scan = true;
                skipped += 1;
                continue;
            };
            let Ok(peer) = thread.peer(account) else {
                continue_scan = true;
                skipped += 1;
                continue;
            };
            let peer = peer.id.clone();
            let messages: Vec<IgMessage> = thread
                .messages
                .into_iter()
                .flat_map(|list| list.data)
                .take(20)
                .filter_map(|value| {
                    let msg = IgMessage::from_row(value);
                    skipped += usize::from(msg.is_none());
                    msg
                })
                .collect();
            let latest = thread
                .updated_time
                .as_deref()
                .into_iter()
                .chain(messages.iter().filter_map(|m| m.created_time.as_deref()))
                .filter_map(|raw| {
                    chrono::DateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f%#z").ok()
                })
                .max();
            // Only a page known to be entirely outside the window is a
            // stopping point. A malformed page may precede healthy peers.
            if latest.is_some_and(|time| time < since) {
                continue;
            }
            continue_scan = true;
            if latest.is_none() {
                continue;
            }
            for m in messages {
                if !m
                    .from
                    .as_ref()
                    .and_then(|from| from.id.as_ref())
                    .is_some_and(|id| id == account || id == &peer)
                {
                    continue;
                }
                let has_text = m
                    .message
                    .as_deref()
                    .is_some_and(|body| !body.trim().is_empty());
                let item = m.into_chat(conn, account, &peer);
                if has_text
                    || (include_media && item.attachments.iter().any(|a| a.source.is_some()))
                {
                    items.push(item);
                }
            }
        }
        if skipped > 0 {
            tracing::warn!(skipped, "Skipped invalid Instagram history records");
        }
        let next = validated_next_cursor(
            continue_scan && page.paging.as_ref().is_some_and(|p| p.next.is_some()),
            page.paging.and_then(|p| p.cursors).and_then(|c| c.after),
            cursor,
        )
        .unwrap_or_else(|_| {
            tracing::warn!("Stopped Instagram history repair at invalid continuation");
            None
        });
        Ok((items, next))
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
                "id,updated_time,participants,messages.limit(1){id,message,from,created_time,is_unsupported}",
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
        let list: IgList<serde_json::Value> = read_bounded_json(resp).await?;
        let next_cursor = super::client::validated_next_cursor(
            list.paging.as_ref().is_some_and(|p| p.next.is_some()),
            list.paging
                .as_ref()
                .and_then(|p| p.cursors.as_ref())
                .and_then(|c| c.after.clone()),
            cursor,
        )?;
        let has_more = next_cursor.is_some();
        let items = super::client::conversation_items(list.data, |c: IgConversation| {
            let participant = c.peer(ig_id)?;
            let peer_id = participant.id.clone();
            let participant_name = participant.name.clone();
            let participant_username = participant.username.clone();
            let preview = c
                .messages
                .and_then(|m| m.data.into_iter().next())
                .and_then(|m| {
                    m.from
                        .as_ref()
                        .and_then(|a| a.id.as_deref())
                        .filter(|id| *id == ig_id || *id == peer_id)
                        .and_then(|_| super::client::message_text(m.message, m.is_unsupported))
                });
            Ok(ChatConversation {
                starred: false,
                connection_id: connection.connection_id,
                conversation_id: None,
                display_number: None,
                channel: ChatChannel::Instagram,
                provider: ChatProviderKind::Meta,
                external_account_id: ig_id.to_owned(),
                external_thread_key: peer_id.clone(),
                account_display_name: Some(connection.display_name.clone()),
                participant_name,
                participant_id: Some(peer_id),
                participant_username,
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
        })?;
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
        avatars: Option<&dyn getrich_core::chat::provider::ChatAvatarCache>,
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
            avatars,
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
            "messages.limit({}){{id,message,from,created_time,attachments,reply_to,is_unsupported}}",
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
            messages: IgList<serde_json::Value>,
        }
        let History { messages: list } = read_bounded_json(resp).await?;
        // Deliberately do not expose Graph's older ID-only pagination.
        let next_cursor = None;
        let has_more = false;
        let total = list.data.len();
        let mut items: Vec<ChatMessage> = list
            .data
            .into_iter()
            .filter_map(IgMessage::from_row)
            .map(|m| m.into_chat(connection, ig_id, external_thread_key))
            .collect();
        if items.len() < total {
            tracing::warn!(
                skipped = total - items.len(),
                "Skipped invalid Instagram history records"
            );
            if items.is_empty() {
                return Err(ChatCoreError::UpstreamUnavailable);
            }
        }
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
        super::client::mark_seen(&self.http, &self.graph_base, auth, connection, thread).await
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
    use crate::meta::tests::graph_fixture;

    const APP_TOKEN: &str = r#"{"access_token":"app-fixture"}"#;
    const INSPECTION: &str = r#"{"data":{"is_valid":true,"app_id":"123","expires_at":0,"scopes":["instagram_basic","instagram_manage_messages","instagram_manage_comments"]}}"#;
    const BUSINESS: &str = r#"{"client_business_id":"321","id":"700"}"#;
    const FIRST: &str = r#"{"data":[{"id":"101","username":"first"}],"paging":{"next":"https://example.invalid/ignore","cursors":{"after":"cursor-first"}}}"#;

    #[tokio::test]
    async fn bisu_exchange_checks_app_and_paginates_the_assigned_accounts() {
        let (base, fixture) = graph_fixture([
            r#"{"access_token":"bisu-fixture"}"#,
            APP_TOKEN,
            INSPECTION,
            BUSINESS,
            FIRST,
            r#"{"data":[{"id":102,"username":"second"}]}"#,
        ])
        .await;
        let http = build_meta_http_client().unwrap();
        let redirect_uri =
            "https://example.test/api/account/integrations/meta/instagram/oauth/callback";
        let authorization = url::Url::parse(&build_instagram_oauth_url(
            "123",
            "456",
            redirect_uri,
            "test-state",
        ))
        .unwrap();
        let token = fetch_bisu(&http, &base, "123", "fixture", redirect_uri, "test-code")
            .await
            .unwrap();
        assert_eq!(token.expires_in, None);
        let grant = inspect_bisu(&http, &base, "123", "fixture", &token.access_token)
            .await
            .unwrap();
        assert_eq!(grant.client_business_id, "321");
        assert_eq!(grant.accounts.len(), 2);
        assert_eq!(grant.accounts[0].user_id, "101");
        assert_eq!(grant.accounts[1].user_id, "102");
        assert_eq!(grant.granted_scopes.len(), 3);
        assert!(grant.non_expiring);
        assert_eq!(grant.expires_at_ms, None);
        let requests = fixture.await.unwrap();
        assert!(requests[0].starts_with("GET /v27.0/oauth/access_token?"));
        let target = requests[0].split_whitespace().nth(1).unwrap();
        let exchange = url::Url::parse(&format!("{base}{target}")).unwrap();
        assert_eq!(
            exchange
                .query_pairs()
                .find(|(key, _)| key == "redirect_uri"),
            authorization
                .query_pairs()
                .find(|(key, _)| key == "redirect_uri")
        );
        assert!(
            exchange
                .query_pairs()
                .any(|(key, value)| key == "code" && value == "test-code")
        );
        assert!(requests[1].contains("grant_type=client_credentials"));
        assert!(requests[2].starts_with("GET /v27.0/debug_token?input_token=bisu-fixture "));
        assert!(requests[2].contains("Bearer app-fixture"));
        assert!(requests[3].starts_with("GET /v27.0/me?fields=client_business_id "));
        for req in &requests[3..] {
            assert!(req.contains("Bearer bisu-fixture"));
            assert!(!req.contains("app-fixture"));
        }
        assert!(requests[4].starts_with("GET /v27.0/me/assigned_instagram_accounts?"));
        assert!(!requests[4].contains("after="));
        assert!(requests[5].contains("after=cursor-first"));
    }

    #[tokio::test]
    async fn bisu_rejects_incomplete_ambiguous_or_empty_asset_lists() {
        let http = build_meta_http_client().unwrap();
        for last in [
            r#"{"data":[{"id":101}]}"#,
            r#"{"data":[{"id":102}],"paging":{"next":"next","cursors":{"after":"cursor-first"}}}"#,
            r#"{"data":[{"id":102}],"paging":{"next":"next"}}"#,
        ] {
            let (base, fixture) =
                graph_fixture([APP_TOKEN, INSPECTION, BUSINESS, FIRST, last]).await;
            assert!(
                inspect_bisu(&http, &base, "123", "fixture", "fixture")
                    .await
                    .is_err()
            );
            fixture.await.unwrap();
        }
        let (base, fixture) =
            graph_fixture([APP_TOKEN, INSPECTION, BUSINESS, r#"{"data":[]}"#]).await;
        assert!(matches!(
            inspect_bisu(&http, &base, "123", "fixture", "fixture").await,
            Err(ChatCoreError::PermissionDenied)
        ));
        fixture.await.unwrap();
    }

    #[test]
    fn inspect_scope_identity_and_deadline_independently() {
        let mut metadata: TokenMetadata = serde_json::from_str(r#"{
            "is_valid":true,"app_id":"123",
            "scopes":["instagram_basic","instagram_manage_messages"],
            "granular_scopes":[{"scope":"instagram_basic"},{"scope":"instagram_manage_messages","target_ids":["201",202]}]
        }"#).unwrap();
        assert_eq!(metadata.validate("123").unwrap(), (None, false));
        assert!(metadata.permits("201"));
        assert!(metadata.permits("202"));
        assert!(!metadata.permits("203"));
        assert!(matches!(
            metadata.validate("124"),
            Err(ChatCoreError::Unauthorized)
        ));
        metadata.expires_at = Some(0);
        assert_eq!(metadata.validate("123").unwrap(), (None, true));
        let future = u64::try_from(chrono::Utc::now().timestamp()).unwrap() + 3600;
        metadata.data_access_expires_at = Some(future);
        assert_eq!(
            metadata.validate("123").unwrap(),
            (Some(future as i64 * 1000), false)
        );
        metadata.expires_at = Some(1);
        assert!(matches!(
            metadata.validate("123"),
            Err(ChatCoreError::Unauthorized)
        ));
        metadata.expires_at = Some(u64::MAX);
        metadata.data_access_expires_at = None;
        assert!(metadata.validate("123").is_err());
        metadata.expires_at = None;
        metadata.scopes.pop();
        assert!(matches!(
            metadata.validate("123"),
            Err(ChatCoreError::PermissionDenied)
        ));
        metadata.is_valid = false;
        assert!(matches!(
            metadata.validate("123"),
            Err(ChatCoreError::Unauthorized)
        ));
    }
}
