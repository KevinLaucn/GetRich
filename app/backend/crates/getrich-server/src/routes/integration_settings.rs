use super::account::{parse_json_body, require_auth_and_origin};
use super::nylas::CALLBACK_PATH;
use super::{json_error, json_ok};
use crate::integration_settings::{
    IntegrationAdministration, SavedNylasSettings, SavedZernioSettings, valid_ident, valid_key,
    valid_webhook_secret,
};
use crate::public_mail::webhook::WEBHOOK_PATH;
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{
    ApiErrorResponse, IntegrationCallbackState as Callback, IntegrationNylasDraft,
    IntegrationNylasTestState as Test, IntegrationZernioDraft,
    NylasIntegrationConfigurationResponse, NylasIntegrationTestResponse,
    ZernioIntegrationConfigurationResponse, ZernioStatusResponse,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::{nylas::NylasClient, zernio::check_zernio_connection};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

const NYLAS_MAX_CONFIG_BYTES: usize = 24 * 1024;
const ZERNIO_MAX_CONFIG_BYTES: usize = 8 * 1024;

async fn require_admin<'a>(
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

fn unavailable() -> Response {
    json_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "integration_storage_unavailable",
    )
}

fn invalid() -> Response {
    json_error(StatusCode::BAD_REQUEST, "invalid_request")
}

fn changed() -> Response {
    json_error(StatusCode::CONFLICT, "integration_changed")
}

fn normal_text(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn make_nylas_candidate(
    draft: IntegrationNylasDraft,
    previous: Option<SavedNylasSettings>,
    admin: &IntegrationAdministration,
) -> Result<SavedNylasSettings, Response> {
    let id = draft.application_id.trim().to_owned();
    if !valid_ident(&id) {
        return Err(invalid());
    }
    // Webhooks and credentials are application/region-specific. Never silently
    // carry a previously saved secret into a different Nylas application's scope.
    let same_scope = previous
        .as_ref()
        .filter(|config| config.application_id == id && config.region == draft.region);
    let api_key = normal_text(draft.api_key)
        .or_else(|| same_scope.map(|config| config.api_key.clone()))
        .filter(|value| valid_key(value))
        .ok_or_else(invalid)?;
    let webhook_secret = normal_text(draft.webhook_secret)
        .or_else(|| same_scope.and_then(|config| config.webhook_secret.clone()));
    if webhook_secret
        .as_deref()
        .is_some_and(|value| !valid_webhook_secret(value))
    {
        return Err(invalid());
    }
    let webhook_destination_id = match draft.webhook_destination_id {
        Some(value) => normal_text(Some(value)),
        None => same_scope.and_then(|config| config.webhook_destination_id.clone()),
    };
    if webhook_destination_id
        .as_deref()
        .is_some_and(|value| !valid_ident(value))
    {
        return Err(invalid());
    }
    let webhook_enabled = draft
        .webhook_enabled
        .unwrap_or_else(|| same_scope.is_some_and(|config| config.webhook_enabled));
    let sync_enabled = draft
        .sync_enabled
        .unwrap_or_else(|| same_scope.is_some_and(|config| config.sync_enabled));
    let tracking_enabled = draft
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
        application_id: id,
        region: draft.region,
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

fn nylas_public(
    state: &AppState,
    admin: &IntegrationAdministration,
    origin: &str,
    saved: Option<&SavedNylasSettings>,
) -> NylasIntegrationConfigurationResponse {
    let callback_url = state.config.integration_callback_url(origin, CALLBACK_PATH);
    NylasIntegrationConfigurationResponse {
        configured: saved.is_some(),
        application_id: saved.map(|settings| settings.application_id.clone()),
        region: saved.map(|settings| settings.region),
        has_api_key: saved.is_some(),
        has_webhook_secret: saved.is_some_and(|settings| settings.webhook_secret.is_some()),
        webhook_destination_id: saved.and_then(|settings| settings.webhook_destination_id.clone()),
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
    match admin.store.read(Provider::Nylas).await {
        Ok(row) => json_ok(
            StatusCode::OK,
            &nylas_public(
                &state,
                admin,
                &origin,
                row.as_ref().map(|(_, settings)| settings),
            ),
        ),
        Err(_) => unavailable(),
    }
}

async fn nylas_candidate(
    admin: &IntegrationAdministration,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<(Option<Uuid>, SavedNylasSettings), Response> {
    let draft = parse_json_body(headers, body, NYLAS_MAX_CONFIG_BYTES).map_err(|_| invalid())?;
    let row = admin
        .store
        .read::<SavedNylasSettings>(Provider::Nylas)
        .await
        .map_err(|_| unavailable())?;
    let revision = row.as_ref().map(|(revision, _)| *revision);
    let candidate = make_nylas_candidate(draft, row.map(|(_, settings)| settings), admin)?;
    Ok((revision, candidate))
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
    let (_, candidate) = match nylas_candidate(admin, &headers, &body).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let result = probe_nylas(&state, admin, &origin, &candidate).await;
    json_ok(StatusCode::OK, &result)
}

#[utoipa::path(put, path = "/api/account/integrations/nylas/configuration", operation_id = "nylasConfigurationUpdate", request_body = IntegrationNylasDraft,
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
    let (revision, mut candidate) = match nylas_candidate(admin, &headers, &body).await {
        Ok(value) => value,
        Err(error) => return error,
    };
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
        .write(Provider::Nylas, revision, &candidate)
        .await
    {
        Ok(true) => {
            let result = nylas_public(&state, admin, &origin, Some(&candidate));
            admin.nylas.send_replace(Some(candidate));
            json_ok(StatusCode::OK, &result)
        }
        Ok(false) => changed(),
        Err(_) => unavailable(),
    }
}

fn zernio_public(configured: bool) -> ZernioIntegrationConfigurationResponse {
    ZernioIntegrationConfigurationResponse {
        configured,
        has_api_key: configured,
    }
}

async fn probe_zernio(admin: &IntegrationAdministration, api_key: &str) -> ZernioStatusResponse {
    tokio::time::timeout(
        Duration::from_secs(15),
        check_zernio_connection(api_key, admin.zernio_origin_override.as_deref()),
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
    Ok((revision, SavedZernioSettings { api_key }))
}

#[utoipa::path(get, path = "/api/account/integrations/zernio/configuration", operation_id = "zernioConfigurationRead",
    responses((status = 200, description = "Configuration metadata (never secrets)", body = ZernioIntegrationConfigurationResponse))
)]
pub async fn get_zernio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(row) => json_ok(StatusCode::OK, &zernio_public(row.is_some())),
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
        Ok(Some((_, config))) => probe_zernio(admin, &config.api_key).await,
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
        &probe_zernio(admin, &candidate.api_key).await,
    )
}

#[utoipa::path(put, path = "/api/account/integrations/zernio/configuration", operation_id = "zernioConfigurationUpdate", request_body = IntegrationZernioDraft,
    responses((status = 200, description = "Verified and saved", body = ZernioIntegrationConfigurationResponse),
              (status = 409, description = "Configuration changed", body = ApiErrorResponse), (status = 422, description = "Provider did not verify candidate", body = ApiErrorResponse))
)]
pub async fn put_zernio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let (revision, candidate) = match zernio_candidate(admin, &headers, &body).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let error = match probe_zernio(admin, &candidate.api_key).await {
        ZernioStatusResponse::Verified { .. } => None,
        ZernioStatusResponse::InvalidKey => Some("invalid_key"),
        ZernioStatusResponse::InsufficientAccess => Some("insufficient_access"),
        ZernioStatusResponse::BillingRequired => Some("billing_required"),
        ZernioStatusResponse::RateLimited => Some("provider_limit"),
        _ => Some("provider_unavailable"),
    };
    if let Some(error) = error {
        return json_error(StatusCode::UNPROCESSABLE_ENTITY, error);
    }
    match admin
        .store
        .write(Provider::Zernio, revision, &candidate)
        .await
    {
        Ok(true) => json_ok(StatusCode::OK, &zernio_public(true)),
        Ok(false) => changed(),
        Err(_) => unavailable(),
    }
}
