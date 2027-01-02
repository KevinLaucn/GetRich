use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use getrich_core::contracts::ApiErrorResponse;
use getrich_core::task_contracts::{
    AddTaskNoteRequest, BatchTaskLinksLookupRequest, BatchTaskLinksLookupResponse,
    CreateTaskLinkInput, CreateTaskRequest, TaskActivityListResponse, TaskActivityRecord,
    TaskListResponse, TaskOriginType, TaskPriority, TaskRecord, TaskStatus, TaskSummaryResponse,
    UpdateTaskRequest, UpdateTaskStatusRequest, UpsertTaskReminderInput,
};
use getrich_db::tasks::{TaskListFilter, TaskStore, TaskStoreError};
use serde::Deserialize;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::routes::account::{require_auth_and_origin, require_auth_and_origin_with_query};
use crate::routes::{json_error, json_ok};
use crate::state::AppState;

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TasksListQuery {
    pub search: Option<String>,
    pub status: Option<TaskStatus>,
    pub open_only: Option<bool>,
    pub due_today: Option<bool>,
    pub overdue: Option<bool>,
    pub assignee: Option<String>,
    pub priority: Option<TaskPriority>,
    pub origin_type: Option<TaskOriginType>,
    pub customer_ref: Option<String>,
    pub mail_thread_ref: Option<String>,
    pub chat_conversation_ref: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
    pub tz_offset_minutes: Option<i32>,
}

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TasksSummaryQuery {
    pub tz_offset_minutes: Option<i32>,
}

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskActivitiesQuery {
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

fn require_task_store(state: &AppState) -> Result<TaskStore, Response> {
    state
        .tasks
        .clone()
        .ok_or_else(|| json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable"))
}

fn map_task_error(err: TaskStoreError) -> Response {
    match err {
        TaskStoreError::Validation(msg) => json_error(StatusCode::BAD_REQUEST, &msg),
        TaskStoreError::NotFound => json_error(StatusCode::NOT_FOUND, "task_not_found"),
        TaskStoreError::Conflict(msg) => json_error(StatusCode::CONFLICT, &msg),
        TaskStoreError::Db(db_err) => {
            tracing::warn!(error = %db_err, "task store database error");
            json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
        }
    }
}

fn parse_uuid(raw: &str, label: &str) -> Result<Uuid, Response> {
    Uuid::parse_str(raw.trim())
        .map_err(|_| json_error(StatusCode::BAD_REQUEST, &format!("invalid_{label}_id")))
}

#[utoipa::path(
    get,
    path = "/api/account/tasks",
    operation_id = "tasksList",
    params(TasksListQuery),
    responses(
        (status = 200, description = "任务列表", body = TaskListResponse),
        (status = 401, description = "未登录", body = ApiErrorResponse),
        (status = 503, description = "服务不可用", body = ApiErrorResponse)
    )
)]
pub async fn list_tasks(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<TasksListQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    let filter = TaskListFilter {
        search: query.search,
        status: query.status,
        open_only: query.open_only.unwrap_or(false),
        due_today: query.due_today.unwrap_or(false),
        overdue: query.overdue.unwrap_or(false),
        assignee: query.assignee,
        priority: query.priority,
        origin_type: query.origin_type,
        customer_ref: query.customer_ref,
        mail_thread_ref: query.mail_thread_ref,
        chat_conversation_ref: query.chat_conversation_ref,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(40),
        tz_offset_minutes: query.tz_offset_minutes.unwrap_or(480),
        ..Default::default()
    };

    match store.list_tasks(&session.email, &filter).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/tasks/summary",
    operation_id = "tasksSummary",
    params(TasksSummaryQuery),
    responses(
        (status = 200, description = "任务统计摘要", body = TaskSummaryResponse),
        (status = 401, description = "未登录", body = ApiErrorResponse)
    )
)]
pub async fn get_tasks_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<TasksSummaryQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    match store
        .summary(&session.email, query.tz_offset_minutes.unwrap_or(480))
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/tasks/{taskId}",
    operation_id = "tasksGet",
    params(("taskId" = String, Path, description = "任务 ID")),
    responses(
        (status = 200, description = "任务详情", body = TaskRecord),
        (status = 404, description = "未找到", body = ApiErrorResponse)
    )
)]
pub async fn get_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.get_task(&session.email, task_id).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/tasks",
    operation_id = "tasksCreate",
    request_body = CreateTaskRequest,
    responses(
        (status = 201, description = "创建任务", body = TaskRecord),
        (status = 400, description = "参数错误", body = ApiErrorResponse)
    )
)]
pub async fn create_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<CreateTaskRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    if payload.origin_type == Some(TaskOriginType::Routine)
        || payload
            .idempotency_key
            .as_deref()
            .is_some_and(|k| k.trim().starts_with("routine:"))
    {
        return json_error(StatusCode::BAD_REQUEST, "reserved_task_origin");
    }
    match store.create_task(&session.email, &payload).await {
        Ok(res) => json_ok(StatusCode::CREATED, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/tasks/{taskId}",
    operation_id = "tasksUpdate",
    params(("taskId" = String, Path, description = "任务 ID")),
    request_body = UpdateTaskRequest,
    responses(
        (status = 200, description = "更新任务", body = TaskRecord),
        (status = 409, description = "版本冲突", body = ApiErrorResponse)
    )
)]
pub async fn update_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
    Json(payload): Json<UpdateTaskRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.update_task(&session.email, task_id, &payload).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/tasks/{taskId}/status",
    operation_id = "tasksUpdateStatus",
    params(("taskId" = String, Path, description = "任务 ID")),
    request_body = UpdateTaskStatusRequest,
    responses(
        (status = 200, description = "更新任务状态", body = TaskRecord),
        (status = 409, description = "版本冲突", body = ApiErrorResponse)
    )
)]
pub async fn update_task_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
    Json(payload): Json<UpdateTaskStatusRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.update_status(&session.email, task_id, &payload).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/tasks/{taskId}/notes",
    operation_id = "tasksAddNote",
    params(("taskId" = String, Path, description = "任务 ID")),
    request_body = AddTaskNoteRequest,
    responses(
        (status = 201, description = "添加任务记录", body = TaskActivityRecord)
    )
)]
pub async fn add_task_note(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
    Json(payload): Json<AddTaskNoteRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.add_note(&session.email, task_id, &payload).await {
        Ok(res) => json_ok(StatusCode::CREATED, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/tasks/{taskId}/activities",
    operation_id = "tasksListActivities",
    params(
        ("taskId" = String, Path, description = "任务 ID"),
        TaskActivitiesQuery
    ),
    responses(
        (status = 200, description = "任务活动记录", body = TaskActivityListResponse)
    )
)]
pub async fn list_task_activities(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(task_id_raw): Path<String>,
    query: Query<TaskActivitiesQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store
        .list_activities(
            &session.email,
            task_id,
            query.cursor.as_deref(),
            query.limit.unwrap_or(30),
        )
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/tasks/{taskId}/links",
    operation_id = "tasksAddLink",
    params(("taskId" = String, Path, description = "任务 ID")),
    request_body = CreateTaskLinkInput,
    responses(
        (status = 200, description = "新增业务关联", body = TaskRecord)
    )
)]
pub async fn add_task_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
    Json(payload): Json<CreateTaskLinkInput>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.add_link(&session.email, task_id, &payload).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/tasks/{taskId}/links/{linkId}",
    operation_id = "tasksRemoveLink",
    params(
        ("taskId" = String, Path, description = "任务 ID"),
        ("linkId" = String, Path, description = "关联 ID")
    ),
    responses(
        (status = 200, description = "解除业务关联", body = TaskRecord)
    )
)]
pub async fn remove_task_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path((task_id_raw, link_id_raw)): Path<(String, String)>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let link_id = match parse_uuid(&link_id_raw, "link") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.remove_link(&session.email, task_id, link_id).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    put,
    path = "/api/account/tasks/{taskId}/reminder",
    operation_id = "tasksUpsertReminder",
    params(("taskId" = String, Path, description = "任务 ID")),
    request_body = UpsertTaskReminderInput,
    responses(
        (status = 200, description = "设置任务提醒", body = TaskRecord)
    )
)]
pub async fn upsert_task_reminder(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
    Json(payload): Json<UpsertTaskReminderInput>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PUT", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store
        .upsert_reminder(&session.email, task_id, &payload)
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/tasks/{taskId}/reminder",
    operation_id = "tasksDeleteReminder",
    params(("taskId" = String, Path, description = "任务 ID")),
    responses(
        (status = 200, description = "取消任务提醒", body = TaskRecord)
    )
)]
pub async fn delete_task_reminder(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(task_id_raw): Path<String>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let task_id = match parse_uuid(&task_id_raw, "task") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    match store.delete_reminder(&session.email, task_id).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/tasks/links/lookup",
    operation_id = "tasksBatchLookupLinks",
    request_body = BatchTaskLinksLookupRequest,
    responses(
        (status = 200, description = "批量查询关联任务", body = BatchTaskLinksLookupResponse)
    )
)]
pub async fn batch_lookup_task_links(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<BatchTaskLinksLookupRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_task_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    match store.batch_lookup_links(&session.email, &payload).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => map_task_error(err),
    }
}

pub fn into_response_unit() -> impl IntoResponse {
    StatusCode::NO_CONTENT
}
