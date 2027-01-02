use super::account::parse_json_body;
use super::integration_settings::require_admin;
use super::{json_error, json_ok};
use crate::chat::service::{ChatCoreService, ReplyTarget};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::chat::{
    ChannelConnection, ChatConversation, ChatCoreError, ChatMessage, MessageDeliveryStatus,
    ProviderCapabilities,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionsResponse {
    pub connections: Vec<ChannelConnection>,
    #[schema(required = false)]
    pub unavailable_providers: Vec<getrich_core::chat::ChatProviderKind>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionConversationsRequest {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    #[serde(default)]
    pub archived: bool,
    /// Already loaded unread conversations, for connections with internal mark-read.
    #[serde(default)]
    #[schema(required = false, max_items = 1000)]
    pub tracked_unread: Vec<Uuid>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionConversationsResponse {
    pub items: Vec<ChatConversation>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[schema(required = false)]
    pub unread_counts: std::collections::BTreeMap<String, u64>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatConnectionStarRequest {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub starred: bool,
}

#[derive(Serialize, ToSchema)]
pub struct ChatConnectionStarResponse {
    pub starred: bool,
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/star",
    operation_id = "postConnectionStar",
    request_body = ChatConnectionStarRequest,
    responses((status = 200, body = ChatConnectionStarResponse)),
    tag = "chat"
)]
pub async fn post_connection_star(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatConnectionStarRequest = match parse_json_body(&headers, &body, 4096) {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(15),
        service.set_star(
            req.connection_id,
            (req.auth_generation, req.configuration_revision),
            &req.external_thread_key,
            req.starred,
        ),
    )
    .await
    {
        Ok(Ok(())) => json_ok(
            StatusCode::OK,
            &ChatConnectionStarResponse {
                starred: req.starred,
            },
        ),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UpstreamUnavailable),
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatParticipantRequest {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionMessagesRequest {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionMessagesResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_epoch: Option<String>,
    pub reply_window: Option<getrich_core::chat::ReplyWindow>,
    pub items: Vec<ChatMessage>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionSendRequest {
    pub interaction: Option<getrich_core::chat::ChatInteraction>,
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub text: String,
    pub idempotency_key: String,
    pub attachment_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionSendResponse {
    pub external_thread_key: String,
    pub external_message_id: Option<String>,
    pub delivery_status: MessageDeliveryStatus,
}

pub(super) fn map_chat_error(err: ChatCoreError) -> Response {
    match err {
        ChatCoreError::Unauthorized => json_error(StatusCode::UNAUTHORIZED, "chat_unauthorized"),
        ChatCoreError::PermissionDenied => {
            json_error(StatusCode::FORBIDDEN, "chat_permission_denied")
        }
        ChatCoreError::ConnectionDisabled => {
            json_error(StatusCode::CONFLICT, "integration_disabled")
        }
        ChatCoreError::CapabilityUnsupported(_) => {
            json_error(StatusCode::BAD_REQUEST, "chat_capability_unsupported")
        }
        ChatCoreError::RateLimited => json_error(StatusCode::SERVICE_UNAVAILABLE, "provider_limit"),
        ChatCoreError::ReplyWindowClosed => json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "inbox_reply_window_closed",
        ),
        ChatCoreError::UncertainDelivery => {
            json_error(StatusCode::BAD_GATEWAY, "inbox_reply_unconfirmed")
        }
        ChatCoreError::InvalidTarget => {
            json_error(StatusCode::NOT_FOUND, "inbox_conversation_unavailable")
        }
        ChatCoreError::TerminalRefused => json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "inbox_reply_terminal_refused",
        ),
        ChatCoreError::PreflightUnavailable => json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "provider_preflight_unavailable",
        ),
        ChatCoreError::Refused { .. } => {
            json_error(StatusCode::UNPROCESSABLE_ENTITY, "inbox_reply_refused")
        }
        ChatCoreError::Conflict(code) => json_error(StatusCode::CONFLICT, code),
        ChatCoreError::UpstreamUnavailable | ChatCoreError::Internal(_) => {
            json_error(StatusCode::BAD_GATEWAY, "provider_unavailable")
        }
    }
}

#[derive(Deserialize, ToSchema)]
pub struct NativeWebsiteConnectionUpdateRequest {
    pub enabled: bool,
}

#[utoipa::path(
    put,
    path = "/api/account/chat/connections/native-website",
    operation_id = "putNativeWebsiteConnection",
    request_body = NativeWebsiteConnectionUpdateRequest,
    responses((status = 200, body = ChannelConnection)),
    tag = "chat"
)]
pub async fn put_native_website(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "PUT", &uri).await {
        return err;
    }
    let req: NativeWebsiteConnectionUpdateRequest = match parse_json_body(&headers, &body, 1024) {
        Ok(value) => value,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    match ChatCoreService::new(&state)
        .set_native_website_enabled(req.enabled)
        .await
    {
        Ok(connection) => json_ok(StatusCode::OK, &connection),
        Err(err) => map_chat_error(err),
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NativeWebsiteMarkReadRequest {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub seen_message_id: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NativeWebsiteMarkReadResponse {
    pub unread_count: Option<u64>,
    #[schema(required = false)]
    pub receipt_sent: bool,
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/native-website/mark-read",
    operation_id = "postNativeWebsiteMarkRead",
    request_body = NativeWebsiteMarkReadRequest,
    responses((status = 200, body = NativeWebsiteMarkReadResponse)),
    tag = "chat"
)]
pub async fn post_native_website_mark_read(
    state: State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    post_connection_mark_read(state, headers, uri, body).await
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/mark-read",
    operation_id = "postConnectionMarkRead",
    request_body = NativeWebsiteMarkReadRequest,
    responses((status = 200, body = NativeWebsiteMarkReadResponse)),
    tag = "chat"
)]
pub async fn post_connection_mark_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: NativeWebsiteMarkReadRequest = match parse_json_body(&headers, &body, 4096) {
        Ok(value) => value,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key)
        || !getrich_core::chat::interaction::bounded(&req.seen_message_id, 1024)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    match ChatCoreService::new(&state)
        .mark_read(
            req.connection_id,
            (req.auth_generation, req.configuration_revision),
            &req.external_thread_key,
            &req.seen_message_id,
            uri.path().contains("/native-website/"),
        )
        .await
    {
        Ok((unread_count, receipt_sent)) => json_ok(
            StatusCode::OK,
            &NativeWebsiteMarkReadResponse {
                unread_count,
                receipt_sent,
            },
        ),
        Err(err) => map_chat_error(err),
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatSendIntentQuery {
    pub interaction: Option<getrich_core::chat::ChatInteraction>,
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub text: String,
    pub attachment_sha: Option<String>,
    pub request_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatUnresolvedSendIntent {
    pub request_id: Uuid,
    pub auth_generation: Uuid,
    pub created_at: String,
    pub status: String,
    pub can_resolve: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatSendIntentStatusResponse {
    pub intent: Option<ChatUnresolvedSendIntent>,
    pub exact_status: Option<String>,
    pub exact_resolution: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatSendIntentResolution {
    UserConfirmedSent,
    UserConfirmedNotSent,
}

impl ChatSendIntentResolution {
    fn as_str(&self) -> &'static str {
        match self {
            Self::UserConfirmedSent => "user_confirmed_sent",
            Self::UserConfirmedNotSent => "user_confirmed_not_sent",
        }
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatResolveSendIntentRequest {
    pub interaction: Option<getrich_core::chat::ChatInteraction>,
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub text: String,
    pub attachment_sha: Option<String>,
    pub request_id: Uuid,
    pub resolution: ChatSendIntentResolution,
}

#[derive(Serialize, ToSchema)]
pub struct ChatResolveSendIntentResponse {
    pub resolved: bool,
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/send-intent",
    operation_id = "postConnectionSendIntent",
    request_body = ChatSendIntentQuery,
    responses((status = 200, body = ChatSendIntentStatusResponse)),
    tag = "chat"
)]
pub async fn post_connection_send_intent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatSendIntentQuery = match parse_json_body(&headers, &body, 64 * 1024) {
        Ok(value) => value,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key)
        || !(valid_reply_text(&req.text) || (req.text.is_empty() && req.attachment_sha.is_some()))
        || req.request_id.is_some_and(|id| id.get_version_num() != 4)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match service
        .inspect_send_intent(
            ReplyTarget {
                connection_id: req.connection_id,
                expected: (req.auth_generation, req.configuration_revision),
                external_thread_key: &req.external_thread_key,
            },
            req.text.trim(),
            req.attachment_sha.as_deref(),
            req.interaction.as_ref(),
            req.request_id,
        )
        .await
    {
        Ok((intent, exact)) => {
            let (exact_status, exact_resolution) = exact
                .map(|(status, resolution)| (Some(status), resolution))
                .unwrap_or_default();
            json_ok(
                StatusCode::OK,
                &ChatSendIntentStatusResponse {
                    intent: intent.map(|value| ChatUnresolvedSendIntent {
                        request_id: value.request_id,
                        auth_generation: value.auth_generation,
                        created_at: value.created_at.to_rfc3339(),
                        can_resolve: value.status == "uncertain"
                            || (value.status == "claimed"
                                && chrono::Utc::now()
                                    .signed_duration_since(value.updated_at)
                                    .num_seconds()
                                    > 60),
                        status: value.status,
                    }),
                    exact_status,
                    exact_resolution,
                },
            )
        }
        Err(err) => map_chat_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/send-intent/resolve",
    operation_id = "postConnectionResolveSendIntent",
    request_body = ChatResolveSendIntentRequest,
    responses((status = 200, body = ChatResolveSendIntentResponse)),
    tag = "chat"
)]
pub async fn post_connection_resolve_send_intent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatResolveSendIntentRequest = match parse_json_body(&headers, &body, 64 * 1024) {
        Ok(value) => value,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key)
        || !(valid_reply_text(&req.text) || (req.text.is_empty() && req.attachment_sha.is_some()))
        || req.request_id.get_version_num() != 4
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(25),
        service.resolve_send_intent(
            ReplyTarget {
                connection_id: req.connection_id,
                expected: (req.auth_generation, req.configuration_revision),
                external_thread_key: &req.external_thread_key,
            },
            req.text.trim(),
            req.attachment_sha.as_deref(),
            req.interaction.as_ref(),
            req.request_id,
            req.resolution.as_str(),
        ),
    )
    .await
    {
        Ok(Ok(())) => json_ok(
            StatusCode::OK,
            &ChatResolveSendIntentResponse { resolved: true },
        ),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UpstreamUnavailable),
    }
}

#[utoipa::path(
    post, path = "/api/account/chat/connections/participant",
    operation_id = "postConnectionParticipant", request_body = ChatParticipantRequest,
    responses((status = 200, body = getrich_core::contracts::ExternalContactProfile)),
    tag = "chat"
)]
pub async fn post_connection_participant(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let Ok(req) = parse_json_body::<ChatParticipantRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !valid_thread_key(&req.external_thread_key) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(12),
        service.participant_profile(
            req.connection_id,
            (req.auth_generation, req.configuration_revision),
            &req.external_thread_key,
        ),
    )
    .await
    {
        Ok(Ok(profile)) => json_ok(StatusCode::OK, &profile),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UpstreamUnavailable),
    }
}

fn valid_query(cursor: Option<&str>, limit: Option<usize>) -> bool {
    limit.is_none_or(|value| (1..=100).contains(&value))
        && cursor.is_none_or(|value| {
            !value.is_empty() && value.len() <= 8192 && !value.chars().any(char::is_control)
        })
}

pub(crate) fn valid_thread_key(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

fn valid_reply(text: &str, key: &str) -> bool {
    Uuid::parse_str(key).is_ok_and(|id| id.get_version_num() == 4) && valid_reply_text(text)
}

pub(crate) fn valid_reply_text(text: &str) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= 4000
        && !text
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatChangeRequest {
    pub cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct ChatChangeResponse {
    pub cursor: String,
}

/// Native clients authenticate in the HTTP bridge. This bounded wait also
/// covers browsers without a foreground notification stream.
#[utoipa::path(
    post,
    path = "/api/account/chat/connections/changes",
    operation_id = "postConnectionChanges",
    request_body = ChatChangeRequest,
    responses((status = 200, body = ChatChangeResponse)),
    tag = "chat"
)]
pub async fn post_connection_changes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatChangeRequest = match parse_json_body(&headers, &body, 1024) {
        Ok(value) => value,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    // Subscribe before the snapshot. Never hold a database connection during the wait.
    let mut signals = state.infra.subscribe_signals();
    let service = ChatCoreService::new(&state);
    let (workspace, mut cursor) = match service.sync_cursor().await {
        Ok(value) => value,
        Err(err) => return map_chat_error(err),
    };
    if req.cursor.as_ref() == Some(&cursor) {
        let id = workspace.to_string();
        let _ = tokio::time::timeout(Duration::from_secs(12), async {
            while let Ok(signal) = signals.recv().await {
                if matches!(signal, getrich_infra::InfraSignal::ChatChanged { workspace_id } if workspace_id == id) {
                    break;
                }
            }
        }).await;
        if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
            return err;
        }
        cursor = match service.sync_cursor().await {
            Ok((ws, value)) if ws == workspace => value,
            Ok(_) => return json_error(StatusCode::CONFLICT, "integration_changed"),
            Err(err) => return map_chat_error(err),
        };
    }
    json_ok(StatusCode::OK, &ChatChangeResponse { cursor })
}

#[utoipa::path(
    get,
    path = "/api/account/chat/connections",
    operation_id = "getConnections",
    responses(
        (status = 200, body = ChatConnectionsResponse),
    ),
    tag = "chat"
)]
pub async fn get_connections(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let service = ChatCoreService::new(&state);
    match service.list_connections().await {
        Ok((connections, unavailable_providers)) => json_ok(
            StatusCode::OK,
            &ChatConnectionsResponse {
                connections,
                unavailable_providers,
            },
        ),
        Err(err) => map_chat_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/chat/connections/{connection_id}/capabilities",
    operation_id = "getConnectionCapabilities",
    params(
        ("connection_id" = Uuid, Path, description = "Channel connection ID")
    ),
    responses(
        (status = 200, body = ProviderCapabilities),
    ),
    tag = "chat"
)]
pub async fn get_connection_capabilities(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(connection_id): Path<Uuid>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let service = ChatCoreService::new(&state);
    match service.get_connection(connection_id).await {
        Ok(mut conn) => {
            if crate::chat::media::store(&state).is_ok() {
                conn.capabilities.enable_media(conn.channel);
            }
            json_ok(StatusCode::OK, &conn.capabilities)
        }
        Err(err) => map_chat_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/conversations",
    operation_id = "postConnectionConversations",
    request_body = ChatConnectionConversationsRequest,
    responses(
        (status = 200, body = ChatConnectionConversationsResponse),
    ),
    tag = "chat"
)]
pub async fn post_connection_conversations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatConnectionConversationsRequest = match parse_json_body(&headers, &body, 64 * 1024)
    {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if req.tracked_unread.len() > 1000 || !valid_query(req.cursor.as_deref(), req.limit) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(15),
        service.list_conversations(
            req.connection_id,
            (req.auth_generation, req.configuration_revision),
            req.archived,
            req.cursor.as_deref(),
            req.limit.unwrap_or(50),
            &req.tracked_unread,
        ),
    )
    .await
    {
        Ok(Ok((page, unread_counts))) => json_ok(
            StatusCode::OK,
            &ChatConnectionConversationsResponse {
                unread_counts,
                items: page.items,
                next_cursor: page.next_cursor,
                has_more: page.has_more,
            },
        ),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UpstreamUnavailable),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/messages",
    operation_id = "postConnectionMessages",
    request_body = ChatConnectionMessagesRequest,
    responses(
        (status = 200, body = ChatConnectionMessagesResponse),
    ),
    tag = "chat"
)]
pub async fn post_connection_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatConnectionMessagesRequest = match parse_json_body(&headers, &body, 64 * 1024) {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key) || !valid_query(req.cursor.as_deref(), req.limit)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(15),
        service.list_messages(
            req.connection_id,
            (req.auth_generation, req.configuration_revision),
            &req.external_thread_key,
            req.cursor.as_deref(),
            req.limit.unwrap_or(50),
        ),
    )
    .await
    {
        Ok(Ok((page, history_epoch))) => json_ok(
            StatusCode::OK,
            &ChatConnectionMessagesResponse {
                history_epoch,
                reply_window: page.reply_window,
                items: page.items,
                next_cursor: page.next_cursor,
                has_more: page.has_more,
            },
        ),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UpstreamUnavailable),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/chat/connections/send",
    operation_id = "postConnectionSend",
    request_body = ChatConnectionSendRequest,
    responses(
        (status = 200, body = ChatConnectionSendResponse),
    ),
    tag = "chat"
)]
pub async fn post_connection_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let req: ChatConnectionSendRequest = match parse_json_body(&headers, &body, 64 * 1024) {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !valid_thread_key(&req.external_thread_key)
        || !valid_reply(
            if req.attachment_id.is_some() && req.text.is_empty() {
                "attachment"
            } else {
                &req.text
            },
            &req.idempotency_key,
        )
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let service = ChatCoreService::new(&state);
    match tokio::time::timeout(
        Duration::from_secs(25),
        service.send_message(
            ReplyTarget {
                connection_id: req.connection_id,
                expected: (req.auth_generation, req.configuration_revision),
                external_thread_key: &req.external_thread_key,
            },
            req.text.trim(),
            req.attachment_id,
            req.interaction.as_ref(),
            &req.idempotency_key,
        ),
    )
    .await
    {
        Ok(Ok(receipt)) => json_ok(
            StatusCode::OK,
            &ChatConnectionSendResponse {
                external_thread_key: receipt.external_thread_key,
                external_message_id: receipt.external_message_id,
                delivery_status: receipt.delivery_status,
            },
        ),
        Ok(Err(err)) => map_chat_error(err),
        Err(_) => map_chat_error(ChatCoreError::UncertainDelivery),
    }
}

#[cfg(test)]
mod chat_request_validation {
    use super::*;

    #[test]
    fn rejects_non_v4_keys_and_controls_in_replies() {
        assert!(valid_reply("hello\nworld", &Uuid::new_v4().to_string()));
        assert!(!valid_reply("hello", &Uuid::nil().to_string()));
        assert!(!valid_reply("hello\0world", &Uuid::new_v4().to_string()));
        assert!(!valid_thread_key("thread\n"));
    }

    #[test]
    fn validates_limits_and_continuation_input() {
        assert!(valid_query(Some("cursor"), Some(100)));
        assert!(!valid_query(Some(""), Some(50)));
        assert!(!valid_query(None, Some(0)));
        assert!(!valid_query(None, Some(101)));
    }
}
