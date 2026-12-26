use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::StreamExt;
use getrich_agent::provider::AgentContextMessage;
use getrich_agent::runtime::AgentRunInput;
use getrich_core::agent::{
    AgentEvent, AgentMessageListResponse, AgentModelsResponse, AgentPreferencesPatch,
    AgentProvidersResponse, AgentRunStatus, AgentSessionListResponse, AgentSessionRecord,
    CODEX_PROVIDER_ID, CancelAgentRunResponse, CreateAgentSessionRequest, StartAgentRunRequest,
    UsageInfo,
};
use getrich_core::contracts::ApiErrorResponse;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::routes::account::{require_auth_and_origin, require_auth_and_origin_with_query};
use crate::routes::{json_error, json_ok};
use crate::state::AppState;

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentModelsQuery {
    pub provider_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentSessionsQuery {
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentMessagesQuery {
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

fn require_agent_store(state: &AppState) -> Result<getrich_db::agent::AgentStore, Response> {
    state
        .agent_store
        .clone()
        .ok_or_else(|| json_error(StatusCode::SERVICE_UNAVAILABLE, "agent_store_unavailable"))
}

fn parse_uuid(raw: &str, label: &str) -> Result<Uuid, Response> {
    Uuid::parse_str(raw.trim())
        .map_err(|_| json_error(StatusCode::BAD_REQUEST, &format!("invalid_{label}_id")))
}

#[utoipa::path(
    get,
    path = "/api/account/agent/providers",
    operation_id = "agentProvidersList",
    responses(
        (status = 200, description = "可用 AI 供应商列表", body = AgentProvidersResponse)
    )
)]
pub async fn list_providers(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let items = state.agent_runtime.health(&session.email).await;
    json_ok(StatusCode::OK, &AgentProvidersResponse { items })
}

#[utoipa::path(
    get,
    path = "/api/account/agent/models",
    operation_id = "agentModelsList",
    params(AgentModelsQuery),
    responses(
        (status = 200, description = "可用模型目录", body = AgentModelsResponse)
    )
)]
pub async fn list_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<AgentModelsQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    match state
        .agent_runtime
        .models(&session.email, query.provider_id.as_deref())
        .await
    {
        Ok(items) => json_ok(StatusCode::OK, &AgentModelsResponse { items }),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &err.to_string()),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/agent/preferences",
    operation_id = "agentPreferencesRead",
    responses(
        (status = 200, description = "Agent 偏好配置", body = getrich_core::agent::AgentPreferences)
    )
)]
pub async fn get_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    match store.read_preferences(&session.email).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "agent_prefs_read_failed"),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/agent/preferences",
    operation_id = "agentPreferencesUpdate",
    request_body = AgentPreferencesPatch,
    responses(
        (status = 200, description = "更新 Agent 偏好配置", body = getrich_core::agent::AgentPreferences)
    )
)]
pub async fn patch_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<AgentPreferencesPatch>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    match store.update_preferences(&session.email, &payload).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_prefs_update_failed",
        ),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/agent/sessions",
    operation_id = "agentSessionsList",
    params(AgentSessionsQuery),
    responses(
        (status = 200, description = "Agent 会话列表", body = AgentSessionListResponse)
    )
)]
pub async fn list_sessions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<AgentSessionsQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    match store
        .list_sessions(
            &session.email,
            query.cursor.as_deref(),
            query.limit.unwrap_or(40),
        )
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(getrich_db::pool::DbError::InvalidInput(_)) => {
            json_error(StatusCode::BAD_REQUEST, "invalid_agent_session_cursor")
        }
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_sessions_list_failed",
        ),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/agent/sessions",
    operation_id = "agentSessionsCreate",
    request_body = CreateAgentSessionRequest,
    responses(
        (status = 201, description = "创建新对话", body = AgentSessionRecord)
    )
)]
pub async fn create_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<CreateAgentSessionRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let prefs = store.read_preferences(&session.email).await.ok();
    let fallback_provider = prefs
        .as_ref()
        .and_then(|p| p.default_provider_id.as_deref())
        .unwrap_or(CODEX_PROVIDER_ID);
    let fallback_model = prefs
        .as_ref()
        .and_then(|p| p.default_model_id.as_deref())
        .unwrap_or("gpt-5.3-codex");

    match store
        .create_session(&session.email, &payload, fallback_provider, fallback_model)
        .await
    {
        Ok(created) => json_ok(StatusCode::CREATED, &created),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_session_create_failed",
        ),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/agent/sessions/{sessionId}",
    operation_id = "agentSessionsGet",
    params(("sessionId" = String, Path, description = "会话 ID")),
    responses(
        (status = 200, description = "会话详情", body = AgentSessionRecord),
        (status = 404, description = "未找到", body = ApiErrorResponse)
    )
)]
pub async fn get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(session_id_raw): Path<String>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let session_id = match parse_uuid(&session_id_raw, "session") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.get_session(&session.email, session_id).await {
        Ok(Some((rec, _))) => json_ok(StatusCode::OK, &rec),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "session_not_found"),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_session_get_failed",
        ),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/agent/sessions/{sessionId}",
    operation_id = "agentSessionsDelete",
    params(("sessionId" = String, Path, description = "会话 ID")),
    responses(
        (status = 200, description = "删除会话", body = CancelAgentRunResponse)
    )
)]
pub async fn delete_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(session_id_raw): Path<String>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let session_id = match parse_uuid(&session_id_raw, "session") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.delete_session(&session.email, session_id).await {
        Ok(true) => json_ok(
            StatusCode::OK,
            &CancelAgentRunResponse {
                run_id: session_id,
                status: AgentRunStatus::Cancelled,
                cancelled: true,
            },
        ),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "session_not_found"),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_session_delete_failed",
        ),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/agent/sessions/{sessionId}/messages",
    operation_id = "agentMessagesList",
    params(
        ("sessionId" = String, Path, description = "会话 ID"),
        AgentMessagesQuery
    ),
    responses(
        (status = 200, description = "会话消息列表", body = AgentMessageListResponse)
    )
)]
pub async fn list_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(session_id_raw): Path<String>,
    query: Query<AgentMessagesQuery>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let Query(query) = query;
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let session_id = match parse_uuid(&session_id_raw, "session") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let cursor = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match raw.parse::<i64>() {
            Ok(seq) if seq > 0 => Some(seq),
            _ => return json_error(StatusCode::BAD_REQUEST, "invalid_cursor"),
        },
        None => None,
    };
    match store
        .list_messages(
            &session.email,
            session_id,
            cursor,
            query.limit.unwrap_or(100),
        )
        .await
    {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "agent_messages_list_failed",
        ),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/agent/runs",
    operation_id = "agentRunsStream",
    request_body = StartAgentRunRequest,
    responses(
        (status = 200, description = "SSE 流式执行", body = AgentEvent, content_type = "text/event-stream"),
        (status = 400, description = "参数错误", body = ApiErrorResponse),
        (status = 409, description = "并发冲突", body = ApiErrorResponse)
    )
)]
pub async fn start_run_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<StartAgentRunRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let subject = session.email.clone();
    let prefs = store.read_preferences(&subject).await.ok();

    let default_provider = prefs
        .as_ref()
        .and_then(|p| p.default_provider_id.as_deref())
        .unwrap_or(CODEX_PROVIDER_ID)
        .to_string();
    let default_model = prefs
        .as_ref()
        .and_then(|p| p.default_model_id.as_deref())
        .unwrap_or("gpt-5.3-codex")
        .to_string();

    let provider_id = payload
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_provider)
        .to_string();
    let model_id = payload
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_model)
        .to_string();
    let reasoning_effort = payload
        .reasoning_effort
        .or_else(|| prefs.as_ref().and_then(|p| p.default_reasoning_effort));

    let (session_id, provider_session_ref) = if let Some(sid) = payload.session_id {
        match store.get_session(&subject, sid).await {
            Ok(Some((rec, p_ref))) => {
                let compatible_ref = if rec.provider_id == provider_id {
                    p_ref
                } else {
                    None
                };
                let _ = store
                    .update_session_provider_ref(&subject, sid, &provider_id, &model_id, None)
                    .await;
                (sid, compatible_ref)
            }
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "session_not_found"),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "session_read_failed"),
        }
    } else {
        let create_req = CreateAgentSessionRequest {
            title: None,
            purpose: payload.purpose.clone(),
            provider_id: Some(provider_id.clone()),
            model_id: Some(model_id.clone()),
            reasoning_effort,
            route_context: payload.route_context.clone(),
        };
        match store
            .create_session(&subject, &create_req, &provider_id, &model_id)
            .await
        {
            Ok(created) => (created.id, None),
            Err(_) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "session_create_failed");
            }
        }
    };

    let history_records = store
        .list_recent_context_messages(&subject, session_id, 40)
        .await
        .unwrap_or_default();
    let history: Vec<AgentContextMessage> = history_records
        .into_iter()
        .filter(|m| !m.content.trim().is_empty())
        .map(|m| AgentContextMessage {
            role: m.role,
            content: m.content,
        })
        .collect();

    let purpose = payload
        .purpose
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("assistant")
        .to_string();

    let (run_id, message_id) = match store
        .begin_turn(
            &subject,
            session_id,
            &provider_id,
            &model_id,
            &purpose,
            &payload.prompt,
            payload.client_request_id.as_deref(),
        )
        .await
    {
        Ok(ids) => ids,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "agent_turn_begin_failed"),
    };

    let system_instructions = match payload.page_context_summary.as_deref() {
        Some(ctx) if !ctx.trim().is_empty() => Some(format!(
            "你是 GetRich（搞钱办）的业务 AI 助手（掌柜助手）。当前工作区页面上下文：{ctx}。请直接、准确、专业地用中文回复用户。"
        )),
        _ => Some(
            "你是 GetRich（搞钱办）的业务 AI 助手（掌柜助手）。请直接、准确、专业地用中文回复用户。"
                .to_string(),
        ),
    };

    let stream = match state
        .agent_runtime
        .stream(AgentRunInput {
            run_id,
            session_id,
            message_id,
            account_subject: subject.clone(),
            provider_id,
            model_id,
            reasoning_effort,
            prompt: payload.prompt,
            system_instructions,
            history,
            provider_session_ref,
        })
        .await
    {
        Ok(s) => s,
        Err(err) => {
            let _ = store
                .finalize_turn(
                    &subject,
                    run_id,
                    message_id,
                    session_id,
                    AgentRunStatus::Failed,
                    "",
                    &UsageInfo::default(),
                    Some(err.code()),
                    Some(&err.to_string()),
                )
                .await;
            let status = match err {
                getrich_agent::error::AgentError::SessionBusy
                | getrich_agent::error::AgentError::ProviderDisabled(_) => StatusCode::CONFLICT,
                getrich_agent::error::AgentError::InvalidRequest(_) => StatusCode::BAD_REQUEST,
                getrich_agent::error::AgentError::ConcurrencyLimit => StatusCode::TOO_MANY_REQUESTS,
                _ => StatusCode::BAD_GATEWAY,
            };
            return json_error(status, &err.to_string());
        }
    };

    let (sse_tx, sse_rx) = mpsc::channel::<Result<Event, Infallible>>(64);
    let agent_runtime = Arc::clone(&state.agent_runtime);

    tokio::spawn(async move {
        let mut stream = stream;
        let mut full_content = String::new();
        let mut usage = UsageInfo::default();
        let mut final_status = AgentRunStatus::Completed;
        let mut err_code: Option<String> = None;
        let mut err_msg: Option<String> = None;

        while let Some(item) = stream.next().await {
            match item {
                Ok(ev) => {
                    match &ev {
                        AgentEvent::TextDelta { text, .. } => full_content.push_str(text),
                        AgentEvent::UsageUpdated { usage: u, .. } => usage = u.clone(),
                        AgentEvent::Cancelled { .. } => final_status = AgentRunStatus::Cancelled,
                        AgentEvent::Failed { error, .. } => {
                            final_status = AgentRunStatus::Failed;
                            err_code = Some(error.code.clone());
                            err_msg = Some(error.message.clone());
                        }
                        AgentEvent::Completed { .. } => final_status = AgentRunStatus::Completed,
                        _ => {}
                    }
                    if let Ok(json_str) = serde_json::to_string(&ev)
                        && sse_tx
                            .send(Ok(Event::default().data(json_str)))
                            .await
                            .is_err()
                    {
                        agent_runtime.cancel(run_id);
                        final_status = AgentRunStatus::Cancelled;
                        break;
                    }
                }
                Err(err) => {
                    final_status = AgentRunStatus::Failed;
                    err_code = Some(err.code().to_string());
                    err_msg = Some(err.to_string());
                    break;
                }
            }
        }

        let _ = store
            .finalize_turn(
                &subject,
                run_id,
                message_id,
                session_id,
                final_status,
                &full_content,
                &usage,
                err_code.as_deref(),
                err_msg.as_deref(),
            )
            .await;
    });

    let sse = Sse::new(ReceiverStream::new(sse_rx))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)));
    axum::response::IntoResponse::into_response(sse)
}

#[utoipa::path(
    post,
    path = "/api/account/agent/runs/{runId}/cancel",
    operation_id = "agentRunsCancel",
    params(("runId" = String, Path, description = "运行 ID")),
    responses(
        (status = 200, description = "取消正在生成的运行", body = CancelAgentRunResponse)
    )
)]
pub async fn cancel_run(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Path(run_id_raw): Path<String>,
) -> Response {
    let (_origin, _session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let run_id = match parse_uuid(&run_id_raw, "run") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let cancelled = state.agent_runtime.cancel(run_id);
    json_ok(
        StatusCode::OK,
        &CancelAgentRunResponse {
            run_id,
            status: AgentRunStatus::Cancelled,
            cancelled,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/account/agent/usage",
    operation_id = "agentUsageRead",
    responses(
        (status = 200, description = "Agent 用量统计", body = getrich_core::agent::AgentUsageSummaryResponse)
    )
)]
pub async fn get_usage(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let store = match require_agent_store(&state) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    match store.usage_summary(&session.email).await {
        Ok(mut summary) => {
            if state.codex_enabled.load(Ordering::SeqCst) && state.codex.binary_info().installed {
                summary.codex_usage = state.codex.rate_limits_read(&session.email).await.ok();
            }
            json_ok(StatusCode::OK, &summary)
        }
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "agent_usage_read_failed"),
    }
}
