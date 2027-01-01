use super::{
    account::parse_json_body,
    integration_oauth::{
        CallbackFailure, OAuthFlow, RegisterOAuthIntent, consume_callback, new_oauth_state,
        register_intent,
    },
    integration_settings::{changed, invalid, require_admin, unavailable},
    json_error, json_ok,
    meta_auth::{MetaOAuthCallbackQuery, MetaOAuthStartResponse},
};
use crate::{
    chat::routing::meta_http_client,
    integration_settings::{IntegrationAdministration, valid_key},
    state::AppState,
};
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Redirect, Response},
};
use chrono::Utc;
use getrich_db::integration_settings::Provider;
use getrich_integrations::threads::{self, Grant};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

pub(super) const CALLBACK: &str = "/api/account/integrations/meta/threads/oauth/callback";

#[derive(Serialize, Deserialize, Default)]
struct Settings {
    enabled: bool,
    app_id: String,
    app_secret: String,
    grant: Option<Grant>,
    needs_reauthorization: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadsUpdate {
    expected_revision: Option<Uuid>,
    enabled: bool,
    app_id: String,
    app_secret: Option<String>,
    #[serde(default)]
    disconnect: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadsCheck {
    expected_revision: Uuid,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadsConfiguration {
    revision: Option<Uuid>,
    enabled: bool,
    app_id: String,
    has_app_secret: bool,
    callback_url: String,
    username: Option<String>,
    expires_at_ms: Option<i64>,
    needs_reauthorization: bool,
}

impl Settings {
    fn summary(&self, revision: Option<Uuid>, origin: &str) -> ThreadsConfiguration {
        let expired = self
            .grant
            .as_ref()
            .is_some_and(|g| g.expires_at <= Utc::now());
        ThreadsConfiguration {
            revision,
            enabled: self.enabled,
            app_id: self.app_id.clone(),
            has_app_secret: !self.app_secret.is_empty(),
            callback_url: format!("{origin}{CALLBACK}"),
            username: self.grant.as_ref().map(|g| g.username.clone()),
            expires_at_ms: self.grant.as_ref().map(|g| g.expires_at.timestamp_millis()),
            needs_reauthorization: self.needs_reauthorization || expired,
        }
    }

    fn apply(&mut self, update: ThreadsUpdate) -> Result<(), ()> {
        let id = update.app_id.trim();
        let secret = update.app_secret.as_deref().unwrap_or_default().trim();
        if id.is_empty()
            || id.len() > 32
            || !id.bytes().all(|c| c.is_ascii_digit())
            || (!secret.is_empty() && !valid_key(secret))
            || (secret.is_empty() && (id != self.app_id || self.app_secret.is_empty()))
        {
            return Err(());
        }
        if update.disconnect
            || id != self.app_id
            || (!secret.is_empty() && secret != self.app_secret)
        {
            self.grant = None;
            self.needs_reauthorization = false;
        }
        self.enabled = update.enabled && !update.disconnect;
        self.app_id = id.to_owned();
        if !secret.is_empty() {
            self.app_secret = secret.to_owned();
        }
        Ok(())
    }
}

async fn read(admin: &IntegrationAdministration) -> Result<(Option<Uuid>, Settings), Response> {
    let row = admin
        .store
        .read::<Settings>(Provider::MetaThreads)
        .await
        .map_err(|_| unavailable())?;
    Ok(row
        .map(|(rev, config)| (Some(rev), config))
        .unwrap_or_default())
}

async fn persist(
    admin: &IntegrationAdministration,
    expected: Option<Uuid>,
    config: &Settings,
) -> Result<Uuid, Response> {
    admin
        .store
        .write(Provider::MetaThreads, expected, config)
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(changed)
}

#[utoipa::path(get, path = "/api/account/integrations/meta/threads/configuration",
    operation_id = "getMetaThreadsConfig", tag = "integrations",
    responses((status = 200, body = ThreadsConfiguration)))]
pub async fn configuration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "GET", &uri).await?;
    let (revision, config) = read(admin).await?;
    Ok(json_ok(StatusCode::OK, &config.summary(revision, &origin)))
}

#[utoipa::path(put, path = "/api/account/integrations/meta/threads/configuration",
    operation_id = "putMetaThreadsConfig", tag = "integrations", request_body = ThreadsUpdate,
    responses((status = 200, body = ThreadsConfiguration)))]
pub async fn configure(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "PUT", &uri).await?;
    let update: ThreadsUpdate = parse_json_body(&headers, &body, 8192).map_err(|_| invalid())?;
    let (revision, mut config) = read(admin).await?;
    if revision != update.expected_revision {
        return Err(changed());
    }
    config.apply(update).map_err(|_| invalid())?;
    let rev = persist(admin, revision, &config).await?;
    Ok(json_ok(StatusCode::OK, &config.summary(Some(rev), &origin)))
}

#[utoipa::path(get, path = "/api/account/integrations/meta/threads/oauth/start",
    operation_id = "startMetaThreadsOauth", tag = "integrations",
    responses((status = 200, body = MetaOAuthStartResponse)))]
pub async fn start(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "GET", &uri).await?;
    let (revision, config) = read(admin).await?;
    let Some(revision) = revision
        .filter(|_| config.enabled && !config.app_secret.is_empty() && !config.app_id.is_empty())
    else {
        return Err(json_error(StatusCode::CONFLICT, "meta_not_configured"));
    };
    let redirect_uri = format!("{origin}{CALLBACK}");
    let oauth_state = new_oauth_state();
    let authorize_url = threads::authorization_url(&config.app_id, &redirect_uri, &oauth_state);
    let cookie = register_intent(
        &state,
        &headers,
        RegisterOAuthIntent {
            flow: OAuthFlow::MetaThreads,
            state: &oauth_state,
            revision,
            origin: &origin,
            redirect_uri: &redirect_uri,
            code_verifier: None,
            scopes: &[threads::SCOPE.to_owned()],
        },
    )
    .await?;
    let mut response = json_ok(StatusCode::OK, &MetaOAuthStartResponse { authorize_url });
    response.headers_mut().append(header::SET_COOKIE, cookie);
    Ok(response)
}

fn redirect(result: &'static str) -> Response {
    let mut response =
        Redirect::to(&format!("/app/settings/chat?threads=1&meta={result}")).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

pub(super) async fn callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<MetaOAuthCallbackQuery>,
) -> Response {
    let completion = match consume_callback(
        &state,
        &headers,
        OAuthFlow::MetaThreads,
        query.state.as_deref(),
        query.finish.as_deref() == Some("1"),
    )
    .await
    {
        Ok(completion) => completion,
        Err(CallbackFailure::FinishInSameOrigin(response)) => return response,
        Err(CallbackFailure::Rejected(reason)) => return redirect(reason),
    };
    let result = async {
        let code = query
            .code
            .filter(|code| !code.trim().is_empty())
            .ok_or("denied")?;
        let admin = state.integrations.as_ref().ok_or("storage_unavailable")?;
        let (revision, mut config) = read(admin).await.map_err(|_| "storage_unavailable")?;
        let intent = &completion.intent;
        if !config.enabled
            || revision != Some(intent.configuration_revision)
            || intent.code_verifier.is_some()
            || intent.scopes != [threads::SCOPE]
        {
            return Err("configuration_changed");
        }
        let http = meta_http_client().map_err(|_| "exchange_failed")?;
        let grant = threads::exchange(
            &http,
            &config.app_id,
            &config.app_secret,
            &intent.redirect_uri,
            &code,
        )
        .await
        .map_err(|failure| match failure {
            threads::ExchangeError::Code => "threads_code_exchange_failed",
            threads::ExchangeError::LongLived => "threads_long_token_failed",
            threads::ExchangeError::Profile => "threads_profile_failed",
        })?;
        config.grant = Some(grant);
        config.needs_reauthorization = false;
        let _guard = completion.commit_guard(&state).await?;
        match admin
            .store
            .write(Provider::MetaThreads, revision, &config)
            .await
        {
            Ok(Some(_)) => Ok("connected"),
            Ok(None) => Err("configuration_changed"),
            Err(_) => Err("storage_unavailable"),
        }
    }
    .await;
    completion.finish(redirect(result.unwrap_or_else(|reason| reason)))
}

async fn check_grant(
    admin: &IntegrationAdministration,
    revision: Uuid,
    config: &mut Settings,
) -> Result<Uuid, Response> {
    let Some(grant) = config.grant.as_mut().filter(|_| config.enabled) else {
        return Err(json_error(StatusCode::CONFLICT, "meta_not_connected"));
    };
    let http = meta_http_client().map_err(|_| unavailable())?;
    match threads::check(&http, grant).await {
        Ok(()) => {}
        Err(threads::Error::Unauthorized | threads::Error::InsufficientPermissions) => {
            config.grant = None;
            config.needs_reauthorization = true;
        }
        Err(threads::Error::Unavailable) => {
            return Err(json_error(StatusCode::BAD_GATEWAY, "threads_unavailable"));
        }
    }
    // A credential change or disconnect during network I/O must always win.
    persist(admin, Some(revision), config).await
}

#[utoipa::path(post, path = "/api/account/integrations/meta/threads/refresh",
    operation_id = "refreshMetaThreads", tag = "integrations", request_body = ThreadsCheck,
    responses((status = 200, body = ThreadsConfiguration)))]
pub async fn refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Result<Response, Response> {
    let (admin, origin) = require_admin(&state, &headers, "POST", &uri).await?;
    let check: ThreadsCheck = parse_json_body(&headers, &body, 1024).map_err(|_| invalid())?;
    let (revision, mut config) = read(admin).await?;
    if revision != Some(check.expected_revision) {
        return Err(changed());
    }
    let revision = check_grant(admin, check.expected_revision, &mut config).await?;
    Ok(json_ok(
        StatusCode::OK,
        &config.summary(Some(revision), &origin),
    ))
}

/// Run from the existing Meta maintenance tick. No account polling while paused.
pub(crate) async fn maintain(state: &AppState) {
    let Some(admin) = state.integrations.as_ref() else {
        return;
    };
    if let Ok((Some(revision), mut config)) = read(admin).await
        && config.enabled
        && config
            .grant
            .as_ref()
            .is_some_and(|grant| grant.check_due(Utc::now()))
        && let Err(response) = check_grant(admin, revision, &mut config).await
        && response.status() != StatusCode::CONFLICT
    {
        tracing::warn!(status = %response.status(), "Threads account check deferred");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_preserves_the_grant_but_disconnect_or_credential_rotation_removes_it() {
        let configured = || -> Settings {
            serde_json::from_value(serde_json::json!({
                "enabled": true, "app_id": "123", "app_secret": "old_secret",
                "needs_reauthorization": false,
                "grant": {
                    "access_token": "fixture-token", "user_id": "456", "username": "tester",
                    "issued_at": "2021-01-01T00:00:00Z", "expires_at": "2021-03-01T00:00:00Z",
                    "checked_at": "2021-01-01T00:00:00Z"
                }
            }))
            .unwrap()
        };
        let update = |enabled, disconnect, app_secret| ThreadsUpdate {
            app_id: "123".into(),
            app_secret,
            enabled,
            disconnect,
            expected_revision: None,
        };
        let mut settings = configured();
        settings.apply(update(false, false, None)).unwrap();
        assert!(!settings.enabled && settings.grant.is_some());
        let summary = settings.summary(None, "https://example.test");
        assert!(summary.needs_reauthorization);
        let view = serde_json::to_string(&summary).unwrap();
        assert!(!view.contains("fixture-token") && !view.contains("old_secret"));
        settings.apply(update(true, true, None)).unwrap();
        assert!(!settings.enabled && settings.grant.is_none());
        assert_eq!(settings.app_secret, "old_secret");
        let mut settings = configured();
        settings
            .apply(update(true, false, Some("new_secret".into())))
            .unwrap();
        assert!(settings.enabled && settings.grant.is_none());
        assert_eq!(settings.app_secret, "new_secret");
    }

    #[test]
    fn summary_excludes_credentials_and_a_different_app_needs_its_own_secret() {
        let mut settings = Settings::default();
        let update = |id: &str, secret: Option<&str>| ThreadsUpdate {
            expected_revision: None,
            enabled: true,
            app_id: id.into(),
            app_secret: secret.map(str::to_owned),
            disconnect: false,
        };
        settings.apply(update("123", Some("test-private"))).unwrap();
        assert!(settings.apply(update("456", None)).is_err());
        settings.apply(update("123", None)).unwrap();
        let summary =
            serde_json::to_string(&settings.summary(None, "https://example.test")).unwrap();
        assert!(!summary.contains("test-private"));
        assert!(
            summary.contains(
                "https://example.test/api/account/integrations/meta/threads/oauth/callback"
            )
        );
    }
}
