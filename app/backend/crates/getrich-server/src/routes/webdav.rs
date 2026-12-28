use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use chrono::SecondsFormat;
use getrich_core::contracts::{ApiErrorResponse, IntegrationCredentialRevealResponse};
use getrich_core::webdav_contracts::{
    WebDavActivityListResponse, WebDavActivityOutcome, WebDavCredentialCreateRequest,
    WebDavCredentialDto, WebDavCredentialListResponse, WebDavCredentialRevealRequest,
    WebDavCredentialSecretResponse, WebDavEntryDeleteRequest, WebDavEntryKind,
    WebDavEntryMoveRequest, WebDavEntryRenameRequest, WebDavFileItemDto, WebDavFileListResponse,
    WebDavFolderCreateRequest, WebDavMutationResponse, WebDavSettingsResponse,
    WebDavSettingsUpdateRequest, WebDavStorageState, format_display_directory,
    normalize_webdav_path, validate_webdav_entry_name,
};
use getrich_db::webdav::{
    NewWebDavActivity, WebDavCredentialRecord, WebDavDbError, WebDavStore,
    WorkspaceWebDavSettingsRecord,
};
use serde::Deserialize;
use utoipa::IntoParams;
use uuid::Uuid;
use zeroize::Zeroize;

use crate::r2_storage::aws_uri_encode;
use crate::routes::account::{require_auth_and_origin, require_auth_and_origin_with_query};
use crate::routes::integration_settings::{
    begin_credential_audit, commit_credential_audit, require_credential_step_up,
};
use crate::routes::{apply_api_headers, is_json_content_type, json_error, json_ok};
use crate::state::AppState;
use crate::webdav_storage::{
    MAX_WEBDAV_FILE_BYTES, PutConditions, StorageHealthSnapshot, WebDavStorageError,
    breadcrumbs_for_path, parent_canonical_path, to_file_item_dto,
};

const WEBDAV_JSON_BODY_LIMIT: usize = 64 * 1024;
pub(crate) const WEBDAV_UPLOAD_BODY_LIMIT: usize = MAX_WEBDAV_FILE_BYTES + 4096;

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavSettingsQuery {
    pub refresh: Option<bool>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavFilesQuery {
    pub path: Option<String>,
    pub search: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavUploadQuery {
    pub directory: Option<String>,
    pub filename: String,
    pub overwrite: Option<bool>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavDownloadQuery {
    pub path: String,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebDavActivityQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

fn require_webdav_store(state: &AppState) -> Result<&WebDavStore, Response> {
    state
        .webdav
        .store
        .as_ref()
        .ok_or_else(|| json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_unavailable"))
}

fn is_admin_user(state: &AppState, email: &str) -> bool {
    state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(email))
}

fn require_admin_user(state: &AppState, email: &str) -> Result<(), Response> {
    if is_admin_user(state, email) {
        Ok(())
    } else {
        Err(json_error(StatusCode::FORBIDDEN, "admin_required"))
    }
}

fn parse_json<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: &Bytes,
    limit: usize,
) -> Result<T, Response> {
    if !is_json_content_type(headers) {
        return Err(json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_content_type",
        ));
    }
    if body.len() > limit {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
        ));
    }
    serde_json::from_slice(body).map_err(|_| json_error(StatusCode::BAD_REQUEST, "invalid_json"))
}

fn resolve_dav_service_url(state: &AppState, request_origin: &str) -> String {
    let base = if state.config.uses_public_https() {
        state.config.public_origin.trim_end_matches('/')
    } else {
        request_origin.trim_end_matches('/')
    };
    format!("{base}/dav/")
}

fn credential_access_url(service_url: &str, root_path: &str) -> String {
    let base = service_url.trim_end_matches('/');
    if root_path == "/" || root_path.is_empty() {
        format!("{base}/")
    } else {
        let encoded = aws_uri_encode(root_path.trim_matches('/'), false);
        format!("{base}/{encoded}/")
    }
}

fn map_credential_dto(rec: &WebDavCredentialRecord, service_url: &str) -> WebDavCredentialDto {
    WebDavCredentialDto {
        id: rec.id.to_string(),
        app_name: rec.app_name.clone(),
        username: rec.username.clone(),
        access_url: credential_access_url(service_url, &rec.root_path),
        root_path: rec.root_path.clone(),
        display_path: format_display_directory(&rec.root_path),
        permission: rec.permission,
        status: rec.status,
        generation: rec.generation,
        password_available: rec.password_available,
        created_at: rec.created_at.to_rfc3339_opts(SecondsFormat::Secs, true),
        last_used_at: rec
            .last_used_at
            .map(|t| t.to_rfc3339_opts(SecondsFormat::Secs, true)),
        revoked_at: rec
            .revoked_at
            .map(|t| t.to_rfc3339_opts(SecondsFormat::Secs, true)),
    }
}

fn map_db_error(err: WebDavDbError) -> Response {
    match err {
        WebDavDbError::NotFound => json_error(StatusCode::NOT_FOUND, "not_found"),
        WebDavDbError::Conflict("webdav_disabled") => {
            json_error(StatusCode::FORBIDDEN, "webdav_disabled")
        }
        WebDavDbError::Conflict(code) => json_error(StatusCode::CONFLICT, code),
        WebDavDbError::InvalidInput(code) => json_error(StatusCode::BAD_REQUEST, code),
        WebDavDbError::Db(_) | WebDavDbError::Crypto => {
            json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_unavailable")
        }
    }
}

fn map_storage_error(err: WebDavStorageError) -> Response {
    match err {
        WebDavStorageError::NotConfigured => {
            json_error(StatusCode::SERVICE_UNAVAILABLE, "r2_not_configured")
        }
        WebDavStorageError::NotFound => json_error(StatusCode::NOT_FOUND, "not_found"),
        WebDavStorageError::ParentNotFound => {
            json_error(StatusCode::CONFLICT, "parent_directory_not_found")
        }
        WebDavStorageError::AlreadyExists => json_error(StatusCode::CONFLICT, "already_exists"),
        WebDavStorageError::Conflict(code) => json_error(StatusCode::CONFLICT, code),
        WebDavStorageError::Forbidden(code) => json_error(StatusCode::FORBIDDEN, code),
        WebDavStorageError::InvalidPath => json_error(StatusCode::BAD_REQUEST, "invalid_path"),
        WebDavStorageError::TooLarge => {
            json_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large")
        }
        WebDavStorageError::TooManyObjects => {
            json_error(StatusCode::CONFLICT, "too_many_directory_entries")
        }
        WebDavStorageError::PreconditionFailed => {
            json_error(StatusCode::CONFLICT, "target_already_exists")
        }
        WebDavStorageError::AuthFailed => {
            json_error(StatusCode::BAD_GATEWAY, "r2_authentication_failed")
        }
        WebDavStorageError::Unavailable(code) => json_error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

async fn require_enabled_workspace(
    state: &AppState,
) -> Result<WorkspaceWebDavSettingsRecord, Response> {
    let store = require_webdav_store(state)?;
    let settings = store.read_settings().await.map_err(map_db_error)?;
    if !settings.enabled {
        return Err(json_error(StatusCode::FORBIDDEN, "webdav_disabled"));
    }
    Ok(settings)
}

async fn build_settings_response(
    state: &AppState,
    saved: WorkspaceWebDavSettingsRecord,
    can_manage: bool,
    request_origin: &str,
    force_probe: bool,
) -> WebDavSettingsResponse {
    let backend = &state.webdav.backend;
    let r2_configured = backend.is_configured();
    let health = if !r2_configured {
        backend.check_health(saved.workspace_id, false).await
    } else if saved.enabled || force_probe {
        backend.check_health(saved.workspace_id, force_probe).await
    } else {
        // When WebDAV is disabled and the caller did not explicitly request a probe,
        // inspect cached health or run one bounded non-forced check so we never hammer R2.
        backend.check_health(saved.workspace_id, false).await
    };

    let storage_healthy = health.state == WebDavStorageState::Healthy;
    let used_bytes = if saved.enabled && storage_healthy {
        backend
            .workspace_used_bytes(saved.workspace_id, force_probe)
            .await
            .unwrap_or(0)
    } else {
        0
    };

    build_settings_dto(
        saved,
        health,
        used_bytes,
        can_manage,
        resolve_dav_service_url(state, request_origin),
    )
}

fn build_settings_dto(
    saved: WorkspaceWebDavSettingsRecord,
    health: StorageHealthSnapshot,
    used_bytes: u64,
    can_manage: bool,
    service_url: String,
) -> WebDavSettingsResponse {
    let available = health.configured && health.state == WebDavStorageState::Healthy;
    let effective_enabled = saved.enabled && health.configured;
    WebDavSettingsResponse {
        enabled: saved.enabled,
        available,
        effective_enabled,
        r2_configured: health.configured,
        storage_state: health.state,
        storage_message: health.message,
        can_manage,
        service_url,
        used_bytes,
        quota_bytes: saved.quota_bytes,
        active_credential_count: saved.active_credential_count,
        last_accessed_at: saved
            .last_accessed_at
            .map(|t| t.to_rfc3339_opts(SecondsFormat::Secs, true)),
        last_error_summary: saved.last_error_summary,
        last_error_at: saved
            .last_error_at
            .map(|t| t.to_rfc3339_opts(SecondsFormat::Secs, true)),
        checked_at: Some(health.checked_at.to_rfc3339_opts(SecondsFormat::Secs, true)),
        revision: saved.revision.map(|r| r.to_string()),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/webdav/settings",
    operation_id = "webdavSettingsGet",
    params(WebDavSettingsQuery),
    responses(
        (status = 200, description = "Workspace WebDAV settings and storage health", body = WebDavSettingsResponse),
        (status = 400, description = "Invalid query", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_webdav_settings(
    State(state): State<Arc<AppState>>,
    query: Result<Query<WebDavSettingsQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let saved = match store.read_settings().await {
        Ok(s) => s,
        Err(e) => return map_db_error(e),
    };
    let can_manage = is_admin_user(&state, &session.email);
    let force_probe = query.refresh.unwrap_or(false) && can_manage;
    let resp = build_settings_response(&state, saved, can_manage, &origin, force_probe).await;
    json_ok(StatusCode::OK, &resp)
}

#[utoipa::path(
    patch,
    path = "/api/account/webdav/settings",
    operation_id = "webdavSettingsUpdate",
    request_body = WebDavSettingsUpdateRequest,
    responses(
        (status = 200, description = "Updated WebDAV settings", body = WebDavSettingsResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Administrator permission required", body = ApiErrorResponse),
        (status = 409, description = "Revision conflict", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn update_webdav_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let req: WebDavSettingsUpdateRequest = match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT)
    {
        Ok(r) => r,
        Err(e) => return e,
    };
    let expected_revision = match req
        .revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match Uuid::parse_str(raw) {
            Ok(u) => Some(u),
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_revision"),
        },
        None => None,
    };

    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let current = match store.read_settings().await {
        Ok(s) => s,
        Err(e) => return map_db_error(e),
    };
    if current.revision != expected_revision {
        return json_error(StatusCode::CONFLICT, "configuration_changed");
    }

    // Enabling requires verified R2 storage availability and prefix initialization.
    if req.enabled {
        if !state.webdav.backend.is_configured() {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "r2_not_configured");
        }
        if let Err(err) = state
            .webdav
            .backend
            .ensure_workspace_initialized(current.workspace_id)
            .await
        {
            return map_storage_error(err);
        }
    }

    match store
        .write_settings(expected_revision, req.enabled, &session.email)
        .await
    {
        Ok(Some(_)) => {}
        Ok(None) => return json_error(StatusCode::CONFLICT, "configuration_changed"),
        Err(e) => return map_db_error(e),
    }

    let updated = match store.read_settings().await {
        Ok(s) => s,
        Err(e) => return map_db_error(e),
    };
    let resp = build_settings_response(&state, updated, true, &origin, false).await;
    json_ok(StatusCode::OK, &resp)
}

#[utoipa::path(
    get,
    path = "/api/account/webdav/files",
    operation_id = "webdavFilesList",
    params(WebDavFilesQuery),
    responses(
        (status = 200, description = "WebDAV directory listing", body = WebDavFileListResponse),
        (status = 400, description = "Invalid path", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "WebDAV disabled", body = ApiErrorResponse),
        (status = 404, description = "Directory not found", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn list_webdav_files(
    State(state): State<Arc<AppState>>,
    query: Result<Query<WebDavFilesQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, _session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let dir_path = match normalize_webdav_path(query.path.as_deref().unwrap_or("/")) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };
    let entries = match state
        .webdav
        .backend
        .list_directory(settings.workspace_id, &dir_path, &["/"])
        .await
    {
        Ok(list) => list,
        Err(err) => return map_storage_error(err),
    };

    let search_lower = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let mut folder_count = 0u32;
    let mut file_count = 0u32;
    let mut items = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Some(ref term) = search_lower
            && !entry.name.to_lowercase().contains(term)
        {
            continue;
        }
        if entry.meta.is_dir {
            folder_count += 1;
        } else {
            file_count += 1;
        }
        items.push(to_file_item_dto(&entry));
    }

    let used_bytes = state
        .webdav
        .backend
        .workspace_used_bytes(settings.workspace_id, false)
        .await
        .unwrap_or(0);

    json_ok(
        StatusCode::OK,
        &WebDavFileListResponse {
            breadcrumbs: breadcrumbs_for_path(&dir_path),
            current_path: dir_path,
            items,
            folder_count,
            file_count,
            used_bytes,
            quota_bytes: settings.quota_bytes,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/folders",
    operation_id = "webdavFolderCreate",
    request_body = WebDavFolderCreateRequest,
    responses(
        (status = 201, description = "Folder created", body = WebDavFileItemDto),
        (status = 400, description = "Invalid folder name or path", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 409, description = "Already exists or parent missing", body = ApiErrorResponse)
    )
)]
pub async fn create_webdav_folder(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let req: WebDavFolderCreateRequest = match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT) {
        Ok(r) => r,
        Err(e) => return e,
    };
    let parent = match normalize_webdav_path(&req.parent_path) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_parent_path"),
    };
    let name = match validate_webdav_entry_name(&req.name) {
        Ok(n) => n,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_folder_name"),
    };
    let full_path = if parent == "/" {
        format!("/{name}")
    } else {
        format!("{parent}/{name}")
    };
    let full_path = match normalize_webdav_path(&full_path) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };

    let meta = match state
        .webdav
        .backend
        .create_directory(settings.workspace_id, &full_path, &["/"])
        .await
    {
        Ok(m) => m,
        Err(err) => return map_storage_error(err),
    };

    if let Some(ref store) = state.webdav.store {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: settings.workspace_id,
                credential_id: None,
                app_name: "管理控制台",
                method: "MKCOL",
                request_path: &full_path,
                status_code: StatusCode::CREATED.as_u16(),
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: None,
            })
            .await;
    }

    json_ok(
        StatusCode::CREATED,
        &WebDavFileItemDto {
            name,
            path: full_path,
            kind: WebDavEntryKind::Folder,
            size_bytes: 0,
            modified_at: Some(meta.modified_at.to_rfc3339_opts(SecondsFormat::Secs, true)),
            mime_type: None,
            etag: meta.etag,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/files/rename",
    operation_id = "webdavEntryRename",
    request_body = WebDavEntryRenameRequest,
    responses(
        (status = 200, description = "Entry renamed", body = WebDavMutationResponse),
        (status = 400, description = "Invalid name or path", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 404, description = "Source not found", body = ApiErrorResponse),
        (status = 409, description = "Destination already exists", body = ApiErrorResponse)
    )
)]
pub async fn rename_webdav_entry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let req: WebDavEntryRenameRequest = match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT) {
        Ok(r) => r,
        Err(e) => return e,
    };
    let src = match normalize_webdav_path(&req.path) {
        Ok(p) if p != "/" => p,
        _ => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };
    let new_name = match validate_webdav_entry_name(&req.new_name) {
        Ok(n) => n,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_entry_name"),
    };
    let parent = parent_canonical_path(&src);
    let dst = if parent == "/" {
        format!("/{new_name}")
    } else {
        format!("{parent}/{new_name}")
    };
    let dst = match normalize_webdav_path(&dst) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };
    if src == dst {
        return json_ok(StatusCode::OK, &WebDavMutationResponse { affected: 0 });
    }

    let affected = match state
        .webdav
        .backend
        .move_entry(settings.workspace_id, &src, &dst, false, &["/"])
        .await
    {
        Ok(n) => n,
        Err(err) => return map_storage_error(err),
    };

    if let Some(ref store) = state.webdav.store {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: settings.workspace_id,
                credential_id: None,
                app_name: "管理控制台",
                method: "MOVE",
                request_path: &dst,
                status_code: StatusCode::OK.as_u16(),
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: None,
            })
            .await;
    }

    json_ok(StatusCode::OK, &WebDavMutationResponse { affected })
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/files/move",
    operation_id = "webdavEntryMove",
    request_body = WebDavEntryMoveRequest,
    responses(
        (status = 200, description = "Entry moved", body = WebDavMutationResponse),
        (status = 400, description = "Invalid path", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 404, description = "Not found", body = ApiErrorResponse),
        (status = 409, description = "Target conflict", body = ApiErrorResponse)
    )
)]
pub async fn move_webdav_entry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let req: WebDavEntryMoveRequest = match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT) {
        Ok(r) => r,
        Err(e) => return e,
    };
    let src = match normalize_webdav_path(&req.path) {
        Ok(p) if p != "/" => p,
        _ => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };
    let target_dir = match normalize_webdav_path(&req.target_directory) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_target_directory"),
    };
    let Some(entry_name) = src.rsplit('/').next().filter(|s| !s.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_path");
    };
    let dst = if target_dir == "/" {
        format!("/{entry_name}")
    } else {
        format!("{target_dir}/{entry_name}")
    };
    let dst = match normalize_webdav_path(&dst) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_target_directory"),
    };
    if src == dst {
        return json_ok(StatusCode::OK, &WebDavMutationResponse { affected: 0 });
    }

    let affected = match state
        .webdav
        .backend
        .move_entry(
            settings.workspace_id,
            &src,
            &dst,
            req.overwrite.unwrap_or(false),
            &["/"],
        )
        .await
    {
        Ok(n) => n,
        Err(err) => return map_storage_error(err),
    };

    if let Some(ref store) = state.webdav.store {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: settings.workspace_id,
                credential_id: None,
                app_name: "管理控制台",
                method: "MOVE",
                request_path: &dst,
                status_code: StatusCode::OK.as_u16(),
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: None,
            })
            .await;
    }

    json_ok(StatusCode::OK, &WebDavMutationResponse { affected })
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/files/delete",
    operation_id = "webdavEntryDelete",
    request_body = WebDavEntryDeleteRequest,
    responses(
        (status = 200, description = "Entries deleted", body = WebDavMutationResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse)
    )
)]
pub async fn delete_webdav_entries(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let req: WebDavEntryDeleteRequest = match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT) {
        Ok(r) => r,
        Err(e) => return e,
    };
    if req.items.is_empty() || req.items.len() > 100 {
        return json_error(StatusCode::BAD_REQUEST, "invalid_delete_batch");
    }

    let mut validated = Vec::with_capacity(req.items.len());
    for item in &req.items {
        let p = match normalize_webdav_path(&item.path) {
            Ok(p) if p != "/" => p,
            _ => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
        };
        validated.push((p, item.kind));
    }

    let mut affected = 0u32;
    for (path, kind) in validated {
        let res = match kind {
            WebDavEntryKind::File => state
                .webdav
                .backend
                .delete_file(settings.workspace_id, &path)
                .await
                .map(|()| 1u32),
            WebDavEntryKind::Folder => {
                state
                    .webdav
                    .backend
                    .delete_tree(settings.workspace_id, &path)
                    .await
            }
        };
        match res {
            Ok(n) => {
                affected = affected.saturating_add(n);
                if let Some(ref store) = state.webdav.store {
                    store
                        .record_activity(NewWebDavActivity {
                            workspace_id: settings.workspace_id,
                            credential_id: None,
                            app_name: "管理控制台",
                            method: "DELETE",
                            request_path: &path,
                            status_code: StatusCode::OK.as_u16(),
                            outcome: WebDavActivityOutcome::Succeeded,
                            error_summary: None,
                            byte_size: None,
                        })
                        .await;
                }
            }
            Err(WebDavStorageError::NotFound) => continue,
            Err(err) => return map_storage_error(err),
        }
    }

    json_ok(StatusCode::OK, &WebDavMutationResponse { affected })
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/files/upload",
    operation_id = "webdavUpload",
    params(WebDavUploadQuery),
    request_body(content = inline(super::RawUploadBody), content_type = "application/octet-stream"),
    responses(
        (status = 201, body = WebDavFileItemDto),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 413, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    )
)]
pub async fn upload_webdav_file(
    State(state): State<Arc<AppState>>,
    query: Result<Query<WebDavUploadQuery>, QueryRejection>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "POST", &query).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    if body.len() > MAX_WEBDAV_FILE_BYTES {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
    }
    let dir = match normalize_webdav_path(query.directory.as_deref().unwrap_or("/")) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_directory"),
    };
    let filename = match validate_webdav_entry_name(&query.filename) {
        Ok(f) => f,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_filename"),
    };
    let full_path = if dir == "/" {
        format!("/{filename}")
    } else {
        format!("{dir}/{filename}")
    };
    let full_path = match normalize_webdav_path(&full_path) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };

    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or("").trim().to_string())
        .filter(|s| !s.is_empty());

    let conditions = PutConditions {
        create_only: !query.overwrite.unwrap_or(true),
        update_only: false,
    };
    let byte_len = body.len() as u64;
    let meta = match state
        .webdav
        .backend
        .put_file(
            settings.workspace_id,
            &full_path,
            content_type.as_deref(),
            body,
            conditions,
            &["/"],
        )
        .await
    {
        Ok(m) => m,
        Err(err) => return map_storage_error(err),
    };

    if let Some(ref store) = state.webdav.store {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: settings.workspace_id,
                credential_id: None,
                app_name: "管理控制台",
                method: "PUT",
                request_path: &full_path,
                status_code: StatusCode::CREATED.as_u16(),
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: Some(byte_len),
            })
            .await;
    }

    json_ok(
        StatusCode::CREATED,
        &WebDavFileItemDto {
            name: filename,
            path: full_path,
            kind: WebDavEntryKind::File,
            size_bytes: meta.size_bytes,
            modified_at: Some(meta.modified_at.to_rfc3339_opts(SecondsFormat::Secs, true)),
            mime_type: meta.mime_type,
            etag: meta.etag,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/account/webdav/files/download",
    operation_id = "webdavDownload",
    params(WebDavDownloadQuery),
    responses(
        (status = 200, description = "File bytes", content(("application/octet-stream"))),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    )
)]
pub async fn download_webdav_file(
    State(state): State<Arc<AppState>>,
    query: Result<Query<WebDavDownloadQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, _session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let file_path = match normalize_webdav_path(&query.path) {
        Ok(p) if p != "/" => p,
        _ => return json_error(StatusCode::BAD_REQUEST, "invalid_path"),
    };
    let (_meta, bytes) = match state
        .webdav
        .backend
        .get_file(settings.workspace_id, &file_path)
        .await
    {
        Ok(res) => res,
        Err(err) => return map_storage_error(err),
    };

    let filename = file_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("download.bin");
    let ascii_fallback: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded_utf8 = aws_uri_encode(filename, true);
    let disposition =
        format!("attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded_utf8}");

    let mut res = (StatusCode::OK, bytes).into_response();
    apply_api_headers(res.headers_mut());
    // Force binary attachment download and strict sandbox CSP so untrusted scripts/HTML never execute.
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    if let Ok(hv) = HeaderValue::from_str(&disposition) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, hv);
    }
    res
}

#[utoipa::path(
    get,
    path = "/api/account/webdav/credentials",
    operation_id = "webdavCredentialsList",
    responses(
        (status = 200, description = "List WebDAV application credentials", body = WebDavCredentialListResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "WebDAV disabled", body = ApiErrorResponse)
    )
)]
pub async fn list_webdav_credentials(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (origin, _session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let _settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let service_url = resolve_dav_service_url(&state, &origin);
    let rows = match store.list_credentials().await {
        Ok(r) => r,
        Err(e) => return map_db_error(e),
    };
    let items = rows
        .iter()
        .map(|row| map_credential_dto(row, &service_url))
        .collect();
    json_ok(StatusCode::OK, &WebDavCredentialListResponse { items })
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/credentials",
    operation_id = "webdavCredentialCreate",
    request_body = WebDavCredentialCreateRequest,
    responses(
        (status = 201, description = "Application credential created", body = WebDavCredentialSecretResponse),
        (status = 400, description = "Invalid input", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 409, description = "Username already exists", body = ApiErrorResponse),
        (status = 503, description = "Credential storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn create_webdav_credential(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let req: WebDavCredentialCreateRequest =
        match parse_json(&headers, &body, WEBDAV_JSON_BODY_LIMIT) {
            Ok(r) => r,
            Err(e) => return e,
        };

    let root_path = match normalize_webdav_path(&req.root_path) {
        Ok(p) => p,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_root_path"),
    };
    let Some(crypto) = state.crypto.as_ref() else {
        return map_db_error(WebDavDbError::Crypto);
    };

    // Optionally initialize the authorized directory chain in R2 so third-party clients can sync immediately.
    if req.create_directory.unwrap_or(true)
        && root_path != "/"
        && state.webdav.backend.is_configured()
    {
        let mut acc = String::new();
        for seg in root_path.trim_start_matches('/').split('/') {
            if seg.is_empty() {
                continue;
            }
            acc.push('/');
            acc.push_str(seg);
            match state
                .webdav
                .backend
                .create_directory(settings.workspace_id, &acc, &["/"])
                .await
            {
                Ok(_) | Err(WebDavStorageError::AlreadyExists) => {}
                Err(err) => return map_storage_error(err),
            }
        }
    }

    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let (record, app_password) = match store
        .create_credential(
            &session.email,
            &req.app_name,
            req.username.as_deref(),
            &root_path,
            req.permission,
            crypto,
        )
        .await
    {
        Ok(created) => created,
        Err(e) => return map_db_error(e),
    };

    let service_url = resolve_dav_service_url(&state, &origin);
    json_ok(
        StatusCode::CREATED,
        &WebDavCredentialSecretResponse {
            credential: map_credential_dto(&record, &service_url),
            app_password,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/credentials/{id}/reset-password",
    operation_id = "webdavCredentialResetPassword",
    params(("id" = String, Path, description = "Credential ID")),
    responses(
        (status = 200, description = "Application password rotated", body = WebDavCredentialSecretResponse),
        (status = 400, description = "Invalid ID", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 404, description = "Credential not found", body = ApiErrorResponse),
        (status = 409, description = "Credential already revoked", body = ApiErrorResponse),
        (status = 503, description = "Credential storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn reset_webdav_credential_password(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let _settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cred_id = match Uuid::parse_str(id.trim()) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_credential_id"),
    };
    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let Some(crypto) = state.crypto.as_ref() else {
        return map_db_error(WebDavDbError::Crypto);
    };
    let (record, app_password) = match store.reset_credential_password(cred_id, crypto).await {
        Ok(res) => res,
        Err(e) => return map_db_error(e),
    };
    let service_url = resolve_dav_service_url(&state, &origin);
    json_ok(
        StatusCode::OK,
        &WebDavCredentialSecretResponse {
            credential: map_credential_dto(&record, &service_url),
            app_password,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/credentials/{id}/reveal-password",
    operation_id = "webdavCredentialRevealPassword",
    params(("id" = String, Path, description = "Credential ID")),
    request_body = WebDavCredentialRevealRequest,
    responses(
        (status = 200, description = "Current application password after administrator verification", body = IntegrationCredentialRevealResponse),
        (status = 400, description = "Invalid credential or generation", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Verification failed or access forbidden", body = ApiErrorResponse),
        (status = 404, description = "Credential not found", body = ApiErrorResponse),
        (status = 409, description = "Password not saved, changed or revoked", body = ApiErrorResponse),
        (status = 413, description = "Request too large", body = ApiErrorResponse),
        (status = 415, description = "JSON body required", body = ApiErrorResponse),
        (status = 429, description = "Verification rate limited", body = ApiErrorResponse),
        (status = 503, description = "Credential storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn reveal_webdav_credential_password(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Ok(id) = Uuid::parse_str(&id) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_credential_id");
    };
    let request = match parse_json::<WebDavCredentialRevealRequest>(&headers, &body, 4096) {
        Ok(request) if request.generation > 0 => request,
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_generation"),
        Err(error) => return error,
    };
    let generation = request.generation;
    let field = format!("app_password:{generation}");
    let actor = require_credential_step_up(
        &state,
        &headers,
        &uri,
        request.account_password.as_deref(),
        "webdav",
        &field,
        id,
    )
    .await;
    drop(request);
    let actor = match actor {
        Ok(actor) => actor,
        Err(error) => return error,
    };
    let store = match require_webdav_store(&state) {
        Ok(store) => store,
        Err(error) => return error,
    };
    // The row lock and release audit share one transaction. No reset or revoke
    // can change this generation between the final check and audit commit.
    let mut tx = match begin_credential_audit(store.pool()).await {
        Ok(tx) => tx,
        Err(error) => return error,
    };
    let result = match state.crypto.as_ref() {
        Some(crypto) => {
            WebDavStore::read_credential_password(&mut tx, crypto, id, generation).await
        }
        None => Err(WebDavDbError::Crypto),
    };
    let outcome = match &result {
        Ok(_) => "released",
        Err(WebDavDbError::NotFound) => "not_configured",
        Err(WebDavDbError::Conflict("credential_changed")) => "configuration_changed",
        Err(WebDavDbError::Db(_) | WebDavDbError::Crypto) => "storage_unavailable",
        Err(_) => "not_revealable",
    };
    if let Err(error) = commit_credential_audit(tx, &actor, "webdav", &field, id, outcome).await {
        return error;
    }
    match result {
        Ok(mut password) => {
            let mut payload = IntegrationCredentialRevealResponse {
                value: std::mem::take(&mut *password),
            };
            let response = json_ok(StatusCode::OK, &payload);
            payload.value.zeroize();
            response
        }
        Err(error) => map_db_error(error),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/webdav/credentials/{id}/revoke",
    operation_id = "webdavCredentialRevoke",
    params(("id" = String, Path, description = "Credential ID")),
    responses(
        (status = 200, description = "Credential immediately revoked", body = WebDavCredentialDto),
        (status = 400, description = "Invalid ID", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Forbidden", body = ApiErrorResponse),
        (status = 404, description = "Credential not found", body = ApiErrorResponse)
    )
)]
pub async fn revoke_webdav_credential(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    if let Err(e) = require_admin_user(&state, &session.email) {
        return e;
    }
    let _settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cred_id = match Uuid::parse_str(id.trim()) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_credential_id"),
    };
    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let record = match store.revoke_credential(cred_id).await {
        Ok(r) => r,
        Err(e) => return map_db_error(e),
    };
    let service_url = resolve_dav_service_url(&state, &origin);
    json_ok(StatusCode::OK, &map_credential_dto(&record, &service_url))
}

#[utoipa::path(
    get,
    path = "/api/account/webdav/activity",
    operation_id = "webdavActivityList",
    params(WebDavActivityQuery),
    responses(
        (status = 200, description = "Recent WebDAV request activity log", body = WebDavActivityListResponse),
        (status = 400, description = "Invalid cursor", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "WebDAV disabled", body = ApiErrorResponse)
    )
)]
pub async fn list_webdav_activity(
    State(state): State<Arc<AppState>>,
    query: Result<Query<WebDavActivityQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, _session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let _settings = match require_enabled_workspace(&state).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cursor = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match raw.parse::<i64>() {
            Ok(c) if c > 0 => Some(c),
            _ => return json_error(StatusCode::BAD_REQUEST, "invalid_cursor"),
        },
        None => None,
    };
    let store = match require_webdav_store(&state) {
        Ok(s) => s,
        Err(e) => return e,
    };
    match store.list_activities(query.limit, cursor).await {
        Ok(list) => json_ok(StatusCode::OK, &list),
        Err(e) => map_db_error(e),
    }
}
