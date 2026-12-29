use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use getrich_core::contracts::{
    GmailAuthorizeRequest, GmailAuthorizeResponse, GmailIntegrationConfigurationResponse,
    GmailIntegrationTestResponse, IntegrationGmailTestRequest, IntegrationGmailTestState,
    IntegrationGmailUpdateRequest,
};
use getrich_db::gmail::GmailOAuthTokens;
use getrich_db::integration_settings::Provider;
use getrich_integrations::gmail::types::GMAIL_AVATAR_SCOPES;
use getrich_integrations::gmail::{
    GMAIL_REQUIRED_SCOPES, RequestPriority, build_authorization_url, exchange_code, fetch_userinfo,
    generate_pkce_challenge,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

use crate::auth::{check_same_origin, read_cookie, resolve_allowed_origin};
use crate::integration_settings::SavedGmailSettings;
use crate::routes::{
    account::require_admin_access_session, apply_api_headers, is_json_content_type, json_error,
    json_ok,
};
use crate::state::AppState;

pub(crate) const GMAIL_CALLBACK_PATH: &str = "/api/integrations/gmail/callback";
const GMAIL_OAUTH_COOKIE: &str = "fcj_gmail_state";
const OAUTH_TTL_MS: i64 = 5 * 60_000;

fn gmail_callback_url(origin: &str) -> String {
    format!("{}{GMAIL_CALLBACK_PATH}", origin.trim_end_matches('/'))
}

fn gmail_pubsub_webhook_url(origin: &str) -> String {
    format!(
        "{}{}",
        origin.trim_end_matches('/'),
        crate::public_mail::gmail_pubsub::GMAIL_PUBSUB_PATH
    )
}

fn clean_opt(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn valid_client_id(id: &str) -> bool {
    let t = id.trim();
    !t.is_empty() && t.len() <= 256 && !t.chars().any(char::is_control)
}

fn valid_client_secret(secret: &str) -> bool {
    let t = secret.trim();
    !t.is_empty() && t.len() <= 512 && !t.chars().any(char::is_control)
}

fn scope_names(scopes: &[&str]) -> Vec<String> {
    scopes.iter().map(|s| (*s).to_string()).collect()
}

fn to_config_response(
    saved: Option<&SavedGmailSettings>,
    revision: Option<Uuid>,
    origin: &str,
    tracking_available: bool,
) -> GmailIntegrationConfigurationResponse {
    match saved {
        Some(cfg) => GmailIntegrationConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            revision: revision.map(|r| r.to_string()),
            client_id: Some(cfg.client_id.clone()),
            has_client_secret: !cfg.client_secret.is_empty(),
            pubsub_project_id: cfg.pubsub_project_id.clone(),
            pubsub_topic: cfg.pubsub_topic.clone(),
            pubsub_subscription: cfg.pubsub_subscription.clone(),
            pubsub_audience: cfg
                .pubsub_audience
                .clone()
                .or_else(|| Some(gmail_pubsub_webhook_url(origin))),
            pubsub_service_account_email: cfg.pubsub_service_account_email.clone(),
            pubsub_enabled: cfg.pubsub_enabled,
            sync_enabled: cfg.sync_enabled,
            tracking_enabled: cfg.tracking_enabled,
            tracking_available,
            callback_url: gmail_callback_url(origin),
            pubsub_webhook_url: gmail_pubsub_webhook_url(origin),
            required_scopes: scope_names(GMAIL_REQUIRED_SCOPES),
            optional_scopes: scope_names(GMAIL_AVATAR_SCOPES),
        },
        None => GmailIntegrationConfigurationResponse {
            configured: false,
            enabled: false,
            revision: None,
            client_id: None,
            has_client_secret: false,
            pubsub_project_id: None,
            pubsub_topic: None,
            pubsub_subscription: None,
            pubsub_audience: Some(gmail_pubsub_webhook_url(origin)),
            pubsub_service_account_email: None,
            pubsub_enabled: false,
            sync_enabled: true,
            tracking_enabled: true,
            tracking_available,
            callback_url: gmail_callback_url(origin),
            pubsub_webhook_url: gmail_pubsub_webhook_url(origin),
            required_scopes: scope_names(GMAIL_REQUIRED_SCOPES),
            optional_scopes: scope_names(GMAIL_AVATAR_SCOPES),
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/integrations/gmail",
    operation_id = "getGmailIntegration",
    tag = "integrations",
    responses(
        (status = 200, description = "Gmail integration configuration", body = GmailIntegrationConfigurationResponse),
        (status = 401, description = "Login required", body = getrich_core::contracts::ApiErrorResponse),
        (status = 403, description = "Admin access required", body = getrich_core::contracts::ApiErrorResponse),
    )
)]
pub async fn get_gmail_integration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };
    let tok = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(&headers));
    if let Err(err) = require_admin_access_session(&state, tok.as_deref()).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };

    match admin
        .store
        .read::<SavedGmailSettings>(Provider::Gmail)
        .await
    {
        Ok(Some((rev, cfg))) => json_ok(
            StatusCode::OK,
            &to_config_response(Some(&cfg), Some(rev), &origin, admin.tracking_available),
        ),
        Ok(None) => json_ok(
            StatusCode::OK,
            &to_config_response(None, None, &origin, admin.tracking_available),
        ),
        Err(_) => json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable"),
    }
}

#[utoipa::path(
    put,
    path = "/api/integrations/gmail",
    operation_id = "putGmailIntegration",
    tag = "integrations",
    request_body = IntegrationGmailUpdateRequest,
    responses(
        (status = 200, description = "Updated Gmail integration configuration", body = GmailIntegrationConfigurationResponse),
        (status = 400, description = "Invalid input", body = getrich_core::contracts::ApiErrorResponse),
        (status = 409, description = "Revision conflict", body = getrich_core::contracts::ApiErrorResponse),
    )
)]
pub async fn put_gmail_integration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };
    if !check_same_origin(&headers, "PUT", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    if !is_json_content_type(&headers) {
        return json_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "invalid_input");
    }
    let tok = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(&headers));
    if let Err(err) = require_admin_access_session(&state, tok.as_deref()).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let Ok(req) = serde_json::from_slice::<IntegrationGmailUpdateRequest>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    if !valid_client_id(&req.client_id) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }

    let _guard = admin.gmail_write.lock().await;
    let current = match admin
        .store
        .read::<SavedGmailSettings>(Provider::Gmail)
        .await
    {
        Ok(v) => v,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable"),
    };

    let expected_rev = match (req.revision.flatten(), current.as_ref()) {
        (Some(r), Some((cur_rev, _))) => {
            let Ok(parsed) = Uuid::parse_str(r.trim()) else {
                return json_error(StatusCode::BAD_REQUEST, "invalid_input");
            };
            if parsed != *cur_rev {
                return json_error(StatusCode::CONFLICT, "conflict");
            }
            Some(parsed)
        }
        (None, None) => None,
        (Some(_), None) | (None, Some(_)) => {
            return json_error(StatusCode::CONFLICT, "conflict");
        }
    };

    let next_client_id = req.client_id.trim();
    let secret = match (clean_opt(req.client_secret), current.as_ref()) {
        (Some(s), _) => {
            if !valid_client_secret(&s) {
                return json_error(StatusCode::BAD_REQUEST, "invalid_input");
            }
            s
        }
        (None, Some((_, existing))) if existing.client_id == next_client_id => {
            existing.client_secret.clone()
        }
        (None, _) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
    };

    let merge_opt = |patch: Option<Option<String>>, existing: Option<String>| match patch {
        None => existing,
        Some(None) => None,
        Some(Some(s)) => clean_opt(Some(s)),
    };

    let existing_cfg = current.as_ref().map(|(_, c)| c);
    let mut next = SavedGmailSettings {
        enabled: existing_cfg.is_none_or(|c| c.enabled),
        client_id: req.client_id.trim().to_string(),
        client_secret: secret,
        pubsub_project_id: merge_opt(
            req.pubsub_project_id,
            existing_cfg.and_then(|c| c.pubsub_project_id.clone()),
        ),
        pubsub_topic: merge_opt(
            req.pubsub_topic,
            existing_cfg.and_then(|c| c.pubsub_topic.clone()),
        ),
        pubsub_subscription: merge_opt(
            req.pubsub_subscription,
            existing_cfg.and_then(|c| c.pubsub_subscription.clone()),
        ),
        pubsub_audience: merge_opt(
            req.pubsub_audience,
            existing_cfg.and_then(|c| c.pubsub_audience.clone()),
        )
        .or_else(|| Some(gmail_pubsub_webhook_url(&origin))),
        pubsub_service_account_email: merge_opt(
            req.pubsub_service_account_email,
            existing_cfg.and_then(|c| c.pubsub_service_account_email.clone()),
        ),
        pubsub_enabled: req
            .pubsub_enabled
            .unwrap_or_else(|| existing_cfg.is_some_and(|c| c.pubsub_enabled)),
        sync_enabled: req
            .sync_enabled
            .unwrap_or_else(|| existing_cfg.is_none_or(|c| c.sync_enabled)),
        tracking_enabled: req
            .tracking_enabled
            .unwrap_or_else(|| existing_cfg.is_none_or(|c| c.tracking_enabled)),
    };

    // Persist staged configuration but never advertise or start an
    // incomplete authenticated push registration. History catch-up remains
    // independent, and the response reports the effective switch state.
    next.pubsub_enabled = next.pubsub_enabled && next.pubsub_push_config_complete();

    match admin
        .store
        .write(Provider::Gmail, expected_rev, &next)
        .await
    {
        Ok(Some(new_rev)) => {
            let _ = admin.gmail.send(Some(next.clone()));
            json_ok(
                StatusCode::OK,
                &to_config_response(
                    Some(&next),
                    Some(new_rev),
                    &origin,
                    admin.tracking_available,
                ),
            )
        }
        Ok(None) => json_error(StatusCode::CONFLICT, "conflict"),
        Err(_) => json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/gmail/test",
    operation_id = "testGmailIntegration",
    tag = "integrations",
    request_body = IntegrationGmailTestRequest,
    responses(
        (status = 200, description = "Gmail configuration test result", body = GmailIntegrationTestResponse),
    )
)]
pub async fn test_gmail_integration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    let tok = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(&headers));
    if let Err(err) = require_admin_access_session(&state, tok.as_deref()).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let Ok(req) = serde_json::from_slice::<IntegrationGmailTestRequest>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };

    let callback_url = gmail_callback_url(&origin);
    let pubsub_webhook_url = gmail_pubsub_webhook_url(&origin);

    if !valid_client_id(&req.client_id) {
        return json_ok(
            StatusCode::OK,
            &GmailIntegrationTestResponse {
                state: IntegrationGmailTestState::InvalidClientId,
                callback_url,
                pubsub_webhook_url,
                message: Some("Google Cloud OAuth Client ID 格式无效。".to_string()),
            },
        );
    }

    let existing = match admin
        .store
        .read::<SavedGmailSettings>(Provider::Gmail)
        .await
    {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable"),
    };
    let existing_cfg = existing.as_ref().map(|(_, cfg)| cfg);
    let supplied_secret = clean_opt(req.client_secret);
    let secret = supplied_secret.or_else(|| {
        existing_cfg
            .filter(|c| c.client_id == req.client_id.trim())
            .map(|c| c.client_secret.clone())
    });
    let Some(secret) = secret.filter(|s| valid_client_secret(s)) else {
        return json_ok(
            StatusCode::OK,
            &GmailIntegrationTestResponse {
                state: IntegrationGmailTestState::MissingSecret,
                callback_url,
                pubsub_webhook_url,
                message: Some("请填写 Google Cloud OAuth Client Secret。".to_string()),
            },
        );
    };

    // Omitted fields reuse saved values; explicitly blank inputs are cleared.
    let test_opt = |input: Option<String>, saved: Option<String>| match input {
        Some(value) => clean_opt(Some(value)),
        None => saved,
    };
    let probe = SavedGmailSettings {
        enabled: existing_cfg.is_none_or(|c| c.enabled),
        client_id: req.client_id.trim().to_string(),
        client_secret: secret,
        pubsub_project_id: test_opt(
            req.pubsub_project_id,
            existing_cfg.and_then(|c| c.pubsub_project_id.clone()),
        ),
        pubsub_topic: test_opt(
            req.pubsub_topic,
            existing_cfg.and_then(|c| c.pubsub_topic.clone()),
        ),
        pubsub_subscription: test_opt(
            req.pubsub_subscription,
            existing_cfg.and_then(|c| c.pubsub_subscription.clone()),
        ),
        pubsub_audience: test_opt(
            req.pubsub_audience,
            existing_cfg.and_then(|c| c.pubsub_audience.clone()),
        )
        .or_else(|| Some(pubsub_webhook_url.clone())),
        pubsub_service_account_email: test_opt(
            req.pubsub_service_account_email,
            existing_cfg.and_then(|c| c.pubsub_service_account_email.clone()),
        ),
        pubsub_enabled: req
            .pubsub_enabled
            .unwrap_or_else(|| existing_cfg.is_some_and(|c| c.pubsub_enabled)),
        sync_enabled: existing_cfg.is_none_or(|c| c.sync_enabled),
        tracking_enabled: existing_cfg.is_none_or(|c| c.tracking_enabled),
    };
    if probe.pubsub_enabled && !probe.pubsub_push_config_complete() {
        return json_ok(
                StatusCode::OK,
                &GmailIntegrationTestResponse {
                    state: IntegrationGmailTestState::InvalidPubsubConfig,
                    callback_url,
                    pubsub_webhook_url,
                    message: Some("启用 Pub/Sub 推送时必须填写同项目的 Topic、Subscription、Audience 及专用推送服务账号邮箱。".to_string()),
                },
        );
    }
    let (test_state, message) = verify_gmail_connection(&state, &probe, existing.as_ref()).await;
    json_ok(
        StatusCode::OK,
        &GmailIntegrationTestResponse {
            state: test_state,
            callback_url,
            pubsub_webhook_url,
            message: Some(message),
        },
    )
}

/// Validate the saved credentials via a real read-only Gmail API request.
/// A Watch proves registration only; authenticated, persisted push evidence
/// is required before the test may report verified real-time delivery.
async fn verify_gmail_connection(
    state: &AppState,
    probe: &SavedGmailSettings,
    existing: Option<&(Uuid, SavedGmailSettings)>,
) -> (IntegrationGmailTestState, String) {
    use IntegrationGmailTestState::{Unavailable, Verified};
    let unavailable = |message: &str| (Unavailable, message.to_owned());
    let Some((revision, saved)) = existing.filter(|(_, saved)| saved == probe) else {
        return unavailable("配置格式校验通过；请先保存当前配置并授权邮箱，再测试实际连接。");
    };
    if !saved.enabled {
        return unavailable("配置已保存，但 Gmail 集成尚未启用。");
    }
    let (Some(admin), Some(store)) = (state.integrations.as_ref(), state.gmail_store.as_ref())
    else {
        return unavailable("配置格式校验通过，邮箱连接暂不可用，无法实测。");
    };
    let Ok(accounts) = store.list_accounts().await else {
        return unavailable("暂时无法读取邮箱授权状态。");
    };
    let active_accounts: Vec<_> = accounts
        .iter()
        .filter(|a| a.auth_status == "active")
        .collect();
    if active_accounts.is_empty() {
        return unavailable("配置格式校验通过；尚无已授权的 Gmail 邮箱，无法实测 API 或推送。");
    }
    let Ok(config_json) = serde_json::to_string(saved) else {
        return unavailable("无法确认当前配置版本。");
    };
    let fingerprint = store.pubsub_verification_key(&config_json);
    let settings = saved.settings(admin.gmail_origin_override.clone());
    let desired_topic = saved.full_topic_name();
    let now = chrono::Utc::now();
    let total = active_accounts.len();
    // Keep the interactive test bounded even when a workspace has many accounts.
    let result = tokio::time::timeout(std::time::Duration::from_secs(12), async {
        let mut connected = 0usize;
        let mut watch_active = 0usize;
        let mut pushed = 0usize;
        for account in active_accounts.iter().take(4) {
            let Ok(Some((ws, acct, _, _))) = store.resolve_account_scope(&account.grant_id).await
            else {
                continue;
            };
            let Ok(profile) = crate::gmail_mail_ops::authenticated_read(
                state,
                &settings,
                ws,
                acct,
                &account.grant_id,
                |token| {
                    let settings = &settings;
                    async move {
                        state
                            .gmail_client
                            .get_profile(
                                settings,
                                &account.grant_id,
                                &token,
                                RequestPriority::Interactive,
                            )
                            .await
                    }
                },
            )
            .await
            else {
                continue;
            };
            if !profile
                .email_address
                .trim()
                .eq_ignore_ascii_case(&account.email)
            {
                continue;
            }
            connected += 1;
            if !saved.pubsub_enabled || !saved.sync_enabled {
                continue;
            }
            let Ok(Some(sync)) = store.get_sync_state(ws, acct).await else {
                continue;
            };
            if sync.watch_last_error.is_none()
                && sync.watch_expiration.is_some_and(|expiry| expiry > now)
                && sync.watch_renewed_at.is_some()
                && sync.watch_topic == desired_topic
                && sync.watch_client_id.as_deref() == Some(saved.client_id.as_str())
            {
                watch_active += 1;
                if store
                    .has_verified_pubsub_delivery(
                        ws,
                        acct,
                        &fingerprint,
                        now - chrono::Duration::days(7),
                    )
                    .await
                    .unwrap_or(false)
                {
                    pushed += 1;
                }
            }
        }
        (connected, watch_active, pushed)
    })
    .await;
    let Ok((connected, watch_active, pushed)) = result else {
        return unavailable("实际 Gmail API 校验超时（可能正在同步或限流），尚未验证通过。");
    };
    // A configuration replacement while Google is responding invalidates the
    // result even if the old client returned a successful profile.
    if !matches!(admin.store.read::<SavedGmailSettings>(Provider::Gmail).await, Ok(Some((r, cfg))) if r == *revision && cfg == *saved)
    {
        return unavailable("配置已在校验时变更，请重新打开配置后再测试。");
    }
    if connected != total {
        return (
            Unavailable,
            format!(
                "Gmail API 实际联通 {connected}/{total} 个已授权邮箱；其余未验证，请检查授权、同步限流或稍后重试。"
            ),
        );
    }
    if !saved.pubsub_enabled {
        return (
            Verified,
            format!("Gmail API 实际联通 {connected}/{total}；Pub/Sub 尚未启用。"),
        );
    }
    let message = format!(
        "Gmail API 实际联通 {connected}/{total}；Watch 有效 {watch_active}/{total}；当前配置的真实推送已验证 {pushed}/{total}。"
    );
    (
        if pushed == total {
            Verified
        } else {
            Unavailable
        },
        message,
    )
}

#[utoipa::path(
    post,
    path = "/api/integrations/gmail/authorize",
    operation_id = "authorizeGmail",
    tag = "mail",
    request_body = GmailAuthorizeRequest,
    responses(
        (status = 200, description = "Google OAuth authorization URL", body = GmailAuthorizeResponse),
        (status = 409, description = "Gmail integration disabled or missing configuration", body = getrich_core::contracts::ApiErrorResponse),
    )
)]
pub async fn authorize_gmail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    let tok = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(&headers));
    if let Err(err) = require_admin_access_session(&state, tok.as_deref()).await {
        return err;
    }
    let Some(token) = tok.as_deref() else {
        return json_error(StatusCode::UNAUTHORIZED, "login_required");
    };

    let req: GmailAuthorizeRequest = if body.is_empty() {
        GmailAuthorizeRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid_input"),
        }
    };

    let Some(admin) = state.integrations.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let saved = admin.gmail.borrow().clone();
    let Some(cfg) = saved else {
        return json_error(StatusCode::CONFLICT, "missing_configuration");
    };
    if !cfg.enabled {
        return json_error(StatusCode::CONFLICT, "integration_disabled");
    }

    let settings = cfg.settings(admin.gmail_origin_override.clone());
    let redirect_uri = gmail_callback_url(&origin);
    let pkce = generate_pkce_challenge();
    let oauth_state = Uuid::new_v4().to_string();
    let expected_email = req
        .reauthorize_email
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let Some(store) = state.gmail_store.as_ref() else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    if store
        .create_oauth_intent(
            &oauth_state,
            &origin,
            &gmail_oauth_session_binding(token),
            &cfg.client_id,
            expected_email.as_deref(),
            &pkce.code_verifier,
            req.return_to.as_deref(),
            (OAUTH_TTL_MS / 1000) as i32,
        )
        .await
        .is_err()
    {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    }

    let Ok(auth_url) = build_authorization_url(
        &settings,
        &redirect_uri,
        &oauth_state,
        &pkce.code_challenge,
        req.reauthorize_email.as_deref(),
    ) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "invalid_configuration");
    };

    let mut res = json_ok(StatusCode::OK, &GmailAuthorizeResponse { url: auth_url });
    let secure_attr = if origin.starts_with("https://") {
        "; Secure"
    } else {
        ""
    };
    let cookie_val = format!(
        "{GMAIL_OAUTH_COOKIE}={oauth_state}; Path=/api/integrations/gmail; HttpOnly; SameSite=Lax; Max-Age=300{secure_attr}"
    );
    if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
        res.headers_mut().append(header::SET_COOKIE, hv);
    }
    let scoped_cookie_name = format!(
        "{GMAIL_OAUTH_COOKIE}_{}",
        &oauth_state[..8.min(oauth_state.len())]
    );
    let scoped_cookie_val = format!(
        "{scoped_cookie_name}={oauth_state}; Path=/api/integrations/gmail; HttpOnly; SameSite=Lax; Max-Age=300{secure_attr}"
    );
    if let Ok(hv) = HeaderValue::from_str(&scoped_cookie_val) {
        res.headers_mut().append(header::SET_COOKIE, hv);
    }
    res
}

pub async fn gmail_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };

    let redirect_with_outcome = |status: &str, return_to: Option<&str>| {
        let base_path = if return_to == Some("mail") {
            "/app/mail"
        } else {
            "/app/settings/mail"
        };
        let target = format!(
            "{}{}?gmail_oauth={}",
            origin.trim_end_matches('/'),
            base_path,
            status
        );
        let mut res = Response::new(axum::body::Body::empty());
        *res.status_mut() = StatusCode::FOUND;
        if let Ok(loc) = HeaderValue::from_str(&target) {
            res.headers_mut().insert(header::LOCATION, loc);
        }
        apply_api_headers(res.headers_mut());
        res
    };

    let denied = params.contains_key("error");
    let code = params
        .get("code")
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    if !denied && code.is_none() {
        return redirect_with_outcome("invalid", None);
    }
    let Some(state_param) = params
        .get("state")
        .map(String::as_str)
        .filter(|s| valid_oauth_state(s))
    else {
        return redirect_with_outcome(
            if denied {
                "denied"
            } else if params.contains_key("state") {
                "state_mismatch"
            } else {
                "invalid"
            },
            None,
        );
    };

    let scoped_cookie_name = format!("{GMAIL_OAUTH_COOKIE}_{}", &state_param[..8]);
    let cookie_state = read_cookie(&headers, &scoped_cookie_name)
        .or_else(|| read_cookie(&headers, GMAIL_OAUTH_COOKIE));
    if cookie_state.as_deref() != Some(state_param) {
        return redirect_with_outcome(if denied { "denied" } else { "state_mismatch" }, None);
    }

    let tok = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(&headers));
    if tok.is_none() && !params.contains_key("finish") {
        // A top-level Google redirect sends the Lax transaction cookie but not
        // the Strict administrator cookie. Return a same-origin document, not
        // a 302 (which keeps the original cross-site redirect chain).
        return gmail_oauth_same_origin_finish();
    }
    if require_admin_access_session(&state, tok.as_deref())
        .await
        .is_err()
    {
        return redirect_with_outcome(if denied { "denied" } else { "login_required" }, None);
    }
    let Some(token) = tok.as_deref() else {
        return redirect_with_outcome(if denied { "denied" } else { "login_required" }, None);
    };
    let Some(gmail_store) = state.gmail_store.as_ref() else {
        return redirect_with_outcome("unavailable", None);
    };
    let pending = match gmail_store
        .consume_oauth_intent(state_param, &origin, &gmail_oauth_session_binding(token))
        .await
    {
        Ok(Some(pending)) => pending,
        Ok(None) => return redirect_with_outcome(if denied { "denied" } else { "expired" }, None),
        Err(_) => return redirect_with_outcome("unavailable", None),
    };

    // Consume the exact authorized intent before honoring a provider denial or
    // exchanging a code. Clear this tab's scoped cookie on every terminal
    // consumed outcome, leaving sibling intents and their cookies untouched.
    let redirect_with_outcome = |status: &str, return_to: Option<&str>| {
        let mut response = redirect_with_outcome(status, return_to);
        let secure = if origin.starts_with("https://") {
            "; Secure"
        } else {
            ""
        };
        let cookie = format!(
            "{scoped_cookie_name}=; Path=/api/integrations/gmail; HttpOnly; SameSite=Lax; Max-Age=0{secure}"
        );
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
        response
    };
    if denied {
        return redirect_with_outcome("denied", pending.return_to.as_deref());
    }
    let Some(code) = code else {
        return redirect_with_outcome("invalid", pending.return_to.as_deref());
    };

    let Some(admin) = state.integrations.as_ref() else {
        return redirect_with_outcome("unavailable", pending.return_to.as_deref());
    };
    // The exchange/profile reads can wait on Google's network or quota. Pin the
    // persisted configuration revision, then release the lifecycle lock while
    // calling Google. The one-use intent fences intervening mailbox changes.
    let (config_revision, cfg) = {
        let _configuration_guard = admin.gmail_write.lock().await;
        match admin
            .store
            .read::<SavedGmailSettings>(Provider::Gmail)
            .await
        {
            Ok(Some(saved)) => saved,
            Ok(None) => {
                return redirect_with_outcome(
                    "missing_configuration",
                    pending.return_to.as_deref(),
                );
            }
            Err(_) => return redirect_with_outcome("unavailable", pending.return_to.as_deref()),
        }
    };
    if !cfg.enabled {
        return redirect_with_outcome("disabled", pending.return_to.as_deref());
    }
    if cfg.client_id != pending.client_id {
        return redirect_with_outcome("state_mismatch", pending.return_to.as_deref());
    }

    let settings = cfg.settings(admin.gmail_origin_override.clone());
    let redirect_uri = gmail_callback_url(&origin);
    let client = state.gmail_client.clone();

    let Ok(token_res) = exchange_code(
        client.http(),
        &settings,
        code,
        &redirect_uri,
        &pending.code_verifier,
    )
    .await
    else {
        return redirect_with_outcome("exchange_failed", pending.return_to.as_deref());
    };

    // Server-side verification of the mailbox identity via Gmail users.getProfile.
    let Ok(profile) = client
        .get_profile(
            &settings,
            "oauth-verify",
            &token_res.access_token,
            RequestPriority::Interactive,
        )
        .await
    else {
        return redirect_with_outcome("profile_failed", pending.return_to.as_deref());
    };

    let verified_email = profile.email_address.trim().to_ascii_lowercase();
    if verified_email.is_empty() || !verified_email.contains('@') {
        return redirect_with_outcome("profile_invalid", pending.return_to.as_deref());
    }

    let Ok(userinfo) = fetch_userinfo(client.http(), &settings, &token_res.access_token).await
    else {
        return redirect_with_outcome("userinfo_failed", pending.return_to.as_deref());
    };
    let google_sub = match verify_google_mailbox_subject(&userinfo, &verified_email) {
        Ok(sub) => sub,
        Err(code) => return redirect_with_outcome(code, pending.return_to.as_deref()),
    };
    if let Some(ref expected) = pending.expected_email
        && &verified_email != expected
    {
        let same_subject = match state.gmail_store.as_ref() {
            Some(gmail_store) => {
                let matched = gmail_store.list_accounts().await.ok().and_then(|accounts| {
                    accounts
                        .into_iter()
                        .find(|a| a.email.eq_ignore_ascii_case(expected))
                });
                if let Some(acct) = matched {
                    gmail_store
                        .resolve_account_identity(&acct.grant_id)
                        .await
                        .ok()
                        .flatten()
                        .and_then(|(_, _, _, _, existing_sub, _)| existing_sub)
                        .is_some_and(|existing_sub| existing_sub == google_sub)
                } else {
                    false
                }
            }
            None => false,
        };
        if !same_subject {
            return redirect_with_outcome("email_mismatch", pending.return_to.as_deref());
        }
    }
    let display_name = userinfo.name.clone();

    // Serialize only the local commit with settings writes and lifecycle
    // operations. Re-reading the durable revision (not just client ID/secret)
    // catches disable/re-enable and change-then-restore races. The mailbox
    // intent transaction separately rejects disconnect/rebind during exchange.
    let _configuration_guard = admin.gmail_write.lock().await;
    let current = match admin
        .store
        .read::<SavedGmailSettings>(Provider::Gmail)
        .await
    {
        Ok(current) => current,
        Err(_) => return redirect_with_outcome("unavailable", pending.return_to.as_deref()),
    };
    if !oauth_configuration_is_current(config_revision, &cfg, current.as_ref()) {
        return redirect_with_outcome("state_mismatch", pending.return_to.as_deref());
    }

    // Linearize the final grant commit with logout/session replacement, not
    // merely a preceding check. No provider I/O is performed under this gate.
    let Some(sessions) = state.sessions.as_ref() else {
        return redirect_with_outcome("login_required", pending.return_to.as_deref());
    };
    let _session_guard = sessions.lock_session_mutations().await;
    if require_admin_access_session(&state, Some(token))
        .await
        .is_err()
    {
        return redirect_with_outcome("login_required", pending.return_to.as_deref());
    }

    // Google may omit a refresh token on re-consent. The store may preserve the
    // existing one only under the canonical identity/credential transaction lock.
    let refresh_token = token_res.refresh_token.unwrap_or_default();

    let expires_in = token_res.expires_in.unwrap_or(3600).max(60);
    let Some(expires_at_ms) = expires_in
        .checked_mul(1000)
        .and_then(|ms| chrono::Utc::now().timestamp_millis().checked_add(ms))
    else {
        return redirect_with_outcome("exchange_failed", pending.return_to.as_deref());
    };
    let tokens = GmailOAuthTokens {
        access_token: token_res.access_token,
        refresh_token,
        expires_at_ms,
        scopes: token_res
            .scope
            .map(|s| s.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default(),
        token_type: token_res.token_type.unwrap_or_else(|| "Bearer".to_string()),
    };

    let grant_ref = format!("gmail:{verified_email}");
    if let Err(err) = gmail_store
        .commit_oauth_intent(
            &pending,
            &grant_ref,
            &verified_email,
            &google_sub,
            display_name.as_deref(),
            &tokens,
        )
        .await
    {
        let code = match err {
            getrich_db::pool::DbError::InvalidInput(msg) if msg == "identity_mismatch" => {
                "identity_mismatch"
            }
            getrich_db::pool::DbError::InvalidInput(msg) if msg == "missing_refresh_token" => {
                "missing_refresh_token"
            }
            getrich_db::pool::DbError::InvalidInput(msg) if msg == "stale_oauth_intent" => {
                "expired"
            }
            getrich_db::pool::DbError::InvalidInput(msg) if msg == "insufficient_scope" => {
                "insufficient_scope"
            }
            _ => "storage_error",
        };
        return redirect_with_outcome(code, pending.return_to.as_deref());
    }

    // OAuth transaction persists a mailbox-specific sync request. The bounded
    // scheduler observes it without invalidating the other accounts' queue.
    let outcome = if tokens.can_send_mail() {
        "connected"
    } else {
        "connected_read_only"
    };
    redirect_with_outcome(outcome, pending.return_to.as_deref())
}

fn oauth_configuration_is_current(
    revision: Uuid,
    saved: &SavedGmailSettings,
    current: Option<&(Uuid, SavedGmailSettings)>,
) -> bool {
    current.is_some_and(|(current_revision, current_settings)| {
        *current_revision == revision && current_settings.enabled && current_settings == saved
    })
}

fn gmail_oauth_session_binding(token: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"getrich-gmail-oauth-session-v1\0");
    hash.update(token.as_bytes());
    hex::encode(hash.finalize())
}

fn gmail_oauth_same_origin_finish() -> Response {
    let nonce = Uuid::new_v4().simple().to_string();
    let document = format!(
        r#"<!doctype html><html lang="en"><meta charset="utf-8"><title>Finishing Gmail authorization</title><script nonce="{nonce}">const url = new URL(window.location.href); url.searchParams.set('finish', '1'); window.location.replace(url.pathname + url.search);</script><noscript>Gmail authorization requires JavaScript. Return to GetRich and start the connection again.</noscript></html>"#
    );
    let mut response = Response::new(axum::body::Body::from(document));
    apply_api_headers(response.headers_mut());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&format!(
            "default-src 'none'; script-src 'nonce-{nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
        ))
        .expect("UUID nonce is a valid header value"),
    );
    response
}

fn verify_google_mailbox_subject(
    userinfo: &getrich_integrations::gmail::types::GoogleUserInfo,
    verified_email: &str,
) -> Result<String, &'static str> {
    let sub = userinfo.sub.trim();
    if sub.is_empty() || userinfo.email_verified != Some(true) {
        return Err("userinfo_failed");
    }
    if !userinfo.email.trim().eq_ignore_ascii_case(verified_email) {
        return Err("email_mismatch");
    }
    Ok(sub.to_owned())
}

fn valid_oauth_state(state: &str) -> bool {
    // authorize_gmail creates lower-case hyphenated UUID v4 values.
    // Strictly validate before using any prefix in a cookie name.
    Uuid::parse_str(state)
        .is_ok_and(|id| id.get_version_num() == 4 && id.hyphenated().to_string() == state)
}

#[cfg(test)]
mod mailbox_subject_tests {
    use super::{oauth_configuration_is_current, valid_oauth_state, verify_google_mailbox_subject};
    use crate::integration_settings::SavedGmailSettings;
    use getrich_integrations::gmail::types::GoogleUserInfo;
    use uuid::Uuid;

    #[test]
    fn requires_verified_matching_gmail_profile_and_stable_subject() {
        let mut info = GoogleUserInfo {
            sub: "subject-A".to_owned(),
            email: "ALICE@example.test".to_owned(),
            email_verified: Some(true),
            name: None,
            picture: None,
        };
        assert_eq!(
            verify_google_mailbox_subject(&info, "alice@example.test").as_deref(),
            Ok("subject-A")
        );
        assert_eq!(
            verify_google_mailbox_subject(&info, "other@example.test"),
            Err("email_mismatch")
        );
        for state in [Some(false), None] {
            info.email_verified = state;
            assert_eq!(
                verify_google_mailbox_subject(&info, "alice@example.test"),
                Err("userinfo_failed")
            );
        }
        info.email_verified = Some(true);
        info.sub.clear();
        assert_eq!(
            verify_google_mailbox_subject(&info, "alice@example.test"),
            Err("userinfo_failed")
        );
    }

    #[test]
    fn callback_cannot_commit_after_configuration_round_trip() {
        let saved = SavedGmailSettings {
            enabled: true,
            client_id: "fixture-client".into(),
            client_secret: "fixture-secret".into(),
            pubsub_project_id: None,
            pubsub_topic: None,
            pubsub_subscription: None,
            pubsub_audience: None,
            pubsub_service_account_email: None,
            pubsub_enabled: false,
            sync_enabled: true,
            tracking_enabled: true,
        };
        let revision = Uuid::new_v4();
        assert!(oauth_configuration_is_current(
            revision,
            &saved,
            Some(&(revision, saved.clone()))
        ));
        // Even an exactly restored configuration has a new durable revision.
        assert!(!oauth_configuration_is_current(
            revision,
            &saved,
            Some(&(Uuid::new_v4(), saved.clone()))
        ));
        let mut disabled = saved.clone();
        disabled.enabled = false;
        assert!(!oauth_configuration_is_current(
            revision,
            &saved,
            Some(&(revision, disabled))
        ));
        assert!(!oauth_configuration_is_current(revision, &saved, None));
    }

    #[test]
    fn rejects_noncanonical_and_multibyte_oauth_state() {
        assert!(valid_oauth_state(&uuid::Uuid::new_v4().to_string()));
        for state in ["", "invalid", "aaaaaaa邮件", "0123456789abcdef"] {
            assert!(!valid_oauth_state(state));
        }
    }
}
