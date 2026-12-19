use super::account::{parse_json_body, require_auth_and_origin};
use super::commerce_integrations::{
    amazon_ads_lifecycle_summary, amazon_sp_lifecycle_summary, etsy_lifecycle_summary,
    medusa_lifecycle_summary,
};
use super::google_translate::google_translate_lifecycle_summary;
use super::nylas::CALLBACK_PATH;
use super::shipping_integrations::{
    fedex_lifecycle_summary, ups_lifecycle_summary, yuntu_lifecycle_summary,
};
use super::{json_error, json_ok};
use crate::integration_settings::{
    IntegrationAdministration, SavedNylasSettings, SavedZernioSettings, valid_ident, valid_key,
    valid_webhook_secret,
};
use crate::public_mail::webhook::WEBHOOK_PATH;
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{
    ApiErrorResponse, IntegrationCallbackState as Callback, IntegrationCapabilities,
    IntegrationCredential, IntegrationCredentialRevealRequest, IntegrationCredentialRevealResponse,
    IntegrationLifecycleListResponse, IntegrationLifecycleSummary, IntegrationNylasDisableRequest,
    IntegrationNylasDraft, IntegrationNylasTestState as Test, IntegrationNylasUpdateRequest,
    IntegrationToggleRequest, IntegrationToggleResponse, IntegrationWebhookState,
    IntegrationZernioDraft, IntegrationZernioUpdateRequest, NylasIntegrationConfigurationResponse,
    NylasIntegrationTestResponse, ZernioIntegrationConfigurationResponse, ZernioStatusResponse,
};
use getrich_db::frankfurter::{default_frankfurter_settings, frankfurter_subject};
use getrich_db::integration_settings::Provider;
use getrich_integrations::{nylas::NylasClient, zernio::check_zernio_connection_with_client};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

const NYLAS_MAX_CONFIG_BYTES: usize = 24 * 1024;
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

#[utoipa::path(post, path = "/api/account/integrations/credentials/reveal", operation_id = "integrationCredentialReveal",
    request_body = IntegrationCredentialRevealRequest,
    responses((status = 200, description = "One explicitly requested saved credential", body = IntegrationCredentialRevealResponse),
              (status = 400, description = "Invalid credential or revision", body = ApiErrorResponse),
              (status = 401, description = "Login required", body = ApiErrorResponse),
              (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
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
    let Ok(request) = parse_json_body::<IntegrationCredentialRevealRequest>(&headers, &body, 1024)
    else {
        return invalid();
    };
    let Ok(revision) = Uuid::parse_str(&request.revision) else {
        return invalid();
    };
    let saved = match request.credential {
        IntegrationCredential::NylasApiKey | IntegrationCredential::NylasWebhookSecret => admin
            .store
            .read::<SavedNylasSettings>(Provider::Nylas)
            .await
            .map(|row| {
                row.map(|(rev, config)| {
                    (
                        rev,
                        match request.credential {
                            IntegrationCredential::NylasWebhookSecret => config.webhook_secret,
                            _ => Some(config.api_key),
                        },
                    )
                })
            }),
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
        IntegrationCredential::OpenaiTranslateApiKey => admin
            .store
            .read::<crate::ai_translation::Settings>(Provider::OpenAiTranslate)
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
                        Some(match request.credential {
                            IntegrationCredential::AmazonSpRefreshToken => config.refresh_token,
                            _ => config.client_secret,
                        }),
                    )
                })
            }),
        IntegrationCredential::AmazonAdsClientSecret
        | IntegrationCredential::AmazonAdsRefreshToken => admin
            .store
            .read::<crate::integration_settings::SavedAmazonAdsSettings>(Provider::AmazonAds)
            .await
            .map(|row| {
                row.map(|(rev, config)| {
                    (
                        rev,
                        match request.credential {
                            IntegrationCredential::AmazonAdsRefreshToken => config.refresh_token,
                            _ => Some(config.client_secret),
                        },
                    )
                })
            }),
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
    match saved {
        Ok(Some((rev, _))) if rev != revision => changed(),
        Ok(Some((_, Some(value)))) => json_ok(
            StatusCode::OK,
            &IntegrationCredentialRevealResponse { value },
        ),
        Ok(_) => json_error(StatusCode::NOT_FOUND, "credential_not_configured"),
        Err(_) => unavailable(),
    }
}

pub(super) fn normal_text(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

struct NylasCandidateInput<'a> {
    application_id: &'a str,
    region: getrich_core::contracts::NylasRegion,
    api_key: Option<String>,
    webhook_secret: Option<String>,
    webhook_destination_id: Option<Option<String>>,
    webhook_enabled: Option<bool>,
    sync_enabled: Option<bool>,
    tracking_enabled: Option<bool>,
}

fn make_nylas_candidate(
    input: NylasCandidateInput<'_>,
    previous: Option<&SavedNylasSettings>,
    admin: &IntegrationAdministration,
) -> Result<SavedNylasSettings, Response> {
    let id = input.application_id.trim().to_owned();
    if !valid_ident(&id) {
        return Err(invalid());
    }
    // Webhooks and credentials are application/region-specific. Never silently
    // carry a previously saved secret into a different Nylas application's scope.
    let same_scope =
        previous.filter(|config| config.application_id == id && config.region == input.region);
    let api_key = normal_text(input.api_key)
        .or_else(|| same_scope.map(|config| config.api_key.clone()))
        .filter(|value| valid_key(value))
        .ok_or_else(invalid)?;
    let webhook_secret = normal_text(input.webhook_secret)
        .or_else(|| same_scope.and_then(|config| config.webhook_secret.clone()));
    if webhook_secret
        .as_deref()
        .is_some_and(|value| !valid_webhook_secret(value))
    {
        return Err(invalid());
    }
    let webhook_destination_id = match input.webhook_destination_id {
        Some(Some(value)) => normal_text(Some(value)),
        Some(None) => None,
        None => same_scope.and_then(|config| config.webhook_destination_id.clone()),
    };
    if webhook_destination_id
        .as_deref()
        .is_some_and(|value| !valid_ident(value))
    {
        return Err(invalid());
    }
    let webhook_enabled = input
        .webhook_enabled
        .unwrap_or_else(|| same_scope.is_some_and(|config| config.webhook_enabled));
    let sync_enabled = input
        .sync_enabled
        .unwrap_or_else(|| same_scope.is_some_and(|config| config.sync_enabled));
    let tracking_enabled = input
        .tracking_enabled
        .unwrap_or_else(|| same_scope.is_some_and(|config| config.tracking_enabled));
    if tracking_enabled && !admin.tracking_available {
        return Err(json_error(
            StatusCode::CONFLICT,
            "mail_tracking_unavailable",
        ));
    }
    if webhook_enabled && !admin.webhook_available {
        return Err(json_error(StatusCode::CONFLICT, "mail_webhook_unavailable"));
    }
    if sync_enabled && !admin.sync_available {
        return Err(json_error(StatusCode::CONFLICT, "mail_sync_unavailable"));
    }
    Ok(SavedNylasSettings {
        enabled: previous.is_none_or(|old| old.enabled),
        application_id: id,
        region: input.region,
        api_key,
        webhook_secret,
        webhook_destination_id,
        webhook_enabled,
        sync_enabled,
        tracking_enabled,
        callback_state: Callback::Unknown,
        callback_checked_url: None,
    })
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

fn is_nylas_disable_only(
    req: &IntegrationNylasUpdateRequest,
    previous: Option<&SavedNylasSettings>,
    candidate: &SavedNylasSettings,
) -> bool {
    let Some(prev) = previous else {
        return false;
    };
    if prev.application_id != candidate.application_id || prev.region != candidate.region {
        return false;
    }
    if normal_text(req.api_key.clone()).is_some()
        || normal_text(req.webhook_secret.clone()).is_some()
        || candidate.webhook_destination_id != prev.webhook_destination_id
    {
        return false;
    }
    let no_enable = (!candidate.webhook_enabled || prev.webhook_enabled)
        && (!candidate.sync_enabled || prev.sync_enabled)
        && (!candidate.tracking_enabled || prev.tracking_enabled);
    let any_disabled = (!candidate.webhook_enabled && prev.webhook_enabled)
        || (!candidate.sync_enabled && prev.sync_enabled)
        || (!candidate.tracking_enabled && prev.tracking_enabled);
    no_enable && any_disabled
}

fn nylas_public(
    state: &AppState,
    admin: &IntegrationAdministration,
    origin: &str,
    row: Option<(Uuid, &SavedNylasSettings)>,
) -> NylasIntegrationConfigurationResponse {
    let callback_url = state.config.integration_callback_url(origin, CALLBACK_PATH);
    let revision = row.map(|(rev, _)| rev.to_string());
    let saved = row.map(|(_, settings)| settings);
    NylasIntegrationConfigurationResponse {
        configured: saved.is_some(),
        enabled: saved.is_some_and(|settings| settings.enabled),
        revision,
        application_id: saved.map(|settings| settings.application_id.clone()),
        region: saved.map(|settings| settings.region),
        has_api_key: saved.is_some(),
        has_webhook_secret: saved.is_some_and(|settings| settings.webhook_secret.is_some()),
        webhook_destination_id: saved.and_then(|settings| settings.webhook_destination_id.clone()),
        webhook_state: saved.map_or(
            IntegrationWebhookState::Disabled,
            SavedNylasSettings::webhook_state,
        ),
        webhook_enabled: saved.is_some_and(|settings| settings.webhook_enabled),
        sync_enabled: saved.is_some_and(|settings| settings.sync_enabled),
        tracking_enabled: saved.is_some_and(|settings| settings.tracking_enabled),
        tracking_available: admin.tracking_available,
        callback_state: saved.map_or(Callback::Unknown, |settings| {
            settings.callback_at(&callback_url)
        }),
        callback_url,
        webhook_url: state.config.integration_callback_url(origin, WEBHOOK_PATH),
    }
}

async fn probe_nylas(
    state: &AppState,
    admin: &IntegrationAdministration,
    origin: &str,
    saved: &SavedNylasSettings,
) -> NylasIntegrationTestResponse {
    let callback_url = state.config.integration_callback_url(origin, CALLBACK_PATH);
    let candidate = saved.settings(admin.nylas_origin_override.clone());
    let client = NylasClient::new();
    let connection = match client.application(&candidate).await {
        Ok(app) if app.application_id == saved.application_id => Test::Verified,
        Ok(_) => Test::ApplicationMismatch,
        Err(error) => match error.code {
            "provider_auth" => Test::InvalidKey,
            "provider_limit" => Test::RateLimited,
            _ => Test::Unavailable,
        },
    };
    let callback_state = if matches!(connection, Test::Verified) {
        match client.callback_registered(&candidate, &callback_url).await {
            Ok(true) => Callback::Registered,
            Ok(false) => Callback::NotRegistered,
            Err(_) => Callback::Unknown,
        }
    } else {
        Callback::Unknown
    };
    NylasIntegrationTestResponse {
        state: connection,
        callback_state,
        callback_url,
    }
}

#[utoipa::path(get, path = "/api/account/integrations/nylas/configuration", operation_id = "nylasConfigurationRead",
    responses((status = 200, description = "Configuration metadata (never secrets)", body = NylasIntegrationConfigurationResponse),
              (status = 401, description = "Login required", body = ApiErrorResponse), (status = 403, description = "Administrator required", body = ApiErrorResponse))
)]
pub async fn get_nylas(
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
        .read::<SavedNylasSettings>(Provider::Nylas)
        .await
    {
        Ok(row) => json_ok(
            StatusCode::OK,
            &nylas_public(
                &state,
                admin,
                &origin,
                row.as_ref().map(|(rev, settings)| (*rev, settings)),
            ),
        ),
        Err(_) => unavailable(),
    }
}

async fn nylas_test_candidate(
    admin: &IntegrationAdministration,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<(Option<(Uuid, SavedNylasSettings)>, SavedNylasSettings), Response> {
    let draft: IntegrationNylasDraft =
        parse_json_body(headers, body, NYLAS_MAX_CONFIG_BYTES).map_err(|_| invalid())?;
    let row = admin
        .store
        .read::<SavedNylasSettings>(Provider::Nylas)
        .await
        .map_err(|_| unavailable())?;
    let candidate = make_nylas_candidate(
        NylasCandidateInput {
            application_id: &draft.application_id,
            region: draft.region,
            api_key: draft.api_key,
            webhook_secret: draft.webhook_secret,
            webhook_destination_id: draft.webhook_destination_id,
            webhook_enabled: draft.webhook_enabled,
            sync_enabled: draft.sync_enabled,
            tracking_enabled: draft.tracking_enabled,
        },
        row.as_ref().map(|(_, settings)| settings),
        admin,
    )?;
    Ok((row, candidate))
}

#[utoipa::path(post, path = "/api/account/integrations/nylas/test", operation_id = "nylasConfigurationTest", request_body = IntegrationNylasDraft,
    responses((status = 200, description = "Read-only candidate check", body = NylasIntegrationTestResponse),
              (status = 400, description = "Invalid request", body = ApiErrorResponse))
)]
pub async fn test_nylas(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let (saved_row, candidate) = match nylas_test_candidate(admin, &headers, &body).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let result = probe_nylas(&state, admin, &origin, &candidate).await;
    // Only refresh persisted callback_state when probing the exact already-saved
    // credentials; unsaved drafts must never mutate persisted configuration.
    if matches!(result.state, Test::Verified)
        && let Some((expected_rev, mut saved)) = saved_row
        && saved.application_id == candidate.application_id
        && saved.region == candidate.region
        && saved.api_key == candidate.api_key
        && (saved.callback_state != result.callback_state
            || saved.callback_checked_url.as_deref() != Some(result.callback_url.as_str()))
    {
        saved.callback_state = result.callback_state;
        saved.callback_checked_url = Some(result.callback_url.clone());
        let _guard = admin.nylas_write.lock().await;
        if let Ok(Some(_)) = admin
            .store
            .write(Provider::Nylas, Some(expected_rev), &saved)
            .await
        {
            admin.nylas.send_replace(Some(saved));
        }
    }
    json_ok(StatusCode::OK, &result)
}

#[utoipa::path(put, path = "/api/account/integrations/nylas/configuration", operation_id = "nylasConfigurationUpdate", request_body = IntegrationNylasUpdateRequest,
    responses((status = 200, description = "Verified and saved", body = NylasIntegrationConfigurationResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse),
              (status = 422, description = "Provider did not verify candidate", body = ApiErrorResponse))
)]
pub async fn put_nylas(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let req: IntegrationNylasUpdateRequest =
        match parse_json_body(&headers, &body, NYLAS_MAX_CONFIG_BYTES) {
            Ok(value) => value,
            Err(_) => return invalid(),
        };
    let row = match admin
        .store
        .read::<SavedNylasSettings>(Provider::Nylas)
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
    let previous = row.map(|(_, settings)| settings);
    let mut candidate = match make_nylas_candidate(
        NylasCandidateInput {
            application_id: &req.application_id,
            region: req.region,
            api_key: req.api_key.clone(),
            webhook_secret: req.webhook_secret.clone(),
            webhook_destination_id: req.webhook_destination_id.clone(),
            webhook_enabled: req.webhook_enabled,
            sync_enabled: req.sync_enabled,
            tracking_enabled: req.tracking_enabled,
        },
        previous.as_ref(),
        admin,
    ) {
        Ok(value) => value,
        Err(error) => return error,
    };

    if is_nylas_disable_only(&req, previous.as_ref(), &candidate) {
        if let Some(prev) = previous.as_ref() {
            candidate.callback_state = prev.callback_state;
            candidate.callback_checked_url = prev.callback_checked_url.clone();
        }
    } else {
        let tested = probe_nylas(&state, admin, &origin, &candidate).await;
        let error = match tested.state {
            Test::Verified => None,
            Test::InvalidKey => Some("invalid_key"),
            Test::ApplicationMismatch => Some("application_mismatch"),
            Test::Unavailable => Some("provider_unavailable"),
            Test::InsufficientAccess => Some("insufficient_access"),
            Test::RateLimited => Some("provider_limit"),
        };
        if let Some(error) = error {
            return json_error(StatusCode::UNPROCESSABLE_ENTITY, error);
        }
        candidate.callback_state = tested.callback_state;
        candidate.callback_checked_url = Some(tested.callback_url);
    }

    let _guard = admin.nylas_write.lock().await;
    // A settings rotation and an OAuth bind may not commit concurrently.
    let _mail_guard = match state.nylas.as_ref() {
        Some(nylas) => match nylas.op_lock.try_lock() {
            Ok(guard) => Some(guard),
            Err(_) => return json_error(StatusCode::CONFLICT, "integration_busy"),
        },
        None => None,
    };
    match admin
        .store
        .write(Provider::Nylas, expected_revision, &candidate)
        .await
    {
        Ok(Some(new_revision)) => {
            let result = nylas_public(&state, admin, &origin, Some((new_revision, &candidate)));
            admin.nylas.send_replace(Some(candidate));
            if let Some(nylas) = state.nylas.as_ref() {
                nylas.picture_cache.invalidate_all();
            }
            json_ok(StatusCode::OK, &result)
        }
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(post, path = "/api/account/integrations/nylas/disable", operation_id = "nylasConfigurationDisable", request_body = IntegrationNylasDisableRequest,
    responses((status = 200, description = "Runtime flags disabled locally without calling Nylas", body = NylasIntegrationConfigurationResponse),
              (status = 400, description = "Invalid request", body = ApiErrorResponse),
              (status = 409, description = "Configuration changed or not configured", body = ApiErrorResponse))
)]
pub async fn post_nylas_disable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let req: IntegrationNylasDisableRequest =
        match parse_json_body(&headers, &body, NYLAS_MAX_CONFIG_BYTES) {
            Ok(value) => value,
            Err(_) => return invalid(),
        };
    let disable_webhook = req.disable_webhook.unwrap_or(false);
    let disable_sync = req.disable_sync.unwrap_or(false);
    let disable_tracking = req.disable_tracking.unwrap_or(false);
    if !disable_webhook && !disable_sync && !disable_tracking {
        return invalid();
    }
    let expected_revision = match Uuid::parse_str(req.revision.trim()) {
        Ok(rev) => rev,
        Err(_) => return changed(),
    };
    let _guard = admin.nylas_write.lock().await;
    let _mail_guard = match state.nylas.as_ref() {
        Some(nylas) => match nylas.op_lock.try_lock() {
            Ok(guard) => Some(guard),
            Err(_) => return json_error(StatusCode::CONFLICT, "integration_busy"),
        },
        None => None,
    };
    let row = match admin
        .store
        .read::<SavedNylasSettings>(Provider::Nylas)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return changed(),
        Err(_) => return unavailable(),
    };
    if row.0 != expected_revision {
        return changed();
    }
    let mut updated = row.1;
    if disable_webhook {
        updated.webhook_enabled = false;
    }
    if disable_sync {
        updated.sync_enabled = false;
    }
    if disable_tracking {
        updated.tracking_enabled = false;
    }
    match admin
        .store
        .write(Provider::Nylas, Some(expected_revision), &updated)
        .await
    {
        Ok(Some(new_revision)) => {
            let result = nylas_public(&state, admin, &origin, Some((new_revision, &updated)));
            admin.nylas.send_replace(Some(updated));
            if let Some(nylas) = state.nylas.as_ref() {
                nylas.picture_cache.invalidate_all();
            }
            json_ok(StatusCode::OK, &result)
        }
        Ok(None) => changed(),
        Err(_) => unavailable(),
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
    // A different credential may belong to a different Zernio workspace.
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
    let enabled = old.as_ref().is_none_or(|config| config.enabled);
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
    let error = match if explicitly_disable_webhook {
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
    match admin
        .store
        .write(Provider::Zernio, expected_revision, &candidate)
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

fn nylas_lifecycle_summary(
    saved: Option<(Uuid, &SavedNylasSettings)>,
    connected_accounts: Option<i64>,
) -> IntegrationLifecycleSummary {
    let configured = saved.is_some();
    let enabled = saved.is_some_and(|(_, cfg)| cfg.enabled);
    let revision = saved.map(|(rev, _)| rev.to_string());
    let (health, runtime_state) = match saved {
        None => ("not_connected", "unconfigured"),
        Some((_, cfg)) if !cfg.enabled => ("disabled", "paused"),
        Some((_, cfg)) => {
            let health = match cfg.callback_state {
                Callback::Registered => "healthy",
                Callback::NotRegistered | Callback::Unknown => "unverified",
            };
            (health, "active")
        }
    };
    IntegrationLifecycleSummary {
        provider_id: "nylas".to_string(),
        enabled,
        configured,
        health: health.to_string(),
        runtime_state: runtime_state.to_string(),
        connected_accounts: if configured { connected_accounts } else { None },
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
    revision: Option<Uuid>,
) -> IntegrationLifecycleSummary {
    let (health, runtime_state) = if !enabled {
        ("disabled", "paused")
    } else if !installed {
        ("not_connected", "unconfigured")
    } else {
        ("unverified", "active")
    };
    IntegrationLifecycleSummary {
        provider_id: "openai-codex".to_string(),
        enabled,
        configured: installed,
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
        let nylas_row = match admin
            .store
            .read::<SavedNylasSettings>(Provider::Nylas)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        let connected_nylas = if let Some(ref nylas) = state.nylas
            && let Some((_, _, pg)) = nylas.saved_configuration()
        {
            pg.list_accounts().await.ok().map(|rows| rows.len() as i64)
        } else {
            None
        };
        integrations.push(nylas_lifecycle_summary(
            nylas_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
            connected_nylas,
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
        integrations.push(codex_lifecycle_summary(
            codex_enabled,
            state.codex.binary_info().installed,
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
        let ai_translate_row = match admin
            .store
            .read::<crate::ai_translation::Settings>(Provider::OpenAiTranslate)
            .await
        {
            Ok(row) => row,
            Err(_) => return unavailable(),
        };
        integrations.push(super::openai_translate::lifecycle(
            ai_translate_row.as_ref().map(|(rev, cfg)| (*rev, cfg)),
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
        "nylas" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let _guard = admin.nylas_write.lock().await;
            let _mail_guard = match state.nylas.as_ref() {
                Some(nylas) => match nylas.op_lock.try_lock() {
                    Ok(guard) => Some(guard),
                    Err(_) => return json_error(StatusCode::CONFLICT, "integration_busy"),
                },
                None => None,
            };
            let row = match admin
                .store
                .read::<SavedNylasSettings>(Provider::Nylas)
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
                .write(Provider::Nylas, Some(current_rev), &updated)
                .await
            {
                Ok(Some(new_rev)) => {
                    admin.nylas.send_replace(Some(updated.clone()));
                    if let Some(nylas) = state.nylas.as_ref() {
                        nylas.picture_cache.invalidate_all();
                    }
                    let connected_accounts = if let Some(ref nylas) = state.nylas
                        && let Some((_, _, pg)) = nylas.saved_configuration()
                    {
                        pg.list_accounts().await.ok().map(|rows| rows.len() as i64)
                    } else {
                        None
                    };
                    json_ok(
                        StatusCode::OK,
                        &IntegrationToggleResponse {
                            integration: nylas_lifecycle_summary(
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
            match admin
                .store
                .write(Provider::Zernio, Some(current_rev), &updated)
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
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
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
                    json_ok(
                        StatusCode::OK,
                        &IntegrationToggleResponse {
                            integration: codex_lifecycle_summary(
                                req.enabled,
                                state.codex.binary_info().installed,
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
        "openai-translate" => {
            let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
                Ok(value) => value,
                Err(error) => return error,
            };
            let (current_rev, mut config) = match admin
                .store
                .read::<crate::ai_translation::Settings>(Provider::OpenAiTranslate)
                .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return json_error(StatusCode::CONFLICT, "integration_not_configured"),
                Err(_) => return unavailable(),
            };
            if req
                .revision
                .as_deref()
                .is_some_and(|raw| Uuid::parse_str(raw.trim()).ok() != Some(current_rev))
            {
                return changed();
            }
            config.enabled = req.enabled;
            match admin
                .store
                .write(Provider::OpenAiTranslate, Some(current_rev), &config)
                .await
            {
                Ok(Some(rev)) => json_ok(
                    StatusCode::OK,
                    &IntegrationToggleResponse {
                        integration: super::openai_translate::lifecycle(Some((rev, &config))),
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
