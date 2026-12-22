use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::Response;
use getrich_core::contracts::{
    IntegrationCallbackState, IntegrationWebhookState, NylasAuthorizeRequest,
    NylasAuthorizeResponse, NylasPublicAccount, NylasPublicConfig, NylasSaveRequest,
    NylasSaveResponse, NylasStatusResponse, NylasTestRequest, NylasTestResponse,
};
use getrich_db::nylas_bindings::PostgresNylasStore;
use getrich_integrations::nylas::{
    CORROBORATE_MESSAGE_ABSENCE, NylasError, NylasSettings, resolve_isolated_test_nylas_origin,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;

use crate::auth::{check_same_origin, read_cookie, resolve_allowed_origin};
use crate::routes::{apply_api_headers, is_json_content_type, json_error, json_ok};
use crate::state::{
    AppState, LocalNylasJsonAccount, LocalNylasJsonConfig, NylasRuntime, PendingNylasDraft,
    PendingOAuthState,
};

pub(crate) const CALLBACK_PATH: &str = "/api/integrations/nylas/callback";
const OAUTH_COOKIE: &str = "fcj_nylas_state";
const TTL_MS: i64 = 5 * 60_000;

pub fn nylas_error_status(code: &str) -> StatusCode {
    match code {
        "invalid_input"
        | "invalid_sender_name"
        | "invalid_mail_signature"
        | "invalid_mail_input"
        | "mail_confirmation_mismatch" => StatusCode::BAD_REQUEST,
        "forbidden" => StatusCode::FORBIDDEN,
        "mail_size_limit" => StatusCode::PAYLOAD_TOO_LARGE,
        "provider_auth" => StatusCode::UNAUTHORIZED,
        "provider_limit" => StatusCode::TOO_MANY_REQUESTS,
        "provider_not_found" | "missing_route" => StatusCode::NOT_FOUND,
        "provider_unavailable" | "provider_rejected" | "invalid_response" => {
            StatusCode::BAD_GATEWAY
        }
        "mail_sync_unavailable"
        | "mail_reply_unavailable"
        | "mail_send_expired"
        | "mail_tracking_unavailable"
        | "mail_cursor_expired"
        | "mail_not_connected"
        | "mail_inbox_unavailable"
        | "mail_folder_unavailable"
        | "raw_mime_unavailable"
        | "stale_test"
        | "application_mismatch"
        | "callback_unavailable"
        | "missing_configuration"
        | "integration_disabled" => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[derive(Clone)]
pub struct LoadedNylasConfig {
    pub enabled: bool,
    pub settings: NylasSettings,
    pub name: String,
    pub environment: Option<String>,
    pub callback: Option<String>,
    pub revision: String,
    pub accounts: Vec<LocalNylasJsonAccount>,
    pub pg_store: Option<PostgresNylasStore>,
    pub webhook_destination_id: Option<String>,
    pub webhook_state: IntegrationWebhookState,
    pub sync_enabled: bool,
    pub tracking_available: bool,
    pub callback_checked_url: Option<String>,
}

pub async fn load_current_nylas_config(
    nylas: &NylasRuntime,
) -> Result<Option<LoadedNylasConfig>, String> {
    if nylas.managed {
        let Some((stored, settings, pg)) = nylas.saved_configuration() else {
            return Ok(None);
        };
        let rows = pg.list_accounts().await.map_err(|_| "storage_error")?;
        let accounts = rows
            .into_iter()
            .map(|r| LocalNylasJsonAccount {
                id: r.id,
                email: r.email,
                provider: r.provider,
            })
            .collect::<Vec<_>>();
        let callback = match stored.callback_state {
            IntegrationCallbackState::Registered => "registered",
            IntegrationCallbackState::NotRegistered => "not_registered",
            IntegrationCallbackState::Unknown => "unknown",
        };
        return Ok(Some(LoadedNylasConfig {
            enabled: stored.enabled,
            settings,
            name: "Nylas".to_string(),
            environment: None,
            callback: Some(callback.into()),
            revision: pg.revision().to_string(),
            accounts,
            pg_store: Some(pg),
            webhook_state: stored.webhook_state(),
            webhook_destination_id: stored.webhook_destination_id,
            sync_enabled: stored.enabled && nylas.sync_available && stored.sync_enabled,
            tracking_available: stored.enabled
                && nylas.tracking_available
                && stored.tracking_enabled,
            callback_checked_url: stored.callback_checked_url,
        }));
    }

    match tokio::fs::read_to_string(&nylas.local_json_path).await {
        Ok(raw) => {
            let parsed: LocalNylasJsonConfig =
                serde_json::from_str(&raw).map_err(|_| "storage_error")?;
            Ok(Some(LoadedNylasConfig {
                enabled: parsed.enabled,
                settings: NylasSettings {
                    application_id: parsed.application_id,
                    region: parsed.region,
                    api_key: parsed.api_key,
                    base_url_override: resolve_isolated_test_nylas_origin(
                        std::env::var("GETRICH_ISOLATED_TEST_MODE").ok().as_deref() == Some("1"),
                        std::env::var("GETRICH_TEST_NYLAS_API_ORIGIN")
                            .ok()
                            .as_deref(),
                    )
                    .map_err(|_| "invalid_configuration".to_string())?,
                },
                name: parsed.name,
                environment: parsed.environment,
                callback: parsed.callback,
                revision: parsed.revision,
                accounts: parsed.accounts,
                pg_store: None,
                webhook_destination_id: None,
                webhook_state: IntegrationWebhookState::Disabled,
                sync_enabled: nylas.archive.is_some(),
                tracking_available: false,
                callback_checked_url: None,
            }))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("storage_error".to_string()),
    }
}

fn to_public_config(cfg: &LoadedNylasConfig, callback_url: &str) -> NylasPublicConfig {
    let callback =
        if cfg.pg_store.is_some() && cfg.callback_checked_url.as_deref() != Some(callback_url) {
            Some("unknown".to_owned())
        } else {
            cfg.callback.clone()
        };
    NylasPublicConfig {
        name: cfg.name.clone(),
        application_id: cfg.settings.application_id.clone(),
        region: cfg.settings.region,
        environment: cfg.environment.clone(),
        callback,
        accounts: cfg
            .accounts
            .iter()
            .map(|a| NylasPublicAccount {
                email: a.email.clone(),
                provider: a.provider.clone(),
            })
            .collect(),
    }
}

fn oauth_cookie(value: &str, max_age: u32, secure: bool) -> String {
    let secure_flag = if secure { "; Secure" } else { "" };
    format!(
        "{OAUTH_COOKIE}={value}; Max-Age={max_age}; HttpOnly; SameSite=Lax; Path={CALLBACK_PATH}{secure_flag}"
    )
}

fn redirect_oauth(
    disposition: &str,
    clear: bool,
    return_to: Option<&str>,
    secure: bool,
) -> Response {
    let dest = if return_to == Some("mail") {
        "/app/settings/mail?nylas="
    } else {
        "/app/settings/connections?category=mail&nylas="
    };
    let location = format!("{dest}{disposition}");
    let mut res = axum::response::Response::new(axum::body::Body::empty());
    *res.status_mut() = StatusCode::SEE_OTHER;
    if let Ok(val) = HeaderValue::from_str(&location) {
        res.headers_mut().insert(header::LOCATION, val);
    }
    apply_api_headers(res.headers_mut());
    if clear {
        let cookie_val = oauth_cookie("", 0, secure);
        if let Ok(val) = HeaderValue::from_str(&cookie_val) {
            res.headers_mut().append(header::SET_COOKIE, val);
        }
    }
    res
}

async fn require_nylas_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(String, Option<String>), Response> {
    let Some(origin) = resolve_allowed_origin(headers, &state.config) else {
        return Err(json_error(StatusCode::FORBIDDEN, "forbidden"));
    };
    if state.sessions.as_ref().is_some_and(|s| s.is_configured()) {
        let tok = state
            .sessions
            .as_ref()
            .and_then(|s| s.read_session_cookie(headers));
        let valid = match (state.sessions.as_ref(), tok.as_deref()) {
            (Some(s), Some(t)) => s.is_admin_session(t).await,
            _ => false,
        };
        if !valid {
            return Err(json_error(StatusCode::UNAUTHORIZED, "login_required"));
        }
        return Ok((origin, tok));
    }
    Ok((origin, None))
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/status",
    operation_id = "nylasStatus",
    responses((status = 200, description = "nylasStatus", body = getrich_core::contracts::NylasStatusResponse))
)]
pub async fn get_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let Some(nylas) = state.nylas.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "missing_route");
    };
    let (origin, _) = match require_nylas_session(&state, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !check_same_origin(&headers, "GET", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let callback_url = state
        .config
        .integration_callback_url(&origin, CALLBACK_PATH);
    match load_current_nylas_config(nylas).await {
        Ok(cfg) => json_ok(
            StatusCode::OK,
            &NylasStatusResponse {
                managed: if nylas.managed { Some(true) } else { None },
                tracking_available: nylas.tracking_available,
                configured: cfg
                    .as_ref()
                    .map(|config| to_public_config(config, &callback_url)),
                callback_url,
            },
        ),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/test",
    operation_id = "nylasTest",
    request_body = getrich_core::contracts::NylasTestRequest,
    responses((status = 200, description = "nylasTest", body = getrich_core::contracts::NylasTestResponse))
)]
pub async fn post_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Some(nylas) = state.nylas.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "missing_route");
    };
    let (origin, _) = match require_nylas_session(&state, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    if nylas.managed {
        return json_error(StatusCode::METHOD_NOT_ALLOWED, "managed_configuration");
    }
    if uri.query().is_some_and(|q| !q.is_empty())
        || !is_json_content_type(&headers)
        || body.len() > 8192
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(req) = serde_json::from_slice::<NylasTestRequest>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let Some((name_raw, region, api_key)) = req.validate() else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };

    let Ok(_guard) = nylas.op_lock.try_lock() else {
        return json_error(StatusCode::CONFLICT, "busy");
    };

    *nylas.draft.lock().await = None;
    let Ok(base_url_override) = resolve_isolated_test_nylas_origin(
        std::env::var("GETRICH_ISOLATED_TEST_MODE").ok().as_deref() == Some("1"),
        std::env::var("GETRICH_TEST_NYLAS_API_ORIGIN")
            .ok()
            .as_deref(),
    ) else {
        return json_error(StatusCode::CONFLICT, "invalid_configuration");
    };
    let temp_settings = NylasSettings {
        application_id: String::new(),
        region,
        api_key: api_key.clone(),
        base_url_override,
    };

    let app_info = match nylas.client.application(&temp_settings).await {
        Ok(info) => info,
        Err(e) => return json_error(nylas_error_status(e.code), e.code),
    };

    let full_settings = NylasSettings {
        application_id: app_info.application_id.clone(),
        region,
        api_key,
        base_url_override: temp_settings.base_url_override,
    };
    let callback_url = state
        .config
        .integration_callback_url(&origin, CALLBACK_PATH);
    let callback_state = match nylas
        .client
        .callback_registered(&full_settings, &callback_url)
        .await
    {
        Ok(true) => "registered".to_string(),
        Ok(false) => "missing".to_string(),
        Err(_) => "unknown".to_string(),
    };

    let test_id = NylasRuntime::new_random_id();
    let trimmed_name = name_raw.trim().to_string();
    let result = NylasPublicConfig {
        name: trimmed_name.clone(),
        application_id: full_settings.application_id.clone(),
        region,
        environment: app_info.environment.clone(),
        callback: Some(callback_state.clone()),
        accounts: vec![],
    };

    *nylas.draft.lock().await = Some(PendingNylasDraft {
        test_id: test_id.clone(),
        expires_ms: chrono::Utc::now().timestamp_millis() + TTL_MS,
        settings: full_settings,
        name: trimmed_name,
        environment: app_info.environment,
        callback_state,
    });

    json_ok(StatusCode::OK, &NylasTestResponse { test_id, result })
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/save",
    operation_id = "nylasSave",
    request_body = getrich_core::contracts::NylasSaveRequest,
    responses((status = 200, description = "nylasSave", body = getrich_core::contracts::NylasSaveResponse))
)]
pub async fn post_save(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Some(nylas) = state.nylas.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "missing_route");
    };
    let (origin, _) = match require_nylas_session(&state, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    if nylas.managed {
        return json_error(StatusCode::METHOD_NOT_ALLOWED, "managed_configuration");
    }
    if uri.query().is_some_and(|q| !q.is_empty())
        || !is_json_content_type(&headers)
        || body.len() > 8192
    {
        return json_error(StatusCode::BAD_REQUEST, "stale_test");
    }
    let Ok(req) = serde_json::from_slice::<NylasSaveRequest>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "stale_test");
    };

    let Ok(_guard) = nylas.op_lock.try_lock() else {
        return json_error(StatusCode::CONFLICT, "busy");
    };

    let now = chrono::Utc::now().timestamp_millis();
    let draft_opt = nylas.draft.lock().await.take();
    let Some(draft) = draft_opt else {
        return json_error(StatusCode::CONFLICT, "stale_test");
    };
    if draft.test_id != req.test_id || draft.expires_ms < now {
        return json_error(StatusCode::CONFLICT, "stale_test");
    }

    let current = match load_current_nylas_config(nylas).await {
        Ok(c) => c,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    };
    if let Some(ref cur) = current
        && (cur.settings.application_id != draft.settings.application_id
            || cur.settings.region != draft.settings.region)
    {
        return json_error(StatusCode::CONFLICT, "application_mismatch");
    }

    let accounts = current.map(|c| c.accounts).unwrap_or_default();
    let revision = hex::encode(Sha256::digest(NylasRuntime::new_random_id().as_bytes()));
    let saved = LocalNylasJsonConfig {
        enabled: true,
        name: draft.name,
        application_id: draft.settings.application_id,
        region: draft.settings.region,
        api_key: draft.settings.api_key,
        environment: draft.environment,
        callback: Some(draft.callback_state),
        revision,
        accounts,
    };

    if let Some(parent) = nylas.local_json_path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let json_str = serde_json::to_string_pretty(&saved).unwrap_or_default();
    if tokio::fs::write(&nylas.local_json_path, json_str)
        .await
        .is_err()
    {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    }
    *nylas.authorization.lock().await = None;

    let callback_url = state
        .config
        .integration_callback_url(&origin, CALLBACK_PATH);
    json_ok(
        StatusCode::OK,
        &NylasSaveResponse {
            configured: NylasPublicConfig {
                name: saved.name,
                application_id: saved.application_id,
                region: saved.region,
                environment: saved.environment,
                callback: saved.callback,
                accounts: saved
                    .accounts
                    .into_iter()
                    .map(|a| NylasPublicAccount {
                        email: a.email,
                        provider: a.provider,
                    })
                    .collect(),
            },
            callback_url,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/integrations/nylas/authorize",
    operation_id = "nylasAuthorize",
    request_body = NylasAuthorizeRequest,
    responses((status = 200, description = "nylasAuthorize", body = NylasAuthorizeResponse))
)]
pub async fn post_authorize(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Some(nylas) = state.nylas.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "missing_route");
    };
    let (origin, session_id) = match require_nylas_session(&state, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    }
    if uri.query().is_some_and(|q| !q.is_empty())
        || !is_json_content_type(&headers)
        || body.len() > 8192
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let Ok(req) = serde_json::from_slice::<NylasAuthorizeRequest>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    if !req.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }

    let Ok(_guard) = nylas.op_lock.try_lock() else {
        return json_error(StatusCode::CONFLICT, "busy");
    };

    let Ok(Some(current)) = load_current_nylas_config(nylas).await else {
        return json_error(StatusCode::CONFLICT, "missing_configuration");
    };
    if !current.enabled {
        return json_error(StatusCode::CONFLICT, "integration_disabled");
    }

    let callback_url = state
        .config
        .integration_callback_url(&origin, CALLBACK_PATH);
    match nylas
        .client
        .callback_registered(&current.settings, &callback_url)
        .await
    {
        Ok(true) => {}
        _ => return json_error(StatusCode::CONFLICT, "callback_unavailable"),
    }

    let mut reconnect_id = None;
    let mut reconnect_email = None;
    if let Some(ref email) = req.reauthorize_email {
        let Some(provider) = req.provider else {
            return json_error(StatusCode::BAD_REQUEST, "invalid_input");
        };
        let prov_str = serde_json::to_value(provider)
            .ok()
            .and_then(|v| v.as_str().map(ToString::to_string))
            .unwrap_or_default();
        let matches: Vec<&LocalNylasJsonAccount> = current
            .accounts
            .iter()
            .filter(|a| {
                a.provider.as_deref() == Some(prov_str.as_str())
                    && a.email
                        .as_deref()
                        .is_some_and(|e| e.eq_ignore_ascii_case(email))
            })
            .collect();
        if matches.len() != 1 {
            return json_error(StatusCode::CONFLICT, "mail_not_connected");
        }
        reconnect_id = Some(matches[0].id.clone());
        reconnect_email = matches[0].email.clone();
    }

    let state_token = NylasRuntime::new_random_id();
    let prov_str = req.provider.map(|p| match p {
        getrich_core::contracts::NylasAuthProvider::Google => "google",
        getrich_core::contracts::NylasAuthProvider::Microsoft => "microsoft",
        getrich_core::contracts::NylasAuthProvider::Imap => "imap",
        getrich_core::contracts::NylasAuthProvider::Yahoo => "yahoo",
        getrich_core::contracts::NylasAuthProvider::Icloud => "icloud",
    });

    let auth_url = match nylas.client.authorization_url(
        &current.settings,
        &callback_url,
        &state_token,
        prov_str,
        reconnect_email.as_deref(),
    ) {
        Ok(u) => u,
        Err(e) => return json_error(nylas_error_status(e.code), e.code),
    };

    *nylas.authorization.lock().await = Some(PendingOAuthState {
        state: state_token.clone(),
        origin,
        session_id,
        expires_ms: chrono::Utc::now().timestamp_millis() + TTL_MS,
        revision: current.revision,
        return_to: req.return_to,
        grant_ref: reconnect_id,
    });

    let mut res = json_ok(StatusCode::OK, &NylasAuthorizeResponse { url: auth_url });
    let cookie_val = oauth_cookie(&state_token, 300, state.config.uses_public_https());
    if let Ok(val) = HeaderValue::from_str(&cookie_val) {
        res.headers_mut().append(header::SET_COOKIE, val);
    }
    res
}

#[utoipa::path(
    get,
    path = "/api/integrations/nylas/callback",
    operation_id = "nylasCallback",
    params(
        ("state" = String, Query, description = "Authorization attempt state"),
        ("code" = Option<String>, Query, description = "Authorization code on approval"),
        ("error" = Option<String>, Query, description = "Provider error on denial")
    ),
    responses((status = 303, description = "nylasCallback"))
)]
pub async fn get_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(nylas) = state.nylas.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "missing_route");
    };
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden");
    };

    let secure = state.config.uses_public_https();
    let Ok(_guard) = nylas.op_lock.try_lock() else {
        return redirect_oauth("busy", false, None, secure);
    };
    let attempt = {
        let mut guard = nylas.authorization.lock().await;
        let Some(ref pending) = *guard else {
            return redirect_oauth("expired", false, None, secure);
        };
        if state.sessions.as_ref().is_some_and(|s| s.is_configured()) {
            let active = match (state.sessions.as_ref(), pending.session_id.as_deref()) {
                (Some(s), Some(sid)) => s.is_admin_session(sid).await,
                _ => false,
            };
            if !active {
                return redirect_oauth("expired", false, None, secure);
            }
        }
        let state_param = params.get("state").map(String::as_str);
        let cookie_state = read_cookie(&headers, OAUTH_COOKIE);
        let now = chrono::Utc::now().timestamp_millis();
        if state_param != Some(pending.state.as_str())
            || cookie_state.as_deref() != Some(pending.state.as_str())
            || pending.origin != origin
            || pending.expires_ms < now
        {
            return redirect_oauth("expired", false, None, secure);
        }
        guard.take().unwrap()
    };

    let return_to = attempt.return_to.as_deref();
    if params.contains_key("error") {
        return redirect_oauth("cancelled", true, return_to, secure);
    }
    let Some(code) = params
        .get("code")
        .filter(|c| !c.is_empty() && c.len() <= 4096)
    else {
        return redirect_oauth("failed", true, return_to, secure);
    };

    let Ok(Some(current)) = load_current_nylas_config(nylas).await else {
        return redirect_oauth("expired", true, return_to, secure);
    };
    if current.revision != attempt.revision {
        return redirect_oauth("expired", true, return_to, secure);
    }

    let callback_url = state
        .config
        .integration_callback_url(&origin, CALLBACK_PATH);
    let Ok((grant_id, _profile)) = nylas
        .client
        .exchange(&current.settings, &callback_url, code)
        .await
    else {
        return redirect_oauth("failed", true, return_to, secure);
    };

    if let Some(ref expected_grant) = attempt.grant_ref
        && (expected_grant != &grant_id || !current.accounts.iter().any(|a| a.id == grant_id))
    {
        return redirect_oauth("failed", true, return_to, secure);
    }

    if let Some(ref pg) = current.pg_store {
        let Ok(account) = nylas.client.grant(&current.settings, &grant_id).await else {
            return redirect_oauth("failed", true, return_to, secure);
        };
        if state.sessions.as_ref().is_some_and(|s| s.is_configured()) {
            let active = match (state.sessions.as_ref(), attempt.session_id.as_deref()) {
                (Some(s), Some(sid)) => s.is_admin_session(sid).await,
                _ => false,
            };
            if !active {
                return redirect_oauth("expired", true, return_to, secure);
            }
        }
        if pg
            .bind_account(
                &account.id,
                account.email.as_deref(),
                account.provider.as_deref(),
                &attempt.revision,
            )
            .await
            .is_err()
        {
            return redirect_oauth("failed", true, return_to, secure);
        }
        nylas.client.invalidate_folder_cache(
            &current.settings.application_id,
            current.settings.region_str(),
            &account.id,
        );
    } else if let Ok(raw) = tokio::fs::read_to_string(&nylas.local_json_path).await
        && let Ok(mut json_cfg) = serde_json::from_str::<LocalNylasJsonConfig>(&raw)
    {
        let account = nylas
            .client
            .grant(&current.settings, &grant_id)
            .await
            .unwrap_or(getrich_integrations::nylas::NylasGrantRecord {
                id: grant_id.clone(),
                email: None,
                provider: None,
            });
        json_cfg.accounts.retain(|a| a.id != grant_id);
        json_cfg.accounts.push(LocalNylasJsonAccount {
            id: account.id,
            email: account.email,
            provider: account.provider,
        });
        json_cfg.callback = Some("registered".to_string());
        let _ = tokio::fs::write(
            &nylas.local_json_path,
            serde_json::to_string_pretty(&json_cfg).unwrap_or_default(),
        )
        .await;
    }

    redirect_oauth("connected", true, return_to, secure)
}

pub fn nylas_error_response(err: NylasError) -> Response {
    // An interactive GET may report that a resource was not found; this HTTP
    // response does not authorize deleting the cached copy in background sync.
    if err.code == CORROBORATE_MESSAGE_ABSENCE {
        return json_error(StatusCode::NOT_FOUND, "provider_not_found");
    }
    let status = nylas_error_status(err.code);
    if err.code == "provider_limit"
        && let Some(wait) = err
            .retry_after
            .as_deref()
            .filter(|s| s.len() <= 6 && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u64>().ok())
    {
        return crate::routes::json_error_retry_after(status, err.code, wait);
    }
    json_error(status, err.code)
}
