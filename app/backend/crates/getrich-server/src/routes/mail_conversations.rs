use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use getrich_core::contracts::{
    MailConversationLinkSource, MailConversationMergeRequest, MailConversationMeta,
    MailConversationQuery, MailConversationRenameRequest, MailConversationSearchItem,
    MailConversationSearchQuery, MailConversationSearchResponse, MailConversationSplitRequest,
    MailConversationSplitResponse, MailConversationThreadInfo, MailConversationUnlinkRequest,
    MailConversationUnlinkResponse,
};
use getrich_db::mail_conversations::MailConversationStore;
use serde_json::Value;
use std::sync::Arc;
use uuid::Uuid;

use super::mail::{
    guard_mail_request, parse_mail_body, parse_participant_lists, resolve_scoped_account,
    trunc_text, valid_ts,
};
use super::{json_error, json_ok};
use crate::state::{AppState, HandleEntry, NylasRuntime};

const MAX_CONVERSATION_JSON_BYTES: usize = 32 * 1024;

pub(super) fn resolve_target_string(nylas: &NylasRuntime, scope: &str, raw: &str) -> String {
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(HandleEntry::Thread {
        scope: h_scope,
        provider_id,
        ..
    }) = nylas.handles.get(raw, now)
        && h_scope == scope
    {
        return provider_id;
    }
    raw.to_string()
}

pub(super) fn parse_conversation_meta(val: &Value) -> MailConversationMeta {
    let threads = val
        .get("threads")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let thread_id = item.get("threadId").and_then(Value::as_str)?.to_string();
                    let provider_thread_id = item
                        .get("providerThreadId")
                        .and_then(Value::as_str)?
                        .to_string();
                    let link_source = match item.get("linkSource").and_then(Value::as_str) {
                        Some("automatic_reply") => Some(MailConversationLinkSource::AutomaticReply),
                        Some("manual") => Some(MailConversationLinkSource::Manual),
                        Some("message_reference") => {
                            Some(MailConversationLinkSource::MessageReference)
                        }
                        _ => None,
                    };
                    Some(MailConversationThreadInfo {
                        thread_id,
                        provider_thread_id,
                        subject: item
                            .get("subject")
                            .and_then(Value::as_str)
                            .map(|s| s.chars().take(1024).collect()),
                        message_count: item
                            .get("messageCount")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32,
                        last_activity_at: valid_ts(item.get("lastActivityAt")),
                        link_source,
                        linked_at: item
                            .get("linkedAt")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    MailConversationMeta {
        conversation_id: val
            .get("conversationId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        custom_subject: val
            .get("customSubject")
            .and_then(Value::as_str)
            .map(|s| s.chars().take(1024).collect()),
        is_merged: val.get("isMerged").and_then(Value::as_bool) == Some(true),
        provider_thread_count: val
            .get("providerThreadCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
        message_count: val.get("messageCount").and_then(Value::as_u64).unwrap_or(0) as u32,
        pending_link_count: val
            .get("pendingLinkCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
        threads,
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/conversation",
    operation_id = "mailConversationMeta",
    params(MailConversationQuery),
    responses((status = 200, description = "mailConversationMeta", body = MailConversationMeta))
)]
pub async fn get_conversation_meta(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailConversationQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let store = MailConversationStore::new(archive.pool().clone());
    let target = resolve_target_string(&nylas, &scope, &q.target);
    match store
        .get_meta(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            &target,
        )
        .await
    {
        Ok(Some(val)) => {
            state
                .invalidate_mail_scope(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                )
                .await;
            json_ok(StatusCode::OK, &parse_conversation_meta(&val))
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/mail/conversations/search",
    operation_id = "mailConversationSearch",
    params(MailConversationSearchQuery),
    responses((status = 200, description = "mailConversationSearch", body = MailConversationSearchResponse))
)]
pub async fn search_conversations_for_merge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Query(q): Query<MailConversationSearchQuery>,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &q.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let store = MailConversationStore::new(archive.pool().clone());
    let exclude = q
        .exclude
        .as_deref()
        .map(|ex| resolve_target_string(&nylas, &scope, ex));
    let limit = i32::from(q.limit.unwrap_or(20));
    match store
        .search_for_merge(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            q.q.as_deref(),
            exclude.as_deref(),
            limit,
        )
        .await
    {
        Ok(Some(val)) => {
            let items = val
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let target_id =
                                item.get("targetId").and_then(Value::as_str)?.to_string();
                            let thread_id =
                                item.get("threadId").and_then(Value::as_str)?.to_string();
                            let provider_thread_id = item
                                .get("providerThreadId")
                                .and_then(Value::as_str)?
                                .to_string();
                            Some(MailConversationSearchItem {
                                target_id,
                                conversation_id: item
                                    .get("conversationId")
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string),
                                thread_id,
                                provider_thread_id,
                                subject: item
                                    .get("subject")
                                    .and_then(Value::as_str)
                                    .map(|s| s.chars().take(1024).collect()),
                                snippet: item
                                    .get("snippet")
                                    .and_then(Value::as_str)
                                    .map(|_| trunc_text(item.get("snippet"), 512)),
                                last_activity_at: valid_ts(item.get("lastActivityAt")),
                                message_count: item
                                    .get("messageCount")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0)
                                    as u32,
                                is_merged: item.get("isMerged").and_then(Value::as_bool)
                                    == Some(true),
                                participants: parse_participant_lists(
                                    item.get("participantLists"),
                                    8,
                                ),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            json_ok(StatusCode::OK, &MailConversationSearchResponse { items })
        }
        Ok(None) => json_ok(
            StatusCode::OK,
            &MailConversationSearchResponse { items: vec![] },
        ),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/conversations/merge",
    operation_id = "mailConversationMerge",
    request_body = MailConversationMergeRequest,
    responses((status = 200, description = "mailConversationMerge", body = MailConversationMeta))
)]
pub async fn post_merge_conversations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailConversationMergeRequest>(
        &headers,
        &body,
        MAX_CONVERSATION_JSON_BYTES,
        "invalid_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        Err(r) => return r,
    };
    let (acc, scope) = match resolve_scoped_account(&state, &nylas, &cfg, &req.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let preferred_conv = req
        .preferred_conversation_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok());
    let targets: Vec<String> = req
        .targets
        .iter()
        .map(|t| resolve_target_string(&nylas, &scope, t))
        .collect();
    let store = MailConversationStore::new(archive.pool().clone());
    match store
        .merge(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            &targets,
            None,
            preferred_conv,
        )
        .await
    {
        Ok(Some(val)) => {
            state
                .invalidate_mail_scope(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                )
                .await;
            json_ok(StatusCode::OK, &parse_conversation_meta(&val))
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(db_err)))
            if db_err.message().contains("not found") || db_err.message().contains("required") =>
        {
            json_error(StatusCode::BAD_REQUEST, "invalid_input")
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/conversations/unlink",
    operation_id = "mailConversationUnlink",
    request_body = MailConversationUnlinkRequest,
    responses((status = 200, description = "mailConversationUnlink", body = MailConversationUnlinkResponse))
)]
pub async fn post_unlink_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailConversationUnlinkRequest>(
        &headers,
        &body,
        MAX_CONVERSATION_JSON_BYTES,
        "invalid_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        Err(r) => return r,
    };
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &req.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let (Ok(conv_id), Ok(thread_id)) = (
        Uuid::parse_str(&req.conversation_id),
        Uuid::parse_str(&req.thread_id),
    ) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let store = MailConversationStore::new(archive.pool().clone());
    match store
        .unlink_thread(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            conv_id,
            thread_id,
            None,
        )
        .await
    {
        Ok(Some(val)) => {
            state
                .invalidate_mail_scope(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                )
                .await;
            json_ok(
                StatusCode::OK,
                &MailConversationUnlinkResponse {
                    conversation_id: val
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .unwrap_or(&req.conversation_id)
                        .to_string(),
                    dissolved: val.get("dissolved").and_then(Value::as_bool) == Some(true),
                    remaining_thread_count: val
                        .get("remainingThreadCount")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                },
            )
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(db_err)))
            if db_err.message().contains("not found") =>
        {
            json_error(StatusCode::NOT_FOUND, "not_found")
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/mail/conversations/split",
    operation_id = "mailConversationSplit",
    request_body = MailConversationSplitRequest,
    responses((status = 200, description = "mailConversationSplit", body = MailConversationSplitResponse))
)]
pub async fn post_split_conversation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailConversationSplitRequest>(
        &headers,
        &body,
        MAX_CONVERSATION_JSON_BYTES,
        "invalid_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        Err(r) => return r,
    };
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &req.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let Ok(conv_id) = Uuid::parse_str(&req.conversation_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let store = MailConversationStore::new(archive.pool().clone());
    match store
        .split_conversation(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            conv_id,
            None,
        )
        .await
    {
        Ok(Some(val)) => {
            state
                .invalidate_mail_scope(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                )
                .await;
            json_ok(
                StatusCode::OK,
                &MailConversationSplitResponse {
                    conversation_id: val
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .unwrap_or(&req.conversation_id)
                        .to_string(),
                    dissolved: val.get("dissolved").and_then(Value::as_bool) == Some(true),
                },
            )
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    patch,
    path = "/api/integrations/nylas/mail/conversations/subject",
    operation_id = "mailConversationRename",
    request_body = MailConversationRenameRequest,
    responses((status = 200, description = "mailConversationRename", body = MailConversationMeta))
)]
pub async fn patch_conversation_subject(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (nylas, cfg) = match guard_mail_request(&state, &headers, "PATCH", &uri).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let req = match parse_mail_body::<MailConversationRenameRequest>(
        &headers,
        &body,
        MAX_CONVERSATION_JSON_BYTES,
        "invalid_input",
    ) {
        Ok(r) if r.is_valid() => r,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        Err(r) => return r,
    };
    let (acc, _) = match resolve_scoped_account(&state, &nylas, &cfg, &req.account).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(ref archive) = nylas.archive else {
        return json_error(StatusCode::CONFLICT, "mail_archive_unavailable");
    };
    let Ok(conv_id) = Uuid::parse_str(&req.conversation_id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let store = MailConversationStore::new(archive.pool().clone());
    match store
        .rename_conversation(
            &cfg.settings.application_id,
            cfg.settings.region_str(),
            &acc.id,
            conv_id,
            req.custom_subject.as_deref(),
        )
        .await
    {
        Ok(Some(val)) => {
            state
                .invalidate_mail_scope(
                    &cfg.settings.application_id,
                    cfg.settings.region_str(),
                    &acc.id,
                )
                .await;
            json_ok(StatusCode::OK, &parse_conversation_meta(&val))
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found"),
        Err(getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(db_err)))
            if db_err.message().contains("not found") =>
        {
            json_error(StatusCode::NOT_FOUND, "not_found")
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}
