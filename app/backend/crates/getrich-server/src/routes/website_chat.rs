use super::account::parse_json_body;
use super::{json_error, json_error_retry_after, json_ok};
use crate::auth::{check_same_origin, resolve_allowed_origin};
use crate::chat::inbound::{finish_inbound_event, process_native_event_within_tx};
use crate::chat::service::ChatCoreService;
use crate::chat::website::{
    VISITOR_TTL_SECONDS, VisitorClaims, WebsiteNativeChatAdapter, decode_cursor, encode_cursor,
};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use chrono::Utc;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatCoreError, ChatProviderKind,
    ConnectionState, NormalizedWebhookEvent, NormalizedWebhookEventKind,
};
use getrich_core::contracts::ApiErrorResponse;
use getrich_db::chat::{
    ChatConnectionStore, ChatConversationStore, ChatMessageStore, WebsiteMessageRow,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteSessionRequest {
    pub visitor_name: Option<String>,
    pub existing_token: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteSessionResponse {
    pub visitor_token: String,
    #[schema(required = false)]
    pub attachment_max_bytes: u64,
    pub connection_id: Uuid,
    /// No conversation is created simply by opening the widget.
    pub conversation_id: Option<Uuid>,
    pub display_number: Option<i64>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteSendMessageRequest {
    pub interaction: Option<getrich_core::chat::ChatInteraction>,
    pub text: String,
    pub idempotency_key: String,
    pub attachment_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsitePublicMessage {
    pub interaction: Option<getrich_core::chat::ChatInteraction>,
    #[schema(required = false)]
    pub delivery_status: getrich_core::chat::MessageDeliveryStatus,
    pub id: Uuid,
    pub sender_kind: String,
    #[schema(required = false)]
    pub attachments: Vec<getrich_core::chat::ChatAttachmentMeta>,
    pub text: String,
    pub sent_at: String,
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteMessagesQuery {
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteMessagesResponse {
    pub conversation_id: Option<Uuid>,
    pub display_number: Option<i64>,
    pub messages: Vec<WebsitePublicMessage>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteHeartbeatRequest {
    pub presence: String,
}

pub(super) const SESSION_BODY_LIMIT: usize = 4096;
pub(super) const MESSAGE_BODY_LIMIT: usize = 32 * 1024;
pub(super) const HEARTBEAT_BODY_LIMIT: usize = 1024;

/// The credential subsystem resolves the configured master key from the supported env/file
/// sources. Use a purpose-separated subkey, never derive from a public setting, and fail closed.
fn visitor_hmac_secret(state: &AppState) -> Option<String> {
    Some(state.crypto.as_ref()?.visitor_signing_secret())
}

fn extract_visitor_token(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all("x-visitor-token").iter();
    let token = values.next()?.to_str().ok()?.trim();
    if values.next().is_some() || token.is_empty() || token.len() > 2048 {
        None
    } else {
        Some(token)
    }
}

fn allowed_request(state: &AppState, headers: &HeaderMap, method: &str) -> bool {
    // The native endpoint is same-origin only until a configured, separately verified
    // website embed/origin exists. Do not trust arbitrary CORS or forwarded headers.
    resolve_allowed_origin(headers, &state.config)
        .is_some_and(|origin| check_same_origin(headers, method, &origin))
}

fn enabled_website(conn: &ChannelConnection) -> bool {
    conn.provider == ChatProviderKind::NativeWebsite
        && conn.channel == ChatChannel::Website
        && conn.provider_account_id == "default"
        && conn.enabled
        && conn.authorization_state == AuthorizationState::Authorized
        && conn.connection_state == ConnectionState::Connected
}

fn unavailable() -> Response {
    json_error(StatusCode::SERVICE_UNAVAILABLE, "website_chat_unavailable")
}

fn unauthorized() -> Response {
    json_error(StatusCode::UNAUTHORIZED, "visitor_unauthorized")
}

fn store_error(error: sqlx::Error) -> Response {
    match error {
        sqlx::Error::RowNotFound => unauthorized(),
        sqlx::Error::Protocol(ref detail)
            if detail == "chat idempotency key payload conflict"
                || detail == "invalid chat idempotency key" =>
        {
            json_error(StatusCode::CONFLICT, "website_message_conflict")
        }
        _ => unavailable(),
    }
}

fn public_message(msg: WebsiteMessageRow) -> Option<WebsitePublicMessage> {
    (msg.visibility == "visitor" && matches!(msg.sender_kind.as_str(), "staff" | "visitor")).then(
        || WebsitePublicMessage {
            interaction: msg.interaction,
            delivery_status: getrich_core::chat::MessageDeliveryStatus::from_storage(
                &msg.delivery_status,
            ),
            id: msg.id,
            sender_kind: msg.sender_kind,
            attachments: Vec::new(),
            text: msg.body_text,
            sent_at: msg.sent_at.to_rfc3339(),
        },
    )
}

// Bounded local admission control, independent of Redis availability. New guest
// issuance cannot starve established session resumes; each verified bearer has a
// separate budget per operation. Reject before adding a visitor bucket when that
// operation has exhausted its global budget.
// The current reverse proxy does not provide a trusted client address. Never
// use caller-supplied forwarding headers as the rate-limit identity. A public
// external widget still requires verified edge abuse controls before deployment.
const WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Operation {
    Upload,
    SessionIssue,
    SessionResume,
    Read,
    Send,
    Heartbeat,
}

struct Bucket {
    start: Instant,
    count: u32,
}

impl Bucket {
    fn available(&mut self, now: Instant, limit: u32) -> bool {
        if now.duration_since(self.start) >= WINDOW {
            self.start = now;
            self.count = 0;
        }
        self.count < limit
    }

    fn take(&mut self, now: Instant, limit: u32) -> bool {
        if !self.available(now, limit) {
            return false;
        }
        self.count += 1;
        true
    }
}

#[derive(Default)]
struct VisitorLimits {
    global: HashMap<Operation, Bucket>,
    visitors: HashMap<Operation, HashMap<Uuid, Bucket>>,
}

impl VisitorLimits {
    fn take(&mut self, operation: Operation, visitor: Option<Uuid>, now: Instant) -> bool {
        let (global_limit, visitor_limit) = match operation {
            Operation::SessionIssue => (120, None),
            Operation::SessionResume => (240, Some(6)),
            Operation::Read => (3000, Some(120)),
            Operation::Send => (600, Some(30)),
            Operation::Upload => (60, Some(6)),
            Operation::Heartbeat => (600, Some(12)),
        };
        let new_bucket = || Bucket {
            start: now,
            count: 0,
        };
        let global = self.global.entry(operation).or_insert_with(new_bucket);
        if !global.available(now, global_limit) {
            return false;
        }
        match (visitor_limit, visitor) {
            (Some(limit), Some(visitor)) => {
                let buckets = self.visitors.entry(operation).or_default();
                let capacity = global_limit as usize;
                if buckets.len() >= capacity && !buckets.contains_key(&visitor) {
                    buckets.retain(|_, bucket| now.duration_since(bucket.start) < WINDOW);
                    if buckets.len() >= capacity {
                        return false;
                    }
                }
                if !buckets
                    .entry(visitor)
                    .or_insert_with(new_bucket)
                    .take(now, limit)
                {
                    return false;
                }
            }
            (None, None) => {}
            _ => return false,
        }
        global.take(now, global_limit)
    }
}

static VISITOR_LIMITS: LazyLock<Mutex<VisitorLimits>> =
    LazyLock::new(|| Mutex::new(VisitorLimits::default()));

fn check_rate(operation: Operation, visitor: Option<Uuid>) -> Result<(), Response> {
    if VISITOR_LIMITS
        .lock()
        .map(|mut limits| limits.take(operation, visitor, Instant::now()))
        .unwrap_or(false)
    {
        Ok(())
    } else {
        Err(json_error_retry_after(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            WINDOW.as_secs(),
        ))
    }
}

pub(super) async fn authenticate(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    operation: Operation,
) -> Result<(ChannelConnection, VisitorClaims), Response> {
    if !allowed_request(state, headers, method) {
        return Err(json_error(StatusCode::FORBIDDEN, "origin_forbidden"));
    }
    let token = extract_visitor_token(headers).ok_or_else(unauthorized)?;
    let secret = visitor_hmac_secret(state).ok_or_else(unavailable)?;
    let claims = WebsiteNativeChatAdapter::verify_visitor_token(
        secret.as_bytes(),
        token,
        Utc::now().timestamp(),
    )
    .ok_or_else(unauthorized)?;
    check_rate(operation, Some(claims.visitor_id))?;
    let conn = ChatCoreService::new(state)
        .get_connection(claims.connection_id)
        .await
        .map_err(|error| match error {
            ChatCoreError::InvalidTarget => unauthorized(),
            _ => unavailable(),
        })?;
    if !enabled_website(&conn) || !claims.matches_connection(&conn) {
        return Err(unauthorized());
    }
    Ok((conn, claims))
}

#[utoipa::path(
    post,
    path = "/api/public/website-chat/session",
    operation_id = "postWebsiteSession",
    request_body = WebsiteSessionRequest,
    responses(
        (status = 200, body = WebsiteSessionResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 413, description = "Request body exceeds limit"),
        (status = 429, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    tag = "website-chat"
)]
pub async fn post_website_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !allowed_request(&state, &headers, "POST") {
        return json_error(StatusCode::FORBIDDEN, "origin_forbidden");
    }
    let req: WebsiteSessionRequest = match parse_json_body(&headers, &body, SESSION_BODY_LIMIT) {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    let name = req
        .visitor_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if name.is_some_and(|name| name.chars().count() > 100 || name.chars().any(char::is_control)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(secret) = visitor_hmac_secret(&state) else {
        return unavailable();
    };
    let now = Utc::now().timestamp();
    // Classify the request before querying the database; invalid supplied tokens
    // must never acquire the separate verified-session resume quota.
    let existing_claims = match req.existing_token.as_deref() {
        Some(token) => {
            let Some(claims) =
                WebsiteNativeChatAdapter::verify_visitor_token(secret.as_bytes(), token, now)
            else {
                return unauthorized();
            };
            if let Err(response) = check_rate(Operation::SessionResume, Some(claims.visitor_id)) {
                return response;
            }
            Some(claims)
        }
        None => {
            if let Err(response) = check_rate(Operation::SessionIssue, None) {
                return response;
            }
            None
        }
    };
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let connections = ChatConnectionStore::new(admin.store.pool().clone());
    let Ok(Some(workspace_id)) = connections.studio_workspace_id().await else {
        return unavailable();
    };
    let Ok(conns) = connections.list_by_workspace(workspace_id).await else {
        return unavailable();
    };
    let Some(conn) = conns.into_iter().find(enabled_website) else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "website_chat_disabled");
    };
    let claims = if let Some(mut claims) = existing_claims {
        if !claims.matches_connection(&conn) {
            return unauthorized();
        }
        // Refresh a valid session without changing its identity or risking a duplicate conversation.
        claims.expires_at = now.saturating_add(VISITOR_TTL_SECONDS);
        claims
    } else {
        VisitorClaims {
            workspace_id,
            connection_id: conn.connection_id,
            visitor_id: Uuid::new_v4(),
            auth_generation: conn.auth_generation,
            expires_at: now.saturating_add(VISITOR_TTL_SECONDS),
            visitor_name: name.map(str::to_owned),
        }
    };
    let token_hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    // Linearize the read and token renewal against disable or authorization rotation.
    let Ok(mut tx) = admin.store.pool().begin().await else {
        return unavailable();
    };
    if let Err(error) = ChatConversationStore::lock_native_connection(
        &mut tx,
        workspace_id,
        conn.connection_id,
        conn.auth_generation,
    )
    .await
    {
        return store_error(error);
    }
    let Ok(conversation) = ChatConversationStore::find_by_visitor_token_within_tx(
        &mut tx,
        workspace_id,
        conn.connection_id,
        &token_hash,
    )
    .await
    else {
        return unavailable();
    };
    if tx.commit().await.is_err() {
        return unavailable();
    }
    json_ok(
        StatusCode::OK,
        &WebsiteSessionResponse {
            attachment_max_bytes: if crate::chat::media::store(&state).is_ok() {
                getrich_core::chat::capabilities::CHAT_FILE_BYTES as u64
            } else {
                0
            },
            visitor_token: WebsiteNativeChatAdapter::sign_visitor_token(secret.as_bytes(), &claims),
            connection_id: conn.connection_id,
            conversation_id: conversation.as_ref().map(|c| c.id),
            display_number: conversation.and_then(|c| c.display_number),
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/public/website-chat/messages",
    operation_id = "getWebsiteMessages",
    params(WebsiteMessagesQuery, ("X-Visitor-Token" = String, Header, description = "Signed guest session credential")),
    responses(
        (status = 200, body = WebsiteMessagesResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 429, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    tag = "website-chat"
)]
pub async fn get_website_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Result<Query<WebsiteMessagesQuery>, QueryRejection>,
) -> Response {
    let (conn, claims) = match authenticate(&state, &headers, "GET", Operation::Read).await {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    let Ok(Query(query)) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Ok(before) = decode_cursor(query.cursor.as_deref()) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_cursor");
    };
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let token_hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    // Both lookups are scoped and run while the connection's generation is held
    // under a shared transaction lock. A concurrent disable cannot interleave.
    let Ok(mut tx) = admin.store.pool().begin().await else {
        return unavailable();
    };
    if let Err(error) = ChatConversationStore::lock_native_connection(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        conn.auth_generation,
    )
    .await
    {
        return store_error(error);
    }
    let Ok(conversation) = ChatConversationStore::find_by_visitor_token_within_tx(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        &token_hash,
    )
    .await
    else {
        return unavailable();
    };
    let Some(conv) = conversation else {
        if tx.commit().await.is_err() {
            return unavailable();
        }
        return json_ok(
            StatusCode::OK,
            &WebsiteMessagesResponse {
                conversation_id: None,
                display_number: None,
                messages: Vec::new(),
                next_cursor: None,
                has_more: false,
            },
        );
    };
    let Ok(mut rows) = ChatMessageStore::list_messages_within_tx(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        conv.id,
        false,
        before,
        limit as i64,
    )
    .await
    else {
        return unavailable();
    };
    let has_more = rows.len() > limit;
    let ids: Vec<_> = rows.iter().map(|m| m.id).collect();
    let Ok(mut attachments) = getrich_db::chat::media::native(&mut *tx, &conn, &ids).await else {
        return unavailable();
    };
    if tx.commit().await.is_err() {
        return unavailable();
    }
    rows.truncate(limit);
    let next_cursor = if has_more {
        rows.last().map(|row| encode_cursor(row.sent_at, row.id))
    } else {
        None
    };
    let messages = rows
        .into_iter()
        .rev()
        .filter_map(public_message)
        .map(|mut m| {
            m.attachments = attachments.remove(&m.id).unwrap_or_default();
            m
        })
        .collect();
    json_ok(
        StatusCode::OK,
        &WebsiteMessagesResponse {
            conversation_id: Some(conv.id),
            display_number: conv.display_number,
            messages,
            next_cursor,
            has_more,
        },
    )
}

fn valid_idempotency_key(key: &str) -> bool {
    // Same caller-generated UUIDv4 contract as staff sends; reject malformed or oversized keys.
    key.len() == 36 && Uuid::parse_str(key).is_ok_and(|id| id.get_version_num() == 4)
}

#[utoipa::path(
    post,
    path = "/api/public/website-chat/messages",
    operation_id = "postWebsiteMessage",
    params(("X-Visitor-Token" = String, Header, description = "Signed guest session credential")),
    request_body = WebsiteSendMessageRequest,
    responses(
        (status = 200, body = WebsitePublicMessage),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 413, description = "Request body exceeds limit"),
        (status = 429, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    tag = "website-chat"
)]
pub async fn post_website_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (conn, claims) = match authenticate(&state, &headers, "POST", Operation::Send).await {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    let req: WebsiteSendMessageRequest = match parse_json_body(&headers, &body, MESSAGE_BODY_LIMIT)
    {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    // Normalize once: the exact same text is persisted, compared on replay, and
    // used for notifications. Outer whitespace is not a different sent payload.
    let message = req.text.trim();
    if req.interaction.as_ref().is_some_and(|options| {
        options
            .validate(
                &conn.capabilities,
                message,
                req.attachment_id.is_some(),
                true,
            )
            .is_err()
    }) || (message.is_empty() && req.attachment_id.is_none())
        || message.chars().count() > 4000
        || message.contains('\0')
        || !valid_idempotency_key(&req.idempotency_key)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let token_hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    let idempotency_key = req.idempotency_key.to_ascii_lowercase();
    let Ok(mut tx) = admin.store.pool().begin().await else {
        return unavailable();
    };
    let (conv, mut msg, inserted) = match ChatMessageStore::append_visitor_first_message_within_tx(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        &token_hash,
        claims.visitor_name.as_deref(),
        message,
        &idempotency_key,
        conn.auth_generation,
    )
    .await
    {
        Ok(result) => result,
        Err(error) => return store_error(error),
    };

    if let Err(error) =
        ChatMessageStore::bind_interaction(&mut tx, &msg, inserted, req.interaction.as_ref()).await
    {
        return store_error(error);
    }
    msg.interaction = req.interaction;
    let attachments = match getrich_db::chat::media::bind_native(
        &mut tx,
        &conn,
        &msg,
        inserted,
        Some(&token_hash),
        req.attachment_id,
    )
    .await
    {
        Ok(files) => files,
        Err(error) => return store_error(error),
    };

    // Message, receipt and durable notification share one transaction; a crash or
    // notification failure cannot leave a committed message without its durable event.
    // Replays repeat the idempotent event in case the original response was lost.
    let event = NormalizedWebhookEvent {
        event_ms: None,
        interaction: None,
        provider: ChatProviderKind::NativeWebsite,
        channel: Some(ChatChannel::Website),
        event_id: msg.id.to_string(),
        provider_account_id: Some(conn.provider_account_id.clone()),
        external_thread_key: Some(conv.id.to_string()),
        external_message_id: Some(msg.id.to_string()),
        sender_name: conv.visitor_name,
        attachments: Vec::new(),
        message_preview: Some(if msg.body_text.is_empty() && !attachments.is_empty() {
            "[附件]".into()
        } else {
            msg.body_text.chars().take(240).collect()
        }),
        kind: NormalizedWebhookEventKind::MessageReceived,
    };
    if process_native_event_within_tx(&state, &mut tx, &conn, event)
        .await
        .is_err()
    {
        return unavailable();
    }
    let Some(mut message) = public_message(msg) else {
        return unavailable();
    };
    message.attachments = attachments;
    if tx.commit().await.is_err() {
        return unavailable();
    }
    finish_inbound_event(&state, &conn).await;
    json_ok(StatusCode::OK, &message)
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VisitorRead {
    pub seen_message_id: Uuid,
}

#[utoipa::path(post,path="/api/public/website-chat/mark-read",operation_id="postWebsiteMarkRead",
    request_body=VisitorRead, params(("X-Visitor-Token"=String,Header)),
    responses((status=204,description="Public staff messages acknowledged")),tag="website-chat")]
pub async fn post_website_mark_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (conn, claims) = match authenticate(&state, &headers, "POST", Operation::Read).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<VisitorRead>(&headers, &body, 1024) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    let Ok(mut tx) = admin.store.pool().begin().await else {
        return unavailable();
    };
    if let Err(e) = ChatConversationStore::lock_native_connection(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        conn.auth_generation,
    )
    .await
    {
        return store_error(e);
    }
    let conv = match ChatConversationStore::find_by_visitor_token_within_tx(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        &hash,
    )
    .await
    {
        Ok(Some(c)) => c,
        Ok(None) => return unauthorized(),
        Err(e) => return store_error(e),
    };
    let changed = match ChatMessageStore::mark_visible_read(
        &mut tx,
        conn.workspace_id,
        conn.connection_id,
        conv.id,
        req.seen_message_id,
        "staff",
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return store_error(e),
    };
    if changed
        && getrich_db::chat::changes::bump(&mut tx, conn.workspace_id, conn.connection_id)
            .await
            .is_err()
    {
        return unavailable();
    }
    if tx.commit().await.is_err() {
        return unavailable();
    }
    if changed {
        finish_inbound_event(&state, &conn).await;
    }
    StatusCode::NO_CONTENT.into_response()
}

#[utoipa::path(
    post,
    path = "/api/public/website-chat/heartbeat",
    operation_id = "postWebsiteHeartbeat",
    params(("X-Visitor-Token" = String, Header, description = "Signed guest session credential")),
    request_body = WebsiteHeartbeatRequest,
    responses(
        (status = 204),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 413, description = "Request body exceeds limit"),
        (status = 429, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    tag = "website-chat"
)]
pub async fn post_website_heartbeat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (conn, claims) = match authenticate(&state, &headers, "POST", Operation::Heartbeat).await {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    let Ok(req) = parse_json_body::<WebsiteHeartbeatRequest>(&headers, &body, HEARTBEAT_BODY_LIMIT)
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !matches!(req.presence.as_str(), "online" | "offline") {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    // Offline is a lease expiry rather than a tab-close event. This prevents a closed
    // tab from marking an active tab offline. No conversation is created by heartbeat.
    if req.presence == "offline" {
        return StatusCode::NO_CONTENT.into_response();
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let token_hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    let store = ChatConversationStore::new(admin.store.pool().clone());
    match store
        .find_by_visitor_token(conn.workspace_id, conn.connection_id, &token_hash)
        .await
    {
        Ok(Some(conv)) => {
            if let Err(error) = store
                .update_visitor_presence(
                    conn.workspace_id,
                    conn.connection_id,
                    conv.id,
                    "online",
                    conn.auth_generation,
                )
                .await
            {
                return store_error(error);
            }
        }
        Ok(None) => {}
        Err(_) => return unavailable(),
    }
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_or_duplicate_guest_credentials_and_idempotency_keys() {
        let mut headers = HeaderMap::new();
        headers.append("x-visitor-token", "a".parse().unwrap());
        headers.append("x-visitor-token", "b".parse().unwrap());
        assert!(extract_visitor_token(&headers).is_none());
        headers.clear();
        headers.append("x-visitor-token", "a".repeat(2049).parse().unwrap());
        assert!(extract_visitor_token(&headers).is_none());
        assert!(valid_idempotency_key(&Uuid::new_v4().to_string()));
        assert!(!valid_idempotency_key(""));
        assert!(!valid_idempotency_key(&"a".repeat(129)));
        assert!(!valid_idempotency_key("x\ny"));
    }

    #[test]
    fn public_projection_never_exposes_internal_messages() {
        let mut row = WebsiteMessageRow {
            interaction: None,
            id: Uuid::new_v4(),
            external_id: None,
            workspace_id: Uuid::new_v4(),
            conversation_id: Uuid::new_v4(),
            connection_id: Some(Uuid::new_v4()),
            sender_kind: "staff".to_owned(),
            visibility: "internal".to_owned(),
            body_text: "private note".to_owned(),
            delivery_status: "sent".to_owned(),
            sent_at: Utc::now(),
        };
        assert!(public_message(row.clone()).is_none());
        row.visibility = "visitor".to_owned();
        row.body_text = "public reply".to_owned();
        assert_eq!(public_message(row).unwrap().text, "public reply");
    }

    #[test]
    fn visitor_rate_limit_isolated_and_recovers() {
        let mut limits = VisitorLimits::default();
        let now = Instant::now();
        let visitor = Uuid::new_v4();
        for _ in 0..30 {
            assert!(limits.take(Operation::Send, Some(visitor), now));
        }
        for _ in 0..600 {
            assert!(!limits.take(Operation::Send, Some(visitor), now));
        }
        assert!(limits.take(Operation::Send, Some(Uuid::new_v4()), now));
        assert!(limits.take(Operation::Send, Some(visitor), now + WINDOW));

        let mut limits = VisitorLimits::default();
        for _ in 0..120 {
            assert!(limits.take(Operation::SessionIssue, None, now));
        }
        assert!(!limits.take(Operation::SessionIssue, None, now));
        // Issuance exhaustion cannot block an established visitor's resume.
        for _ in 0..6 {
            assert!(limits.take(Operation::SessionResume, Some(visitor), now));
        }
        assert!(!limits.take(Operation::SessionResume, Some(visitor), now));
        assert!(limits.take(Operation::SessionResume, Some(Uuid::new_v4()), now));
        assert!(limits.take(Operation::SessionIssue, None, now + WINDOW));
    }

    #[test]
    fn exhausted_send_budget_cannot_allocate_unadmitted_buckets_or_block_reads() {
        let mut limits = VisitorLimits::default();
        let now = Instant::now();
        for _ in 0..600 {
            assert!(limits.take(Operation::Send, Some(Uuid::new_v4()), now));
        }
        for _ in 0..10_000 {
            assert!(!limits.take(Operation::Send, Some(Uuid::new_v4()), now));
        }
        assert_eq!(limits.visitors[&Operation::Send].len(), 600);
        assert!(limits.take(Operation::Read, Some(Uuid::new_v4()), now));
        assert!(limits.take(Operation::Send, Some(Uuid::new_v4()), now + WINDOW));
    }
}
