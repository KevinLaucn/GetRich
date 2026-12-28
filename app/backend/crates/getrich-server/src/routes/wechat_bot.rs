use super::{
    account::{parse_json_body, require_auth_and_origin},
    integration_settings::{changed, invalid, require_admin, unavailable},
    json_error, json_ok,
};
use crate::{
    state::AppState,
    wechat_bot::{self as bot, BindTarget, ChangeError, Edit, Grant},
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::{contracts::*, crypto::CredentialCrypto};
use getrich_integrations::wechat_ilink::{BASE_URL, Error, IlinkClient, LoginStatus, qr_data_url};
use sqlx::PgPool;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use uuid::Uuid;

struct Access<'a> {
    pool: &'a PgPool,
    crypto: &'a CredentialCrypto,
    email: String,
    session: String,
}
async fn access<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<Access<'a>, Response> {
    let (_, session, token, _) = require_auth_and_origin(state, headers, method, uri).await?;
    if !state
        .sessions
        .as_ref()
        .is_some_and(|s| s.is_super_admin(&session.email))
    {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    let crypto = state.crypto.as_ref().ok_or_else(unavailable)?;
    Ok(Access {
        pool: state
            .integrations
            .as_ref()
            .ok_or_else(unavailable)?
            .store
            .pool(),
        crypto,
        email: session.email,
        session: crypto.stable_id("wechat-login", &[&token.ok_or_else(invalid)?]),
    })
}

pub(super) fn summary(status: &WechatBotStatus) -> IntegrationLifecycleSummary {
    let configured = !status.accounts.is_empty();
    let connected = status
        .accounts
        .iter()
        .filter(|a| a.state == "connected")
        .count() as i64;
    let (health, runtime) = if !configured {
        ("not_connected", "unconfigured")
    } else if !status.enabled {
        ("disabled", "paused")
    } else if connected > 0 {
        ("healthy", "active")
    } else if status.accounts.iter().any(|a| a.state == "expired") {
        ("auth_expired", "paused")
    } else {
        ("unverified", "paused")
    };
    IntegrationLifecycleSummary {
        provider_id: "wechat-bot".into(),
        enabled: status.enabled,
        configured,
        health: health.into(),
        runtime_state: runtime.into(),
        connected_accounts: Some(connected),
        last_checked_at: None,
        updated_at: None,
        revision: Some(status.revision.to_string()),
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: configured,
            can_authorize: true,
            can_sync: false,
            can_webhook: false,
            can_health_check: false,
        },
    }
}
fn mutation_error(e: ChangeError) -> Response {
    match e {
        ChangeError::Changed => changed(),
        ChangeError::Unavailable => unavailable(),
        ChangeError::Conflict => json_error(StatusCode::CONFLICT, "wechat_binding_conflict"),
        ChangeError::Mismatch => {
            json_error(StatusCode::CONFLICT, "wechat_reauthorization_mismatch")
        }
    }
}
pub(super) async fn toggle(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    req: IntegrationToggleRequest,
) -> Response {
    let (admin, _) = match require_admin(state, headers, "PATCH", uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    let Some(rev) = req.revision.and_then(|s| Uuid::parse_str(&s).ok()) else {
        return changed();
    };
    match bot::manage(admin.store.pool(), Edit::Global(req.enabled, rev)).await {
        Ok(status) => json_ok(
            StatusCode::OK,
            &IntegrationToggleResponse {
                integration: summary(&status),
            },
        ),
        Err(e) => mutation_error(e),
    }
}

#[utoipa::path(get, path = "/api/account/integrations/wechat-bot", operation_id = "wechatBotStatus",
    responses((status = 200, body = WechatBotStatus),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 409, body = ApiErrorResponse),
        (status = 410, body = ApiErrorResponse), (status = 429, body = ApiErrorResponse),
        (status = 502, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)))]
pub async fn status(State(state): State<Arc<AppState>>, headers: HeaderMap, uri: Uri) -> Response {
    let admin = match access(&state, &headers, "GET", &uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    match bot::status(admin.pool).await {
        Ok(status) => json_ok(StatusCode::OK, &status),
        Err(_) => unavailable(),
    }
}
#[utoipa::path(post, path = "/api/account/integrations/wechat-bot/manage", operation_id = "wechatBotManage", request_body = WechatBotManageRequest,
    responses((status = 200, body = WechatBotStatus),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 409, body = ApiErrorResponse),
        (status = 410, body = ApiErrorResponse), (status = 429, body = ApiErrorResponse),
        (status = 502, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)))]
pub async fn manage(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let admin = match access(&state, &headers, "POST", &uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<WechatBotManageRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    match bot::manage(admin.pool, Edit::Account(req)).await {
        Ok(status) => json_ok(StatusCode::OK, &status),
        Err(e) => mutation_error(e),
    }
}

// Short-lived challenges belong to one authenticated browser session. No PIN is retained.
// A process restart or an attempt on another instance requires a fresh QR.
struct Login {
    session: String,
    expires: Instant,
    progress: Arc<Mutex<Progress>>,
}
struct Progress {
    target: BindTarget,
    revision: Uuid,
    key: String,
    base: String,
    client: IlinkClient,
    pending: Option<Grant>,
    needs_pin: bool,
}
static LOGINS: LazyLock<Mutex<HashMap<Uuid, Login>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
fn expired() -> Response {
    json_error(StatusCode::GONE, "wechat_login_expired")
}
fn provider_error(e: Error) -> Response {
    match e {
        Error::Expired => expired(),
        Error::RateLimited => json_error(StatusCode::TOO_MANY_REQUESTS, "wechat_rate_limited"),
        _ => json_error(StatusCode::BAD_GATEWAY, "wechat_unavailable"),
    }
}
fn login_response(
    id: Uuid,
    state: &str,
    qr_data_url: Option<String>,
    owner_hint: Option<String>,
) -> Response {
    json_ok(
        StatusCode::OK,
        &WechatBotLogin {
            id,
            state: state.into(),
            qr_data_url,
            owner_hint,
        },
    )
}
fn owns(login: Option<&Login>, admin: &Access<'_>) -> bool {
    login.is_some_and(|login| login.session == admin.session && login.expires > Instant::now())
}

#[utoipa::path(post, path = "/api/account/integrations/wechat-bot/bind", operation_id = "wechatBotBindStart", request_body = WechatBotBindRequest,
    responses((status = 200, body = WechatBotLogin),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 409, body = ApiErrorResponse),
        (status = 410, body = ApiErrorResponse), (status = 429, body = ApiErrorResponse),
        (status = 502, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)))]
pub async fn bind(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let admin = match access(&state, &headers, "POST", &uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<WechatBotBindRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    let Ok(current) = bot::status(admin.pool).await else {
        return unavailable();
    };
    let target = match req {
        WechatBotBindRequest::Add(req) => {
            let name = req.display_name.trim();
            if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
                return invalid();
            }
            BindTarget::Add(name.to_owned())
        }
        WechatBotBindRequest::Reauthorize(req) => {
            if !current.enabled
                || req.revision != current.revision
                || !current
                    .accounts
                    .iter()
                    .any(|a| a.connection_id == req.connection_id)
            {
                return changed();
            }
            BindTarget::Reauthorize(req.connection_id)
        }
    };
    let Ok(client) = IlinkClient::new() else {
        return unavailable();
    };
    let qr = match client.qr().await {
        Ok(qr) => qr,
        Err(e) => return provider_error(e),
    };
    let image = match qr_data_url(&qr.content) {
        Ok(data) => data,
        Err(e) => return provider_error(e),
    };
    let id = Uuid::new_v4();
    let mut entries = LOGINS.lock().await;
    entries.retain(|_, l| l.expires > Instant::now() && l.session != admin.session);
    if entries.len() >= 32 {
        return provider_error(Error::RateLimited);
    }
    entries.insert(
        id,
        Login {
            session: admin.session,
            expires: Instant::now() + Duration::from_secs(300),
            progress: Arc::new(Mutex::new(Progress {
                target,
                revision: current.revision,
                key: qr.key,
                base: BASE_URL.into(),
                client,
                pending: None,
                needs_pin: false,
            })),
        },
    );
    drop(entries);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(300)).await;
        LOGINS.lock().await.remove(&id);
    });
    login_response(id, "waiting", Some(image), None)
}
#[utoipa::path(post, path = "/api/account/integrations/wechat-bot/bind/cancel", operation_id = "wechatBotBindCancel", request_body = WechatBotCancelRequest,
    responses((status = 200, body = WechatBotCancelled),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 409, body = ApiErrorResponse),
        (status = 410, body = ApiErrorResponse), (status = 429, body = ApiErrorResponse),
        (status = 502, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)))]
pub async fn cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let admin = match access(&state, &headers, "POST", &uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<WechatBotCancelRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    let mut entries = LOGINS.lock().await;
    if owns(entries.get(&req.id), &admin) {
        entries.remove(&req.id);
    }
    json_ok(StatusCode::OK, &WechatBotCancelled { ok: true })
}
#[utoipa::path(post, path = "/api/account/integrations/wechat-bot/bind/poll", operation_id = "wechatBotBindPoll", request_body = WechatBotPollRequest,
    responses((status = 200, body = WechatBotLogin),
        (status = 400, body = ApiErrorResponse), (status = 401, body = ApiErrorResponse),
        (status = 403, body = ApiErrorResponse), (status = 409, body = ApiErrorResponse),
        (status = 410, body = ApiErrorResponse), (status = 429, body = ApiErrorResponse),
        (status = 502, body = ApiErrorResponse), (status = 503, body = ApiErrorResponse)))]
pub async fn poll(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let admin = match access(&state, &headers, "POST", &uri).await {
        Ok(a) => a,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<WechatBotPollRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    let id = req.id;
    let progress = {
        let entries = LOGINS.lock().await;
        if !owns(entries.get(&id), &admin) {
            return expired();
        }
        entries[&id].progress.clone()
    };
    let Ok(mut p) = progress.try_lock() else {
        return changed();
    };
    if req.confirm {
        if req.pin.is_some() || p.pending.is_none() {
            return invalid();
        }
        // Claim this grant exactly once before persistence. A concurrent cancel wins if it removed the entry.
        let mut entries = LOGINS.lock().await;
        if !owns(entries.get(&id), &admin) {
            return expired();
        }
        entries.remove(&id);
        drop(entries);
        let Some(grant) = p.pending.take() else {
            return expired();
        };
        return match bot::bind(
            admin.pool,
            admin.crypto,
            &admin.email,
            p.revision,
            &p.target,
            &grant,
        )
        .await
        {
            Ok(_) => login_response(id, "confirmed", None, None),
            Err(e) => mutation_error(e),
        };
    }
    if let Some(grant) = p.pending.as_ref() {
        return login_response(id, "confirming", None, Some(bot::hint(&grant.owner_id)));
    }
    if let Some(pin) = req.pin.as_ref()
        && (!p.needs_pin
            || pin.is_empty()
            || pin.len() > 16
            || !pin.bytes().all(|b| b.is_ascii_digit()))
    {
        return invalid();
    }
    let status = p
        .client
        .qr_status(&p.base, &p.key, req.pin.as_deref())
        .await;
    let mut entries = LOGINS.lock().await;
    if !owns(entries.get(&id), &admin) {
        return expired();
    }
    let mut hint = None;
    let code = match status {
        Ok(LoginStatus::Waiting) => "waiting",
        Ok(LoginStatus::Scanned) => "scanned",
        Ok(LoginStatus::NeedPin) => {
            p.needs_pin = true;
            "need_pin"
        }
        Ok(LoginStatus::Redirect(url)) => {
            p.base = url;
            "scanned"
        }
        Ok(LoginStatus::Expired) | Err(Error::Expired) => "expired",
        Ok(LoginStatus::Blocked) => "blocked",
        Ok(LoginStatus::AlreadyBound) => "already_bound",
        Ok(LoginStatus::Confirmed {
            bot_id,
            owner_id,
            token,
            base_url,
        }) => {
            hint = Some(bot::hint(&owner_id));
            p.pending = Some(Grant {
                bot_id,
                owner_id,
                token,
                base_url,
            });
            "confirming"
        }
        Err(e) => return provider_error(e),
    };
    if matches!(code, "expired" | "blocked" | "already_bound") {
        entries.remove(&id);
    }
    login_response(id, code, None, hint)
}
