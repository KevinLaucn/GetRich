use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use chrono::Utc;
use getrich_core::agent::{
    AgentModelsResponse, AgentPreferences, CODEX_PROVIDER_ID, CodexLoginMode,
    CodexLoginStartRequest, CodexLoginStartResponse, CodexStatusResponse, CodexTestResponse,
    CodexUsageResponse, ProviderHealthState, ReasoningEffort,
};
use getrich_core::contracts::ApiErrorResponse;
use serde::Deserialize;
use utoipa::ToSchema;

use crate::routes::account::require_auth_and_origin;
use crate::routes::{json_error, json_ok};
use crate::state::AppState;

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CodexLoginCancelRequest {
    #[serde(default)]
    pub login_id: Option<String>,
}

async fn read_agent_prefs(state: &AppState, subject: &str) -> AgentPreferences {
    if let Some(ref store) = state.agent_store
        && let Ok(p) = store.read_preferences(subject).await
    {
        return p;
    }
    AgentPreferences {
        default_provider_id: Some(CODEX_PROVIDER_ID.to_string()),
        default_model_id: None,
        default_reasoning_effort: Some(ReasoningEffort::Medium),
        updated_at: Utc::now(),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/codex/status",
    operation_id = "codexStatus",
    responses(
        (status = 200, description = "Codex 集成状态", body = CodexStatusResponse),
        (status = 401, description = "未登录", body = ApiErrorResponse)
    )
)]
pub async fn get_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    let enabled = state.codex_enabled.load(Ordering::SeqCst);
    let bin = state.codex.binary_info();
    let preferences = read_agent_prefs(&state, &session.email).await;

    if !enabled {
        return json_ok(
            StatusCode::OK,
            &CodexStatusResponse {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                enabled: false,
                installed: bin.installed,
                version: bin.version,
                compatible: bin.compatible,
                state: ProviderHealthState::Disabled,
                account: None,
                pending_login_id: None,
                message: Some("OpenAI Codex 服务已停用".to_string()),
                preferences,
            },
        );
    }

    if !bin.installed {
        return json_ok(
            StatusCode::OK,
            &CodexStatusResponse {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                enabled: true,
                installed: false,
                version: None,
                compatible: false,
                state: ProviderHealthState::NotInstalled,
                account: None,
                pending_login_id: None,
                message: bin.diagnostic,
                preferences,
            },
        );
    }

    let pending_login_id = state.codex.pending_login_id(&session.email).await;
    match state.codex.account_read(&session.email).await {
        Ok((health_state, account)) => json_ok(
            StatusCode::OK,
            &CodexStatusResponse {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                enabled: true,
                installed: true,
                version: bin.version,
                compatible: bin.compatible,
                state: health_state,
                account,
                pending_login_id,
                message: None,
                preferences,
            },
        ),
        Err(err) => json_ok(
            StatusCode::OK,
            &CodexStatusResponse {
                provider_id: CODEX_PROVIDER_ID.to_string(),
                enabled: true,
                installed: true,
                version: bin.version,
                compatible: bin.compatible,
                state: ProviderHealthState::RuntimeError,
                account: None,
                pending_login_id,
                message: Some(err),
                preferences,
            },
        ),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/codex/login",
    operation_id = "codexLoginStart",
    request_body = CodexLoginStartRequest,
    responses(
        (status = 200, description = "发起 ChatGPT 授权", body = CodexLoginStartResponse),
        (status = 400, description = "环境不可用", body = ApiErrorResponse)
    )
)]
pub async fn post_login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<CodexLoginStartRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    if !state.codex_enabled.load(Ordering::SeqCst) {
        return json_error(StatusCode::CONFLICT, "codex_disabled");
    }

    let mode = payload.mode.unwrap_or(if state.config.is_docker() {
        CodexLoginMode::ChatgptDeviceCode
    } else {
        CodexLoginMode::Chatgpt
    });

    match state.codex.start_login(&session.email, mode).await {
        Ok(res) => json_ok(StatusCode::OK, &res),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/codex/login/cancel",
    operation_id = "codexLoginCancel",
    request_body = CodexLoginCancelRequest,
    responses(
        (status = 200, description = "取消授权", body = CodexTestResponse)
    )
)]
pub async fn post_login_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<CodexLoginCancelRequest>,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    match state
        .codex
        .cancel_login(&session.email, payload.login_id.as_deref())
        .await
    {
        Ok(()) => json_ok(
            StatusCode::OK,
            &CodexTestResponse {
                ok: true,
                state: ProviderHealthState::Disconnected,
                message: "已取消待完成的授权".to_string(),
                version: state.codex.binary_info().version,
            },
        ),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/codex/logout",
    operation_id = "codexLogout",
    responses(
        (status = 200, description = "断开 ChatGPT 账号", body = CodexTestResponse)
    )
)]
pub async fn post_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    match state.codex.logout(&session.email).await {
        Ok(()) => json_ok(
            StatusCode::OK,
            &CodexTestResponse {
                ok: true,
                state: ProviderHealthState::Disconnected,
                message: "已断开 ChatGPT 账号".to_string(),
                version: state.codex.binary_info().version,
            },
        ),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &err),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/codex/test",
    operation_id = "codexTest",
    responses(
        (status = 200, description = "测试 Codex 运行时与授权状态", body = CodexTestResponse)
    )
)]
pub async fn post_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    let bin = state.codex.binary_info();
    if !bin.installed {
        return json_ok(
            StatusCode::OK,
            &CodexTestResponse {
                ok: false,
                state: ProviderHealthState::NotInstalled,
                message: bin
                    .diagnostic
                    .unwrap_or_else(|| "未检测到 Codex CLI".to_string()),
                version: None,
            },
        );
    }

    match state.codex.account_read(&session.email).await {
        Ok((health_state, account)) => {
            let ok = health_state == ProviderHealthState::Connected;
            let message = match account {
                Some(acc) => format!(
                    "连接正常：{}{}",
                    acc.email.as_deref().unwrap_or("ChatGPT"),
                    acc.plan_type
                        .as_deref()
                        .map(|p| format!("（{p}）"))
                        .unwrap_or_default()
                ),
                None if ok => "Codex 运行时可用".to_string(),
                None => "Codex 运行时已就绪，请先完成 ChatGPT 授权".to_string(),
            };
            json_ok(
                StatusCode::OK,
                &CodexTestResponse {
                    ok,
                    state: health_state,
                    message,
                    version: bin.version,
                },
            )
        }
        Err(err) => json_ok(
            StatusCode::OK,
            &CodexTestResponse {
                ok: false,
                state: ProviderHealthState::RuntimeError,
                message: err,
                version: bin.version,
            },
        ),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/codex/models",
    operation_id = "codexModels",
    responses(
        (status = 200, description = "Codex 可用模型列表", body = AgentModelsResponse)
    )
)]
pub async fn get_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _, _) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };

    match state
        .agent_runtime
        .models(&session.email, Some(CODEX_PROVIDER_ID))
        .await
    {
        Ok(items) => json_ok(StatusCode::OK, &AgentModelsResponse { items }),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &err.to_string()),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/codex/usage",
    operation_id = "codexUsage",
    responses(
        (status = 200, description = "Codex 官方订阅额度", body = CodexUsageResponse)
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

    if !state.codex.binary_info().installed {
        return json_ok(
            StatusCode::OK,
            &CodexUsageResponse {
                available: false,
                plan_type: None,
                windows: Vec::new(),
                message: Some("Codex CLI 未安装".to_string()),
            },
        );
    }

    match state.codex.rate_limits_read(&session.email).await {
        Ok(usage) => json_ok(StatusCode::OK, &usage),
        Err(err) => json_ok(
            StatusCode::OK,
            &CodexUsageResponse {
                available: false,
                plan_type: None,
                windows: Vec::new(),
                message: Some(err),
            },
        ),
    }
}
