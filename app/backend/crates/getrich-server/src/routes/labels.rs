use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use getrich_core::contracts::{ApiErrorResponse, EmptyObject};
use getrich_core::label_contracts::{
    LabelEntityType, WorkspaceLabelAssignmentSetRequest, WorkspaceLabelAssignmentsItem,
    WorkspaceLabelAssignmentsResponse, WorkspaceLabelCreateRequest, WorkspaceLabelDto,
    WorkspaceLabelListResponse, WorkspaceLabelReorderRequest, WorkspaceLabelUpdateRequest,
};
use getrich_db::labels::{LabelError, WorkspaceLabelStore};
use serde::Deserialize;
use std::sync::Arc;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::routes::account::{require_auth_and_origin, require_auth_and_origin_with_query};
use crate::routes::{is_json_content_type, json_error, json_ok};
use crate::state::AppState;

const LABEL_BODY_LIMIT: usize = 64 * 1024;

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LabelAssignmentsQuery {
    pub entity_type: String,
    pub entity_refs: String,
}

fn require_label_store(state: &AppState) -> Result<WorkspaceLabelStore, Response> {
    state.label_store().ok_or_else(|| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "labels_database_unavailable",
        )
    })
}

fn map_label_error(err: LabelError) -> Response {
    match err {
        LabelError::NotFound => json_error(StatusCode::NOT_FOUND, "not_found"),
        LabelError::Conflict(code) => json_error(StatusCode::CONFLICT, &code),
        LabelError::InvalidInput(code) => json_error(StatusCode::BAD_REQUEST, &code),
        LabelError::Db(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "labels_storage_error"),
    }
}

fn parse_json<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<T, Response> {
    if !is_json_content_type(headers) {
        return Err(json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_content_type",
        ));
    }
    if body.len() > LABEL_BODY_LIMIT {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
        ));
    }
    serde_json::from_slice(body).map_err(|_| json_error(StatusCode::BAD_REQUEST, "invalid_json"))
}

#[utoipa::path(
    get,
    path = "/api/account/labels",
    responses(
        (status = 200, body = WorkspaceLabelListResponse),
    ),
    operation_id = "workspaceListLabels"
)]
pub async fn list_labels(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.list_labels().await {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/labels",
    request_body = WorkspaceLabelCreateRequest,
    responses(
        (status = 201, body = WorkspaceLabelDto),
        (status = 409, body = ApiErrorResponse),
    ),
    operation_id = "workspaceCreateLabel"
)]
pub async fn create_label(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: WorkspaceLabelCreateRequest = match parse_json(&headers, &body) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.create_label(&req).await {
        Ok(item) => json_ok(StatusCode::CREATED, &item),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/labels/{id}",
    params(("id" = String, Path, description = "Label ID")),
    request_body = WorkspaceLabelUpdateRequest,
    responses(
        (status = 200, body = WorkspaceLabelDto),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
    ),
    operation_id = "workspaceUpdateLabel"
)]
pub async fn update_label(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_id"),
    };
    let req: WorkspaceLabelUpdateRequest = match parse_json(&headers, &body) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.update_label(uuid, &req).await {
        Ok(item) => json_ok(StatusCode::OK, &item),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/labels/{id}",
    params(("id" = String, Path, description = "Label ID")),
    responses(
        (status = 200, body = EmptyObject),
        (status = 404, body = ApiErrorResponse),
        (status = 409, body = ApiErrorResponse),
    ),
    operation_id = "workspaceDeleteLabel"
)]
pub async fn delete_label(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let uuid = match Uuid::parse_str(&id) {
        Ok(u) => u,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_id"),
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.delete_label(uuid).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/labels/reorder",
    request_body = WorkspaceLabelReorderRequest,
    responses(
        (status = 200, body = EmptyObject),
    ),
    operation_id = "workspaceReorderLabels"
)]
pub async fn reorder_labels(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: WorkspaceLabelReorderRequest = match parse_json(&headers, &body) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.reorder_labels(&req).await {
        Ok(()) => json_ok(StatusCode::OK, &EmptyObject {}),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/labels/assignments",
    params(LabelAssignmentsQuery),
    responses(
        (status = 200, body = WorkspaceLabelAssignmentsResponse),
    ),
    operation_id = "workspaceListLabelAssignments"
)]
pub async fn list_label_assignments(
    State(state): State<Arc<AppState>>,
    query: Query<LabelAssignmentsQuery>,
    headers: HeaderMap,
) -> Response {
    let (_, _, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(res) => return res,
        };
    let Query(query) = query;
    let Some(entity_type) = LabelEntityType::parse(&query.entity_type) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_entity_type");
    };
    let refs: Vec<String> = query
        .entity_refs
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.list_assignments(entity_type, &refs).await {
        Ok(resp) => json_ok(StatusCode::OK, &resp),
        Err(err) => map_label_error(err),
    }
}

#[utoipa::path(
    put,
    path = "/api/account/labels/assignments",
    request_body = WorkspaceLabelAssignmentSetRequest,
    responses(
        (status = 200, body = WorkspaceLabelAssignmentsItem),
    ),
    operation_id = "workspaceSetLabelAssignments"
)]
pub async fn set_label_assignments(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, _, _, _) = match require_auth_and_origin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let req: WorkspaceLabelAssignmentSetRequest = match parse_json(&headers, &body) {
        Ok(r) => r,
        Err(res) => return res,
    };
    let store = match require_label_store(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };
    match store.set_assignments(&req).await {
        Ok(item) => json_ok(StatusCode::OK, &item),
        Err(err) => map_label_error(err),
    }
}
