use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use getrich_core::contracts::{
    ApiErrorResponse, EmptyObject, FrankfurterLastStatus, FrankfurterSettings,
    FrankfurterTestRequest, FrankfurterUpdateRequest, LoginRequest, MailPreferences,
    MailPreferencesPatch, NotificationClaimRequest, NotificationWaitRequest,
    NotificationWaitResponse, PREFERENCES_PATCH_BODY_LIMIT, PushAckRequest, PushAckResponse,
    PushStatusResponse, PushSubscribeRequest, PushTestRequest, PushTestResponse, SessionResponse,
    SystemCapabilitiesResponse,
};
use getrich_core::crypto::EncryptionContext;
use getrich_core::validation::is_uuid;
use getrich_db::frankfurter::{
    default_frankfurter_settings, frankfurter_subject, normalize_assets,
};
use getrich_integrations::frankfurter::verify_frankfurter_rates;
use getrich_integrations::web_push::{
    push_endpoint_digest, send_web_push_with_client, valid_push_timezone,
    validate_push_subscription,
};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

use crate::auth::{
    AuthFailure, PUSH_COOKIE_NAME, SESSION_TTL_SECS, SessionEntry, check_same_origin, read_cookie,
    resolve_allowed_origin,
};
use crate::routes::{
    apply_api_headers, is_json_content_type, json_error, json_error_retry_after, json_ok,
};
use crate::state::{
    AppState, ForegroundNotificationItem, notification_subject, push_encryption_workspace,
};

pub(crate) async fn require_auth_and_origin(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(String, SessionEntry, Option<String>, Option<String>), Response> {
    require_auth_and_origin_inner(state, headers, method, Some(uri)).await
}

/// A missing, expired or non-admin session is not the same as a temporarily
/// unavailable session store. Callers of required-admin routes stay closed
/// in both cases but only the former needs the user to sign in again.
pub(crate) async fn require_admin_access_session(
    state: &AppState,
    token: Option<&str>,
) -> Result<SessionEntry, Response> {
    let invalid = || json_error(StatusCode::UNAUTHORIZED, "login_required");
    let sessions = state.sessions.as_ref().ok_or_else(invalid)?;
    let token = token.ok_or_else(invalid)?;
    match sessions.lookup_session(token).await {
        Ok(Some(session)) if sessions.is_super_admin(&session.email) => Ok(session),
        Ok(_) => Err(invalid()),
        Err(_) => Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "account_api_unavailable",
        )),
    }
}

/// Only for routes that have already extracted their declared, typed query.
pub(crate) async fn require_auth_and_origin_with_query<T>(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    _query: &axum::extract::Query<T>,
) -> Result<(String, SessionEntry, Option<String>, Option<String>), Response> {
    require_auth_and_origin_inner(state, headers, method, None).await
}

async fn require_auth_and_origin_inner(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri_without_query: Option<&Uri>,
) -> Result<(String, SessionEntry, Option<String>, Option<String>), Response> {
    let Some(origin) = resolve_allowed_origin(headers, &state.config) else {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    };
    if !check_same_origin(headers, method, &origin) {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    let Some(ref sessions) = state.sessions else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "account_api_unavailable",
        ));
    };
    if !sessions.is_configured() {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "account_api_unavailable",
        ));
    }
    if uri_without_query
        .and_then(Uri::query)
        .is_some_and(|q| !q.is_empty())
    {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_request"));
    }
    let token = sessions.read_session_cookie(headers);
    let device = read_cookie(headers, PUSH_COOKIE_NAME);
    let Some(ref tok) = token else {
        return Err(json_error(StatusCode::UNAUTHORIZED, "login_required"));
    };
    let session = match sessions.lookup_session(tok).await {
        Ok(Some(session)) => session,
        Ok(None) => return Err(json_error(StatusCode::UNAUTHORIZED, "login_required")),
        Err(_) => {
            return Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "account_api_unavailable",
            ));
        }
    };
    Ok((origin, session, token, device))
}

pub(crate) fn parse_json_body<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: &Bytes,
    limit: usize,
) -> Result<T, ()> {
    if !is_json_content_type(headers) || body.len() > limit {
        return Err(());
    }
    serde_json::from_slice::<T>(body).map_err(|_| ())
}

#[utoipa::path(
    get,
    path = "/api/system/capabilities",
    operation_id = "systemCapabilities",
    responses((status = 200, body = SystemCapabilitiesResponse))
)]
pub async fn get_system_capabilities(State(state): State<Arc<AppState>>) -> Response {
    let account_api_enabled = state.sessions.as_ref().is_some_and(|s| s.is_configured());
    let mail_enabled =
        state.config.is_mail_enabled() || state.mail.is_some() || state.gmail_store.is_some();
    let mut capabilities = vec![
        "desktop-sync-v1".to_string(),
        "notifications-v1".to_string(),
    ];
    if account_api_enabled {
        capabilities.push("account-auth".to_string());
    }
    if mail_enabled {
        capabilities.push("mail-gmail".to_string());
    }
    if state.notifications.is_some() {
        capabilities.push("unified-notifications".to_string());
        capabilities.push("notification-claims-v1".to_string());
    }
    json_ok(
        StatusCode::OK,
        &SystemCapabilitiesResponse {
            server_version: env!("CARGO_PKG_VERSION").to_string(),
            api_version: "1".to_string(),
            min_desktop_version: "0.1.52".to_string(),
            recommended_desktop_version: env!("CARGO_PKG_VERSION").to_string(),
            account_api_enabled,
            mail_enabled,
            capabilities,
        },
    )
}

#[utoipa::path(
    get,
    path = "/api/account/session",
    operation_id = "accountSession",
    responses(
        (status = 200, description = "accountSession", body = SessionResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorResponse),
        (status = 503, description = "Session service temporarily unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let is_admin = state
        .sessions
        .as_ref()
        .is_some_and(|s| s.is_super_admin(&session.email));
    json_ok(
        StatusCode::OK,
        &SessionResponse {
            email: session.email,
            is_super_admin: is_admin,
            vaultwarden_origin: super::vaultwarden::active_vaultwarden_origin(&state, &headers)
                .await,
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/login",
    operation_id = "accountLogin",
    request_body = LoginRequest,
    params(("x-getrich-desktop-session" = Option<String>, Header, description = "Set to 1 to remember a native desktop device")),
    responses(
        (status = 200, description = "accountLogin", body = SessionResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorResponse),
        (status = 503, description = "Session service temporarily unavailable", body = ApiErrorResponse)
    )
)]
pub async fn post_login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Some(ref sessions) = state.sessions else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
    };
    if !sessions.is_configured() {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
    }
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Ok(req) = parse_json_body::<LoginRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some((email, password)) = req.validate_and_normalize() else {
        return json_error(StatusCode::UNAUTHORIZED, "invalid_credentials");
    };
    let old_token = sessions.read_session_cookie(&headers);
    let desktop_login = headers
        .get("x-getrich-desktop-session")
        .is_some_and(|value| value == "1");
    match sessions
        .authenticate_for(&email, password, old_token.as_deref(), desktop_login)
        .await
    {
        Ok((token, _entry)) => {
            let desktop_token = if desktop_login {
                if let Some(old) = sessions.read_desktop_cookie(&headers)
                    && sessions.revoke_desktop(&old).await.is_err()
                {
                    let _ = sessions.delete_session(&token).await;
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "desktop_session_unavailable",
                    );
                }
                match sessions.enroll_desktop(&email, &token).await {
                    Ok(token) => token,
                    Err(_) => {
                        let _ = sessions.delete_session(&token).await;
                        return json_error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "desktop_session_unavailable",
                        );
                    }
                }
            } else {
                None
            };
            let is_admin = sessions.is_super_admin(&email);
            let mut res = json_ok(
                StatusCode::OK,
                &SessionResponse {
                    email,
                    is_super_admin: is_admin,
                    vaultwarden_origin: super::vaultwarden::active_vaultwarden_origin(
                        &state, &headers,
                    )
                    .await,
                },
            );
            if let Ok(cookie_val) =
                HeaderValue::from_str(&sessions.cookie_header(&token, SESSION_TTL_SECS))
            {
                res.headers_mut().append(header::SET_COOKIE, cookie_val);
            }
            if let Some(token) = desktop_token
                && let Ok(value) = HeaderValue::from_str(&sessions.desktop_cookie_header(&token))
            {
                res.headers_mut().append(header::SET_COOKIE, value);
            }
            res
        }
        Err(AuthFailure::Unavailable) => {
            json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable")
        }
        Err(AuthFailure::RateLimited) => {
            json_error_retry_after(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", 60)
        }
        Err(AuthFailure::InvalidCredentials) => {
            json_error(StatusCode::UNAUTHORIZED, "invalid_credentials")
        }
    }
}

#[utoipa::path(
    post,
    path = "/api/account/desktop/refresh",
    operation_id = "desktopSessionRefresh",
    responses(
        (status = 200, description = "Desktop account session renewed", body = SessionResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Device authorization no longer valid", body = ApiErrorResponse),
        (status = 403, description = "Request not allowed", body = ApiErrorResponse),
        (status = 503, description = "Session service temporarily unavailable", body = ApiErrorResponse)
    )
)]
pub async fn post_desktop_session_refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    if uri.query().is_some() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(sessions) = state.sessions.as_ref().filter(|s| s.is_configured()) else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
    };
    let Some(device) = sessions.read_desktop_cookie(&headers) else {
        return json_error(StatusCode::UNAUTHORIZED, "desktop_session_revoked");
    };
    let access = sessions.read_session_cookie(&headers);
    let (token, entry) = match sessions.refresh_desktop(&device, access.as_deref()).await {
        Ok(Some(session)) => session,
        Ok(None) => return json_error(StatusCode::UNAUTHORIZED, "desktop_session_revoked"),
        Err(_) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "desktop_session_unavailable",
            );
        }
    };
    let mut res = json_ok(
        StatusCode::OK,
        &SessionResponse {
            is_super_admin: sessions.is_super_admin(&entry.email),
            vaultwarden_origin: super::vaultwarden::active_vaultwarden_origin(&state, &headers)
                .await,
            email: entry.email,
        },
    );
    if let Ok(cookie) = HeaderValue::from_str(&sessions.cookie_header(&token, SESSION_TTL_SECS)) {
        res.headers_mut().append(header::SET_COOKIE, cookie);
    }
    res
}

#[utoipa::path(
    post,
    path = "/api/account/logout",
    operation_id = "accountLogout",
    request_body = Option<EmptyObject>,
    responses(
        (status = 200, description = "accountLogout", body = EmptyObject),
        (status = 503, description = "Session service temporarily unavailable", body = ApiErrorResponse)
    )
)]
pub async fn post_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    };
    if !check_same_origin(&headers, "POST", &origin) {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Some(ref sessions) = state.sessions else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
    };
    if !sessions.is_configured() {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
    }
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    // Keep notification cleanup on the still-active access session, then revoke
    // even when only the device cookie remains (e.g. after a server restart).
    let token = sessions.read_session_cookie(&headers);
    let device = read_cookie(&headers, PUSH_COOKIE_NAME);
    if let Some(ref tok) = token {
        if let Some(session) = sessions.get_session(tok).await
            && let Some(dev) = device.as_deref()
        {
            if let Some(notifications) = state.notifications.as_ref() {
                notifications.foreground.unregister(dev).await;
            }
            if let (Some(push), Ok(uuid)) = (state.push.as_ref(), Uuid::parse_str(dev)) {
                let subject = notification_subject(&state.config, &session.email);
                let _ = push.store.remove_device(&subject, uuid).await;
                push.foreground.unregister(dev).await;
            }
        }
        if sessions.delete_session(tok).await.is_err() {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable");
        }
    }

    if let Some(device) = sessions.read_desktop_cookie(&headers)
        && sessions.revoke_desktop(&device).await.is_err()
    {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "desktop_session_unavailable",
        );
    }
    let mut res = json_ok(StatusCode::OK, &EmptyObject {});
    if let Ok(cookie) = HeaderValue::from_str(&sessions.desktop_cookie_header("")) {
        res.headers_mut().append(header::SET_COOKIE, cookie);
    }
    if let Ok(v1) = HeaderValue::from_str(&sessions.cookie_header("", 0)) {
        res.headers_mut().append(header::SET_COOKIE, v1);
    }
    if let Ok(v2) = HeaderValue::from_str(&sessions.push_cookie_header("", 0)) {
        res.headers_mut().append(header::SET_COOKIE, v2);
    }
    res
}

#[utoipa::path(
    get,
    path = "/api/account/mail-preferences",
    operation_id = "preferencesRead",
    responses((status = 200, description = "preferencesRead", body = MailPreferences))
)]
pub async fn get_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Some(ref store) = state.prefs_store else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "not_available");
    };
    let subject = notification_subject(&state.config, &session.email);
    match store.read(&subject).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/mail-preferences",
    operation_id = "preferencesUpdate",
    request_body = MailPreferencesPatch,
    responses((status = 200, description = "preferencesUpdate", body = MailPreferences))
)]
pub async fn patch_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Some(ref store) = state.prefs_store else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "not_available");
    };
    let Ok(patch) =
        parse_json_body::<MailPreferencesPatch>(&headers, &body, PREFERENCES_PATCH_BODY_LIMIT)
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !patch.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_preferences");
    }
    let subject = notification_subject(&state.config, &session.email);
    match store.update(&subject, &patch).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

fn frankfurter_defaults(state: &AppState) -> FrankfurterSettings {
    state
        .config
        .frankfurter_defaults
        .clone()
        .unwrap_or_else(default_frankfurter_settings)
}

async fn read_frankfurter_state(
    state: &AppState,
    subject: &str,
) -> Result<FrankfurterSettings, ()> {
    if let Some(ref store) = state.frankfurter_store {
        store
            .read_record(subject)
            .await
            .map(|record| {
                record
                    .map(|r| r.settings)
                    .unwrap_or_else(|| frankfurter_defaults(state))
            })
            .map_err(|_| ())
    } else {
        let mem = state.frankfurter_mem.lock().await;
        Ok(mem
            .get(subject)
            .cloned()
            .unwrap_or_else(|| frankfurter_defaults(state)))
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/frankfurter",
    operation_id = "frankfurterRead",
    responses((status = 200, description = "frankfurterRead", body = FrankfurterSettings))
)]
pub async fn get_frankfurter(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let subject = frankfurter_subject(state.config.production_admin, &session.email);
    match read_frankfurter_state(&state, &subject).await {
        Ok(s) => json_ok(StatusCode::OK, &s),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    patch,
    path = "/api/account/integrations/frankfurter",
    operation_id = "frankfurterUpdate",
    request_body = FrankfurterUpdateRequest,
    responses((status = 200, description = "frankfurterUpdate", body = FrankfurterSettings))
)]
pub async fn patch_frankfurter(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(patch) = parse_json_body::<FrankfurterUpdateRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !patch.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let subject = frankfurter_subject(state.config.production_admin, &session.email);

    for _attempt in 0..3 {
        let (prev_settings, prev_rev) = if let Some(ref store) = state.frankfurter_store {
            match store.read_record(&subject).await {
                Ok(Some(rec)) => (rec.settings, rec.revision),
                Ok(None) => (frankfurter_defaults(&state), None),
                Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
            }
        } else {
            let mem = state.frankfurter_mem.lock().await;
            (
                mem.get(&subject)
                    .cloned()
                    .unwrap_or_else(|| frankfurter_defaults(&state)),
                None,
            )
        };

        let api_url = patch
            .api_url
            .as_deref()
            .unwrap_or(&prev_settings.api_url)
            .trim_end_matches('/');
        if api_url != getrich_core::contracts::FRANKFURTER_PUBLIC_API {
            return json_error(
                StatusCode::BAD_REQUEST,
                "仅支持 Frankfurter 官方公开 API 地址。",
            );
        }
        let mut next = FrankfurterSettings {
            api_url: api_url.into(),
            enabled: patch.enabled.unwrap_or(prev_settings.enabled),
            base_currency: patch
                .base_currency
                .as_ref()
                .map(|s| s.to_uppercase())
                .unwrap_or(prev_settings.base_currency),
            enabled_assets: patch
                .enabled_assets
                .as_ref()
                .map(|list| normalize_assets(list))
                .unwrap_or(prev_settings.enabled_assets),
            sync_frequency: patch.sync_frequency.unwrap_or(prev_settings.sync_frequency),
            last_status: FrankfurterLastStatus::Unverified,
            last_checked_at: None,
        };

        // Saving preferences while paused does not call the rates provider.
        // The separate test route remains available on explicit request.
        if next.enabled {
            let probe = verify_frankfurter_rates(
                &state.http_client,
                Some(&next.api_url),
                &next.base_currency,
                &next.enabled_assets,
            )
            .await;
            if matches!(
                probe.state,
                getrich_core::contracts::FrankfurterTestState::Error
            ) {
                return json_error(StatusCode::UNPROCESSABLE_ENTITY, &probe.message);
            }
            next.last_status = FrankfurterLastStatus::Healthy;
            next.last_checked_at = Some(probe.checked_at);
        }

        if let Some(ref store) = state.frankfurter_store {
            match store
                .upsert_if_unchanged(&subject, &next, prev_rev.as_deref())
                .await
            {
                Ok(Some(saved)) => return json_ok(StatusCode::OK, &saved),
                Ok(None) => continue,
                Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
            }
        } else {
            let mut mem = state.frankfurter_mem.lock().await;
            mem.insert(subject.clone(), next.clone());
            return json_ok(StatusCode::OK, &next);
        }
    }

    json_error(StatusCode::CONFLICT, "配置刚在其他窗口更新，请重试。")
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/frankfurter/test",
    operation_id = "frankfurterTest",
    request_body = FrankfurterTestRequest,
    responses((status = 200, description = "frankfurterTest", body = getrich_core::contracts::FrankfurterTestResponse))
)]
pub async fn post_frankfurter_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _tok, _dev) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Ok(input) = parse_json_body::<FrankfurterTestRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !input.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let subject = frankfurter_subject(state.config.production_admin, &session.email);
    let Ok(current) = read_frankfurter_state(&state, &subject).await else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    };
    let base = input
        .base_currency
        .as_deref()
        .map(|s| s.to_uppercase())
        .unwrap_or(current.base_currency);
    let quotes = input
        .enabled_assets
        .as_deref()
        .map(normalize_assets)
        .unwrap_or(current.enabled_assets);
    let api_url = input
        .api_url
        .as_deref()
        .unwrap_or(&current.api_url)
        .trim_end_matches('/');
    if api_url != getrich_core::contracts::FRANKFURTER_PUBLIC_API {
        return json_error(
            StatusCode::BAD_REQUEST,
            "仅支持 Frankfurter 官方公开 API 地址。",
        );
    }
    let res = verify_frankfurter_rates(&state.http_client, Some(api_url), &base, &quotes).await;
    json_ok(StatusCode::OK, &res)
}

#[utoipa::path(
    get,
    path = "/api/account/mail-push",
    operation_id = "pushStatus",
    responses((status = 200, description = "pushStatus", body = PushStatusResponse))
)]
pub async fn get_push_status(
    State(state): State<Arc<AppState>>,
    method: axum::http::Method,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _tok, device) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let (Some(push), Some(crypto)) = (state.push.as_ref(), state.crypto.as_ref()) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let subject = notification_subject(&state.config, &session.email);
    let mut endpoint_hash = None;
    let mut binding = None;
    let mut policy = None;
    if let Some(dev_str) = device.as_deref().filter(|s| is_uuid(s))
        && let Ok(uuid) = Uuid::parse_str(dev_str)
        && let Ok(Some(rec)) = push.store.read_device(&subject, uuid).await
    {
        let ctx = EncryptionContext {
            purpose: "mail-web-push",
            workspace_id: push_encryption_workspace(&state.config),
            record_id: dev_str,
        };
        if let Ok(plain) = crypto.decrypt(&rec.encrypted_subscription, &ctx)
            && let Ok(sub) =
                serde_json::from_str::<getrich_core::contracts::PushSubscription>(&plain)
        {
            endpoint_hash = Some(push_endpoint_digest(&sub.endpoint));
            let current_binding =
                crate::notifications::push_binding(crypto, dev_str, &rec.encrypted_subscription);
            // A delayed push may predate a preview opt-out or a quiet period.
            // Share the live receiver's time-zone and preference evaluation.
            if method == axum::http::Method::HEAD
                && let Some(runtime) = &state.notifications
                && let Ok((prefs, awake)) = runtime
                    .store
                    .online_preferences(&subject, std::slice::from_ref(&rec.time_zone))
                    .await
            {
                let mut flags = vec![];
                let scope_flag;
                if prefs.browser_notifications_enabled
                    && awake.is_none_or(|zones| zones.contains(&rec.time_zone))
                {
                    flags.push("enabled");
                    for (name, on) in [
                        ("mail", prefs.mail_notifications_enabled),
                        ("chat", prefs.chat_notifications_enabled),
                        ("task", prefs.task_notifications_enabled),
                        ("preview", prefs.mail_notification_preview),
                        ("sound", prefs.mail_notification_sound),
                    ] {
                        if on {
                            flags.push(name);
                        }
                    }
                    if prefs.mail_notifications_enabled && prefs.mail_notification_scope != "all" {
                        let scope = crate::notifications::push_mail_scope(
                            crypto,
                            &current_binding,
                            &prefs.mail_notification_scope,
                        );
                        scope_flag = format!("mail-scope:{scope}");
                        flags.push(&scope_flag);
                    }
                } else {
                    flags.push("muted");
                }
                policy = HeaderValue::from_str(&flags.join(" ")).ok();
            }
            binding = Some(current_binding);
        }
    }
    let mut response = json_ok(
        StatusCode::OK,
        &PushStatusResponse {
            public_key: push.vapid.public_key.clone(),
            endpoint_hash,
        },
    );
    // Axum serves HEAD through this same authenticated GET and strips the
    // body. Keep the service worker independent of the JSON status schema.
    if let Some(binding) = binding.and_then(|value| HeaderValue::from_str(&value).ok()) {
        response
            .headers_mut()
            .insert("x-getrich-push-binding", binding);
        if let Some(policy) = policy {
            response
                .headers_mut()
                .insert("x-getrich-push-policy", policy);
        }
    }
    response
}

#[utoipa::path(
    post,
    path = "/api/account/mail-push",
    operation_id = "pushSubscribe",
    request_body = PushSubscribeRequest,
    responses((status = 201, description = "Subscription saved", body = EmptyObject))
)]
pub async fn post_push_subscribe(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _tok, device) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let (Some(push), Some(crypto), Some(prefs_store)) = (
        state.push.as_ref(),
        state.crypto.as_ref(),
        state.prefs_store.as_ref(),
    ) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let Ok(req) = parse_json_body::<PushSubscribeRequest>(&headers, &body, 8192) else {
        return json_error(StatusCode::BAD_REQUEST, "subscription_rejected");
    };
    if !req.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "subscription_rejected");
    }
    let subject = notification_subject(&state.config, &session.email);
    let Ok(prefs) = prefs_store.read(&subject).await else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    };
    if !prefs.browser_notifications_enabled {
        return json_error(StatusCode::CONFLICT, "notifications_disabled");
    }
    let Some(approved) = validate_push_subscription(&req.subscription) else {
        return json_error(StatusCode::BAD_REQUEST, "subscription_rejected");
    };
    let Some(tz) = req.time_zone.as_deref().and_then(valid_push_timezone) else {
        return json_error(StatusCode::BAD_REQUEST, "subscription_rejected");
    };

    let dev_uuid = device
        .as_deref()
        .filter(|s| is_uuid(s))
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let dev_str = dev_uuid.to_string();
    let ctx = EncryptionContext {
        purpose: "mail-web-push",
        workspace_id: push_encryption_workspace(&state.config),
        record_id: &dev_str,
    };
    let plain = serde_json::to_string(&approved).unwrap_or_default();
    let Ok(sealed) = crypto.encrypt(&plain, &ctx) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    };
    match push
        .store
        .put_device(
            &subject,
            dev_uuid,
            &push_endpoint_digest(&approved.endpoint),
            &sealed,
            &tz,
        )
        .await
    {
        Ok(true) => {
            let mut res = json_ok(StatusCode::CREATED, &EmptyObject {});
            if let Some(ref sessions) = state.sessions
                && let Ok(val) =
                    HeaderValue::from_str(&sessions.push_cookie_header(&dev_str, 31_536_000))
            {
                res.headers_mut().append(header::SET_COOKIE, val);
            }
            res
        }
        Ok(false) => json_error(StatusCode::CONFLICT, "subscription_rejected"),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    delete,
    path = "/api/account/mail-push",
    operation_id = "pushDelete",
    responses((status = 200, description = "Subscription removed", body = EmptyObject))
)]
pub async fn delete_push(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, _tok, device) =
        match require_auth_and_origin(&state, &headers, "DELETE", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let Some(push) = state.push.as_ref() else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let subject = notification_subject(&state.config, &session.email);
    if let Some(dev_str) = device.as_deref().filter(|s| is_uuid(s))
        && let Ok(uuid) = Uuid::parse_str(dev_str)
    {
        let _ = push.store.remove_device(&subject, uuid).await;
        push.foreground.unregister(dev_str).await;
    }
    let mut res = json_ok(StatusCode::OK, &EmptyObject {});
    if let Some(ref sessions) = state.sessions
        && let Ok(val) = HeaderValue::from_str(&sessions.push_cookie_header("", 0))
    {
        res.headers_mut().append(header::SET_COOKIE, val);
    }
    res
}

#[utoipa::path(
    post,
    path = "/api/account/mail-push/test",
    operation_id = "pushTest",
    request_body = PushTestRequest,
    responses(
        (status = 200, description = "Diagnostic outcome", body = PushTestResponse),
        (status = 410, description = "Subscription unavailable", body = PushTestResponse),
        (status = 503, description = "Diagnostic not delivered", body = PushTestResponse)
    )
)]
pub async fn post_push_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, session, _tok, device) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let (Some(push), Some(crypto), Some(prefs_store)) = (
        state.push.as_ref(),
        state.crypto.as_ref(),
        state.prefs_store.as_ref(),
    ) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let Ok(req) = parse_json_body::<PushTestRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !req.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let subject = notification_subject(&state.config, &session.email);
    let Some(dev_str) = device.as_deref().filter(|s| is_uuid(s)) else {
        return json_ok(
            StatusCode::GONE,
            &PushTestResponse {
                result: "gone".to_string(),
            },
        );
    };
    let Ok(dev_uuid) = Uuid::parse_str(dev_str) else {
        return json_ok(
            StatusCode::GONE,
            &PushTestResponse {
                result: "gone".to_string(),
            },
        );
    };
    let Ok(Some(rec)) = push.store.read_device(&subject, dev_uuid).await else {
        return json_ok(
            StatusCode::GONE,
            &PushTestResponse {
                result: "gone".to_string(),
            },
        );
    };
    let Ok(prefs) = prefs_store.read(&subject).await else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error");
    };
    if !prefs.browser_notifications_enabled {
        return json_ok(
            StatusCode::SERVICE_UNAVAILABLE,
            &PushTestResponse {
                result: "disabled".to_string(),
            },
        );
    }
    let ctx = EncryptionContext {
        purpose: "mail-web-push",
        workspace_id: push_encryption_workspace(&state.config),
        record_id: dev_str,
    };
    let Ok(plain) = crypto.decrypt(&rec.encrypted_subscription, &ctx) else {
        return json_ok(
            StatusCode::GONE,
            &PushTestResponse {
                result: "gone".to_string(),
            },
        );
    };
    let Ok(sub) = serde_json::from_str::<getrich_core::contracts::PushSubscription>(&plain) else {
        return json_ok(
            StatusCode::GONE,
            &PushTestResponse {
                result: "gone".to_string(),
            },
        );
    };

    let payload = serde_json::json!({
        "title": "测试通知",
        "body": "邮件通知通道连接正常。",
        "path": "/app/mail",
        "tag": "mail-push-test",
        "binding": crate::notifications::push_binding(crypto, dev_str, &rec.encrypted_subscription),
        "testId": req.test_id,
    });
    let outcome =
        send_web_push_with_client(&push.http_client, &push.vapid, &sub, &payload, None).await;
    if outcome == "gone" {
        let _ = push.store.remove_device(&subject, dev_uuid).await;
    }
    let status = match outcome {
        "sent" | "quiet" | "empty" => StatusCode::OK,
        "gone" => StatusCode::GONE,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    json_ok(
        status,
        &PushTestResponse {
            result: outcome.to_string(),
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/mail-push/foreground/ack",
    operation_id = "pushAck",
    request_body = PushAckRequest,
    responses(
        (status = 200, description = "Foreground receipt accepted", body = PushAckResponse),
        (status = 409, description = "Foreground receipt not accepted", body = PushAckResponse)
    )
)]
pub async fn post_push_ack(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_origin, _session, tok, device) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let foreground = state
        .notifications
        .as_ref()
        .map(|n| Arc::clone(&n.foreground))
        .or_else(|| state.push.as_ref().map(|p| Arc::clone(&p.foreground)));
    let (Some(foreground), Some(dev), Some(session_tok)) =
        (foreground, device.as_deref(), tok.as_deref())
    else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let Ok(req) = parse_json_body::<PushAckRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !req.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let accepted = foreground.acknowledge(dev, session_tok, &req.receipt).await;
    json_ok(
        if accepted {
            StatusCode::OK
        } else {
            StatusCode::CONFLICT
        },
        &PushAckResponse { accepted },
    )
}

/// A live client may wait without a Web Push subscription. The account is
/// always derived from the authenticated session, never from the client.
#[utoipa::path(
    post,
    path = "/api/account/notifications/wait",
    operation_id = "notificationWait",
    request_body = NotificationWaitRequest,
    responses(
        (status = 200, description = "One offer or an empty timeout", body = NotificationWaitResponse),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)
    )
)]
pub async fn post_notification_wait(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, account, token, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Ok(request) = parse_json_body::<NotificationWaitRequest>(&headers, &body, 1024) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(zone) = valid_push_timezone(&request.time_zone) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (Some(runtime), Some(token), Some(sessions)) =
        (&state.notifications, token, &state.sessions)
    else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "not_available");
    };
    let subject = notification_subject(&state.config, &account.email);
    let event = runtime
        .foreground
        .wait_notification(subject.clone(), token.clone(), request.surface, zone)
        .await;
    if let Some(offer) = &event
        && sessions
            .get_session(&token)
            .await
            .is_none_or(|s| s.email != account.email)
    {
        runtime
            .foreground
            .claim_notification(&subject, &token, &offer.receipt, false)
            .await;
        return json_error(StatusCode::UNAUTHORIZED, "login_required");
    }
    json_ok(StatusCode::OK, &NotificationWaitResponse { event })
}

#[utoipa::path(
    post,
    path = "/api/account/notifications/claim",
    operation_id = "notificationClaim",
    request_body = NotificationClaimRequest,
    responses(
        (status = 200, description = "Only an accepted receipt may display", body = PushAckResponse),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)
    )
)]
pub async fn post_notification_claim(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, account, token, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Ok(request) = parse_json_body::<NotificationClaimRequest>(&headers, &body, 1024) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let (Some(runtime), Some(token)) = (&state.notifications, token) else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "not_available");
    };
    let subject = notification_subject(&state.config, &account.email);
    let accepted = runtime
        .foreground
        .claim_notification(
            &subject,
            &token,
            &request.receipt.to_string(),
            request.accept,
        )
        .await;
    json_ok(StatusCode::OK, &PushAckResponse { accepted })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForegroundQuery {
    #[serde(default)]
    signals_only: bool,
}

#[utoipa::path(
    get,
    path = "/api/account/mail-push/foreground",
    params(("signalsOnly" = Option<bool>, Query, description = "Receive invalidations without registering a second delivery channel")),
    operation_id = "pushForeground",
    responses((status = 200, description = "Named SSE events: mail carries ForegroundMailEvent; notification carries WorkspaceNotificationEvent; chat.changed carries the literal invalidate; ready/ping are comments", body = ForegroundNotificationItem, content_type = "text/event-stream"))
)]
pub async fn get_push_foreground(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: axum::extract::Query<ForegroundQuery>,
) -> Response {
    let signals_only = query.signals_only;
    let auth = require_auth_and_origin_with_query(&state, &headers, "GET", &query).await;
    let (_origin, _session, tok, device) = match auth {
        Ok(v) => v,
        Err(r) => return r,
    };
    let foreground = state
        .notifications
        .as_ref()
        .map(|n| Arc::clone(&n.foreground))
        .or_else(|| state.push.as_ref().map(|p| Arc::clone(&p.foreground)));
    let (Some(foreground), Some(session_tok)) = (foreground, tok) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let dev_str = device.unwrap_or_default();
    if !signals_only && !is_uuid(&dev_str) {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }

    let (stream_id, mut rx) = if signals_only {
        (None, tokio::sync::mpsc::channel(1).1)
    } else {
        let (id, rx) = foreground
            .register(dev_str.clone(), session_tok.clone())
            .await;
        (Some(id), rx)
    };
    let sessions = state.sessions.clone();
    let mut changes = state.infra.subscribe_signals();
    let chat_workspace = if sessions
        .as_ref()
        .is_some_and(|s| s.is_super_admin(&_session.email))
        && let Some(admin) = &state.integrations
    {
        getrich_db::chat::ChatConnectionStore::new(admin.store.pool().clone())
            .studio_workspace_id()
            .await
            .ok()
            .flatten()
            .map(|id| id.to_string())
    } else {
        None
    };
    let push_hub = foreground;

    let stream = async_stream::stream! {
        yield Ok::<Event, Infallible>(Event::default().comment("ready"));
        let mut ping = tokio::time::interval(Duration::from_secs(15));
        ping.tick().await;
        loop {
            tokio::select! {
                _ = ping.tick() => {
                    let valid = match sessions.as_ref() {
                        Some(s) => s.get_session(&session_tok).await.is_some(),
                        None => false,
                    };
                    if !valid {
                        break;
                    }
                    yield Ok(Event::default().comment("ping"));
                }
                hint = changes.recv(), if chat_workspace.is_some() => {
                    match hint {
                        Ok(getrich_infra::InfraSignal::ChatChanged { workspace_id })
                            if Some(&workspace_id) == chat_workspace.as_ref() => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        _ => continue,
                    }
                    let Some(sessions) = sessions.as_ref() else { break; };
                    if !sessions.get_session(&session_tok).await.is_some_and(|session| sessions.is_super_admin(&session.email)) {
                        break;
                    }
                    yield Ok(Event::default().event("chat.changed").data("invalidate"));
                }
                msg = rx.recv(), if stream_id.is_some() => {
                    match msg {
                        Some(item) => {
                            let valid = match sessions.as_ref() {
                                Some(s) => s.get_session(&session_tok).await.is_some(),
                                None => false,
                            };
                            if !valid {
                                break;
                            }
                            match item {
                                ForegroundNotificationItem::Mail(mail) => {
                                    if let Ok(json) = serde_json::to_string(&mail) {
                                        yield Ok(Event::default().event("mail").data(json));
                                    }
                                }
                                ForegroundNotificationItem::Unified(notification) => {
                                    if let Ok(json) = serde_json::to_string(&notification) {
                                        yield Ok(Event::default().event("notification").data(json));
                                    }
                                }
                            }
                        }
                        None => break,
                    }
                }
            }
        }
        if let Some(id) = stream_id {
            push_hub.unregister_stream(&dev_str, id).await;
        }
    };

    let mut res = Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response();
    apply_api_headers(res.headers_mut());
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-transform"),
    );
    res.headers_mut().insert(
        header::HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    res
}
