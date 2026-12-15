use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use getrich_core::contracts::{
    ApiErrorResponse, EmptyObject, FrankfurterLastStatus, FrankfurterSettings,
    FrankfurterTestRequest, FrankfurterUpdateRequest, LoginRequest, MailPreferences,
    MailPreferencesPatch, PREFERENCES_PATCH_BODY_LIMIT, PushAckRequest, PushAckResponse,
    PushStatusResponse, PushSubscribeRequest, PushTestRequest, PushTestResponse, SessionResponse,
};
use getrich_core::crypto::EncryptionContext;
use getrich_core::validation::is_uuid;
use getrich_db::frankfurter::{default_frankfurter_settings, normalize_assets};
use getrich_integrations::frankfurter::verify_frankfurter_rates;
use getrich_integrations::web_push::{
    push_endpoint_digest, send_web_push, valid_push_timezone, validate_push_subscription,
};
use getrich_integrations::zernio::{check_zernio_connection, read_zernio_api_key};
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
use crate::state::AppState;

async fn require_auth_and_origin(
    state: &AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(String, SessionEntry, Option<String>, Option<String>), Response> {
    let Some(origin) = resolve_allowed_origin(headers, &state.config.allowed_hosts) else {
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
    if uri.query().is_some_and(|q| !q.is_empty()) {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_request"));
    }
    let token = sessions.read_session_cookie(headers);
    let device = read_cookie(headers, PUSH_COOKIE_NAME);
    let Some(ref tok) = token else {
        return Err(json_error(StatusCode::UNAUTHORIZED, "login_required"));
    };
    let Some(session) = sessions.get_session(tok).await else {
        return Err(json_error(StatusCode::UNAUTHORIZED, "login_required"));
    };
    Ok((origin, session, token, device))
}

fn parse_json_body<T: serde::de::DeserializeOwned>(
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
    path = "/api/account/session",
    operation_id = "accountSession",
    responses(
        (status = 200, description = "accountSession", body = SessionResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorResponse)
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
        },
    )
}

#[utoipa::path(
    post,
    path = "/api/account/login",
    operation_id = "accountLogin",
    request_body = LoginRequest,
    responses(
        (status = 200, description = "accountLogin", body = SessionResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorResponse)
    )
)]
pub async fn post_login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config.allowed_hosts) else {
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
    match sessions
        .authenticate(&email, password, old_token.as_deref())
        .await
    {
        Ok((token, _entry)) => {
            let is_admin = sessions.is_super_admin(&email);
            let mut res = json_ok(
                StatusCode::OK,
                &SessionResponse {
                    email,
                    is_super_admin: is_admin,
                },
            );
            if let Ok(cookie_val) =
                HeaderValue::from_str(&sessions.cookie_header(&token, SESSION_TTL_SECS))
            {
                res.headers_mut().append(header::SET_COOKIE, cookie_val);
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
    path = "/api/account/logout",
    operation_id = "accountLogout",
    request_body = EmptyObject,
    responses((status = 200, description = "accountLogout", body = EmptyObject))
)]
pub async fn post_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let Some(origin) = resolve_allowed_origin(&headers, &state.config.allowed_hosts) else {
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
    let token = sessions.read_session_cookie(&headers);
    let device = read_cookie(&headers, PUSH_COOKIE_NAME);
    if let Some(ref tok) = token {
        if let Some(session) = sessions.get_session(tok).await
            && let (Some(push), Some(dev)) = (state.push.as_ref(), device.as_deref())
            && let Ok(uuid) = Uuid::parse_str(dev)
        {
            let subject = format!("local-preview:{}", session.email);
            let _ = push.store.remove_device(&subject, uuid).await;
            push.foreground.unregister(dev).await;
        }
        sessions.delete_session(tok).await;
    }

    let mut res = json_ok(StatusCode::OK, &EmptyObject {});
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
    let subject = format!("local-preview:{}", session.email);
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
    let subject = format!("local-preview:{}", session.email);
    match store.update(&subject, &patch).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/zernio/status",
    operation_id = "zernioStatus",
    responses((status = 200, description = "zernioStatus", body = getrich_core::contracts::ZernioStatusResponse))
)]
pub async fn get_zernio_status(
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
    if !is_admin {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    if !state.zernio_enabled {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }
    let Some(api_key) = read_zernio_api_key().await else {
        return json_ok(
            StatusCode::OK,
            &getrich_core::contracts::ZernioStatusResponse::NotConfigured,
        );
    };
    let res = check_zernio_connection(&api_key, None).await;
    json_ok(StatusCode::OK, &res)
}

fn frankfurter_defaults(state: &AppState) -> FrankfurterSettings {
    state
        .config
        .frankfurter_defaults
        .clone()
        .unwrap_or_else(default_frankfurter_settings)
}

fn frankfurter_subject(state: &AppState, email: &str) -> String {
    let namespace = if state.config.production_admin {
        "production-admin"
    } else {
        "local-preview"
    };
    format!("{namespace}:{email}")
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
    if state.config.production_admin && state.config.frankfurter_defaults.is_none() {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }
    let subject = frankfurter_subject(&state, &session.email);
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
    if state.config.production_admin && state.config.frankfurter_defaults.is_none() {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }
    let Ok(patch) = parse_json_body::<FrankfurterUpdateRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !patch.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let subject = frankfurter_subject(&state, &session.email);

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

        let mut next = FrankfurterSettings {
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

        if next.enabled {
            let probe = verify_frankfurter_rates(
                &state.http_client,
                None,
                &next.base_currency,
                &next.enabled_assets,
            )
            .await;
            next.last_status = match probe.state {
                getrich_core::contracts::FrankfurterTestState::Healthy => {
                    FrankfurterLastStatus::Healthy
                }
                getrich_core::contracts::FrankfurterTestState::Error => {
                    FrankfurterLastStatus::Error
                }
            };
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
    if state.config.production_admin && state.config.frankfurter_defaults.is_none() {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }
    let Ok(input) = parse_json_body::<FrankfurterTestRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !input.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let subject = frankfurter_subject(&state, &session.email);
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
    let res = verify_frankfurter_rates(&state.http_client, None, &base, &quotes).await;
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
    let subject = format!("local-preview:{}", session.email);
    let mut endpoint_hash = None;
    if let Some(dev_str) = device.as_deref().filter(|s| is_uuid(s))
        && let Ok(uuid) = Uuid::parse_str(dev_str)
        && let Ok(Some(rec)) = push.store.read_device(&subject, uuid).await
    {
        let ctx = EncryptionContext {
            purpose: "mail-web-push",
            workspace_id: "local-preview",
            record_id: dev_str,
        };
        if let Ok(plain) = crypto.decrypt(&rec.encrypted_subscription, &ctx)
            && let Ok(sub) =
                serde_json::from_str::<getrich_core::contracts::PushSubscription>(&plain)
        {
            endpoint_hash = Some(push_endpoint_digest(&sub.endpoint));
        }
    }
    json_ok(
        StatusCode::OK,
        &PushStatusResponse {
            public_key: push.vapid.public_key.clone(),
            endpoint_hash,
        },
    )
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
    let subject = format!("local-preview:{}", session.email);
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
        workspace_id: "local-preview",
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
    let subject = format!("local-preview:{}", session.email);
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
    let subject = format!("local-preview:{}", session.email);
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
        workspace_id: "local-preview",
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
        "testId": req.test_id,
    });
    let outcome = send_web_push(&push.vapid, &sub, &payload, None).await;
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
    let (Some(push), Some(dev), Some(session_tok)) =
        (state.push.as_ref(), device.as_deref(), tok.as_deref())
    else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let Ok(req) = parse_json_body::<PushAckRequest>(&headers, &body, 4096) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if !req.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let accepted = push
        .foreground
        .acknowledge(dev, session_tok, &req.receipt)
        .await;
    json_ok(
        if accepted {
            StatusCode::OK
        } else {
            StatusCode::CONFLICT
        },
        &PushAckResponse { accepted },
    )
}

#[utoipa::path(
    get,
    path = "/api/account/mail-push/foreground",
    operation_id = "pushForeground",
    responses((status = 200, description = "pushForeground", body = getrich_core::contracts::ForegroundMailEvent, content_type = "text/event-stream"))
)]
pub async fn get_push_foreground(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_origin, session, tok, device) =
        match require_auth_and_origin(&state, &headers, "GET", &uri).await {
            Ok(v) => v,
            Err(r) => return r,
        };
    let (Some(push), Some(dev_str), Some(session_tok)) = (state.push.as_ref(), device, tok) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    if !is_uuid(&dev_str) {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }
    let Ok(dev_uuid) = Uuid::parse_str(&dev_str) else {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    };
    let subject = format!("local-preview:{}", session.email);
    if push
        .store
        .read_device(&subject, dev_uuid)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_available");
    }

    let (stream_id, mut rx) = push
        .foreground
        .register(dev_str.clone(), session_tok.clone())
        .await;
    let sessions = state.sessions.clone();
    let push_hub = push.foreground.clone();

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
                msg = rx.recv() => {
                    match msg {
                        Some(mail) => {
                            let valid = match sessions.as_ref() {
                                Some(s) => s.get_session(&session_tok).await.is_some(),
                                None => false,
                            };
                            if !valid {
                                break;
                            }
                            if let Ok(json) = serde_json::to_string(&mail) {
                                yield Ok(Event::default().event("mail").data(json));
                            }
                        }
                        None => break,
                    }
                }
            }
        }
        push_hub.unregister_stream(&dev_str, stream_id).await;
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
