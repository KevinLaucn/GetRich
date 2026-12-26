use super::account::parse_json_body;
use super::integration_oauth::{
    CallbackFailure, OAuthFlow, RegisterOAuthIntent, consume_callback, new_oauth_state,
    register_intent,
};
use super::integration_settings::{require_admin, unavailable};
use super::{json_error, json_ok};
use crate::auth::resolve_allowed_origin;
use crate::chat::routing::meta_http_client;
use crate::integration_settings::{SavedMetaFacebookSettings, SavedMetaInstagramSettings};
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
    build_facebook_oauth_url, exchange_facebook_code, exchange_facebook_long_lived_token,
    fetch_facebook_pages, subscribe_facebook_page,
};
use getrich_integrations::meta::instagram::{
    build_instagram_oauth_url, exchange_instagram_code_for_long_token, fetch_instagram_profile,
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
    pub webhook_url: String,
    pub connected_accounts: usize,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetaIntegrationConfigurationUpdate {
    pub enabled: bool,
    pub app_id: Option<String>,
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

fn callback_error(code: &str) -> Response {
    let mut response =
        Redirect::to(&format!("/app/settings/connections?meta={code}")).into_response();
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

async fn count_verified_connections(
    admin: &crate::integration_settings::IntegrationAdministration,
    integration: &str,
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
                && row.enabled
                && row.authorization_state == AuthorizationState::Authorized
                && row.connection_state == ConnectionState::Connected
        })
        .count())
}

async fn persist_lifecycle<T: Serialize>(
    admin: &crate::integration_settings::IntegrationAdministration,
    provider: Provider,
    revision: Option<Uuid>,
    config: &T,
    integration: &str,
    active: &[UpsertChatConnection<'_>],
    rotate_authority: bool,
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
    if rotate_authority {
        ChatConnectionStore::rotate_auth_generation_within_tx(&mut tx, workspace, integration)
            .await
            .map_err(|_| ())?;
    }
    let ids: Vec<String> = active
        .iter()
        .map(|row| row.provider_account_id.to_owned())
        .collect();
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
    let connected_accounts = match count_verified_connections(admin, "meta-facebook").await {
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
    next.enabled = req.enabled;
    if let Some(id) = req.app_id.filter(|v| !v.trim().is_empty()) {
        next.app_id = Some(id.trim().to_owned());
    }
    if let Some(secret) = req.app_secret.filter(|v| !v.trim().is_empty()) {
        next.app_secret = Some(secret.trim().to_owned());
    }
    if let Some(vt) = req.verify_token.filter(|v| !v.trim().is_empty()) {
        next.verify_token = Some(vt.trim().to_owned());
    }
    let credentials_changed = next.app_id != previous_app || next.app_secret != previous_secret;
    if credentials_changed {
        next.webhook_generation = Some(Uuid::new_v4());
        next.user_access_token = None;
        next.user_access_token_expires_at_ms = None;
        next.page_tokens.clear();
    }
    if next.webhook_generation.is_none() {
        next.webhook_generation = Some(Uuid::new_v4());
    }
    let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
    let Ok(Some(workspace)) = conn_store.studio_workspace_id().await else {
        return unavailable();
    };
    let Ok(rows) = conn_store.list_by_workspace(workspace).await else {
        return unavailable();
    };
    let active: Vec<_> = rows
        .iter()
        .filter(|row| {
            row.provider_integration_ref == "meta-facebook"
                && next.page_tokens.contains_key(&row.provider_account_id)
        })
        .map(|row| UpsertChatConnection {
            workspace_id: workspace,
            account_subject: row.account_subject.as_deref(),
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-facebook",
            provider_account_id: &row.provider_account_id,
            native_account_ref: row.native_account_ref.as_deref(),
            display_name: &row.display_name,
            avatar_url: row.avatar_url.as_deref(),
            enabled: next.enabled,
            authorization_state: row.authorization_state,
            connection_state: if !next.enabled {
                ConnectionState::Disabled
            } else if row.connection_state == ConnectionState::Connected {
                ConnectionState::Connected
            } else {
                ConnectionState::PendingVerification
            },
        })
        .collect();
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
            &active,
            credentials_changed,
        )
        .await
    };
    match persisted {
        Ok(Some(rev)) => {
            let connected_accounts = active
                .iter()
                .filter(|row| {
                    row.enabled
                        && row.connection_state == ConnectionState::Connected
                        && row.authorization_state == AuthorizationState::Authorized
                })
                .count();

            let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
            json_ok(
                StatusCode::OK,
                &MetaIntegrationConfigurationResponse {
                    configured: next.app_id.is_some()
                        && next.app_secret.is_some()
                        && next.verify_token.is_some(),
                    enabled: next.enabled,
                    revision: Some(rev),
                    has_app_secret: next.app_secret.is_some(),
                    has_access_token: !next.page_tokens.is_empty(),
                    app_id: next.app_id,
                    webhook_url: format!("{origin}/webhooks/meta/facebook"),
                    connected_accounts,
                },
            )
        }
        Ok(None) => json_error(StatusCode::CONFLICT, "integration_changed"),
        Err(_) => unavailable(),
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
    let authorize_url = build_facebook_oauth_url(&app_id, &redirect_uri, &oauth_state);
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
        return Redirect::to("/app/settings/connections?meta=error").into_response();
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
            return Redirect::to("/app/settings/connections?meta=error").into_response();
        };
        let Ok(http) = meta_http_client() else {
            return callback_error("error");
        };
        let redirect_uri = &pending.redirect_uri;
        let Ok(token) =
            exchange_facebook_code(&http, &app_id, &app_secret, redirect_uri, &code).await
        else {
            return Redirect::to("/app/settings/connections?meta=exchange_failed").into_response();
        };
        let Ok(long_token) =
            exchange_facebook_long_lived_token(&http, &app_id, &app_secret, &token.access_token)
                .await
        else {
            return callback_error("exchange_failed");
        };
        let Ok(pages) = fetch_facebook_pages(&http, &long_token.access_token).await else {
            return callback_error("pages_failed");
        };
        let mut active_pages = Vec::new();
        for page in &pages {
            let Some(token) = page.access_token.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if subscribe_facebook_page(&http, &page.id, token)
                .await
                .is_err()
            {
                // Do not commit a partial enumeration and retire still-valid old pages
                // just because a new probe was denied or temporarily unavailable.
                return callback_error("subscription_failed");
            }
            active_pages.push(page);
        }
        if active_pages.is_empty() {
            return callback_error("subscription_failed");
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
        for page in &active_pages {
            let Some(ref token) = page.access_token else {
                continue;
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
                true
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
    let token_valid = saved
        .access_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty())
        && saved
            .access_token_expires_at_ms
            .is_some_and(|expiry| expiry > chrono::Utc::now().timestamp_millis());
    let connected_accounts = if token_valid {
        match count_verified_connections(admin, "meta-instagram").await {
            Ok(count) => count,
            Err(()) => return unavailable(),
        }
    } else {
        0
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
            has_access_token: token_valid,
            app_id: saved.app_id,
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
    next.enabled = req.enabled;
    if let Some(id) = req.app_id.filter(|v| !v.trim().is_empty()) {
        next.app_id = Some(id.trim().to_owned());
    }
    if let Some(secret) = req.app_secret.filter(|v| !v.trim().is_empty()) {
        next.app_secret = Some(secret.trim().to_owned());
    }
    if let Some(vt) = req.verify_token.filter(|v| !v.trim().is_empty()) {
        next.verify_token = Some(vt.trim().to_owned());
    }
    let credentials_changed = next.app_id != previous_app || next.app_secret != previous_secret;
    if credentials_changed {
        next.webhook_generation = Some(Uuid::new_v4());
        next.access_token = None;
        next.access_token_expires_at_ms = None;
        next.ig_user_id = None;
    }
    if next.webhook_generation.is_none() {
        next.webhook_generation = Some(Uuid::new_v4());
    }
    let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
    let Ok(Some(workspace)) = conn_store.studio_workspace_id().await else {
        return unavailable();
    };
    let Ok(rows) = conn_store.list_by_workspace(workspace).await else {
        return unavailable();
    };
    let active: Vec<_> = rows
        .iter()
        .filter(|row| {
            row.provider_integration_ref == "meta-instagram"
                && next.ig_user_id.as_deref() == Some(&row.provider_account_id)
                && next.access_token.is_some()
        })
        .map(|row| UpsertChatConnection {
            workspace_id: workspace,
            account_subject: row.account_subject.as_deref(),
            channel: ChatChannel::Instagram,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-instagram",
            provider_account_id: &row.provider_account_id,
            native_account_ref: row.native_account_ref.as_deref(),
            display_name: &row.display_name,
            avatar_url: row.avatar_url.as_deref(),
            enabled: next.enabled,
            authorization_state: row.authorization_state,
            connection_state: if !next.enabled {
                ConnectionState::Disabled
            } else if row.connection_state == ConnectionState::Connected {
                ConnectionState::Connected
            } else {
                ConnectionState::PendingVerification
            },
        })
        .collect();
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
            &active,
            credentials_changed,
        )
        .await
    };
    match persisted {
        Ok(Some(rev)) => {
            let connected_accounts = active
                .iter()
                .filter(|row| {
                    row.enabled
                        && row.connection_state == ConnectionState::Connected
                        && row.authorization_state == AuthorizationState::Authorized
                })
                .count();

            let origin = resolve_allowed_origin(&headers, &state.config).unwrap_or_default();
            json_ok(
                StatusCode::OK,
                &MetaIntegrationConfigurationResponse {
                    configured: next.app_id.is_some()
                        && next.app_secret.is_some()
                        && next.verify_token.is_some(),
                    enabled: next.enabled,
                    revision: Some(rev),
                    has_app_secret: next.app_secret.is_some(),
                    has_access_token: next.access_token.is_some()
                        && next
                            .access_token_expires_at_ms
                            .is_some_and(|expiry| expiry > chrono::Utc::now().timestamp_millis()),
                    app_id: next.app_id,
                    webhook_url: format!("{origin}/webhooks/meta/instagram"),
                    connected_accounts,
                },
            )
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
    let authorize_url = build_instagram_oauth_url(&app_id, &redirect_uri, &oauth_state);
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
        return Redirect::to("/app/settings/connections?meta=error").into_response();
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
            return Redirect::to("/app/settings/connections?meta=error").into_response();
        };
        let Ok(http) = meta_http_client() else {
            return callback_error("error");
        };
        let redirect_uri = &pending.redirect_uri;
        let Ok(long_token) = exchange_instagram_code_for_long_token(
            &http,
            &app_id,
            &app_secret,
            redirect_uri,
            &code,
        )
        .await
        else {
            return Redirect::to("/app/settings/connections?meta=exchange_failed").into_response();
        };
        let Ok(profile) = fetch_instagram_profile(&http, &long_token.token.access_token).await
        else {
            return Redirect::to("/app/settings/connections?meta=profile_failed").into_response();
        };
        if !long_token.matches_profile(&profile) {
            return Redirect::to("/app/settings/connections?meta=profile_failed").into_response();
        }
        let ig_id = profile.user_id.clone();
        let long_token = long_token.token;
        let Some(valid_expiry) = expiry_ms(long_token.expires_in) else {
            return callback_error("exchange_failed");
        };
        if subscribe_instagram_account(&http, &ig_id, &long_token.access_token)
            .await
            .is_err()
        {
            return callback_error("subscription_failed");
        }
        let _guard = admin.meta_write.lock().await;
        saved.access_token_expires_at_ms = Some(valid_expiry);
        saved.access_token = Some(long_token.access_token);
        saved.ig_user_id = Some(ig_id.clone());
        if saved.webhook_generation.is_none() {
            saved.webhook_generation = Some(Uuid::new_v4());
        }
        let display_name = profile
            .name
            .or(profile.username)
            .unwrap_or_else(|| "Instagram Professional".to_owned());
        let conn_store = ChatConnectionStore::new(admin.store.pool().clone());
        let Ok(Some(workspace)) = conn_store.studio_workspace_id().await else {
            return callback_error("error");
        };
        let active = [UpsertChatConnection {
            workspace_id: workspace,
            account_subject: None,
            channel: ChatChannel::Instagram,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-instagram",
            provider_account_id: &ig_id,
            native_account_ref: Some(&ig_id),
            display_name: &display_name,
            avatar_url: profile.profile_picture_url.as_deref(),
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        }];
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
                true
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
    fn expiry_is_checked_for_overflow() {
        assert!(expiry_ms(Some(60)).unwrap() > chrono::Utc::now().timestamp_millis());
        assert!(expiry_ms(Some(u64::MAX)).is_none());
    }
}
