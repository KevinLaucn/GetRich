use super::{
    account::{require_auth_and_origin, require_auth_and_origin_with_query},
    json_error, json_ok,
};
use crate::state::AppState;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
    routing::post,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use getrich_core::{contracts::ApiErrorResponse, crypto::CredentialCrypto, routines::*};
use getrich_db::{routines::HistoryFilter, tasks::TaskStoreError as Error};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use std::sync::Arc;
use utoipa::IntoParams;
use uuid::Uuid;

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryQuery {
    pub rule_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub before: Option<DateTime<Utc>>,
}

fn respond<T: Serialize>(result: Result<T, Error>) -> Response {
    match result {
        Ok(data) => json_ok(StatusCode::OK, &data),
        Err(Error::Validation(message)) => json_error(StatusCode::BAD_REQUEST, &message),
        Err(Error::Conflict(message)) => json_error(StatusCode::CONFLICT, &message),
        Err(Error::NotFound) => json_error(StatusCode::NOT_FOUND, "routine_not_found"),
        Err(Error::Db(_)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "routine_store_failed"),
    }
}

fn sample(raw: &str) -> Result<Value, Error> {
    if raw.len() > 65536 {
        return Err(Error::Validation("样本不能超过 64 KiB".into()));
    }
    let value = serde_json::from_str(raw)
        .map_err(|_| Error::Validation("请填写有效的 JSON 样本".into()))?;
    with_default_date(value).ok_or_else(|| Error::Validation("样本必须是 JSON 对象".into()))
}

fn with_default_date(mut value: Value) -> Option<Value> {
    value
        .as_object_mut()?
        .entry("date")
        .or_insert_with(|| Value::String(Utc::now().date_naive().to_string()));
    Some(value)
}

#[utoipa::path(
    get,path="/api/account/routines",operation_id="routinesList",
    responses(
        (status=200,description="成功",body=RoutineListResponse),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn list(State(state): State<Arc<AppState>>, headers: HeaderMap, uri: Uri) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    respond(store.list_routines(&session.email).await)
}

#[utoipa::path(
    post,path="/api/account/routines",operation_id="routinesSave",
    request_body=RoutineSave,
    responses(
        (status=200,description="成功",body=RoutineRecord),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn save(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<RoutineSave>,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    if payload.publish {
        if let Err(message) = validate(&payload.definition) {
            return respond::<()>(Err(Error::Validation(message)));
        }
        for (index, node) in payload.definition.nodes.iter().enumerate() {
            if node.kind == RoutineNodeKind::Script
                && let Err(message) = crate::routine_script::run(
                    node.code.as_deref().unwrap_or_default(),
                    &serde_json::json!({}),
                    true,
                )
                .await
            {
                return respond::<()>(Err(Error::Validation(format!(
                    "第 {} 步，{message}",
                    index + 1
                ))));
            }
        }
    }
    respond(store.save_routine(&session.email, payload).await)
}

#[utoipa::path(
    get,path="/api/account/routines/history",operation_id="routinesHistory",
    params(HistoryQuery),
    responses(
        (status=200,description="成功",body=RoutineHistory),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn history(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<HistoryQuery>,
) -> Response {
    let (_, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    respond(
        store
            .routine_history(
                &session.email,
                HistoryFilter {
                    rule_id: query.rule_id,
                    task_id: query.task_id,
                    before: query.before,
                    run_id: None,
                },
            )
            .await,
    )
}

#[utoipa::path(
    post,path="/api/account/routines/preview",operation_id="routinesPreview",
    request_body=RoutinePreviewRequest,
    responses(
        (status=200,description="成功",body=RoutinePreview),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn preview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<RoutinePreviewRequest>,
) -> Response {
    let (_, _session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let input = match sample(&payload.sample) {
        Ok(value) => value,
        Err(error) => return respond::<()>(Err(error)),
    };
    respond(
        dry_run(&payload.definition, input, crate::routines::script)
            .await
            .map_err(Error::Validation),
    )
}

#[utoipa::path(
    post,path="/api/account/routines/{id}/run",operation_id="routinesRun",
    params(("id"=Uuid,Path)),request_body=RoutineStart,
    responses(
        (status=200,description="成功",body=RoutineRun),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn run(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<Uuid>,
    Json(payload): Json<RoutineStart>,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    let input = match sample(&payload.sample) {
        Ok(v) => v,
        Err(e) => return respond::<RoutineRun>(Err(e)),
    };
    respond(
        store
            .start_routine(
                &session.email,
                id,
                payload.request_id,
                payload.published_revision,
                input,
            )
            .await,
    )
}

#[utoipa::path(
    post,path="/api/account/routines/{id}/toggle",operation_id="routinesToggle",
    params(("id"=Uuid,Path)),request_body=RoutineToggle,
    responses(
        (status=200,description="成功",body=RoutineRecord),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn toggle(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<Uuid>,
    Json(payload): Json<RoutineToggle>,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    respond(store.toggle_routine(&session.email, id, payload).await)
}

#[utoipa::path(
    post,path="/api/account/routines/{runId}/retry",operation_id="routinesRetry",
    params(("runId"=Uuid,Path)),
    responses(
        (status=200,description="成功",body=RoutineRun),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn retry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<Uuid>,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    respond(store.retry_routine(&session.email, id).await)
}

#[utoipa::path(
    post,path="/api/account/routines/{id}/rotate-key",operation_id="routinesRotateKey",
    params(("id"=Uuid,Path)),
    responses(
        (status=200,description="成功",body=RoutineKey),
        (status=400,description="参数无效",body=ApiErrorResponse),
        (status=401,description="未登录",body=ApiErrorResponse),
        (status=404,description="未找到",body=ApiErrorResponse),
        (status=409,description="版本或运行状态冲突",body=ApiErrorResponse)
    )
)]
pub async fn rotate_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<Uuid>,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(store) = &state.tasks else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "tasks_unavailable");
    };
    let Some(crypto) = &state.crypto else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "credentials_unavailable");
    };
    let mut response = respond(
        store
            .rotate_routine_nonce(&session.email, id)
            .await
            .map(|nonce| RoutineKey {
                path: format!("/webhooks/routines/{id}"),
                secret: format!("whsec_{}", STANDARD.encode(webhook_key(crypto, id, nonce))),
            }),
    );
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

pub(super) fn webhooks() -> Router<Arc<AppState>> {
    Router::new()
        .route("/webhooks/routines/{id}", post(receive))
        .layer(DefaultBodyLimit::max(65536))
}

// Purpose-separated key derivation. Only the random rotation nonce is stored.
fn webhook_key(crypto: &CredentialCrypto, id: Uuid, nonce: Uuid) -> Vec<u8> {
    hex::decode(crypto.stable_id("routine-webhook-v1", &[&id.to_string(), &nonce.to_string()]))
        .expect("stable ID is hex")
}

fn verified_event<'a>(headers: &'a HeaderMap, body: &[u8], key: &[u8]) -> Option<&'a str> {
    let event = headers.get("webhook-id")?.to_str().ok()?;
    let timestamp = headers.get("webhook-timestamp")?.to_str().ok()?;
    if event.is_empty()
        || event.len() > 256
        || event.contains('.')
        || Utc::now()
            .timestamp()
            .abs_diff(timestamp.parse::<i64>().ok()?)
            > 300
    {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(format!("{event}.{timestamp}.").as_bytes());
    mac.update(body);
    headers
        .get("webhook-signature")?
        .to_str()
        .ok()?
        .split_ascii_whitespace()
        .filter_map(|token| STANDARD.decode(token.strip_prefix("v1,")?).ok())
        .any(|signature| mac.clone().verify_slice(&signature).is_ok())
        .then_some(event)
}

async fn receive(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (Some(store), Some(crypto)) = (&state.tasks, &state.crypto) else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "routine_unavailable");
    };
    let denied = || json_error(StatusCode::UNAUTHORIZED, "invalid_webhook");
    let nonce = match store.webhook_owner(id).await {
        Ok((owner, n))
            if state
                .sessions
                .as_ref()
                .is_some_and(|s| s.allows_account(&owner)) =>
        {
            n
        }
        Ok(_) => return denied(),
        Err(Error::NotFound) => return denied(),
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "routine_unavailable"),
    };
    let Some(event) = verified_event(&headers, &body, &webhook_key(crypto, id, nonce)) else {
        return denied();
    };
    let Some(input) = serde_json::from_slice(&body)
        .ok()
        .and_then(with_default_date)
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_event");
    };
    match store.webhook_routine(id, nonce, event, input).await {
        Ok(run) => json_ok(StatusCode::ACCEPTED, &serde_json::json!({"runId":run})),
        Err(Error::NotFound) => denied(),
        Err(_) => json_error(StatusCode::SERVICE_UNAVAILABLE, "routine_unavailable"),
    }
}
