use super::account::{parse_json_body, require_auth_and_origin};
use super::commerce_integrations::{
    amazon_ads_lifecycle_summary, amazon_sp_lifecycle_summary, etsy_lifecycle_summary,
    medusa_lifecycle_summary,
};
use super::google_translate::google_translate_lifecycle_summary;
use super::shipping_integrations::{
    fedex_lifecycle_summary, ups_lifecycle_summary, yuntu_lifecycle_summary,
};
use super::{json_error, json_ok};
use crate::integration_settings::{
    IntegrationAdministration, SavedGmailSettings, SavedZernioSettings, valid_key,
};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::agent::{CODEX_PROVIDER_ID, ProviderHealthState};
use getrich_core::contracts::{
    ApiErrorResponse, IntegrationCapabilities, IntegrationCredential,
    IntegrationCredentialRevealRequest, IntegrationCredentialRevealResponse,
    IntegrationLifecycleListResponse, IntegrationLifecycleSummary, IntegrationToggleRequest,
    IntegrationToggleResponse, IntegrationZernioDraft, IntegrationZernioUpdateRequest,
    ZernioIntegrationConfigurationResponse, ZernioStatusResponse,
};
use getrich_db::frankfurter::{default_frankfurter_settings, frankfurter_subject};
use getrich_db::integration_settings::Provider;
use getrich_integrations::zernio::check_zernio_connection_with_client;
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

const ZERNIO_MAX_CONFIG_BYTES: usize = 8 * 1024;

pub(super) async fn require_admin<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(&'a IntegrationAdministration, String), Response> {
    let (origin, session, _, _) = require_auth_and_origin(state, headers, method, uri).await?;
    if !state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email))
    {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    state
        .integrations
        .as_ref()
        .map(|admin| (admin, origin))
        .ok_or_else(unavailable)
}

pub(super) fn unavailable() -> Response {
    json_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "integration_storage_unavailable",
    )
}

pub(super) fn invalid() -> Response {
    json_error(StatusCode::BAD_REQUEST, "invalid_request")
}

pub(super) fn changed() -> Response {
    json_error(StatusCode::CONFLICT, "integration_changed")
}

pub(super) fn mask_secret_hint(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 6 {
        return "••••••".to_owned();
    }
    let prefix: String = chars[..2].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••{suffix}")
}

/// Always take the audit lock before locking the credential's current version.
pub(super) async fn begin_credential_audit(
    pool: &sqlx::PgPool,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, Response> {
    let mut transaction = pool.begin().await.map_err(|_| unavailable())?;
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('getrich:credential-access-audit', 0))",
    )
    .execute(&mut *transaction)
    .await
    .map_err(|_| unavailable())?;
    Ok(transaction)
}

pub(super) async fn audit_credential_access(
    admin: &IntegrationAdministration,
    actor: &str,
    provider: &str,
    credential: &str,
    revision: Uuid,
    outcome: &str,
) -> Result<(), Response> {
    let mut transaction = begin_credential_audit(admin.store.pool()).await?;
    let mut outcome = outcome;
    let was_released = outcome == "released";
    if was_released && provider != "vaultwarden" {
        let current: Option<Uuid> = sqlx::query_scalar(
            "SELECT revision FROM facai.integration_settings WHERE provider=$1 FOR SHARE",
        )
        .bind(provider)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|_| unavailable())?;
        if current != Some(revision) {
            outcome = "configuration_changed";
        }
    }
    commit_credential_audit(transaction, actor, provider, credential, revision, outcome).await?;
    if was_released && outcome != "released" {
        return Err(changed());
    }
    Ok(())
}

/// Bound retained audit records to the newest 10,000 explicit accesses.
/// Only non-secret identifiers are recorded. A failed commit prevents release.
pub(super) async fn commit_credential_audit(
    mut transaction: sqlx::Transaction<'_, sqlx::Postgres>,
    actor: &str,
    provider: &str,
    credential: &str,
    revision: Uuid,
    outcome: &str,
) -> Result<(), Response> {
    let request_id = Uuid::new_v4();
    sqlx::query("INSERT INTO facai.credential_access_audit(request_id,actor,provider,credential,revision,outcome) VALUES($1,$2,$3,$4,$5,$6)")
        .bind(request_id).bind(actor).bind(provider).bind(credential).bind(revision).bind(outcome)
        .execute(&mut *transaction).await.map_err(|_| unavailable())?;
    sqlx::query("SELECT facai.prune_credential_access_audit()")
        .execute(&mut *transaction)
        .await
        .map_err(|_| unavailable())?;
    transaction.commit().await.map_err(|_| unavailable())?;
    tracing::info!(%request_id, provider, credential, %revision, outcome, "Credential access audit");
    Ok(())
}

/// One-shot password verification for the exact authenticated request. No reusable grant
/// is persisted or exposed to the client; login's rate and concurrency limits are shared.
pub(super) async fn require_credential_step_up(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    password: Option<&str>,
    provider: &str,
    credential: &str,
    revision: Uuid,
) -> Result<String, Response> {
    use crate::auth::AuthFailure;
    let (origin, session, token, _) = require_auth_and_origin(state, headers, "POST", uri).await?;
    let sessions = state.sessions.as_ref().ok_or_else(unavailable)?;
    if !sessions.is_super_admin(&session.email)
        || !reqwest::Url::parse(&origin).is_ok_and(|url| {
            url.scheme() == "https"
                || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        })
    {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    let admin = state.integrations.as_ref().ok_or_else(unavailable)?;
    let Some(password) = password.filter(|p| !p.is_empty() && p.len() <= 128) else {
        audit_credential_access(
            admin,
            &session.email,
            provider,
            credential,
            revision,
            "missing_password",
        )
        .await?;
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "credential_reauthentication_required",
        ));
    };
    let error = match sessions.verify_password(&session.email, password).await {
        Ok(()) => None,
        Err(AuthFailure::RateLimited) => Some((
            "rate_limited",
            super::json_error_retry_after(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts", 60),
        )),
        Err(AuthFailure::InvalidCredentials) => Some((
            "verification_failed",
            json_error(StatusCode::FORBIDDEN, "credential_reauthentication_failed"),
        )),
        Err(AuthFailure::Unavailable) => Some(("verification_failed", unavailable())),
    };
    if let Some((outcome, error)) = error {
        audit_credential_access(
            admin,
            &session.email,
            provider,
            credential,
            revision,
            outcome,
        )
        .await?;
        return Err(error);
    }
    let active = super::account::require_admin_access_session(state, token.as_deref()).await?;
    if active.email != session.email {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    Ok(session.email)
}

#[utoipa::path(post, path = "/api/account/integrations/credentials/reveal", operation_id = "integrationCredentialReveal",
    request_body = IntegrationCredentialRevealRequest,
    responses((status = 200, description = "One explicitly requested saved credential", body = IntegrationCredentialRevealResponse),
              (status = 400, description = "Invalid credential or revision", body = ApiErrorResponse),
              (status = 401, description = "Login required", body = ApiErrorResponse),
              (status = 403, description = "Same-origin administrator and explicit password verification required", body = ApiErrorResponse),
              (status = 429, description = "Password verification rate limited", body = ApiErrorResponse),
              (status = 404, description = "Credential missing", body = ApiErrorResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse),
              (status = 503, description = "Storage unavailable", body = ApiErrorResponse))
)]
pub async fn reveal_credential(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    // Do not send recovered credentials over a network HTTP origin.
    let trusted = reqwest::Url::parse(&origin).is_ok_and(|url| {
        url.scheme() == "https"
            || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
    });
    if !trusted {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Ok(request) = parse_json_body::<IntegrationCredentialRevealRequest>(&headers, &body, 4096)
    else {
        return invalid();
    };
    let Ok(revision) = Uuid::parse_str(&request.revision) else {
        return invalid();
    };
    let provider_name = match request.credential {
        IntegrationCredential::GmailClientSecret => "gmail",
        IntegrationCredential::ZernioApiKey | IntegrationCredential::ZernioWebhookSecret => {
            "zernio"
        }
        IntegrationCredential::GoogleTranslateApiKey => "google-translate",
        IntegrationCredential::AmazonSpClientSecret
        | IntegrationCredential::AmazonSpRefreshToken => "amazon-sp-api",
        IntegrationCredential::AmazonAdsClientSecret
        | IntegrationCredential::AmazonAdsRefreshToken => "amazon-ads",
        IntegrationCredential::EtsySharedSecret => "etsy",
        IntegrationCredential::MedusaSecretApiKey => "medusa",
        IntegrationCredential::FedexApiKey | IntegrationCredential::FedexSecretKey => "fedex",
        IntegrationCredential::UpsClientSecret => "ups",
        IntegrationCredential::YuntuAppSecret => "yuntu",
    };
    let credential_name = match request.authorization_id.as_deref() {
        Some(id)
            if matches!(
                request.credential,
                IntegrationCredential::AmazonSpRefreshToken
            ) && (id == "legacy" || Uuid::parse_str(id).is_ok()) =>
        {
            format!("{:?}:{}", request.credential, id)
        }
        Some(_) => return invalid(),
        None => format!("{:?}", request.credential),
    };
    if matches!(
        request.credential,
        IntegrationCredential::AmazonAdsRefreshToken
    ) {
        let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await
        {
            Ok(value) => value,
            Err(error) => return error,
        };
        if let Err(error) = audit_credential_access(
            admin,
            &session.email,
            provider_name,
            &credential_name,
            revision,
            "not_revealable",
        )
        .await
        {
            return error;
        }
        return json_error(StatusCode::FORBIDDEN, "credential_not_revealable");
    }
    let actor = match require_credential_step_up(
        &state,
        &headers,
        &uri,
        request.account_password.as_deref(),
        provider_name,
        &credential_name,
        revision,
    )
    .await
    {
        Ok(actor) => actor,
        Err(error) => return error,
    };
    let saved = match request.credential {
        IntegrationCredential::GmailClientSecret => admin
            .store
            .read::<SavedGmailSettings>(Provider::Gmail)
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.client_secret)))),
        IntegrationCredential::ZernioApiKey | IntegrationCredential::ZernioWebhookSecret => admin
            .store
            .read::<SavedZernioSettings>(Provider::Zernio)
            .await
            .map(|row| {
                row.map(|(rev, config)| {
                    (
                        rev,
                        match request.credential {
                            IntegrationCredential::ZernioWebhookSecret => config.webhook_secret,
                            _ => Some(config.api_key),
                        },
                    )
                })
            }),
        IntegrationCredential::GoogleTranslateApiKey => admin
            .store
            .read::<crate::integration_settings::SavedGoogleTranslateSettings>(
                Provider::GoogleTranslate,
            )
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.api_key)))),
        IntegrationCredential::AmazonSpClientSecret
        | IntegrationCredential::AmazonSpRefreshToken => admin
            .store
            .read::<crate::integration_settings::SavedAmazonSpApiSettings>(Provider::AmazonSpApi)
            .await
            .map(|row| {
                row.map(|(rev, config)| {
                    (
                        rev,
                        match request.credential {
                            IntegrationCredential::AmazonSpRefreshToken => config
                                .authorization(request.authorization_id.as_deref())
                                .map(|a| a.refresh_token.clone()),
                            _ => Some(config.client_secret),
                        },
                    )
                })
            }),
        IntegrationCredential::AmazonAdsRefreshToken => {
            return json_error(StatusCode::FORBIDDEN, "credential_not_revealable");
        }
        IntegrationCredential::AmazonAdsClientSecret => admin
            .store
            .read::<crate::integration_settings::SavedAmazonAdsSettings>(Provider::AmazonAds)
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.client_secret)))),
        IntegrationCredential::EtsySharedSecret => admin
            .store
            .read::<crate::integration_settings::SavedEtsySettings>(Provider::Etsy)
            .await
            .map(|row| row.map(|(rev, config)| (rev, config.shared_secret))),
        IntegrationCredential::MedusaSecretApiKey => admin
            .store
            .read::<crate::integration_settings::SavedMedusaSettings>(Provider::Medusa)
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.secret_api_key)))),
        IntegrationCredential::FedexApiKey | IntegrationCredential::FedexSecretKey => admin
            .store
            .read::<crate::integration_settings::SavedFedExSettings>(Provider::FedEx)
            .await
            .map(|row| {
                row.map(|(rev, config)| {
                    (
                        rev,
                        Some(match request.credential {
                            IntegrationCredential::FedexSecretKey => config.secret_key,
                            _ => config.api_key,
                        }),
                    )
                })
            }),
        IntegrationCredential::UpsClientSecret => admin
            .store
            .read::<crate::integration_settings::SavedUpsSettings>(Provider::Ups)
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.client_secret)))),
        IntegrationCredential::YuntuAppSecret => admin
            .store
            .read::<crate::integration_settings::SavedYunTuSettings>(Provider::YunTu)
            .await
            .map(|row| row.map(|(rev, config)| (rev, Some(config.app_secret)))),
    };
    if let Err(error) = require_admin(&state, &headers, "POST", &uri).await {
        return error;
    }
    match saved {
        Ok(Some((rev, _))) if rev != revision => {
            if let Err(error) = audit_credential_access(
                admin,
                &actor,
                provider_name,
                &credential_name,
                revision,
                "configuration_changed",
            )
            .await
            {
                return error;
            }
            changed()
        }
        Ok(Some((_, Some(value)))) => {
            if let Err(error) = audit_credential_access(
                admin,
                &actor,
                provider_name,
                &credential_name,
                revision,
                "released",
            )
            .await
            {
                return error;
            }
            if let Err(error) = require_admin(&state, &headers, "POST", &uri).await {
                return error;
            }
            json_ok(
                StatusCode::OK,
                &IntegrationCredentialRevealResponse { value },
            )
        }
        Ok(_) => {
            if let Err(error) = audit_credential_access(
                admin,
                &actor,
                provider_name,
                &credential_name,
                revision,
                "not_configured",
            )
            .await
            {
                return error;
            }
            json_error(StatusCode::NOT_FOUND, "credential_not_configured")
        }
        Err(_) => {
            if let Err(error) = audit_credential_access(
                admin,
                &actor,
                provider_name,
                &credential_name,
                revision,
                "storage_unavailable",
            )
            .await
            {
                return error;
            }
            unavailable()
        }
    }
}

pub(super) fn normal_text(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

pub(super) fn verify_expected_revision(
    submitted: &Option<Option<String>>,
    current: Option<Uuid>,
) -> Result<Option<Uuid>, Response> {
    match (current, submitted) {
        (Some(expected), Some(Some(raw))) => {
            let parsed = Uuid::parse_str(raw.trim()).map_err(|_| changed())?;
            if parsed == expected {
                Ok(Some(expected))
            } else {
                Err(changed())
            }
        }
        (Some(_), _) => Err(changed()),
        (None, None | Some(None)) => Ok(None),
        (None, Some(Some(_))) => Err(changed()),
    }
}

fn zernio_public(
    state: &AppState,
    origin: &str,
    saved: Option<(Uuid, &SavedZernioSettings)>,
) -> ZernioIntegrationConfigurationResponse {
    ZernioIntegrationConfigurationResponse {
        configured: saved.is_some(),
        enabled: saved.is_some_and(|(_, config)| config.enabled),
        revision: saved.map(|(rev, _)| rev.to_string()),
        has_api_key: saved.is_some(),
        has_webhook_secret: saved.is_some_and(|(_, config)| config.webhook_secret.is_some()),
        webhook_url: state
            .config
            .integration_callback_url(origin, super::social_webhook::WEBHOOK_PATH),
    }
}

async fn probe_zernio(
    state: &AppState,
    admin: &IntegrationAdministration,
    api_key: &str,
) -> ZernioStatusResponse {
    tokio::time::timeout(
        Duration::from_secs(15),
        check_zernio_connection_with_client(
            &state.http_client,
            api_key,
            admin.zernio_origin_override.as_deref(),
        ),
    )
    .await
    .unwrap_or(ZernioStatusResponse::Unavailable)
}

async fn zernio_candidate(
    admin: &IntegrationAdministration,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<(Option<Uuid>, SavedZernioSettings), Response> {
    let draft: IntegrationZernioDraft =
        parse_json_body(headers, body, ZERNIO_MAX_CONFIG_BYTES).map_err(|_| invalid())?;
    let row = admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
        .map_err(|_| unavailable())?;
    let revision = row.as_ref().map(|(revision, _)| *revision);
    let api_key = normal_text(draft.api_key)
        .or_else(|| row.map(|(_, settings)| settings.api_key))
        .filter(|value| valid_key(value))
        .ok_or_else(invalid)?;
    Ok((
        revision,
        SavedZernioSettings {
            enabled: true,
            api_key,
            webhook_secret: None,
            webhook_generation: None,
            inbox_accounts: Vec::new(),
            channel_settings: std::collections::BTreeMap::new(),
        },
    ))
}

#[utoipa::path(get, path = "/api/account/integrations/zernio/configuration", operation_id = "zernioConfigurationRead",
    responses((status = 200, description = "Configuration metadata (never secrets)", body = ZernioIntegrationConfigurationResponse))
)]
pub async fn get_zernio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(row) => json_ok(
            StatusCode::OK,
            &zernio_public(
                &state,
                &origin,
                row.as_ref().map(|(rev, config)| (*rev, config)),
            ),
        ),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(get, path = "/api/account/integrations/zernio/status", operation_id = "zernioStatus",
    responses((status = 200, description = "Zernio connection state", body = ZernioStatusResponse))
)]
pub async fn get_zernio_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let result = match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(Some((_, config))) if !config.enabled => ZernioStatusResponse::Disabled,
        Ok(Some((_, config))) => probe_zernio(&state, admin, &config.api_key).await,
        Ok(None) => ZernioStatusResponse::NotConfigured,
        Err(_) => return unavailable(),
    };
    json_ok(StatusCode::OK, &result)
}

#[utoipa::path(post, path = "/api/account/integrations/zernio/test", operation_id = "zernioConfigurationTest", request_body = IntegrationZernioDraft,
    responses((status = 200, description = "Read-only candidate check", body = ZernioStatusResponse), (status = 400, description = "Invalid request", body = ApiErrorResponse))
)]
pub async fn test_zernio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let (_, candidate) = match zernio_candidate(admin, &headers, &body).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    json_ok(
        StatusCode::OK,
        &probe_zernio(&state, admin, &candidate.api_key).await,
    )
}

#[utoipa::path(put, path = "/api/account/integrations/zernio/configuration", operation_id = "zernioConfigurationUpdate", request_body = IntegrationZernioUpdateRequest,
    responses((status = 200, description = "Verified and saved", body = ZernioIntegrationConfigurationResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse), (status = 422, description = "Provider did not verify candidate", body = ApiErrorResponse))
)]
pub async fn put_zernio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let _guard = admin.zernio_write.lock().await;
    let req: IntegrationZernioUpdateRequest =
        match parse_json_body(&headers, &body, ZERNIO_MAX_CONFIG_BYTES) {
            Ok(value) => value,
            Err(_) => return invalid(),
        };
    let row = match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let expected_revision =
        match verify_expected_revision(&req.revision, row.as_ref().map(|(rev, _)| *rev)) {
            Ok(rev) => rev,
            Err(error) => return error,
        };
    let Some(api_key) = normal_text(req.api_key)
        .or_else(|| row.as_ref().map(|(_, settings)| settings.api_key.clone()))
        .filter(|value| valid_key(value))
    else {
        return invalid();
    };
    // A different credential may belong to a different Zernio workspace, but
    // replacing a key must not silently reactivate a paused integration.
    let enabled = row.as_ref().is_none_or(|(_, config)| config.enabled);
    let old = row
        .filter(|(_, old)| old.api_key == api_key)
        .map(|(_, old)| old);
    let explicitly_disable_webhook = matches!(req.webhook_secret, Some(None)) && old.is_some();
    let webhook_secret = match req.webhook_secret {
        Some(Some(value)) if super::social_webhook::valid_secret(value.trim()) => {
            Some(value.trim().to_owned())
        }
        Some(Some(_)) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid_zernio_webhook_secret");
        }
        Some(None) => None,
        None => old
            .as_ref()
            .and_then(|config| config.webhook_secret.clone()),
    };
    let webhook_generation = webhook_secret.as_ref().map(|secret| {
        old.as_ref()
            .filter(|config| config.webhook_secret.as_ref() == Some(secret))
            .and_then(|config| config.webhook_generation)
            .unwrap_or_else(Uuid::new_v4)
    });
    let (inbox_accounts, channel_settings) = match old {
        Some(config) => (config.inbox_accounts, config.channel_settings),
        None => (Vec::new(), std::collections::BTreeMap::new()),
    };
    let candidate = SavedZernioSettings {
        enabled,
        api_key,
        webhook_secret,
        webhook_generation,
        inbox_accounts,
        channel_settings,
    };
    let error = match if explicitly_disable_webhook || !candidate.enabled {
        None
    } else {
        Some(probe_zernio(&state, admin, &candidate.api_key).await)
    } {
        None | Some(ZernioStatusResponse::Verified { .. }) => None,
        Some(ZernioStatusResponse::InvalidKey) => Some("invalid_key"),
        Some(ZernioStatusResponse::InsufficientAccess) => Some("insufficient_access"),
        Some(ZernioStatusResponse::BillingRequired) => Some("billing_required"),
        Some(ZernioStatusResponse::RateLimited) => Some("provider_limit"),
        _ => Some("provider_unavailable"),
    };
    if let Some(error) = error {
        return json_error(StatusCode::UNPROCESSABLE_ENTITY, error);
    }
    // Settings and directory projection (including retirement on credential
    // replacement) commit together. There is no lazy write on directory GET.
    match crate::chat::zernio_lifecycle::persist_zernio_configuration(
        admin,
        expected_revision,
        &candidate,
    )
    .await
    {
        Ok(Some(new_revision)) => json_ok(
            StatusCode::OK,
            &zernio_public(&state, &origin, Some((new_revision, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct GmailAccountHealth {
    active: i64,
    total: i64,
}

impl GmailAccountHealth {
    fn from_statuses<'a>(statuses: impl IntoIterator<Item = &'a str>) -> Self {
        statuses.into_iter().fold(
            Self {
                active: 0,
                total: 0,
            },
            |mut counts, status| {
                counts.total += 1;
                if status == "active" {
                    counts.active += 1;
                }
                counts
            },
        )
    }
}

async fn gmail_account_health(state: &AppState) -> Option<GmailAccountHealth> {
    let rows = state.gmail_store.as_ref()?.list_accounts().await.ok()?;
    Some(GmailAccountHealth::from_statuses(
        rows.iter().map(|row| row.auth_status.as_str()),
    ))
}

fn gmail_lifecycle_summary(
    saved: Option<(Uuid, &SavedGmailSettings)>,
    accounts: Option<GmailAccountHealth>,
) -> IntegrationLifecycleSummary {
    let configured = saved.is_some();
    let enabled = saved.is_some_and(|(_, cfg)| cfg.enabled);
    let revision = saved.map(|(rev, _)| rev.to_string());
    let (health, runtime_state) = match saved {
        None => ("not_connected", "unconfigured"),
        Some((_, cfg)) if !cfg.enabled => ("disabled", "paused"),
        Some((_, _)) => match accounts {
            None => ("error", "error"),
            Some(counts) if counts.total == 0 => ("unverified", "active"),
            Some(counts) if counts.active == counts.total => ("healthy", "active"),
            Some(counts) if counts.active == 0 => ("auth_expired", "error"),
            // Some mailboxes still work; do not call the entire connector healthy.
            Some(_) => ("auth_expired", "active"),
        },
    };
    IntegrationLifecycleSummary {
        provider_id: "gmail".to_string(),
        enabled,
        configured,
        health: health.to_string(),
        runtime_state: runtime_state.to_string(),
        connected_accounts: if configured {
            accounts.map(|counts| counts.active)
        } else {
            None
        },
        last_checked_at: None,
        updated_at: None,
        revision,
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: configured,
            can_authorize: true,
            can_sync: true,
            can_webhook: true,
            can_health_check: true,
        },
    }
}

fn zernio_lifecycle_summary(
    saved: Option<(Uuid, &SavedZernioSettings)>,
) -> IntegrationLifecycleSummary {
    let configured = saved.is_some();
    let enabled = saved.is_some_and(|(_, cfg)| cfg.enabled);
    let revision = saved.map(|(rev, _)| rev.to_string());
    let connected_accounts = saved.map(|(_, cfg)| cfg.inbox_accounts.len() as i64);
    let (health, runtime_state) = match saved {
        None => ("not_connected", "unconfigured"),
        Some((_, cfg)) if !cfg.enabled => ("disabled", "paused"),
        Some(_) => ("unverified", "active"),
    };
    IntegrationLifecycleSummary {
        provider_id: "zernio".to_string(),
        enabled,
        configured,
        health: health.to_string(),
        runtime_state: runtime_state.to_string(),
        connected_accounts,
        last_checked_at: None,
        updated_at: None,
        revision,
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: configured,
            can_authorize: true,
            can_sync: false,
            can_webhook: true,
            can_health_check: true,
        },
    }
}

fn codex_lifecycle_summary(
    enabled: bool,
    installed: bool,
    runtime_health: Option<ProviderHealthState>,
    revision: Option<Uuid>,
) -> IntegrationLifecycleSummary {
    let (health, runtime_state, configured) = if !enabled {
        (
            "disabled",
            "paused",
            installed
                || !matches!(
                    runtime_health,
                    None | Some(
                        ProviderHealthState::NotInstalled | ProviderHealthState::Disconnected
                    )
                ),
        )
    } else {
        match runtime_health {
            Some(ProviderHealthState::Connected) => ("healthy", "active", true),
            Some(ProviderHealthState::AuthExpired) => ("auth_expired", "error", true),
            Some(
                ProviderHealthState::QuotaExhausted
                | ProviderHealthState::ModelUnavailable
                | ProviderHealthState::RuntimeError,
            ) => ("error", "error", true),
            Some(ProviderHealthState::Disabled) => ("disabled", "paused", installed),
            Some(
                ProviderHealthState::Disconnected
                | ProviderHealthState::NotInstalled
                | ProviderHealthState::Authorizing,
            )
            | None => ("not_connected", "unconfigured", false),
        }
    };
    IntegrationLifecycleSummary {
        provider_id: CODEX_PROVIDER_ID.to_string(),
        enabled,
        configured,
        health: health.to_string(),
        runtime_state: runtime_state.to_string(),
        connected_accounts: None,
        last_checked_at: None,
        updated_at: None,
        revision: revision.map(|r| r.to_string()),
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: true,
            can_authorize: true,
            can_sync: false,
            can_webhook: false,
            can_health_check: true,
        },
    }
}

fn frankfurter_lifecycle_summary(
    cfg: &getrich_core::contracts::FrankfurterSettings,
    revision: Option<String>,
) -> IntegrationLifecycleSummary {
    let (health, runtime_state) = if !cfg.enabled {
        ("disabled", "paused")
    } else if cfg.last_status == getrich_core::contracts::FrankfurterLastStatus::Error {
        ("error", "error")
    } else if cfg.last_status == getrich_core::contracts::FrankfurterLastStatus::Healthy {
        ("healthy", "active")
    } else {
        ("unverified", "active")
    };
    IntegrationLifecycleSummary {
        provider_id: "frankfurter".to_string(),
        enabled: cfg.enabled,
        configured: true,
        health: health.to_string(),
        runtime_state: runtime_state.to_string(),
        connected_accounts: None,
        last_checked_at: cfg.last_checked_at.clone(),
        updated_at: revision.clone(),
        revision,
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: true,
            can_authorize: false,
            can_sync: false,
            can_webhook: false,
            can_health_check: true,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/lifecycle",
    operation_id = "integrationLifecycleList",
    responses(
        (status = 200, description = "Unified lifecycle status for implemented integrations", body = IntegrationLifecycleListResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin session required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_lifecycle_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "GET", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let is_super_admin = state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email));
    let mut integrations = Vec::new();
    if is_super_admin && let Some(admin) = state.integrations.as_ref() {
        let vault = match admin.store.read_vaultwarden().await {
            Ok(config) => config,
            Err(_) => return unavailable(),
        };
        integrations.push(super::vaultwarden::lifecycle_summary(&vault));
        match crate::wechat_bot::status(admin.store.pool()).await {
            Ok(bot) => integrations.push(super::wechat_bot::summary(&bot)),
            Err(_) => return unavailable(),
        }
        let gmail_row = match admin
            .store
            .read::<SavedGmailSettings>(Provider::Gmail)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        let connected_gmail = gmail_account_health(&state).await;
        integrations.push(gmail_lifecycle_summary(
            gmail_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
            connected_gmail,
        ));
        let zernio_row = match admin
            .store
            .read::<SavedZernioSettings>(Provider::Zernio)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(zernio_lifecycle_summary(
            zernio_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let codex_row = admin
            .store
            .read::<crate::codex_provider::SavedCodexSettings>(Provider::OpenAiCodex)
            .await
            .ok()
            .flatten();
        let codex_rev = codex_row.as_ref().map(|(rev, _)| *rev);
        let codex_enabled = state
            .codex_enabled
            .load(std::sync::atomic::Ordering::SeqCst);
        let codex_health = state
            .agent_runtime
            .health(&session.email)
            .await
            .into_iter()
            .find(|item| item.provider_id == CODEX_PROVIDER_ID)
            .map(|item| item.state);
        integrations.push(codex_lifecycle_summary(
            codex_enabled,
            state.codex.binary_info().installed,
            codex_health,
            codex_rev,
        ));
        let gt_row = match admin
            .store
            .read::<crate::integration_settings::SavedGoogleTranslateSettings>(
                Provider::GoogleTranslate,
            )
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(google_translate_lifecycle_summary(
            gt_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let amazon_sp_row = match admin
            .store
            .read::<crate::integration_settings::SavedAmazonSpApiSettings>(Provider::AmazonSpApi)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(amazon_sp_lifecycle_summary(
            amazon_sp_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let amazon_ads_row = match admin
            .store
            .read::<crate::integration_settings::SavedAmazonAdsSettings>(Provider::AmazonAds)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(amazon_ads_lifecycle_summary(
            amazon_ads_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let etsy_row = match admin
            .store
            .read::<crate::integration_settings::SavedEtsySettings>(Provider::Etsy)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(etsy_lifecycle_summary(
            etsy_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let medusa_row = match admin
            .store
            .read::<crate::integration_settings::SavedMedusaSettings>(Provider::Medusa)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(medusa_lifecycle_summary(
            medusa_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let fedex_row = match admin
            .store
            .read::<crate::integration_settings::SavedFedExSettings>(Provider::FedEx)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(fedex_lifecycle_summary(
            fedex_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let ups_row = match admin
            .store
            .read::<crate::integration_settings::SavedUpsSettings>(Provider::Ups)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(ups_lifecycle_summary(
            ups_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
        let yuntu_row = match admin
            .store
            .read::<crate::integration_settings::SavedYunTuSettings>(Provider::YunTu)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(yuntu_lifecycle_summary(
            yuntu_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
        ));
    }

    let subject = frankfurter_subject(state.config.production_admin, &session.email);
    let (frankfurter_cfg, frankfurter_rev) = if let Some(ref store) = state.frankfurter_store {
        match store.read_record(&subject).await {
            Ok(Some(rec)) => (rec.settings, rec.revision),
            Ok(None) => (
                state
                    .config
                    .frankfurter_defaults
                    .clone()
                    .unwrap_or_else(default_frankfurter_settings),
                None,
            ),
            Err(_) => return unavailable(),
        }
    } else {
        let mem = state.frankfurter_mem.lock().await;
        (
            mem.get(&subject)
                .cloned()
                .or_else(|| state.config.frankfurter_defaults.clone())
                .unwrap_or_else(default_frankfurter_settings),
            None,
        )
    };
    integrations.push(frankfurter_lifecycle_summary(
        &frankfurter_cfg,
        frankfurter_rev,
    ));

    json_ok(
        StatusCode::OK,
        &IntegrationLifecycleListResponse { integrations },
    )
}

#[utoipa::path(
    patch,
    path = "/api/account/integrations/{provider}/enabled",
    operation_id = "integrationSetEnabled",
    params(("provider" = String, Path, description = "Integration provider identifier")),
    request_body = IntegrationToggleRequest,
    responses(
        (status = 200, description = "Integration enabled state persisted", body = IntegrationToggleResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 404, description = "Unknown integration provider", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed or not configured", body = ApiErrorResponse),
        (status = 502, description = "Configured provider could not be verified", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn patch_integration_enabled(
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let provider_id = provider.trim().to_ascii_lowercase();
    let req: IntegrationToggleRequest = match parse_json_body(&headers, &body, 4096) {
        Ok(value) => value,
        Err(_) => return invalid(),
    };

    match provider_id.as_str() {
        "vaultwarden" => super::vaultwarden::toggle_enabled(&state, &headers, &uri, req).await,
        "wechat-bot" => super::wechat_bot::toggle(&state, &headers, &uri, req).await,
        "gmail" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.gmail_write.lock().await;
            let row = match admin
                .store
                .read::<SavedGmailSettings>(Provider::Gmail)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::Gmail, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => {
                    admin.gmail.send_replace(Some(updated.clone()));
                    let connected_accounts = gmail_account_health(&state).await;
                    json_ok(
                        StatusCode::OK,
                        &IntegrationToggleResponse {
                            integration: gmail_lifecycle_summary(
                                Some((new_rev, &updated)),
                                connected_accounts,
                            ),
                        },
                    )
                }
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "zernio" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.zernio_write.lock().await;
            let row = match admin
                .store
                .read::<SavedZernioSettings>(Provider::Zernio)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match crate::chat::zernio_lifecycle::persist_zernio_configuration(
                admin,
                Some(current_rev),
                &updated,
            )
            .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: zernio_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "openai-codex" => {
            let (admin, session) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.codex_write.lock().await;
            let existing = match admin
                .store
                .read::<crate::codex_provider::SavedCodexSettings>(Provider::OpenAiCodex)
                .await
            {
                Ok(row) => row,
                Err(_) => return unavailable(),
            };
            let current_rev = existing.as_ref().map(|(rev, _)| *rev);
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if current_rev != Some(parsed) {
                    return changed();
                }
            }
            let updated = crate::codex_provider::SavedCodexSettings {
                enabled: req.enabled,
            };
            match admin
                .store
                .write(Provider::OpenAiCodex, current_rev, &updated)
                .await
            {
                Ok(Some(new_rev)) => {
                    state
                        .codex_enabled
                        .store(req.enabled, std::sync::atomic::Ordering::SeqCst);
                    if !req.enabled {
                        state.codex.shutdown_all().await;
                    }
                    let codex_health = state
                        .agent_runtime
                        .health(&session)
                        .await
                        .into_iter()
                        .find(|item| item.provider_id == CODEX_PROVIDER_ID)
                        .map(|item| item.state);
                    json_ok(
                        StatusCode::OK,
                        &IntegrationToggleResponse {
                            integration: codex_lifecycle_summary(
                                req.enabled,
                                state.codex.binary_info().installed,
                                codex_health,
                                Some(new_rev),
                            ),
                        },
                    )
                }
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "google-translate" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.google_translate_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedGoogleTranslateSettings>(
                    Provider::GoogleTranslate,
                )
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::GoogleTranslate, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: google_translate_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "amazon-sp-api" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.amazon_sp_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedAmazonSpApiSettings>(
                    Provider::AmazonSpApi,
                )
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::AmazonSpApi, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: amazon_sp_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "amazon-ads" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.amazon_ads_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedAmazonAdsSettings>(Provider::AmazonAds)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::AmazonAds, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: amazon_ads_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "etsy" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.etsy_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedEtsySettings>(Provider::Etsy)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::Etsy, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: etsy_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "medusa" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.medusa_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedMedusaSettings>(Provider::Medusa)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::Medusa, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: medusa_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "fedex" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.fedex_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedFedExSettings>(Provider::FedEx)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::FedEx, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: fedex_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "ups" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.ups_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedUpsSettings>(Provider::Ups)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::Ups, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: ups_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "yuntu" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.yuntu_write.lock().await;
            let row = match admin
                .store
                .read::<crate::integration_settings::SavedYunTuSettings>(Provider::YunTu)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            let (current_rev, mut updated) = row;
            if let Some(ref submitted) = req.revision {
                let Ok(parsed) = Uuid::parse_str(submitted.trim()) else {
                    return changed();
                };
                if parsed != current_rev {
                    return changed();
                }
            }
            updated.enabled = req.enabled;
            match admin
                .store
                .write(Provider::YunTu, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: yuntu_lifecycle_summary(Some((new_rev, &updated))),
                    },
                ),
                Ok(None) => changed(),
                Err(_) => unavailable(),
            }
        }
        "frankfurter" => {
            let (_, session, _, _) =
                match require_auth_and_origin(&state, &headers, "PATCH", &uri).await {
                    Ok(value) => value,
                    Err(error) => return error,
                };
            let subject = frankfurter_subject(state.config.production_admin, &session.email);
            if let Some(ref store) = state.frankfurter_store {
                let (mut current, current_rev) = match store.read_record(&subject).await {
                    Ok(Some(rec)) => (rec.settings, rec.revision),
                    Ok(None) => (
                        state
                            .config
                            .frankfurter_defaults
                            .clone()
                            .unwrap_or_else(default_frankfurter_settings),
                        None,
                    ),
                    Err(_) => return unavailable(),
                };
                if let Some(ref submitted) = req.revision
                    && current_rev.as_deref() != Some(submitted.trim())
                {
                    return changed();
                }
                current.enabled = req.enabled;
                match store
                    .upsert_if_unchanged(&subject, &current, current_rev.as_deref())
                    .await
                {
                    Ok(Some(updated_settings)) => {
                        let next_rev = store
                            .read_record(&subject)
                            .await
                            .ok()
                            .flatten()
                            .and_then(|rec| rec.revision);
                        json_ok(
                            StatusCode::OK,
                            &IntegrationToggleResponse {
                                integration: frankfurter_lifecycle_summary(
                                    &updated_settings,
                                    next_rev,
                                ),
                            },
                        )
                    }
                    Ok(None) => changed(),
                    Err(_) => unavailable(),
                }
            } else {
                let mut mem = state.frankfurter_mem.lock().await;
                let mut current = mem
                    .get(&subject)
                    .cloned()
                    .or_else(|| state.config.frankfurter_defaults.clone())
                    .unwrap_or_else(default_frankfurter_settings);
                current.enabled = req.enabled;
                mem.insert(subject, current.clone());
                json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: frankfurter_lifecycle_summary(&current, None),
                    },
                )
            }
        }
        _ => json_error(StatusCode::NOT_FOUND, "not_found"),
    }
}

#[cfg(test)]
mod gmail_lifecycle_tests {
    use super::*;

    #[test]
    fn gmail_health_requires_active_authorization_not_merely_saved_accounts() {
        let mut config: SavedGmailSettings = serde_json::from_value(serde_json::json!({
            "client_id": "fixture-id",
            "client_secret": "fixture-secret",
            "pubsub_enabled": false
        }))
        .unwrap();
        let revision = Uuid::new_v4();
        for (statuses, health, runtime, active) in [
            (vec![], "unverified", "active", 0),
            (vec!["active", "active"], "healthy", "active", 2),
            (vec!["active", "revoked"], "auth_expired", "active", 1),
            (
                vec!["reauth_required", "revoked"],
                "auth_expired",
                "error",
                0,
            ),
            (vec!["disconnected"], "auth_expired", "error", 0),
        ] {
            let summary = gmail_lifecycle_summary(
                Some((revision, &config)),
                Some(GmailAccountHealth::from_statuses(statuses)),
            );
            assert_eq!(summary.health, health);
            assert_eq!(summary.runtime_state, runtime);
            assert_eq!(summary.connected_accounts, Some(active));
        }
        let failed = gmail_lifecycle_summary(Some((revision, &config)), None);
        assert_eq!(failed.health, "error");
        assert_eq!(failed.connected_accounts, None);
        config.enabled = false;
        assert_eq!(
            gmail_lifecycle_summary(Some((revision, &config)), None).health,
            "disabled"
        );
        assert_eq!(gmail_lifecycle_summary(None, None).health, "not_connected");
    }
}
