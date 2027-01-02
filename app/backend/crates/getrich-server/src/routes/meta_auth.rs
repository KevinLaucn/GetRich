use super::account::parse_json_body;
use super::integration_oauth::{
    CallbackFailure, OAuthFlow, RegisterOAuthIntent, consume_callback, new_oauth_state,
    register_intent,
};
use super::integration_settings::{require_admin, unavailable};
use super::{json_error, json_ok};
use crate::auth::resolve_allowed_origin;
use crate::chat::routing::meta_http_client;
use crate::integration_settings::{
    InstagramBusinessGrant, SavedMetaFacebookSettings, SavedMetaInstagramSettings,
};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Redirect, Response},
};
use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
use getrich_db::chat::{ChatConnectionStore, UpsertChatConnection};
use getrich_db::integration_settings::Provider;
use getrich_integrations::meta::facebook::{
    build_facebook_oauth_url, configure_page_webhook, exchange_facebook_code,
    exchange_facebook_long_lived_token, fetch_facebook_pages, page_webhook_matches,
    subscribe_facebook_page,
};
use getrich_integrations::meta::instagram::{
    build_instagram_oauth_url, exchange_instagram_code, inspect_instagram_grant,
    subscribe_instagram_account,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

pub const META_FB_CALLBACK_PATH: &str = "/api/account/integrations/meta/facebook/oauth/callback";
pub const META_IG_CALLBACK_PATH: &str = "/api/account/integrations/meta/instagram/oauth/callback";

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaIntegrationConfigurationResponse {
    pub configured: bool,
    pub enabled: bool,
    pub revision: Option<Uuid>,
    pub has_app_secret: bool,
    pub has_access_token: bool,
    pub app_id: Option<String>,
    pub config_id: Option<String>,
    pub has_verify_token: bool,
    pub confirm_non_expiring: bool,
    pub grants: Vec<MetaGrantSummary>,
    pub oauth_callback_url: String,
    pub webhook_url: String,
    pub connected_accounts: usize,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaGrantSummary {
    pub accounts: usize,
    pub granted_scopes: Vec<String>,
    pub expires_at_ms: Option<i64>,
    pub non_expiring: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaIntegrationConfigurationUpdate {
    pub enabled: bool,
    pub app_id: Option<String>,
    pub config_id: Option<String>,
    pub confirm_non_expiring: Option<bool>,
    pub reuse_facebook_secret: Option<bool>,
    pub disconnect: Option<bool>,
    pub app_secret: Option<String>,
    pub verify_token: Option<String>,
    pub expected_revision: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaOAuthStartResponse {
    pub authorize_url: String,
}

#[derive(Deserialize)]
pub struct MetaOAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub finish: Option<String>,
}

impl MetaIntegrationConfigurationUpdate {
    fn valid(&self) -> bool {
        [&self.app_id, &self.config_id]
            .into_iter()
            .flatten()
            .all(|v| v.len() <= 64 && v.trim().bytes().all(|b| b.is_ascii_digit()))
            && [&self.app_secret, &self.verify_token]
                .into_iter()
                .flatten()
                .all(|v| v.len() <= 4096 && !v.chars().any(char::is_control))
    }
}

fn update_config_id(previous: &mut Option<String>, requested: Option<String>) {
    // Older clients may omit the field. Only an explicit empty string clears it.
    if let Some(v) = requested {
        *previous = Some(v.trim().to_owned()).filter(|id| !id.is_empty());
    }
}

fn callback_error(code: &str) -> Response {
    let mut response = Redirect::to(&format!("/app/settings/chat?meta={code}")).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        axum::http::HeaderValue::from_static("no-referrer"),
    );
    response
}

fn expiry_ms(seconds: Option<u64>) -> Option<i64> {
    seconds
        .and_then(|s| i64::try_from(s).ok())
        .and_then(|s| s.checked_mul(1000))
        .and_then(|ms| chrono::Utc::now().timestamp_millis().checked_add(ms))
}

// A positive deadline (including data access expiry) always wins. Missing
// lifetime alone is never proof of a permanent token. Only used after debug_token.
fn grant_expiry(
    seconds: Option<u64>,
    debug_deadline: Option<i64>,
    debug_never: bool,
    confirmed_never: bool,
) -> Result<(Option<i64>, bool), ()> {
    let reported = seconds
        .filter(|v| *v > 0)
        .map(|v| expiry_ms(Some(v)).ok_or(()))
        .transpose()?;
    let deadline = reported.into_iter().chain(debug_deadline).min();
    if deadline.is_some_and(|ms| ms <= chrono::Utc::now().timestamp_millis()) {
        return Err(());
    }
    Ok((
        deadline,
        deadline.is_none() && (debug_never || confirmed_never),
    ))
}

async fn count_verified_connections(
    admin: &crate::integration_settings::IntegrationAdministration,
    integration: &str,
    valid_account: impl Fn(&str) -> bool,
) -> Result<usize, ()> {
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let workspace = store
        .studio_workspace_id()
        .await
        .map_err(|_| ())?
        .ok_or(())?;
    let rows = store.list_by_workspace(workspace).await.map_err(|_| ())?;
    Ok(rows
        .iter()
        .filter(|row| {
            row.provider_integration_ref == integration
                && valid_account(&row.provider_account_id)
                && row.enabled
                && row.authorization_state == AuthorizationState::Authorized
                && row.connection_state == ConnectionState::Connected
        })
        .count())
}

enum Rotation<'a> {
    Settings {
        enabled: bool,
        accounts: Vec<String>,
    },
    FacebookGrant,
    InstagramGrant(&'a [String]),
}

async fn persist_lifecycle<T: Serialize>(
    admin: &crate::integration_settings::IntegrationAdministration,
    provider: Provider,
    revision: Option<Uuid>,
    config: &T,
    integration: &str,
    active: &[UpsertChatConnection<'_>],
    rotation: Rotation<'_>,
) -> Result<Option<Uuid>, ()> {
    let store = ChatConnectionStore::new(admin.store.pool().clone());
    let workspace = store
        .studio_workspace_id()
        .await
        .map_err(|_| ())?
        .ok_or(())?;
    let mut tx = admin.store.pool().begin().await.map_err(|_| ())?;
    let Some(new_revision) = admin
        .store
        .write_within_tx(&mut tx, provider, revision, config)
        .await
        .map_err(|_| ())?
    else {
        return Ok(None);
    };
    if matches!(rotation, Rotation::FacebookGrant) {
        ChatConnectionStore::rotate_auth_generation_within_tx(&mut tx, workspace, integration)
            .await
            .map_err(|_| ())?;
    }
    let mut ids: Vec<String> = active
        .iter()
        .map(|row| row.provider_account_id.to_owned())
        .collect();
    if let Rotation::Settings { enabled, accounts } = rotation {
        ChatConnectionStore::toggle_meta_accounts_within_tx(
            &mut tx,
            workspace,
            integration,
            &accounts,
            enabled,
        )
        .await
        .map_err(|_| ())?;
        ids = accounts;
    } else if let Rotation::InstagramGrant(covered) = rotation {
        ChatConnectionStore::rotate_instagram_accounts_within_tx(&mut tx, workspace, &ids)
            .await
            .map_err(|_| ())?;
        ids = covered.to_vec();
    }
    ChatConnectionStore::disable_missing_within_tx(&mut tx, workspace, integration, &ids)
        .await
        .map_err(|_| ())?;
    for row in active {
        ChatConnectionStore::upsert_within_tx(&mut tx, row)
            .await
            .map_err(|_| ())?;
    }
    tx.commit().await.map_err(|_| ())?;
    Ok(Some(new_revision))
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/meta/facebook/configuration",
    operation_id = "getMetaFacebookConfig",
    responses((status = 200, body = MetaIntegrationConfigurationResponse)),
    tag = "integrations"
)]
pub async fn get_meta_facebook_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
    let row = match admin
        .store
        .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let (revision, saved) = match row {
        Some((r, s)) => (Some(r), s),
        None => (None, SavedMetaFacebookSettings::default()),
    };
    facebook_summary(admin, saved, revision, &origin).await
}

async fn facebook_summary(
    admin: &crate::integration_settings::IntegrationAdministration,
    saved: SavedMetaFacebookSettings,
    revision: Option<Uuid>,
    origin: &str,
) -> Response {
    let connected_accounts = match count_verified_connections(admin, "meta-facebook", |id| {
        saved.enabled && saved.page_tokens.contains_key(id)
    })
    .await
    {
        Ok(count) => count,
        Err(()) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &MetaIntegrationConfigurationResponse {
            configured: saved.app_id.is_some()
                && saved.app_secret.is_some()
                && saved.verify_token.is_some(),
            enabled: saved.enabled,
            revision,
            has_app_secret: saved.app_secret.is_some(),
            has_access_token: !saved.page_tokens.is_empty(),
            config_id: saved.config_id,
            has_verify_token: saved.verify_token.is_some(),
            confirm_non_expiring: false,
            grants: Vec::new(),
            oauth_callback_url: format!("{origin}{META_FB_CALLBACK_PATH}"),
            app_id: saved.app_id,
            webhook_url: format!("{origin}/webhooks/meta/facebook"),
            connected_accounts,
        },
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/meta/facebook/configuration",
    operation_id = "putMetaFacebookConfig",
    request_body = MetaIntegrationConfigurationUpdate,
    responses((status = 200, body = MetaIntegrationConfigurationResponse)),
    tag = "integrations"
)]
pub async fn put_meta_facebook_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "PUT", &uri).await {
        return err;
    }
    let req: MetaIntegrationConfigurationUpdate = match parse_json_body(&headers, &body, 64 * 1024)
    {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !req.valid()
        || req.confirm_non_expiring == Some(true)
        || req.reuse_facebook_secret == Some(true)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let _guard = admin.meta_write.lock().await;
    let existing = match admin
        .store
        .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    if existing.as_ref().map(|(revision, _)| *revision) != req.expected_revision {
        return json_error(StatusCode::CONFLICT, "integration_changed");
    }
    let mut next = existing
        .as_ref()
        .map(|(_, s)| s.clone())
        .unwrap_or_default();
    let previous_app = next.app_id.clone();
    let previous_secret = next.app_secret.clone();
    let previous_config = next.config_id.clone();
    update_config_id(&mut next.config_id, req.config_id);
    next.enabled = req.enabled && req.disconnect != Some(true);
    if let Some(id) = req.app_id.filter(|v| !v.trim().is_empty()) {
        next.app_id = Some(id.trim().to_owned());
    }
    if next.app_id != previous_app {
        next.app_secret = None;
    }
    if let Some(secret) = req.app_secret.filter(|v| !v.trim().is_empty()) {
        next.app_secret = Some(secret.trim().to_owned());
    }
    if let Some(vt) = req.verify_token.filter(|v| !v.trim().is_empty()) {
        next.verify_token = Some(vt.trim().to_owned());
    }
    let credentials_changed = next.app_id != previous_app
        || next.app_secret != previous_secret
        || next.config_id != previous_config
        || req.disconnect == Some(true);
    if credentials_changed {
        next.webhook_generation = Some(Uuid::new_v4());
        next.user_access_token = None;
        next.user_access_token_expires_at_ms = None;
        next.page_tokens.clear();
    }
    if next.webhook_generation.is_none() {
        next.webhook_generation = Some(Uuid::new_v4());
    }
    let persisted = if existing
        .as_ref()
        .is_some_and(|(_, previous)| *previous == next)
    {
        Ok(req.expected_revision)
    } else {
        persist_lifecycle(
            admin,
            Provider::MetaFacebook,
            req.expected_revision,
            &next,
            "meta-facebook",
            &[],
            Rotation::Settings {
                enabled: next.enabled,
                accounts: next.page_tokens.keys().cloned().collect(),
            },
        )
        .await
    };
    match persisted {
        Ok(Some(rev)) => {
            let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
            facebook_summary(admin, next, Some(rev), &origin).await
        }
        Ok(None) => json_error(StatusCode::CONFLICT, "integration_changed"),
        Err(_) => unavailable(),
    }
}

#[derive(Serialize, ToSchema)]
pub struct PageWebhookStatus {
    pub active: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageWebhookRequest {
    pub expected_revision: Uuid,
}

#[utoipa::path(get, path = "/api/account/integrations/meta/facebook/webhook",
    operation_id = "getMetaFacebookWebhook",
    responses((status = 200, body = PageWebhookStatus)), tag = "integrations")]
pub async fn get_facebook_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    page_webhook(&state, None).await
}

#[utoipa::path(post, path = "/api/account/integrations/meta/facebook/webhook",
    operation_id = "configureMetaFacebookWebhook", request_body = PageWebhookRequest,
    responses((status = 200, body = PageWebhookStatus)), tag = "integrations")]
pub async fn configure_facebook_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "POST", &uri).await {
        return err;
    }
    let Ok(req) = parse_json_body::<PageWebhookRequest>(&headers, &body, 1024) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    page_webhook(&state, Some(req.expected_revision)).await
}

async fn page_webhook(state: &AppState, expected_revision: Option<Uuid>) -> Response {
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    // The callback is always derived from the configured public origin, never from client input.
    let origin = &state.config.public_origin;
    if !origin.starts_with("https://") {
        return json_error(StatusCode::CONFLICT, "meta_https_required");
    }
    let callback = format!("{origin}/webhooks/meta/facebook");
    let _guard = admin.meta_write.lock().await;
    let Ok(Some((revision, saved))) = admin
        .store
        .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
        .await
    else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    let (Some(id), Some(secret)) = (saved.app_id, saved.app_secret) else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    let Ok(http) = meta_http_client() else {
        return unavailable();
    };
    let status = if let Some(expected) = expected_revision {
        if revision != expected {
            return json_error(StatusCode::CONFLICT, "integration_changed");
        }
        let Some(verify) = saved.verify_token.filter(|_| saved.enabled) else {
            return json_error(StatusCode::CONFLICT, "meta_not_configured");
        };
        configure_page_webhook(&http, &id, &secret, &callback, &verify)
            .await
            .map(|_| true)
    } else {
        page_webhook_matches(&http, &id, &secret, &callback).await
    };
    match status {
        Ok(active) => json_ok(StatusCode::OK, &PageWebhookStatus { active }),
        Err(getrich_core::chat::ChatCoreError::Conflict(code)) => {
            json_error(StatusCode::CONFLICT, code)
        }
        Err(_) => json_error(StatusCode::BAD_GATEWAY, "meta_webhook_check_failed"),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/meta/facebook/oauth/start",
    operation_id = "startMetaFacebookOauth",
    responses((status = 200, body = MetaOAuthStartResponse)),
    tag = "integrations"
)]
pub async fn start_meta_facebook_oauth(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Some((revision, saved)) = admin
        .store
        .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
        .await
        .ok()
        .flatten()
    else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    if !saved.enabled || saved.app_secret.is_none() || saved.verify_token.is_none() {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    }
    let Some(app_id) = saved.app_id else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden_origin");
    };
    let redirect_uri = format!("{origin}{META_FB_CALLBACK_PATH}");
    let oauth_state = new_oauth_state();
    let authorize_url = build_facebook_oauth_url(
        &app_id,
        saved.config_id.as_deref(),
        &redirect_uri,
        &oauth_state,
    );
    let scopes: Vec<String> = getrich_integrations::meta::facebook::FACEBOOK_REQUIRED_SCOPES
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect();
    let cookie = match register_intent(
        &state,
        &headers,
        RegisterOAuthIntent {
            flow: OAuthFlow::MetaFacebook,
            state: &oauth_state,
            revision,
            origin: &origin,
            redirect_uri: &redirect_uri,
            code_verifier: None,
            scopes: &scopes,
        },
    )
    .await
    {
        Ok(cookie) => cookie,
        Err(response) => return response,
    };
    let mut response = json_ok(StatusCode::OK, &MetaOAuthStartResponse { authorize_url });
    response.headers_mut().append(header::SET_COOKIE, cookie);
    response
}

pub async fn meta_facebook_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<MetaOAuthCallbackQuery>,
) -> Response {
    let Some(admin) = state.integrations.as_ref() else {
        return callback_error("error");
    };
    let completion = match consume_callback(
        &state,
        &headers,
        OAuthFlow::MetaFacebook,
        query.state.as_deref(),
        query.finish.as_deref() == Some("1"),
    )
    .await
    {
        Ok(completion) => completion,
        Err(CallbackFailure::FinishInSameOrigin(response)) => return response,
        Err(CallbackFailure::Rejected(reason)) => return callback_error(reason),
    };
    let pending = &completion.intent;
    let response = async {
        let Some(code) = query.code else {
            return callback_error("denied");
        };
        let Ok(Some((rev, mut saved))) = admin
            .store
            .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
            .await
        else {
            return callback_error("error");
        };
        if rev != pending.configuration_revision
            || !saved.enabled
            || pending.code_verifier.is_some()
            || pending.scopes.iter().map(String::as_str).ne(
                getrich_integrations::meta::facebook::FACEBOOK_REQUIRED_SCOPES
                    .iter()
                    .copied(),
            )
        {
            return callback_error("invalid_state");
        }
        let (Some(app_id), Some(app_secret)) = (saved.app_id.clone(), saved.app_secret.clone())
        else {
            return callback_error("error");
        };
        let Ok(http) = meta_http_client() else {
            return callback_error("error");
        };
        let redirect_uri = &pending.redirect_uri;
        let Ok(token) =
            exchange_facebook_code(&http, &app_id, &app_secret, redirect_uri, &code).await
        else {
            return callback_error("facebook_code_exchange_failed");
        };
        let Ok(long_token) =
            exchange_facebook_long_lived_token(&http, &app_id, &app_secret, &token.access_token)
                .await
        else {
            return callback_error("facebook_long_token_failed");
        };
        let Ok(pages) = fetch_facebook_pages(&http, &long_token.access_token).await else {
            return callback_error("pages_failed");
        };
        for page in &pages {
            let Some(token) = page.access_token.as_deref() else {
                return callback_error("pages_failed");
            };
            if subscribe_facebook_page(&http, &page.id, token)
                .await
                .is_err()
            {
                // Do not commit a partial enumeration and retire still-valid old pages
                // just because a new probe was denied or temporarily unavailable.
                return callback_error("subscription_failed");
            }
        }
        let _guard = admin.meta_write.lock().await;
        saved.user_access_token_expires_at_ms = expiry_ms(long_token.expires_in);
        saved.user_access_token = Some(long_token.access_token);
        if saved.webhook_generation.is_none() {
            saved.webhook_generation = Some(Uuid::new_v4());
        }
        saved.page_tokens.clear();
        let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
        let Ok(Some(workspace)) = conn_store.studio_workspace_id().await else {
            return callback_error("error");
        };
        let mut active = Vec::new();
        for page in &pages {
            let Some(ref token) = page.access_token else {
                return callback_error("pages_failed");
            };
            saved.page_tokens.insert(page.id.clone(), token.clone());
            active.push(UpsertChatConnection {
                workspace_id: workspace,
                account_subject: None,
                channel: ChatChannel::Facebook,
                provider: ChatProviderKind::Meta,
                provider_integration_ref: "meta-facebook",
                provider_account_id: &page.id,
                native_account_ref: Some(&page.id),
                display_name: &page.name,
                avatar_url: page
                    .picture
                    .as_ref()
                    .and_then(|p| p.data.as_ref())
                    .and_then(|d| d.url.as_deref()),
                enabled: true,
                authorization_state: AuthorizationState::Authorized,
                connection_state: ConnectionState::PendingVerification,
            });
        }
        let _session_guard = match completion.commit_guard(&state).await {
            Ok(guard) => guard,
            Err(reason) => return callback_error(reason),
        };
        if !matches!(
            persist_lifecycle(
                admin,
                Provider::MetaFacebook,
                Some(rev),
                &saved,
                "meta-facebook",
                &active,
                Rotation::FacebookGrant
            )
            .await,
            Ok(Some(_))
        ) {
            return callback_error("configuration_changed");
        }
        callback_error("facebook_pending_verification")
    }
    .await;
    completion.finish(response)
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/meta/instagram/configuration",
    operation_id = "getMetaInstagramConfig",
    responses((status = 200, body = MetaIntegrationConfigurationResponse)),
    tag = "integrations"
)]
pub async fn get_meta_instagram_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
    let row = match admin
        .store
        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let (revision, saved) = match row {
        Some((r, s)) => (Some(r), s),
        None => (None, SavedMetaInstagramSettings::default()),
    };
    instagram_summary(admin, &saved, revision, &origin).await
}

async fn instagram_summary(
    admin: &crate::integration_settings::IntegrationAdministration,
    saved: &SavedMetaInstagramSettings,
    revision: Option<Uuid>,
    origin: &str,
) -> Response {
    let now = chrono::Utc::now().timestamp_millis();
    let connected_accounts = match count_verified_connections(admin, "meta-instagram", |id| {
        saved.enabled && saved.grant(id).is_some_and(|grant| grant.usable(now))
    })
    .await
    {
        Ok(count) => count,
        Err(()) => return unavailable(),
    };
    let grants = saved
        .grants
        .values()
        .map(|grant| MetaGrantSummary {
            accounts: grant.account_ids.len(),
            granted_scopes: grant.granted_scopes.clone(),
            expires_at_ms: grant.expires_at_ms,
            non_expiring: grant.non_expiring,
        })
        .collect();
    json_ok(
        StatusCode::OK,
        &MetaIntegrationConfigurationResponse {
            configured: saved.app_id.is_some()
                && saved.config_id.is_some()
                && saved.app_secret.is_some()
                && saved.verify_token.is_some(),
            enabled: saved.enabled,
            revision,
            has_app_secret: saved.app_secret.is_some(),
            has_access_token: saved.grants.values().any(|grant| grant.usable(now)),
            app_id: saved.app_id.clone(),
            config_id: saved.config_id.clone(),
            has_verify_token: saved.verify_token.is_some(),
            confirm_non_expiring: saved.confirm_non_expiring,
            grants,
            oauth_callback_url: format!("{origin}{META_IG_CALLBACK_PATH}"),
            webhook_url: format!("{origin}/webhooks/meta/instagram"),
            connected_accounts,
        },
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/meta/instagram/configuration",
    operation_id = "putMetaInstagramConfig",
    request_body = MetaIntegrationConfigurationUpdate,
    responses((status = 200, body = MetaIntegrationConfigurationResponse)),
    tag = "integrations"
)]
pub async fn put_meta_instagram_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "PUT", &uri).await {
        return err;
    }
    let req: MetaIntegrationConfigurationUpdate = match parse_json_body(&headers, &body, 64 * 1024)
    {
        Ok(r) => r,
        Err(()) => return json_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    if !req.valid()
        || (req.reuse_facebook_secret == Some(true)
            && req
                .app_secret
                .as_ref()
                .is_some_and(|s| !s.trim().is_empty()))
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let _guard = admin.meta_write.lock().await;
    let existing = match admin
        .store
        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    if existing.as_ref().map(|(revision, _)| *revision) != req.expected_revision {
        return json_error(StatusCode::CONFLICT, "integration_changed");
    }
    let mut next = existing
        .as_ref()
        .map(|(_, s)| s.clone())
        .unwrap_or_default();
    let previous_app = next.app_id.clone();
    let previous_secret = next.app_secret.clone();
    let previous_config = next.config_id.clone();
    update_config_id(&mut next.config_id, req.config_id);
    next.enabled = req.enabled && req.disconnect != Some(true);
    if let Some(id) = req.app_id.filter(|v| !v.trim().is_empty()) {
        next.app_id = Some(id.trim().to_owned());
    }
    if next.app_id != previous_app {
        next.app_secret = None;
    }
    if let Some(secret) = req.app_secret.filter(|v| !v.trim().is_empty()) {
        next.app_secret = Some(secret.trim().to_owned());
    }
    if let Some(vt) = req.verify_token.filter(|v| !v.trim().is_empty()) {
        next.verify_token = Some(vt.trim().to_owned());
    }
    // A deliberate one-time import, never a cross-provider token fallback.
    if req.reuse_facebook_secret == Some(true) {
        let Ok(Some((_, fb))) = admin
            .store
            .read::<SavedMetaFacebookSettings>(Provider::MetaFacebook)
            .await
        else {
            return json_error(StatusCode::CONFLICT, "meta_app_mismatch");
        };
        if next.app_id.is_none() || fb.app_id != next.app_id || fb.app_secret.is_none() {
            return json_error(StatusCode::CONFLICT, "meta_app_mismatch");
        }
        next.app_secret = fb.app_secret;
    }
    let previous_expiry_policy = next.confirm_non_expiring;
    if next.app_id != previous_app || next.config_id != previous_config {
        next.confirm_non_expiring = false;
    }
    if let Some(confirmed) = req.confirm_non_expiring {
        next.confirm_non_expiring = confirmed;
    }
    let credentials_changed = next.app_id != previous_app
        || next.app_secret != previous_secret
        || next.config_id != previous_config
        || previous_expiry_policy != next.confirm_non_expiring
        || req.disconnect == Some(true);
    if credentials_changed {
        next.webhook_generation = Some(Uuid::new_v4());
        next.grants.clear();
        next.access_token = None;
        next.access_token_expires_at_ms = None;
        next.ig_user_id = None;
    }
    if next.webhook_generation.is_none() {
        next.webhook_generation = Some(Uuid::new_v4());
    }
    let persisted = if existing
        .as_ref()
        .is_some_and(|(_, previous)| *previous == next)
    {
        Ok(req.expected_revision)
    } else {
        persist_lifecycle(
            admin,
            Provider::MetaInstagram,
            req.expected_revision,
            &next,
            "meta-instagram",
            &[],
            Rotation::Settings {
                enabled: next.enabled,
                accounts: next
                    .grants
                    .values()
                    .flat_map(|g| g.account_ids.iter().cloned())
                    .collect(),
            },
        )
        .await
    };
    match persisted {
        Ok(Some(rev)) => {
            let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
            instagram_summary(admin, &next, Some(rev), &origin).await
        }
        Ok(None) => json_error(StatusCode::CONFLICT, "integration_changed"),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/meta/instagram/oauth/start",
    operation_id = "startMetaInstagramOauth",
    responses((status = 200, body = MetaOAuthStartResponse)),
    tag = "integrations"
)]
pub async fn start_meta_instagram_oauth(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Err(err) = require_admin(&state, &headers, "GET", &uri).await {
        return err;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Some((revision, saved)) = admin
        .store
        .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
        .await
        .ok()
        .flatten()
    else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    if !saved.enabled || saved.app_secret.is_none() || saved.verify_token.is_none() {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    }
    let Some(app_id) = saved.app_id else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    let Some(origin) = resolve_allowed_origin(&headers, &state.config) else {
        return json_error(StatusCode::FORBIDDEN, "forbidden_origin");
    };
    let redirect_uri = format!("{origin}{META_IG_CALLBACK_PATH}");
    let oauth_state = new_oauth_state();
    let Some(config_id) = saved.config_id else {
        return json_error(StatusCode::CONFLICT, "meta_not_configured");
    };
    let authorize_url = build_instagram_oauth_url(&app_id, &config_id, &redirect_uri, &oauth_state);
    let scopes: Vec<String> = getrich_integrations::meta::instagram::INSTAGRAM_REQUIRED_SCOPES
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect();
    let cookie = match register_intent(
        &state,
        &headers,
        RegisterOAuthIntent {
            flow: OAuthFlow::MetaInstagram,
            state: &oauth_state,
            revision,
            origin: &origin,
            redirect_uri: &redirect_uri,
            code_verifier: None,
            scopes: &scopes,
        },
    )
    .await
    {
        Ok(cookie) => cookie,
        Err(response) => return response,
    };
    let mut response = json_ok(StatusCode::OK, &MetaOAuthStartResponse { authorize_url });
    response.headers_mut().append(header::SET_COOKIE, cookie);
    response
}

pub async fn meta_instagram_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<MetaOAuthCallbackQuery>,
) -> Response {
    let Some(admin) = state.integrations.as_ref() else {
        return callback_error("error");
    };
    let completion = match consume_callback(
        &state,
        &headers,
        OAuthFlow::MetaInstagram,
        query.state.as_deref(),
        query.finish.as_deref() == Some("1"),
    )
    .await
    {
        Ok(completion) => completion,
        Err(CallbackFailure::FinishInSameOrigin(response)) => return response,
        Err(CallbackFailure::Rejected(reason)) => return callback_error(reason),
    };
    let pending = &completion.intent;
    let response = async {
        let Some(code) = query.code else {
            return callback_error("denied");
        };
        let Ok(Some((rev, mut saved))) = admin
            .store
            .read::<SavedMetaInstagramSettings>(Provider::MetaInstagram)
            .await
        else {
            return callback_error("error");
        };
        if rev != pending.configuration_revision
            || !saved.enabled
            || pending.code_verifier.is_some()
            || pending.scopes.iter().map(String::as_str).ne(
                getrich_integrations::meta::instagram::INSTAGRAM_REQUIRED_SCOPES
                    .iter()
                    .copied(),
            )
        {
            return callback_error("invalid_state");
        }
        let (Some(app_id), Some(app_secret)) = (saved.app_id.clone(), saved.app_secret.clone())
        else {
            return callback_error("error");
        };
        let Ok(http) = meta_http_client() else {
            return callback_error("error");
        };
        if saved.config_id.is_none() {
            return callback_error("meta_not_configured");
        }
        let Ok(token) =
            exchange_instagram_code(&http, &app_id, &app_secret, &pending.redirect_uri, &code)
                .await
        else {
            return callback_error("instagram_code_exchange_failed");
        };
        let grant =
            match inspect_instagram_grant(&http, &app_id, &app_secret, &token.access_token).await {
                Ok(grant) if !grant.accounts.is_empty() => grant,
                Err(getrich_core::chat::ChatCoreError::PermissionDenied) => {
                    return callback_error("insufficient_permissions");
                }
                Err(getrich_core::chat::ChatCoreError::Unauthorized) => {
                    return callback_error("invalid_token");
                }
                _ => return callback_error("profile_failed"),
            };
        let Ok((expires_at_ms, non_expiring)) = grant_expiry(
            token.expires_in,
            grant.expires_at_ms,
            grant.non_expiring,
            saved.confirm_non_expiring,
        ) else {
            return callback_error("invalid_token");
        };
        let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
        let Ok(Some(workspace)) = conn_store.studio_workspace_id().await else {
            return callback_error("error");
        };
        // A valid token with an unconfirmed lifetime cannot replace a working grant.
        // The operator can confirm the configuration and authorize again.
        if expires_at_ms.is_none() && !non_expiring {
            return callback_error("expiry_unverified");
        }
        // Probe each shared account. Do not commit a partial enumeration or
        // retire the last working grant on a transient failure.
        for profile in &grant.accounts {
            if let Err(err) =
                subscribe_instagram_account(&http, &profile.user_id, &token.access_token).await
            {
                return callback_error(
                    if matches!(err, getrich_core::chat::ChatCoreError::PermissionDenied) {
                        "insufficient_permissions"
                    } else {
                        "subscription_failed"
                    },
                );
            }
        }
        let _guard = admin.meta_write.lock().await;
        saved.bind_grant(
            grant.client_business_id,
            InstagramBusinessGrant {
                access_token: token.access_token,
                expires_at_ms,
                non_expiring,
                account_ids: grant
                    .accounts
                    .iter()
                    .map(|profile| profile.user_id.clone())
                    .collect(),
                granted_scopes: grant.granted_scopes,
            },
        );
        saved.webhook_generation.get_or_insert_with(Uuid::new_v4);
        let covered: Vec<_> = saved
            .grants
            .values()
            .flat_map(|grant| grant.account_ids.iter().cloned())
            .collect();
        let active: Vec<_> = grant
            .accounts
            .iter()
            .map(|profile| UpsertChatConnection {
                workspace_id: workspace,
                account_subject: None,
                channel: ChatChannel::Instagram,
                provider: ChatProviderKind::Meta,
                provider_integration_ref: "meta-instagram",
                provider_account_id: &profile.user_id,
                native_account_ref: Some(&profile.user_id),
                display_name: profile
                    .username
                    .as_deref()
                    .filter(|username| !username.trim().is_empty())
                    .or(profile.name.as_deref())
                    .unwrap_or("Instagram Professional"),
                avatar_url: profile.profile_picture_url.as_deref(),
                enabled: true,
                authorization_state: AuthorizationState::Authorized,
                connection_state: ConnectionState::PendingVerification,
            })
            .collect();
        let _session_guard = match completion.commit_guard(&state).await {
            Ok(guard) => guard,
            Err(reason) => return callback_error(reason),
        };
        if !matches!(
            persist_lifecycle(
                admin,
                Provider::MetaInstagram,
                Some(rev),
                &saved,
                "meta-instagram",
                &active,
                Rotation::InstagramGrant(&covered)
            )
            .await,
            Ok(Some(_))
        ) {
            return callback_error("configuration_changed");
        }
        callback_error("instagram_pending_verification")
    }
    .await;
    completion.finish(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_login_requires_independent_lifetime_evidence() {
        assert_eq!(grant_expiry(None, None, false, false), Ok((None, false)));
        assert_eq!(grant_expiry(None, None, true, false), Ok((None, true)));
        assert_eq!(grant_expiry(None, None, false, true), Ok((None, true)));
        let earlier = chrono::Utc::now().timestamp_millis() + 10_000;
        assert_eq!(
            grant_expiry(Some(60), Some(earlier), false, true),
            Ok((Some(earlier), false))
        );
        assert!(grant_expiry(Some(u64::MAX), None, false, true).is_err());
        assert!(grant_expiry(None, Some(1), false, true).is_err());
    }
    #[test]
    fn expiry_is_checked_for_overflow() {
        assert!(expiry_ms(Some(60)).unwrap() > chrono::Utc::now().timestamp_millis());
        assert!(expiry_ms(Some(u64::MAX)).is_none());
    }
}
