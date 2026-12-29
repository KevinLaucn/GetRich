use super::account::{parse_json_body, require_auth_and_origin};
use super::integration_settings::{
    changed, invalid, mask_secret_hint, normal_text, require_admin, unavailable,
    verify_expected_revision,
};
use super::{json_error, json_error_retry_after, json_ok};
use crate::integration_settings::{
    IntegrationAdministration, SavedFedExSettings, SavedUpsSettings, SavedYunTuSettings,
    valid_ident, valid_key,
};
use crate::{shipping_quote_snapshot::SnapshotKey, state::AppState};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use chrono::Utc;
use getrich_core::contracts::{
    ApiErrorResponse, FedExConfigurationResponse, FedExTestRequest, FedExUpdateRequest,
    IntegrationCapabilities, IntegrationLifecycleSummary, ShippingCarrierQuoteOutcome,
    ShippingCustomsDeclaration, ShippingDimensionUnit, ShippingEnvironment, ShippingFeeBreakdown,
    ShippingQuoteOption, ShippingRateQuoteRequest, ShippingRateQuoteResponse, ShippingTestResponse,
    ShippingToolProvider, ShippingToolQuoteRequest, ShippingWeightUnit, ToolsSettingsResponse,
    ToolsSettingsUpdateRequest, UpsConfigurationResponse, UpsTestRequest, UpsUpdateRequest,
    YunTuConfigurationResponse, YunTuTestRequest, YunTuUpdateRequest,
};
use getrich_db::integration_settings::{Provider, WorkspaceShippingToolSettings};
use getrich_integrations::shipping::{
    CarrierQuoteResult, DimensionUnit, FedExCredentials, RateQueryInput, ShippingEnvMode,
    UpsCredentials, WeightUnit, YunTuCredentials, fetch_fedex_token, fetch_ups_token,
    fetch_yuntu_token, query_fedex_rates, query_ups_rates, query_yuntu_rates,
    validate_fedex_location, validate_ups_address,
};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

const MAX_CONFIG_BYTES: usize = 8 * 1024;
const MAX_QUOTE_REQ_BYTES: usize = 8 * 1024;

fn to_env_mode(env: ShippingEnvironment) -> ShippingEnvMode {
    match env {
        ShippingEnvironment::Sandbox => ShippingEnvMode::Sandbox,
        ShippingEnvironment::Production => ShippingEnvMode::Production,
    }
}

fn shipping_lifecycle(
    provider_id: &str,
    configured: bool,
    enabled: bool,
    health: Option<&str>,
    last_checked_at: Option<&str>,
    revision: Option<Uuid>,
) -> IntegrationLifecycleSummary {
    let effective_health = if !configured {
        "not_connected".to_owned()
    } else if !enabled {
        "disabled".to_owned()
    } else {
        health.unwrap_or("unverified").to_owned()
    };
    let runtime_state = if !configured {
        "not_configured".to_owned()
    } else if !enabled {
        "disabled".to_owned()
    } else if effective_health == "healthy" {
        "connected".to_owned()
    } else {
        effective_health.clone()
    };
    IntegrationLifecycleSummary {
        provider_id: provider_id.to_owned(),
        enabled,
        configured,
        health: effective_health,
        runtime_state,
        connected_accounts: None,
        last_checked_at: last_checked_at.map(str::to_owned),
        updated_at: None,
        revision: revision.map(|r| r.to_string()),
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

pub(super) fn fedex_lifecycle_summary(
    row: Option<(Uuid, &SavedFedExSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => shipping_lifecycle(
            "fedex",
            true,
            cfg.enabled,
            cfg.last_health.as_deref(),
            cfg.last_checked_at.as_deref(),
            Some(rev),
        ),
        None => shipping_lifecycle("fedex", false, false, None, None, None),
    }
}

pub(super) fn ups_lifecycle_summary(
    row: Option<(Uuid, &SavedUpsSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => shipping_lifecycle(
            "ups",
            true,
            cfg.enabled,
            cfg.last_health.as_deref(),
            cfg.last_checked_at.as_deref(),
            Some(rev),
        ),
        None => shipping_lifecycle("ups", false, false, None, None, None),
    }
}

pub(super) fn yuntu_lifecycle_summary(
    row: Option<(Uuid, &SavedYunTuSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => shipping_lifecycle(
            "yuntu",
            true,
            cfg.enabled,
            cfg.last_health.as_deref(),
            cfg.last_checked_at.as_deref(),
            Some(rev),
        ),
        None => shipping_lifecycle("yuntu", false, false, None, None, None),
    }
}

// ============================================================================
// FedEx Config
// ============================================================================

fn fedex_to_public(row: Option<(Uuid, &SavedFedExSettings)>) -> FedExConfigurationResponse {
    match row {
        Some((rev, cfg)) => FedExConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            environment: cfg.environment,
            account_number: Some(cfg.account_number.clone()),
            api_key_masked: Some(mask_secret_hint(&cfg.api_key)),
            has_secret_key: true,
            health: if !cfg.enabled {
                "disabled".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            },
            last_checked_at: cfg.last_checked_at.clone(),
            last_error: cfg.last_error.clone(),
            revision: Some(rev.to_string()),
        },
        None => FedExConfigurationResponse {
            configured: false,
            enabled: false,
            environment: ShippingEnvironment::Production,
            account_number: None,
            api_key_masked: None,
            has_secret_key: false,
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/fedex",
    operation_id = "fedexConfigGet",
    responses(
        (status = 200, description = "FedEx configuration summary", body = FedExConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_fedex(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let row = match admin
        .store
        .read::<SavedFedExSettings>(Provider::FedEx)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &fedex_to_public(row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/fedex",
    operation_id = "fedexConfigUpdate",
    request_body = FedExUpdateRequest,
    responses(
        (status = 200, description = "FedEx configuration saved", body = FedExConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_fedex(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<FedExUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let account_number = req.account_number.trim().to_owned();
    if !valid_ident(&account_number) {
        return invalid();
    }
    let _guard = admin.fedex_write.lock().await;
    let previous = match admin
        .store
        .read::<SavedFedExSettings>(Provider::FedEx)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let expected = match verify_expected_revision(&req.revision, previous.as_ref().map(|(r, _)| *r))
    {
        Ok(rev) => rev,
        Err(resp) => return resp,
    };
    let prev_cfg = previous.as_ref().map(|(_, c)| c);
    let same_scope =
        prev_cfg.filter(|c| c.account_number == account_number && c.environment == req.environment);
    let Some(api_key) = normal_text(req.api_key)
        .or_else(|| same_scope.map(|c| c.api_key.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };
    let Some(secret_key) = normal_text(req.secret_key)
        .or_else(|| same_scope.map(|c| c.secret_key.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };

    let creds = FedExCredentials {
        env: to_env_mode(req.environment),
        api_key: api_key.clone(),
        secret_key: secret_key.clone(),
        account_number: account_number.clone(),
    };
    let enabled = prev_cfg.is_none_or(|c| c.enabled);
    let (last_health, last_error, last_checked_at) = if enabled {
        let verify_res = fetch_fedex_token(
            &state.http_client,
            &admin.shipping_token_cache,
            &creds,
            admin.fedex_origin_override.as_deref(),
            true,
        )
        .await;
        let (health, error) = match verify_res {
            Ok(_) => (Some("healthy".to_owned()), None),
            Err(err) => (Some("error".to_owned()), Some(err)),
        };
        (health, error, Some(Utc::now().to_rfc3339()))
    } else {
        (None, None, None)
    };

    let candidate = SavedFedExSettings {
        enabled,
        environment: req.environment,
        account_number,
        api_key,
        secret_key,
        last_health,
        last_checked_at,
        last_error,
    };

    match admin
        .store
        .write(Provider::FedEx, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(
            StatusCode::OK,
            &fedex_to_public(Some((new_rev, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/fedex/test",
    operation_id = "fedexConfigTest",
    request_body = FedExTestRequest,
    responses(
        (status = 200, description = "FedEx OAuth verification result", body = ShippingTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_fedex(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<FedExTestRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let saved = match admin
        .store
        .read::<SavedFedExSettings>(Provider::FedEx)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let prev = saved
        .as_ref()
        .map(|(_, c)| c)
        .filter(|c| c.environment == req.environment);
    let account_number =
        normal_text(req.account_number).or_else(|| prev.map(|c| c.account_number.clone()));
    let same_scope = prev.filter(|c| account_number.as_ref() == Some(&c.account_number));
    let api_key = normal_text(req.api_key).or_else(|| same_scope.map(|c| c.api_key.clone()));
    let secret_key =
        normal_text(req.secret_key).or_else(|| same_scope.map(|c| c.secret_key.clone()));

    let (Some(account_number), Some(api_key), Some(secret_key)) =
        (account_number, api_key, secret_key)
    else {
        return json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "not_configured".to_owned(),
                message: Some("请先填写 FedEx 账号编号、API Key 与 Secret Key。".to_owned()),
            },
        );
    };

    let creds = FedExCredentials {
        env: to_env_mode(req.environment),
        api_key,
        secret_key,
        account_number,
    };
    match fetch_fedex_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.fedex_origin_override.as_deref(),
        true,
    )
    .await
    {
        Ok(_) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "verified".to_owned(),
                message: Some("FedEx OAuth 认证通过。".to_owned()),
            },
        ),
        Err(err) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "error".to_owned(),
                message: Some(err),
            },
        ),
    }
}

// ============================================================================
// UPS Config
// ============================================================================

fn ups_to_public(row: Option<(Uuid, &SavedUpsSettings)>) -> UpsConfigurationResponse {
    match row {
        Some((rev, cfg)) => UpsConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            environment: cfg.environment,
            account_number: Some(cfg.account_number.clone()),
            client_id: Some(cfg.client_id.clone()),
            has_client_secret: true,
            health: if !cfg.enabled {
                "disabled".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            },
            last_checked_at: cfg.last_checked_at.clone(),
            last_error: cfg.last_error.clone(),
            revision: Some(rev.to_string()),
        },
        None => UpsConfigurationResponse {
            configured: false,
            enabled: false,
            environment: ShippingEnvironment::Production,
            account_number: None,
            client_id: None,
            has_client_secret: false,
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/ups",
    operation_id = "upsConfigGet",
    responses(
        (status = 200, description = "UPS configuration summary", body = UpsConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_ups(State(state): State<Arc<AppState>>, headers: HeaderMap, uri: Uri) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let row = match admin.store.read::<SavedUpsSettings>(Provider::Ups).await {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &ups_to_public(row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/ups",
    operation_id = "upsConfigUpdate",
    request_body = UpsUpdateRequest,
    responses(
        (status = 200, description = "UPS configuration saved", body = UpsConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_ups(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<UpsUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let account_number = req.account_number.trim().to_owned();
    let client_id = req.client_id.trim().to_owned();
    if !valid_ident(&account_number) || client_id.is_empty() || client_id.len() > 256 {
        return invalid();
    }
    let _guard = admin.ups_write.lock().await;
    let previous = match admin.store.read::<SavedUpsSettings>(Provider::Ups).await {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let expected = match verify_expected_revision(&req.revision, previous.as_ref().map(|(r, _)| *r))
    {
        Ok(rev) => rev,
        Err(resp) => return resp,
    };
    let prev_cfg = previous.as_ref().map(|(_, c)| c);
    let same_scope = prev_cfg.filter(|c| {
        c.account_number == account_number
            && c.client_id == client_id
            && c.environment == req.environment
    });
    let Some(client_secret) = normal_text(req.client_secret)
        .or_else(|| same_scope.map(|c| c.client_secret.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };

    let creds = UpsCredentials {
        env: to_env_mode(req.environment),
        client_id: client_id.clone(),
        client_secret: client_secret.clone(),
        account_number: account_number.clone(),
    };
    let enabled = prev_cfg.is_none_or(|c| c.enabled);
    let (last_health, last_error, last_checked_at) = if enabled {
        let verify_res = fetch_ups_token(
            &state.http_client,
            &admin.shipping_token_cache,
            &creds,
            admin.ups_origin_override.as_deref(),
            true,
        )
        .await;
        let (health, error) = match verify_res {
            Ok(_) => (Some("healthy".to_owned()), None),
            Err(err) => (Some("error".to_owned()), Some(err)),
        };
        (health, error, Some(Utc::now().to_rfc3339()))
    } else {
        (None, None, None)
    };

    let candidate = SavedUpsSettings {
        enabled,
        environment: req.environment,
        account_number,
        client_id,
        client_secret,
        last_health,
        last_checked_at,
        last_error,
    };

    match admin.store.write(Provider::Ups, expected, &candidate).await {
        Ok(Some(new_rev)) => json_ok(StatusCode::OK, &ups_to_public(Some((new_rev, &candidate)))),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/ups/test",
    operation_id = "upsConfigTest",
    request_body = UpsTestRequest,
    responses(
        (status = 200, description = "UPS OAuth verification result", body = ShippingTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_ups(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<UpsTestRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let saved = match admin.store.read::<SavedUpsSettings>(Provider::Ups).await {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let prev = saved
        .as_ref()
        .map(|(_, c)| c)
        .filter(|c| c.environment == req.environment);
    let account_number =
        normal_text(req.account_number).or_else(|| prev.map(|c| c.account_number.clone()));
    let client_id = normal_text(req.client_id).or_else(|| prev.map(|c| c.client_id.clone()));
    let same_scope = prev.filter(|c| {
        account_number.as_ref() == Some(&c.account_number)
            && client_id.as_ref() == Some(&c.client_id)
    });
    let client_secret =
        normal_text(req.client_secret).or_else(|| same_scope.map(|c| c.client_secret.clone()));

    let (Some(account_number), Some(client_id), Some(client_secret)) =
        (account_number, client_id, client_secret)
    else {
        return json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "not_configured".to_owned(),
                message: Some("请先填写 UPS Shipper 账号、Client ID 与 Client Secret。".to_owned()),
            },
        );
    };

    let creds = UpsCredentials {
        env: to_env_mode(req.environment),
        client_id,
        client_secret,
        account_number,
    };
    match fetch_ups_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.ups_origin_override.as_deref(),
        true,
    )
    .await
    {
        Ok(_) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "verified".to_owned(),
                message: Some("UPS OAuth 认证通过。".to_owned()),
            },
        ),
        Err(err) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "error".to_owned(),
                message: Some(err),
            },
        ),
    }
}

// ============================================================================
// YunTu 云途 Config
// ============================================================================

fn yuntu_to_public(row: Option<(Uuid, &SavedYunTuSettings)>) -> YunTuConfigurationResponse {
    match row {
        Some((rev, cfg)) => YunTuConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            environment: cfg.environment,
            app_id: Some(cfg.app_id.clone()),
            has_app_secret: true,
            source_key: cfg.source_key.clone(),
            origin_code: cfg.origin_code.clone(),
            health: if !cfg.enabled {
                "disabled".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            },
            last_checked_at: cfg.last_checked_at.clone(),
            last_error: cfg.last_error.clone(),
            revision: Some(rev.to_string()),
        },
        None => YunTuConfigurationResponse {
            configured: false,
            enabled: false,
            environment: ShippingEnvironment::Production,
            app_id: None,
            has_app_secret: false,
            source_key: None,
            origin_code: None,
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/yuntu",
    operation_id = "yuntuConfigGet",
    responses(
        (status = 200, description = "YunTu configuration summary", body = YunTuConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_yuntu(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let row = match admin
        .store
        .read::<SavedYunTuSettings>(Provider::YunTu)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &yuntu_to_public(row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/yuntu",
    operation_id = "yuntuConfigUpdate",
    request_body = YunTuUpdateRequest,
    responses(
        (status = 200, description = "YunTu configuration saved", body = YunTuConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_yuntu(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<YunTuUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let app_id = req.app_id.trim().to_owned();
    if !valid_ident(&app_id) {
        return invalid();
    }
    let _guard = admin.yuntu_write.lock().await;
    let previous = match admin
        .store
        .read::<SavedYunTuSettings>(Provider::YunTu)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let expected = match verify_expected_revision(&req.revision, previous.as_ref().map(|(r, _)| *r))
    {
        Ok(rev) => rev,
        Err(resp) => return resp,
    };
    let prev_cfg = previous.as_ref().map(|(_, c)| c);
    let same_scope = prev_cfg.filter(|c| c.app_id == app_id && c.environment == req.environment);
    let Some(app_secret) = normal_text(req.app_secret)
        .or_else(|| same_scope.map(|c| c.app_secret.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };
    let source_key = match req.source_key {
        Some(Some(val)) => normal_text(Some(val)),
        Some(None) => None,
        None => same_scope.and_then(|c| c.source_key.clone()),
    };
    let origin_code = match req.origin_code {
        Some(Some(val)) => normal_text(Some(val)),
        Some(None) => None,
        None => same_scope.and_then(|c| c.origin_code.clone()),
    };

    let creds = YunTuCredentials {
        env: to_env_mode(req.environment),
        app_id: app_id.clone(),
        app_secret: app_secret.clone(),
        source_key: source_key.clone(),
        origin_code: origin_code.clone(),
    };
    let enabled = prev_cfg.is_none_or(|c| c.enabled);
    let (last_health, last_error, last_checked_at) = if enabled {
        let verify_res = fetch_yuntu_token(
            &state.http_client,
            &admin.shipping_token_cache,
            &creds,
            admin.yuntu_origin_override.as_deref(),
            true,
        )
        .await;
        let (health, error) = match verify_res {
            Ok(_) => (Some("healthy".to_owned()), None),
            Err(err) => (Some("error".to_owned()), Some(err)),
        };
        (health, error, Some(Utc::now().to_rfc3339()))
    } else {
        (None, None, None)
    };

    let candidate = SavedYunTuSettings {
        enabled,
        environment: req.environment,
        app_id,
        app_secret,
        source_key,
        origin_code,
        last_health,
        last_checked_at,
        last_error,
    };

    match admin
        .store
        .write(Provider::YunTu, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(
            StatusCode::OK,
            &yuntu_to_public(Some((new_rev, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/yuntu/test",
    operation_id = "yuntuConfigTest",
    request_body = YunTuTestRequest,
    responses(
        (status = 200, description = "YunTu OAuth verification result", body = ShippingTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_yuntu(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<YunTuTestRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let saved = match admin
        .store
        .read::<SavedYunTuSettings>(Provider::YunTu)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let prev = saved
        .as_ref()
        .map(|(_, c)| c)
        .filter(|c| c.environment == req.environment);
    let app_id = normal_text(req.app_id).or_else(|| prev.map(|c| c.app_id.clone()));
    let same_scope = prev.filter(|c| app_id.as_ref() == Some(&c.app_id));
    let app_secret =
        normal_text(req.app_secret).or_else(|| same_scope.map(|c| c.app_secret.clone()));
    // A blank draft explicitly clears SourceKey. Only an omitted field inherits it.
    let source_key = match req.source_key {
        Some(value) => normal_text(Some(value)),
        None => same_scope.and_then(|c| c.source_key.clone()),
    };

    let (Some(app_id), Some(app_secret)) = (app_id, app_secret) else {
        return json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "not_configured".to_owned(),
                message: Some("请先填写云途 App ID 与 App Secret。".to_owned()),
            },
        );
    };

    let creds = YunTuCredentials {
        env: to_env_mode(req.environment),
        app_id,
        app_secret,
        source_key,
        origin_code: None,
    };
    match fetch_yuntu_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.yuntu_origin_override.as_deref(),
        true,
    )
    .await
    {
        Ok(_) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "verified".to_owned(),
                message: Some("云途 OAuth 认证通过。".to_owned()),
            },
        ),
        Err(err) => json_ok(
            StatusCode::OK,
            &ShippingTestResponse {
                state: "error".to_owned(),
                message: Some(err),
            },
        ),
    }
}

// ============================================================================
// Unified Shipping Rate Quote Trial
// ============================================================================

fn map_carrier_outcome(res: CarrierQuoteResult) -> ShippingCarrierQuoteOutcome {
    ShippingCarrierQuoteOutcome {
        provider_id: res.provider_id.to_owned(),
        carrier_name: res.carrier_name.to_owned(),
        success: res.success,
        error: res.error,
        warning: res.warning,
        duration_ms: res.duration_ms,
        quotes: res
            .quotes
            .into_iter()
            .map(|q| ShippingQuoteOption {
                provider_id: q.provider_id.to_owned(),
                carrier_name: q.carrier_name.to_owned(),
                service_name: q.service_name,
                service_code: q.service_code,
                rate_kind: q.rate_kind.to_owned(),
                total_amount: q.total_amount,
                currency: q.currency,
                transit_days: q.transit_days,
                billed_weight: q.billed_weight,
                billed_weight_unit: q.billed_weight_unit,
                delivery_date: q.delivery_date,
                surcharges: q
                    .surcharges
                    .into_iter()
                    .map(|s| ShippingFeeBreakdown {
                        label: s.label,
                        amount: s.amount,
                        currency: s.currency,
                    })
                    .collect(),
                is_sandbox: q.is_sandbox,
            })
            .collect(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/shipping/rates",
    operation_id = "shippingQuoteRates",
    request_body = ShippingRateQuoteRequest,
    responses(
        (status = 200, description = "Per-carrier shipping rate quotes (partial failures isolated)", body = ShippingRateQuoteResponse),
        (status = 400, description = "Invalid parcel or destination parameters", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin session required", body = ApiErrorResponse),
        (status = 429, description = "Workspace quotation concurrency limit reached", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn quote_shipping_rates(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(e) = require_auth_and_origin(&state, &headers, "POST", &uri).await {
        return e;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Ok(req) = parse_json_body::<ShippingRateQuoteRequest>(&headers, &body, MAX_QUOTE_REQ_BYTES)
    else {
        return invalid();
    };

    let Some(dest_country) = country_code(&req.destination_country) else {
        return invalid();
    };
    let Some(origin_country) = country_code(
        req.origin_country
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("CN"),
    ) else {
        return invalid();
    };
    if !valid_parcel(req.weight, [req.length, req.width, req.height]) {
        return invalid();
    }
    let ship_date = match validated_ship_date(req.ship_date) {
        Ok(v) => v,
        Err(e) => return e,
    };

    let customs_declaration =
        match validated_customs_declaration(req.customs_declaration, req.weight, req.weight_unit) {
            Ok(v) => v,
            Err(e) => return e,
        };

    let input = RateQueryInput {
        origin_country,
        origin_postal_code: normal_text(req.origin_postal_code),
        origin_city: normal_text(req.origin_city),
        origin_state_province: normal_text(req.origin_state_province),
        destination_country: dest_country,
        destination_postal_code: normal_text(req.destination_postal_code),
        destination_city: normal_text(req.destination_city),
        destination_state_province: normal_text(req.destination_state_province),
        weight: req.weight,
        weight_unit: match req.weight_unit.unwrap_or(ShippingWeightUnit::Kg) {
            ShippingWeightUnit::Kg => WeightUnit::Kg,
            ShippingWeightUnit::Lb => WeightUnit::Lb,
        },
        length: req.length,
        width: req.width,
        height: req.height,
        dimension_unit: match req.dimension_unit.unwrap_or(ShippingDimensionUnit::Cm) {
            ShippingDimensionUnit::Cm => DimensionUnit::Cm,
            ShippingDimensionUnit::In => DimensionUnit::In,
        },
        ship_date,
        customs_declaration,
    };

    let rows = match ShippingCarrierRows::load(admin).await {
        Ok(rows) => rows,
        Err(e) => return e,
    };
    quote_carriers(&state, admin, input, req.providers, rows, false, None).await
}

async fn quote_carriers(
    state: &AppState,
    admin: &IntegrationAdministration,
    input: RateQueryInput,
    providers: Option<Vec<String>>,
    rows: ShippingCarrierRows,
    strict_tool_address: bool,
    snapshot_key: Option<SnapshotKey>,
) -> Response {
    // An admitted quote may finish after an integration has been disabled.
    // No provider lock is held during network I/O; new requests repeat the
    // feature/configuration gate and cannot queue an unbounded backlog.
    let Ok(_permit) = admin.shipping_quote_slots.try_acquire() else {
        return json_error_retry_after(StatusCode::TOO_MANY_REQUESTS, "shipping_quote_busy", 2);
    };
    let snapshot = snapshot_key.and_then(|key| admin.shipping_quote_snapshots.begin(key));
    let requested_filter = providers.map(|list| {
        list.into_iter()
            .map(|p| p.trim().to_ascii_lowercase())
            .collect::<Vec<_>>()
    });
    let wants = |id: &str| {
        requested_filter
            .as_ref()
            .is_none_or(|list| list.iter().any(|item| item == id))
    };
    let ShippingCarrierRows {
        fedex: fedex_row,
        ups: ups_row,
        yuntu: yuntu_row,
    } = rows;
    let mut carriers = Vec::new();
    let explicit = requested_filter.is_some();

    let fedex_fut = async {
        if !wants("fedex") {
            return None;
        }
        match fedex_row {
            Some((_, cfg)) if cfg.enabled => {
                if strict_tool_address
                    && let Some(outcome) = tool_address_error("fedex", "FedEx", &input)
                {
                    return Some(outcome);
                }
                let creds = FedExCredentials {
                    env: to_env_mode(cfg.environment),
                    api_key: cfg.api_key,
                    secret_key: cfg.secret_key,
                    account_number: cfg.account_number,
                };
                Some(map_carrier_outcome(
                    query_fedex_rates(
                        &state.http_client,
                        &admin.shipping_token_cache,
                        &creds,
                        admin.fedex_origin_override.as_deref(),
                        &input,
                    )
                    .await,
                ))
            }
            Some(_) if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "fedex".to_owned(),
                carrier_name: "FedEx".to_owned(),
                success: false,
                error: Some("FedEx 集成已停用，已在服务端拦截请求。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "fedex".to_owned(),
                carrier_name: "FedEx".to_owned(),
                success: false,
                error: Some("FedEx 尚未配置凭据。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            _ => None,
        }
    };

    let ups_fut = async {
        if !wants("ups") {
            return None;
        }
        match ups_row {
            Some((_, cfg)) if cfg.enabled => {
                if strict_tool_address
                    && let Some(outcome) = tool_address_error("ups", "UPS", &input)
                {
                    return Some(outcome);
                }
                let creds = UpsCredentials {
                    env: to_env_mode(cfg.environment),
                    client_id: cfg.client_id,
                    client_secret: cfg.client_secret,
                    account_number: cfg.account_number,
                };
                Some(map_carrier_outcome(
                    query_ups_rates(
                        &state.http_client,
                        &admin.shipping_token_cache,
                        &creds,
                        admin.ups_origin_override.as_deref(),
                        &input,
                    )
                    .await,
                ))
            }
            Some(_) if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "ups".to_owned(),
                carrier_name: "UPS".to_owned(),
                success: false,
                error: Some("UPS 集成已停用，已在服务端拦截请求。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "ups".to_owned(),
                carrier_name: "UPS".to_owned(),
                success: false,
                error: Some("UPS 尚未配置凭据。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            _ => None,
        }
    };

    let yuntu_fut = async {
        if !wants("yuntu") {
            return None;
        }
        match yuntu_row {
            Some((_, cfg)) if cfg.enabled => {
                if strict_tool_address
                    && let Some(outcome) = tool_address_error("yuntu", "YunTu", &input)
                {
                    return Some(outcome);
                }
                let creds = YunTuCredentials {
                    env: to_env_mode(cfg.environment),
                    app_id: cfg.app_id,
                    app_secret: cfg.app_secret,
                    source_key: cfg.source_key,
                    origin_code: cfg.origin_code,
                };
                Some(map_carrier_outcome(
                    query_yuntu_rates(
                        &state.http_client,
                        &admin.shipping_token_cache,
                        &creds,
                        admin.yuntu_origin_override.as_deref(),
                        &input,
                    )
                    .await,
                ))
            }
            Some(_) if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "yuntu".to_owned(),
                carrier_name: "YunTu".to_owned(),
                success: false,
                error: Some("云途 (YunTu) 集成已停用，已在服务端拦截请求。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "yuntu".to_owned(),
                carrier_name: "YunTu".to_owned(),
                success: false,
                error: Some("云途 (YunTu) 尚未配置凭据。".to_owned()),
                duration_ms: 0,
                warning: None,
                quotes: Vec::new(),
            }),
            _ => None,
        }
    };

    let (f_res, u_res, y_res) = tokio::join!(fedex_fut, ups_fut, yuntu_fut);
    if let Some(item) = f_res {
        carriers.push(item);
    }
    if let Some(item) = u_res {
        carriers.push(item);
    }
    if let Some(item) = y_res {
        carriers.push(item);
    }

    let mut result = ShippingRateQuoteResponse {
        carriers,
        snapshot: None,
    };
    if let Some(flight) = snapshot {
        flight.capture(&mut result);
    }
    json_ok(StatusCode::OK, &result)
}

// Fixed current studio workspace, shared with integration credentials. Reads
// and quotes never acquire a write lock or start any background work.
struct ShippingCarrierRows {
    fedex: Option<(Uuid, SavedFedExSettings)>,
    ups: Option<(Uuid, SavedUpsSettings)>,
    yuntu: Option<(Uuid, SavedYunTuSettings)>,
}

impl ShippingCarrierRows {
    async fn load(admin: &IntegrationAdministration) -> Result<Self, Response> {
        let (fedex, ups, yuntu) = tokio::join!(
            admin.store.read::<SavedFedExSettings>(Provider::FedEx),
            admin.store.read::<SavedUpsSettings>(Provider::Ups),
            admin.store.read::<SavedYunTuSettings>(Provider::YunTu),
        );
        Ok(Self {
            fedex: fedex.map_err(|_| unavailable())?,
            ups: ups.map_err(|_| unavailable())?,
            yuntu: yuntu.map_err(|_| unavailable())?,
        })
    }

    fn available(&self) -> Vec<ShippingToolProvider> {
        let mut providers = Vec::new();
        let mut add = |id: &str, name: &str, environment| {
            providers.push(ShippingToolProvider {
                provider_id: id.to_owned(),
                carrier_name: name.to_owned(),
                environment,
            })
        };
        if let Some((_, cfg)) = &self.fedex
            && cfg.enabled
            && valid_ident(&cfg.account_number)
            && valid_key(&cfg.api_key)
            && valid_key(&cfg.secret_key)
        {
            add("fedex", "FedEx", cfg.environment);
        }
        if let Some((_, cfg)) = &self.ups
            && cfg.enabled
            && valid_ident(&cfg.account_number)
            && valid_key(&cfg.client_id)
            && cfg.client_id.len() <= 256
            && valid_key(&cfg.client_secret)
        {
            add("ups", "UPS", cfg.environment);
        }
        if let Some((_, cfg)) = &self.yuntu
            && cfg.enabled
            && valid_ident(&cfg.app_id)
            && valid_key(&cfg.app_secret)
        {
            add("yuntu", "YunTu", cfg.environment);
        }
        providers
    }
}

// ISO 3166-1 alpha-2 assigned codes; no fabricated countries or UI-only guard.
fn country_code(value: &str) -> Option<String> {
    const CODES: &str = "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW";
    let code = value.trim().to_ascii_uppercase();
    CODES
        .split_ascii_whitespace()
        .any(|item| item == code)
        .then_some(code)
}

fn tool_disabled() -> Response {
    json_error(StatusCode::CONFLICT, "shipping_tool_unavailable")
}

fn tool_origin_unavailable() -> Response {
    json_error(StatusCode::CONFLICT, "shipping_tool_origin_unavailable")
}

fn has_compatible_origin(
    saved: &WorkspaceShippingToolSettings,
    providers: &[ShippingToolProvider],
) -> bool {
    let Some(country) = saved.origin_country.as_deref().and_then(country_code) else {
        return false;
    };
    providers.iter().any(|provider| {
        tool_origin_error(
            &provider.provider_id,
            &country,
            saved.origin_postal_code.as_deref(),
            saved.origin_city.as_deref(),
            saved.origin_state_province.as_deref(),
        )
        .is_none()
    })
}

fn settings_public(
    saved: WorkspaceShippingToolSettings,
    available_providers: Vec<ShippingToolProvider>,
    can_manage: bool,
) -> ToolsSettingsResponse {
    let available = !available_providers.is_empty();
    let effective_enabled =
        saved.enabled && available && has_compatible_origin(&saved, &available_providers);
    ToolsSettingsResponse {
        enabled: saved.enabled,
        available,
        effective_enabled,
        can_manage,
        origin_country: saved.origin_country,
        origin_postal_code: saved.origin_postal_code,
        origin_city: saved.origin_city,
        origin_state_province: saved.origin_state_province,
        revision: saved.revision.map(|r| r.to_string()),
        available_providers,
    }
}

#[utoipa::path(get, path = "/api/account/tools/settings", operation_id = "toolsSettingsGet",
    responses(
        (status = 200, description = "Workspace tool settings and current carrier availability", body = ToolsSettingsResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Request not allowed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_tools_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "GET", &uri).await {
        Ok(result) => result,
        Err(e) => return e,
    };
    let can_manage = state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email));
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Ok(saved) = admin.store.read_shipping_tool().await else {
        return unavailable();
    };
    let rows = match ShippingCarrierRows::load(admin).await {
        Ok(rows) => rows,
        Err(e) => return e,
    };
    json_ok(
        StatusCode::OK,
        &settings_public(saved, rows.available(), can_manage),
    )
}

fn optional_text(value: Option<String>, limit: usize) -> Result<Option<String>, Response> {
    let value = normal_text(value);
    if value
        .as_ref()
        .is_some_and(|s| s.chars().count() > limit || s.chars().any(char::is_control))
    {
        return Err(invalid());
    }
    Ok(value)
}

#[utoipa::path(patch, path = "/api/account/tools/settings", operation_id = "toolsSettingsUpdate",
    request_body = ToolsSettingsUpdateRequest,
    responses(
        (status = 200, description = "Updated workspace settings", body = ToolsSettingsResponse),
        (status = 400, description = "Invalid origin or configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed or no available carrier", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn update_tools_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PATCH", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<ToolsSettingsUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let Ok(current) = admin.store.read_shipping_tool().await else {
        return unavailable();
    };
    let origin_country = match normal_text(req.origin_country.unwrap_or(current.origin_country)) {
        Some(raw) => match country_code(&raw) {
            Some(current) => Some(current),
            None => return invalid(),
        },
        None => None,
    };
    if req.enabled && origin_country.is_none() {
        return invalid();
    }
    let origin_postal_code = match optional_text(
        req.origin_postal_code.unwrap_or(current.origin_postal_code),
        32,
    ) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let origin_city = match optional_text(req.origin_city.unwrap_or(current.origin_city), 128) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let origin_state_province = match optional_text(
        req.origin_state_province
            .unwrap_or(current.origin_state_province),
        128,
    ) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let revision = match verify_expected_revision(&req.revision, current.revision) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let rows = match ShippingCarrierRows::load(admin).await {
        Ok(rows) => rows,
        Err(e) => return e,
    };
    let available = rows.available();
    if req.enabled && available.is_empty() {
        return tool_disabled();
    }
    let mut saved = WorkspaceShippingToolSettings {
        enabled: req.enabled,
        origin_country,
        origin_postal_code,
        origin_city,
        origin_state_province,
        revision,
    };
    if saved.enabled && !has_compatible_origin(&saved, &available) {
        return tool_origin_unavailable();
    }
    saved.revision = match admin.store.write_shipping_tool(&saved).await {
        Ok(Some(revision)) => Some(revision),
        Ok(None) => return changed(),
        Err(_) => return unavailable(),
    };
    json_ok(StatusCode::OK, &settings_public(saved, available, true))
}

// Both the tool and the integration trial use the same parcel rules. A partial
// or invalid dimension must not silently become a weight-only quote.
fn valid_parcel(weight: f64, dimensions: [Option<f64>; 3]) -> bool {
    weight.is_finite()
        && weight > 0.0
        && weight <= 10_000.0
        && (dimensions.iter().all(Option::is_none)
            || dimensions
                .iter()
                .all(|v| v.is_some_and(|x| x.is_finite() && x > 0.0 && x <= 10_000.0)))
}

fn validated_ship_date(value: Option<String>) -> Result<Option<String>, Response> {
    let value = optional_text(value, 10)?;
    if let Some(date) = value.as_ref() {
        let parsed = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| invalid())?;
        if parsed.format("%Y-%m-%d").to_string() != *date {
            return Err(invalid());
        }
    }
    Ok(value)
}

// ISO 4217 List One, published 2026-09-17 by SIX (maintenance agency);
// legal tender currencies, excluding testing/precious-metal/fund
// codes. Provider-specific currency restrictions remain authoritative.
const DECLARED_CURRENCIES: &str = "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VED VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG";

fn validated_customs_declaration(
    declaration: Option<ShippingCustomsDeclaration>,
    gross: f64,
    unit: Option<ShippingWeightUnit>,
) -> Result<Option<ShippingCustomsDeclaration>, Response> {
    let Some(mut declaration) = declaration else {
        return Ok(None);
    };
    let Some(description) = optional_text(Some(declaration.description), 450)? else {
        return Err(invalid());
    };
    declaration.description = description;
    declaration.country_of_manufacture =
        country_code(&declaration.country_of_manufacture).ok_or_else(invalid)?;
    declaration.declared_currency = declaration.declared_currency.trim().to_ascii_uppercase();
    let gross_kg = match unit.unwrap_or(ShippingWeightUnit::Kg) {
        ShippingWeightUnit::Kg => gross,
        ShippingWeightUnit::Lb => gross * 0.45359237,
    };
    if declaration.quantity == 0
        || declaration.quantity > 1_000_000
        || !declaration.net_weight_kg.is_finite()
        || declaration.net_weight_kg <= 0.0
        || declaration.net_weight_kg > gross_kg + 1e-9
        || !declaration.declared_value.is_finite()
        || declaration.declared_value <= 0.0
        || declaration.declared_value > 1_000_000_000.0
        || declaration.declared_value / f64::from(declaration.quantity) <= 0.0
        || !DECLARED_CURRENCIES
            .split_ascii_whitespace()
            .any(|code| code == declaration.declared_currency)
    {
        return Err(invalid());
    }
    Ok(Some(declaration))
}

fn validate_tool_quote(
    req: ShippingToolQuoteRequest,
    saved: WorkspaceShippingToolSettings,
) -> Result<(RateQueryInput, Option<Vec<String>>), Response> {
    let dest_country = country_code(&req.destination_country).ok_or_else(invalid)?;
    let origin_country = saved
        .origin_country
        .as_deref()
        .and_then(country_code)
        .ok_or_else(tool_disabled)?;
    if !valid_parcel(req.weight, [req.length, req.width, req.height]) {
        return Err(invalid());
    }
    let ship_date = validated_ship_date(req.ship_date)?;
    let providers = req
        .providers
        .map(|providers| {
            let mut normalized: Vec<String> = providers
                .into_iter()
                .map(|v| v.trim().to_ascii_lowercase())
                .collect();
            if normalized.is_empty()
                || normalized
                    .iter()
                    .any(|v| !matches!(v.as_str(), "fedex" | "ups" | "yuntu"))
            {
                return Err(invalid());
            }
            normalized.sort();
            normalized.dedup();
            Ok(normalized)
        })
        .transpose()?;
    let customs_declaration =
        validated_customs_declaration(req.customs_declaration, req.weight, req.weight_unit)?;
    let input = RateQueryInput {
        origin_country,
        origin_postal_code: saved.origin_postal_code,
        origin_city: saved.origin_city,
        origin_state_province: saved.origin_state_province,
        destination_country: dest_country,
        destination_postal_code: optional_text(req.destination_postal_code, 32)?,
        destination_city: optional_text(req.destination_city, 128)?,
        destination_state_province: optional_text(req.destination_state_province, 128)?,
        weight: req.weight,
        weight_unit: match req.weight_unit.unwrap_or(ShippingWeightUnit::Kg) {
            ShippingWeightUnit::Kg => WeightUnit::Kg,
            ShippingWeightUnit::Lb => WeightUnit::Lb,
        },
        length: req.length,
        width: req.width,
        height: req.height,
        dimension_unit: match req.dimension_unit.unwrap_or(ShippingDimensionUnit::Cm) {
            ShippingDimensionUnit::Cm => DimensionUnit::Cm,
            ShippingDimensionUnit::In => DimensionUnit::In,
        },
        ship_date,
        customs_declaration,
    };
    Ok((input, providers))
}

#[utoipa::path(post, path = "/api/account/tools/shipping-rates", operation_id = "shippingToolQuoteRates",
    request_body = ShippingToolQuoteRequest,
    responses(
        (status = 200, description = "Per-carrier live rates with independent outcomes", body = ShippingRateQuoteResponse),
        (status = 400, description = "Invalid parcel or destination parameters", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin session required", body = ApiErrorResponse),
        (status = 409, description = "Shipping tool disabled or no eligible provider", body = ApiErrorResponse),
        (status = 429, description = "Workspace quotation concurrency limit reached", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn quote_shipping_tool_rates(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(e) = require_auth_and_origin(&state, &headers, "POST", &uri).await {
        return e;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Ok(req) = parse_json_body::<ShippingToolQuoteRequest>(&headers, &body, MAX_QUOTE_REQ_BYTES)
    else {
        return invalid();
    };
    let Ok(saved) = admin.store.read_shipping_tool().await else {
        return unavailable();
    };
    if !saved.enabled {
        return tool_disabled();
    }
    let rows = match ShippingCarrierRows::load(admin).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let eligible = rows.available();
    if eligible.is_empty() {
        return tool_disabled();
    }
    if !has_compatible_origin(&saved, &eligible) {
        return tool_origin_unavailable();
    }
    let force_refresh = req.force_refresh;
    let origin_revision = saved.revision;
    let (input, providers) = match validate_tool_quote(req, saved) {
        Ok(v) => v,
        Err(e) => return e,
    };
    // Dispatch from the same checked credential snapshot. Explicitly requesting
    // unavailable or disabled credentials must never make an external request.
    let mut rows = rows;
    if !eligible.iter().any(|item| item.provider_id == "fedex") {
        rows.fedex = None;
    }
    if !eligible.iter().any(|item| item.provider_id == "ups") {
        rows.ups = None;
    }
    if !eligible.iter().any(|item| item.provider_id == "yuntu") {
        rows.yuntu = None;
    }
    let key = tool_snapshot_key(&input, origin_revision, providers.as_deref(), &rows);
    if !force_refresh && let Some(response) = admin.shipping_quote_snapshots.get(&key) {
        return json_ok(StatusCode::OK, &response);
    }
    quote_carriers(&state, admin, input, providers, rows, true, Some(key)).await
}

// The carrier rows are already filtered to currently enabled, syntactically
// configured integrations. Hash only normalized validated request fields and
// configuration revisions, never provider keys or secrets. Studio is the
// existing fixed workspace boundary used by IntegrationSettingsStore.
fn tool_snapshot_key(
    input: &RateQueryInput,
    origin_revision: Option<Uuid>,
    providers: Option<&[String]>,
    rows: &ShippingCarrierRows,
) -> SnapshotKey {
    use getrich_core::contracts::ShippingDutiesPayer;
    use serde_json::json;

    let revisions = [
        ("fedex", rows.fedex.as_ref().map(|(revision, _)| *revision)),
        ("ups", rows.ups.as_ref().map(|(revision, _)| *revision)),
        ("yuntu", rows.yuntu.as_ref().map(|(revision, _)| *revision)),
    ];
    let requested = providers.map(|p| p.to_vec()).unwrap_or_else(|| {
        revisions
            .iter()
            .filter(|(_, revision)| revision.is_some())
            .map(|(id, _)| (*id).to_owned())
            .collect()
    });
    let declaration = input.customs_declaration.as_ref().map(|v| {
        json!([
            v.description,
            v.country_of_manufacture,
            v.quantity,
            v.net_weight_kg,
            v.declared_value,
            v.declared_currency,
            match v.duties_payer {
                ShippingDutiesPayer::Sender => "sender",
                ShippingDutiesPayer::Recipient => "recipient",
            }
        ])
    });
    let normalized = json!([
        "studio:shipping-rate:v1",
        origin_revision,
        revisions,
        requested,
        input.origin_country,
        input.origin_postal_code,
        input.origin_city,
        input.origin_state_province,
        input.destination_country,
        input.destination_postal_code,
        input.destination_city,
        input.destination_state_province,
        input.weight,
        match input.weight_unit {
            WeightUnit::Kg => "kg",
            WeightUnit::Lb => "lb",
        },
        input.length,
        input.width,
        input.height,
        match input.dimension_unit {
            DimensionUnit::Cm => "cm",
            DimensionUnit::In => "in",
        },
        input.ship_date,
        declaration,
    ]);
    Sha256::digest(normalized.to_string().as_bytes()).into()
}

// Validate only known-required address fields here rather than inventing
// defaults. Providers retain authority over destination-specific validation.
// Shared between enablement, effective capability and every tool quote.
const POSTAL_MARKETS: &[&str] = &[
    "CN", "US", "CA", "PR", "GB", "AU", "DE", "FR", "IT", "ES", "JP", "KR", "NL", "SG", "NZ",
];

fn tool_origin_error(
    provider: &str,
    country: &str,
    postal: Option<&str>,
    city: Option<&str>,
    province: Option<&str>,
) -> Option<&'static str> {
    if provider == "yuntu" && country != "CN" {
        Some("云途现有报价接口仅支持中国发货。")
    } else if provider != "yuntu" && POSTAL_MARKETS.contains(&country) && postal.is_none() {
        Some("请在工具设置中填写发货邮编。")
    } else {
        match provider {
            "fedex" => validate_fedex_location(postal, city, province).err(),
            "ups" => validate_ups_address(country, postal, city, province).err(),
            _ => None,
        }
    }
}

fn tool_address_error(
    provider: &str,
    name: &str,
    input: &RateQueryInput,
) -> Option<ShippingCarrierQuoteOutcome> {
    let message = if let Some(error) = tool_origin_error(
        provider,
        &input.origin_country,
        input.origin_postal_code.as_deref(),
        input.origin_city.as_deref(),
        input.origin_state_province.as_deref(),
    ) {
        error
    } else if POSTAL_MARKETS.contains(&input.destination_country.as_str())
        && input.destination_postal_code.is_none()
    {
        "请填写收货邮编。"
    } else if provider == "fedex" {
        validate_fedex_location(
            input.destination_postal_code.as_deref(),
            input.destination_city.as_deref(),
            input.destination_state_province.as_deref(),
        )
        .err()?
    } else if provider == "ups" {
        validate_ups_address(
            &input.destination_country,
            input.destination_postal_code.as_deref(),
            input.destination_city.as_deref(),
            input.destination_state_province.as_deref(),
        )
        .err()?
    } else {
        return None;
    };
    Some(ShippingCarrierQuoteOutcome {
        provider_id: provider.to_owned(),
        carrier_name: name.to_owned(),
        success: false,
        error: Some(message.to_owned()),
        warning: None,
        duration_ms: 0,
        quotes: Vec::new(),
    })
}

#[cfg(test)]
mod shipping_tool_address_tests {
    use super::*;

    #[test]
    fn tool_origin_gate_uses_carrier_specific_real_address_contracts() {
        assert!(tool_origin_error("ups", "HK", None, None, None).is_some());
        assert!(tool_origin_error("ups", "HK", None, Some("Hong Kong"), None).is_none());
        assert!(tool_origin_error("ups", "US", Some("90210-1234"), None, Some("CA")).is_none());
        assert!(
            tool_origin_error("ups", "CA", Some("V6B 1A1"), None, Some("British Columbia"))
                .is_some()
        );
        assert!(tool_origin_error("fedex", "US", Some("90001"), None, None).is_none());
        assert!(tool_origin_error("ups", "CA", Some("M5V 3L9"), None, None).is_none());
        assert!(tool_origin_error("fedex", "AE", None, None, None).is_some());
        assert!(tool_origin_error("fedex", "AE", None, Some("Dubai"), None).is_none());
        assert!(tool_origin_error("fedex", "PR", Some("00901"), None, Some("PR")).is_none());
        assert!(tool_origin_error("yuntu", "CN", None, None, None).is_none());
        assert!(tool_origin_error("yuntu", "US", Some("90210"), None, Some("CA")).is_some());
    }

    #[test]
    fn both_quote_entrypoints_reject_partial_or_out_of_bounds_parcels() {
        assert!(valid_parcel(1.0, [None; 3]));
        assert!(valid_parcel(1.0, [Some(20.0), Some(10.0), Some(2.0)]));
        assert!(!valid_parcel(1.0, [Some(20.0), None, None]));
        assert!(!valid_parcel(
            1.0,
            [Some(20.0), Some(f64::INFINITY), Some(2.0)]
        ));
    }
}
