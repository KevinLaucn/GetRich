use axum::body::Bytes;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use getrich_core::contracts::{
    ApiErrorResponse, CrmBulkPatchRequest, CrmBulkPatchResponse, CrmClassificationCreateRequest,
    CrmClassificationDto, CrmClassificationReorderRequest, CrmClassificationUpdateRequest,
    CrmContactDetailResponse, CrmFileDto, CrmFileListResponse, CrmFileUploadRequest,
    CrmIdentityAddResponse, CrmIdentityInput, CrmIdentityLookupResponse, CrmImportSnapshotRequest,
    CrmImportSnapshotResponse, CrmLinkIdentitiesRequest, CrmLinkIdentitiesResponse,
    CrmMailListResponse, CrmMailParticipantsResponse, CrmRecordCreateRequest, CrmRecordDto,
    CrmRecordPatchRequest, CrmResolveIdentitiesRequest, CrmResolvedIdentities,
    CrmSaveSourcesRequest, CrmSearchResponse, CrmSnapshotResponse, CrmTaskCreateRequest,
    CrmTaskDto, CrmTaskListResponse, CrmTaskPatchRequest, EmptyObject,
};
use getrich_db::crm::{CrmError, CrmStore, MAX_CRM_FILE_BYTES};
use serde::Deserialize;
use std::sync::Arc;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::routes::account::{require_auth_and_origin, require_auth_and_origin_with_query};
use crate::routes::{apply_api_headers, is_json_content_type, json_error, json_ok};
use crate::state::AppState;

mod source_accounts;

async fn catalog_store(
    state: &AppState,
    subject: &str,
    include_connections: bool,
) -> Result<CrmStore, Response> {
    let store = require_crm_store(state)?;
    let admin = state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(subject));
    let accounts = if include_connections && admin {
        source_accounts::source_accounts(state, subject).await?
    } else {
        Default::default()
    };
    Ok(store.for_catalog(admin, accounts))
}

const CRM_BODY_LIMIT: usize = 512 * 1024;
pub(crate) const CRM_UPLOAD_BODY_LIMIT: usize = MAX_CRM_FILE_BYTES * 4 / 3 + 16384;

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrmIdentityLookupQuery {
    pub channel: String,
    pub value: String,
    pub identity_scope: Option<String>,
    pub integration_account_id: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrmAddressMailQuery {
    pub email: String,
    pub thread_id: Uuid,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(deny_unknown_fields)]
pub struct CrmMailParticipantsQuery {
    pub q: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrmContactMailQuery {
    pub account_id: Option<String>,
    pub search: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrmTaskListQuery {
    pub contact_id: Option<String>,
    pub company_id: Option<String>,
    pub status: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrmFileListQuery {
    pub search: Option<String>,
    pub channel: Option<String>,
    pub file_type: Option<String>,
}

fn require_crm_store(state: &AppState) -> Result<&CrmStore, Response> {
    state
        .crm_store
        .as_ref()
        .ok_or_else(|| json_error(StatusCode::SERVICE_UNAVAILABLE, "crm_database_unavailable"))
}

fn map_crm_error(err: CrmError) -> Response {
    match err {
        CrmError::NotFound => json_error(StatusCode::NOT_FOUND, "not_found"),
        CrmError::Conflict(code) => json_error(StatusCode::CONFLICT, &code),
        CrmError::InvalidInput(code) => json_error(StatusCode::BAD_REQUEST, &code),
        CrmError::Db(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "crm_storage_error"),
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

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(deny_unknown_fields)]
pub struct CrmSearchQuery {
    pub q: String,
}

#[utoipa::path(
    get,
    path = "/api/account/crm/search",
    params(CrmSearchQuery),
    responses(
        (status = 200, body = CrmSearchResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmSearchRecords"
)]
pub async fn crm_search_records(
    State(state): State<Arc<AppState>>,
    query: Result<Query<CrmSearchQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.search_records(&session.email, &query.q).await {
        Ok(result) => json_ok(StatusCode::OK, &result),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/snapshot",
    responses(
        (status = 200, body = CrmSnapshotResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmGetSnapshot"
)]
pub async fn crm_get_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let store = match catalog_store(&state, &session.email, true).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.read_snapshot(&session.email).await {
        Ok(snap) => json_ok(StatusCode::OK, &snap),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/import",
    request_body = CrmImportSnapshotRequest,
    responses(
        (status = 200, body = CrmImportSnapshotResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
    ),
    operation_id = "crmImportSnapshot"
)]
pub async fn crm_import_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmImportSnapshotRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT * 4) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.import_snapshot(&session.email, &req).await {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/records",
    request_body = CrmRecordCreateRequest,
    responses(
        (status = 201, body = CrmRecordDto),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmCreateRecord"
)]
pub async fn crm_create_record(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmRecordCreateRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(&state, &session.email, req.source_id.is_some()).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.create_record(&session.email, &req).await {
        Ok(rec) => json_ok(StatusCode::CREATED, &rec),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/crm/records/{kind}/{id}",
    params(
        ("kind" = String, Path, description = "contact or company"),
        ("id" = String, Path, description = "Record ID"),
    ),
    request_body = CrmRecordPatchRequest,
    responses(
        (status = 200, body = CrmRecordDto),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmPatchRecord"
)]
pub async fn crm_patch_record(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmRecordPatchRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(
        &state,
        &session.email,
        req.source_id.as_ref().is_some_and(Option::is_some),
    )
    .await
    {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.patch_record(&session.email, &kind, &id, &req).await {
        Ok(rec) => json_ok(StatusCode::OK, &rec),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/crm/records/{kind}/{id}",
    params(
        ("kind" = String, Path, description = "contact or company"),
        ("id" = String, Path, description = "Record ID"),
    ),
    responses(
        (status = 200, body = EmptyObject),
        (status = 404, body = ApiErrorResponse),
    ),
    operation_id = "crmDeleteRecord"
)]
pub async fn crm_delete_record(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.delete_record(&session.email, &kind, &id).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/records/bulk",
    request_body = CrmBulkPatchRequest,
    responses(
        (status = 200, body = CrmBulkPatchResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmBulkPatch"
)]
pub async fn crm_bulk_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmBulkPatchRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(&state, &session.email, req.source_id.is_some()).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.bulk_patch(&session.email, &req).await {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/records/{kind}/{id}",
    params(
        ("kind" = String, Path, description = "contact or company"),
        ("id" = String, Path, description = "Record ID"),
    ),
    responses(
        (status = 200, body = CrmContactDetailResponse),
        (status = 404, body = ApiErrorResponse),
    ),
    operation_id = "crmGetDetail"
)]
pub async fn crm_get_detail(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.read_detail(&session.email, &kind, &id).await {
        Ok(detail) => json_ok(StatusCode::OK, &detail),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/mail/participants",
    params(CrmMailParticipantsQuery),
    responses(
        (status = 200, body = CrmMailParticipantsResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmMailParticipants"
)]
pub async fn crm_mail_participants(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    query: Result<Query<CrmMailParticipantsQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_, cfg, session) =
        match super::mail::guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(value) => value,
            Err(error) => return error,
        };
    if session.is_none() {
        return json_error(StatusCode::UNAUTHORIZED, "login_required");
    }
    if !cfg.enabled {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    }
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .mail_participants(
            query.q.as_deref().unwrap_or_default(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(20),
        )
        .await
    {
        Ok(page) => json_ok(StatusCode::OK, &page),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/mail/threads",
    params(CrmAddressMailQuery),
    responses(
        (status = 200, body = CrmMailListResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmListAddressMail"
)]
pub async fn crm_list_address_mail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    query: Result<Query<CrmAddressMailQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_mail, cfg, session) =
        match super::mail::guard_mail_request_with_session(&state, &headers, "GET", &uri).await {
            Ok(value) => value,
            Err(error) => return error,
        };
    let Some(session) = session else {
        return json_error(StatusCode::UNAUTHORIZED, "login_required");
    };
    if !cfg.enabled {
        return json_error(StatusCode::CONFLICT, "mail_not_connected");
    }
    let Some(email) = getrich_core::validation::normalize_login_email(&query.email) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    if query.limit.is_some_and(|n| !(1..=50).contains(&n)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .list_address_mail(
            &session.email,
            query.thread_id,
            &email,
            query.cursor.as_deref(),
            query.limit.unwrap_or(10),
        )
        .await
    {
        Ok(mut page) => {
            super::mail::rewrite_crm_mail_threads(state.crypto.as_ref(), &mut page.threads);
            json_ok(StatusCode::OK, &page)
        }
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/records/{kind}/{id}/mail",
    params(
        ("kind" = String, Path, description = "contact or company"),
        ("id" = String, Path, description = "Record ID"),
        CrmContactMailQuery,
    ),
    responses(
        (status = 200, body = CrmMailListResponse),
        (status = 404, body = ApiErrorResponse),
    ),
    operation_id = "crmListContactMail"
)]
pub async fn crm_list_contact_mail(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    query: Query<CrmContactMailQuery>,
    headers: HeaderMap,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let Query(query) = query;
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    let resolved_account = match query
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match super::mail::resolve_crm_mail_account_id(&state, raw).await {
            Some(id) => Some(id),
            None => {
                return json_ok(
                    StatusCode::OK,
                    &getrich_core::crm_contracts::CrmMailListResponse {
                        threads: Vec::new(),
                        next_cursor: None,
                        total_count: 0,
                    },
                );
            }
        },
        None => None,
    };
    match store
        .list_contact_mail(
            &session.email,
            &kind,
            &id,
            resolved_account.as_deref(),
            query.search.as_deref(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(25),
        )
        .await
    {
        Ok(mut resp) => {
            super::mail::rewrite_crm_mail_threads(state.crypto.as_ref(), &mut resp.threads);
            json_ok(StatusCode::OK, &resp)
        }
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/records/{kind}/{id}/files",
    params(
        ("kind" = String, Path, description = "contact or company"),
        ("id" = String, Path, description = "Record ID"),
        CrmFileListQuery,
    ),
    responses(
        (status = 200, body = CrmFileListResponse),
        (status = 404, body = ApiErrorResponse),
    ),
    operation_id = "crmListFiles"
)]
pub async fn crm_list_files(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    query: Query<CrmFileListQuery>,
    headers: HeaderMap,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let Query(query) = query;
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .list_files(
            &session.email,
            &kind,
            &id,
            query.search.as_deref(),
            query.channel.as_deref(),
            query.file_type.as_deref(),
            &[],
        )
        .await
    {
        Ok(mut resp) => {
            super::mail::rewrite_crm_mail_files(&state, &mut resp.files).await;
            json_ok(StatusCode::OK, &resp)
        }
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    put,
    path = "/api/account/crm/sources",
    request_body = CrmSaveSourcesRequest,
    responses(
        (status = 200, body = EmptyObject),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 413, body = ApiErrorResponse),
        (status = 415, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse),
    ),
    operation_id = "crmSaveSources"
)]
pub async fn crm_save_sources(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: CrmSaveSourcesRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(&state, &session.email, false).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.save_sources(&session.email, &req).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/classifications",
    request_body = CrmClassificationCreateRequest,
    responses(
        (status = 201, body = CrmClassificationDto),
        (status = 409, body = ApiErrorResponse),
    ),
    operation_id = "crmCreateClassification"
)]
pub async fn crm_create_classification(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmClassificationCreateRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.create_classification(&session.email, &req).await {
        Ok(item) => json_ok(StatusCode::CREATED, &item),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/crm/classifications/{kind}/{id}",
    params(
        ("kind" = String, Path, description = "source or level"),
        ("id" = String, Path, description = "Classification ID"),
    ),
    request_body = CrmClassificationUpdateRequest,
    responses(
        (status = 200, body = CrmClassificationDto),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 400, body = ApiErrorResponse),
    ),
    operation_id = "crmUpdateClassification"
)]
pub async fn crm_update_classification(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_id"),
    };
    let req: CrmClassificationUpdateRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(&state, &session.email, false).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .update_classification(&session.email, &kind, uuid, &req)
        .await
    {
        Ok(item) => json_ok(StatusCode::OK, &item),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/crm/classifications/{kind}/{id}",
    params(
        ("kind" = String, Path, description = "source or level"),
        ("id" = String, Path, description = "Classification ID"),
    ),
    responses(
        (status = 200, body = EmptyObject),
        (status = 409, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
    ),
    operation_id = "crmDeleteClassification"
)]
pub async fn crm_delete_classification(
    State(state): State<Arc<AppState>>,
    Path((kind, id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_id"),
    };
    let store = match catalog_store(&state, &session.email, false).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .delete_classification(&session.email, &kind, uuid)
        .await
    {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/classifications/reorder",
    request_body = CrmClassificationReorderRequest,
    responses(
        (status = 200, body = EmptyObject),
        (status = 400, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
    ),
    operation_id = "crmReorderClassifications"
)]
pub async fn crm_reorder_classifications(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: CrmClassificationReorderRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match catalog_store(&state, &session.email, false).await {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.reorder_classifications(&session.email, &req).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/identities/lookup",
    params(CrmIdentityLookupQuery),
    responses(
        (status = 200, body = CrmIdentityLookupResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmLookupIdentity"
)]
pub async fn crm_lookup_identity(
    State(state): State<Arc<AppState>>,
    query: Result<Query<CrmIdentityLookupQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Ok(query) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let Query(query) = query;
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .lookup_scoped_identity(
            &session.email,
            &query.channel,
            &query.value,
            query.identity_scope.as_deref().unwrap_or_default(),
            query.integration_account_id.as_deref().unwrap_or_default(),
        )
        .await
    {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/identities/resolve",
    request_body = CrmResolveIdentitiesRequest,
    responses(
        (status = 200, body = CrmResolvedIdentities),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 413, body = ApiErrorResponse),
        (status = 415, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmResolveIdentities"
)]
pub async fn crm_resolve_identities(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: CrmResolveIdentitiesRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .resolve_identities(&session.email, &req.identities)
        .await
    {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/identities/link",
    request_body = CrmLinkIdentitiesRequest,
    responses(
        (status = 200, body = CrmLinkIdentitiesResponse),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 413, body = ApiErrorResponse),
        (status = 415, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmLinkIdentities"
)]
pub async fn crm_link_identities(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    if !state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email))
    {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let req: CrmLinkIdentitiesRequest = match parse_json(&headers, &body, 64 * 1024) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let links = match CrmStore::validate_links(&req) {
        Ok(links) => links,
        Err(err) => return map_crm_error(err),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    let chat = crate::chat::service::ChatCoreService::new(&state);
    for id in links.connections() {
        let connection = match chat.get_connection(id).await {
            Ok(connection) => connection,
            Err(err) => return super::chat::map_chat_error(err),
        };
        if let Err(err) =
            crate::chat::routing::resolve_connection_authority(&state, &connection).await
        {
            return super::chat::map_chat_error(err);
        }
    }
    let mail_enabled = state
        .integrations
        .as_ref()
        .is_some_and(|admin| admin.gmail.borrow().as_ref().is_some_and(|cfg| cfg.enabled));
    match store
        .link_identities(&session.email, links, mail_enabled)
        .await
    {
        Ok(result) => json_ok(StatusCode::OK, &result),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/contacts/{id}/identities",
    params(("id" = String, Path, description = "Contact ID")),
    request_body = CrmIdentityInput,
    responses(
        (status = 201, body = CrmIdentityAddResponse),
    ),
    operation_id = "crmAddIdentity"
)]
pub async fn crm_add_identity(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmIdentityInput = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.add_identity(&session.email, &id, &req).await {
        Ok(resp) => json_ok(StatusCode::CREATED, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/crm/contacts/{id}/identities/{identityId}",
    params(
        ("id" = String, Path, description = "Contact ID"),
        ("identityId" = String, Path, description = "Identity ID"),
    ),
    responses(
        (status = 200, body = EmptyObject),
    ),
    operation_id = "crmRemoveIdentity"
)]
pub async fn crm_remove_identity(
    State(state): State<Arc<AppState>>,
    Path((id, identity_id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&identity_id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_identity_id"),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.remove_identity(&session.email, &id, uuid).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/contacts/{id}/identities/{identityId}/primary",
    params(
        ("id" = String, Path, description = "Contact ID"),
        ("identityId" = String, Path, description = "Identity ID"),
    ),
    responses(
        (status = 200, body = EmptyObject),
    ),
    operation_id = "crmSetPrimaryIdentity"
)]
pub async fn crm_set_primary_identity(
    State(state): State<Arc<AppState>>,
    Path((id, identity_id)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&identity_id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_identity_id"),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.set_primary_identity(&session.email, &id, uuid).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/tasks",
    params(CrmTaskListQuery),
    responses(
        (status = 200, body = CrmTaskListResponse),
    ),
    operation_id = "crmListTasks"
)]
pub async fn crm_list_tasks(
    State(state): State<Arc<AppState>>,
    query: Query<CrmTaskListQuery>,
    headers: HeaderMap,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let Query(query) = query;
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store
        .list_tasks_page(
            &session.email,
            query.contact_id.as_deref(),
            query.company_id.as_deref(),
            query.status.as_deref(),
            query.limit.or_else(|| query.cursor.as_ref().map(|_| 50)),
            query.cursor.as_deref(),
        )
        .await
    {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/tasks",
    request_body = CrmTaskCreateRequest,
    responses(
        (status = 201, body = CrmTaskDto),
    ),
    operation_id = "crmCreateTask"
)]
pub async fn crm_create_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmTaskCreateRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.create_task(&session.email, &req).await {
        Ok(task) => json_ok(StatusCode::CREATED, &task),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/crm/tasks/{id}",
    params(("id" = String, Path, description = "Task ID")),
    request_body = CrmTaskPatchRequest,
    responses(
        (status = 200, body = CrmTaskDto),
    ),
    operation_id = "crmPatchTask"
)]
pub async fn crm_patch_task(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_task_id"),
    };
    let req: CrmTaskPatchRequest = match parse_json(&headers, &body, CRM_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.patch_task(&session.email, uuid, &req).await {
        Ok(task) => json_ok(StatusCode::OK, &task),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/crm/tasks/{id}",
    params(("id" = String, Path, description = "Task ID")),
    responses(
        (status = 200, body = EmptyObject),
    ),
    operation_id = "crmDeleteTask"
)]
pub async fn crm_delete_task(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_task_id"),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.delete_task(&session.email, uuid).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/crm/files",
    request_body = CrmFileUploadRequest,
    responses(
        (status = 201, body = CrmFileDto),
    ),
    operation_id = "crmUploadFile"
)]
pub async fn crm_upload_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let req: CrmFileUploadRequest = match parse_json(&headers, &body, CRM_UPLOAD_BODY_LIMIT) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.upload_file(&session.email, &req).await {
        Ok(file) => json_ok(StatusCode::CREATED, &file),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/crm/files/{id}",
    params(("id" = String, Path, description = "File ID")),
    responses(
        (status = 200, body = EmptyObject),
    ),
    operation_id = "crmDeleteFile"
)]
pub async fn crm_delete_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_file_id"),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.delete_file(&session.email, uuid).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_crm_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/crm/files/{id}/content",
    params(("id" = String, Path, description = "CRM file ID")),
    responses(
        (status = 200, description = "Authenticated CRM file bytes with the stored media type",
            content(("application/octet-stream")),
            headers(("Content-Disposition" = String, description = "Inline filename when representable as an HTTP header"))),
        (status = 400, body = ApiErrorResponse),
        (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
        (status = 500, body = ApiErrorResponse),
        (status = 503, body = ApiErrorResponse)
    ),
    operation_id = "crmDownloadFile"
)]
pub async fn crm_download_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_file_id"),
    };
    let store = match require_crm_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.read_file_blob(&session.email, uuid).await {
        Ok((filename, mime_type, bytes)) => {
            let mut res = (StatusCode::OK, bytes).into_response();
            apply_api_headers(res.headers_mut());
            if let Ok(val) = HeaderValue::from_str(&mime_type) {
                res.headers_mut().insert(header::CONTENT_TYPE, val);
            }
            let safe_name = filename.replace('"', "_");
            let disp = format!("inline; filename=\"{safe_name}\"");
            if let Ok(val) = HeaderValue::from_str(&disp) {
                res.headers_mut().insert(header::CONTENT_DISPOSITION, val);
            }
            res
        }
        Err(err) => map_crm_error(err),
    }
}

#[cfg(test)]
mod tests {
    use getrich_core::{
        contracts::{MailContact, MailThread},
        crm_contracts::CrmMailThreadItem,
        crypto::CredentialCrypto,
    };

    #[test]
    fn rewrite_crm_mail_threads_masks_raw_grant_id() {
        let crypto = CredentialCrypto::from_encoded(&"A".repeat(43)).expect("valid test key");
        let raw_grant = "gmail:user@example.test:grant-123";
        let make_item = || CrmMailThreadItem {
            account_id: raw_grant.to_owned(),
            thread: MailThread {
                id: "thread-1".to_owned(),
                subject: "Subj".to_owned(),
                unread: false,
                starred: false,
                snippet: String::new(),
                participants: vec![MailContact {
                    name: "User".to_owned(),
                    email: "user@example.test".to_owned(),
                }],
                representative_from: None,
                representative_to: None,
                has_attachments: false,
                timestamp: None,
                count: Some(1),
                tracking: None,
                tracking_opened_at: None,
                tracking_message_id: None,
                original_thread_ids: None,
                conversation_id: None,
                is_merged: None,
                provider_thread_count: None,
                custom_subject: None,
            },
        };

        let mut with_crypto = vec![make_item()];
        super::super::mail::rewrite_crm_mail_threads(Some(&crypto), &mut with_crypto);
        assert_ne!(with_crypto[0].account_id, raw_grant);
        assert_eq!(
            with_crypto[0].account_id,
            crate::gmail_mail_ops::gmail_account_opaque_id(Some(&crypto), raw_grant)
        );

        let mut without_crypto = vec![make_item()];
        super::super::mail::rewrite_crm_mail_threads(None, &mut without_crypto);
        assert_ne!(without_crypto[0].account_id, raw_grant);
        assert_eq!(
            without_crypto[0].account_id,
            crate::gmail_mail_ops::gmail_account_opaque_id(None, raw_grant)
        );
    }
}
