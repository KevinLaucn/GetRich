use super::{
    account::require_auth_and_origin_with_query,
    chat::{map_chat_error, valid_thread_key},
    json_error, json_ok,
    website_chat::{Operation, authenticate},
};
use crate::{
    chat::{
        media::{self, MediaAccess},
        website::WebsiteNativeChatAdapter,
    },
    state::AppState,
};
use axum::{
    extract::{Query, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use getrich_core::chat::{ChatAttachmentMeta, capabilities::CHAT_FILE_BYTES};
use serde::Deserialize;
use std::sync::Arc;
use utoipa::IntoParams;
use uuid::Uuid;

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query,rename_all="camelCase")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Upload {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub external_thread_key: String,
    pub filename: String,
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query,rename_all="camelCase")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Download {
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    pub id: Uuid,
}

async fn require_admin<T>(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    query: &Query<T>,
) -> Result<(), Response> {
    let (_, session, _, _) =
        require_auth_and_origin_with_query(state, headers, method, query).await?;
    if !state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email))
    {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    Ok(())
}

async fn receive(
    state: &AppState,
    access: &MediaAccess,
    thread: Option<&str>,
    filename: &str,
    req: Request,
) -> Response {
    let storage = match media::store(state) {
        Ok(s) => s,
        Err(e) => return map_chat_error(e),
    };
    let _permit = match storage.acquire() {
        Ok(p) => p,
        Err(e) => return map_chat_error(e),
    };
    if req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        != Some("application/octet-stream")
    {
        return json_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "invalid_content_type");
    }
    let body = match tokio::time::timeout(
        std::time::Duration::from_secs(30),
        axum::body::to_bytes(req.into_body(), CHAT_FILE_BYTES),
    )
    .await
    {
        Ok(Ok(data)) => data,
        Ok(Err(_)) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
        Err(_) => return json_error(StatusCode::REQUEST_TIMEOUT, "upload_timeout"),
    };
    match media::upload(state, access, thread, filename, body).await {
        Ok(file) => json_ok(StatusCode::CREATED, &file),
        Err(e) => map_chat_error(e),
    }
}

async fn serve(state: &AppState, access: &MediaAccess, id: Uuid) -> Response {
    match media::download(state, access, id).await {
        Ok((mime, bytes)) => (
            [
                ("content-type", "application/octet-stream"),
                ("content-disposition", "attachment"),
                ("x-content-type-options", "nosniff"),
                ("cache-control", "private, no-store"),
                ("x-chat-media-type", mime.as_str()),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => map_chat_error(e),
    }
}

#[utoipa::path(post,path="/api/account/chat/attachments/upload",operation_id="chatUpload",tag="chat",
    params(Upload),request_body(content=inline(super::RawUploadBody),content_type="application/octet-stream"),
    responses((status=201,body=ChatAttachmentMeta),(status=413,description="Attachment exceeds limit")))]
pub async fn upload(
    State(state): State<Arc<AppState>>,
    q: Query<Upload>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    if let Err(e) = require_admin(&state, &headers, "POST", &q).await {
        return e;
    }
    if !valid_thread_key(&q.external_thread_key) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    match MediaAccess::staff(
        &state,
        q.connection_id,
        (q.auth_generation, q.configuration_revision),
        crate::chat::routing::ChatAccess::Verified,
    )
    .await
    {
        Ok(c) => receive(&state, &c, Some(&q.external_thread_key), &q.filename, req).await,
        Err(e) => map_chat_error(e),
    }
}

#[utoipa::path(get,path="/api/account/chat/attachments/download",operation_id="chatDownload",tag="chat",
    params(Download),responses((status=200,body=Vec<u8>,content_type="application/octet-stream")))]
pub async fn download(
    State(state): State<Arc<AppState>>,
    q: Query<Download>,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = require_admin(&state, &headers, "GET", &q).await {
        return e;
    }
    match MediaAccess::staff(
        &state,
        q.connection_id,
        (q.auth_generation, q.configuration_revision),
        crate::chat::routing::ChatAccess::Read,
    )
    .await
    {
        Ok(c) => serve(&state, &c, q.id).await,
        Err(e) => map_chat_error(e),
    }
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query)]
#[serde(deny_unknown_fields)]
pub struct GuestFile {
    pub filename: String,
}
#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in=Query)]
#[serde(deny_unknown_fields)]
pub struct GuestRead {
    pub id: Uuid,
}

#[utoipa::path(post,path="/api/public/website-chat/attachments",operation_id="websiteChatUpload",tag="chat",
    params(GuestFile,("X-Visitor-Token"=String,Header)),request_body(content=inline(super::RawUploadBody),content_type="application/octet-stream"),
    responses((status=201,body=ChatAttachmentMeta),(status=413,description="Attachment exceeds limit")))]
pub async fn guest_upload(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GuestFile>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let (c, claims) = match authenticate(&state, &headers, "POST", Operation::Upload).await {
        Ok(pair) => pair,
        Err(e) => return e,
    };
    let hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    match MediaAccess::guest(&state, c, hash).await {
        Ok(access) => receive(&state, &access, None, &q.filename, req).await,
        Err(e) => map_chat_error(e),
    }
}

#[utoipa::path(get,path="/api/public/website-chat/attachments",operation_id="websiteChatDownload",tag="chat",
    params(GuestRead,("X-Visitor-Token"=String,Header)),responses((status=200,body=Vec<u8>,content_type="application/octet-stream")))]
pub async fn guest_download(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GuestRead>,
    headers: HeaderMap,
) -> Response {
    let (c, claims) = match authenticate(&state, &headers, "GET", Operation::Read).await {
        Ok(pair) => pair,
        Err(e) => return e,
    };
    let hash = WebsiteNativeChatAdapter::hash_visitor_token(&claims.visitor_id.to_string());
    match MediaAccess::guest(&state, c, hash).await {
        Ok(access) => serve(&state, &access, q.id).await,
        Err(e) => map_chat_error(e),
    }
}
