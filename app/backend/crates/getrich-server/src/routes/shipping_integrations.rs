use super::account::{parse_json_body, require_auth_and_origin};
use super::integration_settings::{
    changed, invalid, mask_secret_hint, normal_text, require_admin, unavailable,
    verify_expected_revision,
};
use super::json_ok;
use crate::integration_settings::{
    SavedFedExSettings, SavedUpsSettings, SavedYunTuSettings, valid_ident, valid_key,
};
use crate::state::AppState;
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
    ShippingDimensionUnit, ShippingEnvironment, ShippingFeeBreakdown, ShippingQuoteOption,
    ShippingRateQuoteRequest, ShippingRateQuoteResponse, ShippingTestResponse, ShippingWeightUnit,
    UpsConfigurationResponse, UpsTestRequest, UpsUpdateRequest, YunTuConfigurationResponse,
    YunTuTestRequest, YunTuUpdateRequest,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::shipping::{
    CarrierQuoteResult, DimensionUnit, FedExCredentials, RateQueryInput, ShippingEnvMode,
    UpsCredentials, WeightUnit, YunTuCredentials, fetch_fedex_token, fetch_ups_token,
    fetch_yuntu_token, query_fedex_rates, query_ups_rates, query_yuntu_rates,
};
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
            environment: ShippingEnvironment::Sandbox,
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
    let verify_res = fetch_fedex_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.fedex_origin_override.as_deref(),
        true,
    )
    .await;
    let (last_health, last_error) = match verify_res {
        Ok(_) => (Some("healthy".to_owned()), None),
        Err(err) => (Some("error".to_owned()), Some(err)),
    };

    let candidate = SavedFedExSettings {
        enabled: prev_cfg.is_none_or(|c| c.enabled),
        environment: req.environment,
        account_number,
        api_key,
        secret_key,
        last_health,
        last_checked_at: Some(Utc::now().to_rfc3339()),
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
    let prev = saved.as_ref().map(|(_, c)| c);
    let account_number =
        normal_text(req.account_number).or_else(|| prev.map(|c| c.account_number.clone()));
    let api_key = normal_text(req.api_key).or_else(|| prev.map(|c| c.api_key.clone()));
    let secret_key = normal_text(req.secret_key).or_else(|| prev.map(|c| c.secret_key.clone()));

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
            environment: ShippingEnvironment::Sandbox,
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
    let verify_res = fetch_ups_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.ups_origin_override.as_deref(),
        true,
    )
    .await;
    let (last_health, last_error) = match verify_res {
        Ok(_) => (Some("healthy".to_owned()), None),
        Err(err) => (Some("error".to_owned()), Some(err)),
    };

    let candidate = SavedUpsSettings {
        enabled: prev_cfg.is_none_or(|c| c.enabled),
        environment: req.environment,
        account_number,
        client_id,
        client_secret,
        last_health,
        last_checked_at: Some(Utc::now().to_rfc3339()),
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
    let prev = saved.as_ref().map(|(_, c)| c);
    let account_number =
        normal_text(req.account_number).or_else(|| prev.map(|c| c.account_number.clone()));
    let client_id = normal_text(req.client_id).or_else(|| prev.map(|c| c.client_id.clone()));
    let client_secret =
        normal_text(req.client_secret).or_else(|| prev.map(|c| c.client_secret.clone()));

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
            environment: ShippingEnvironment::Sandbox,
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
    let verify_res = fetch_yuntu_token(
        &state.http_client,
        &admin.shipping_token_cache,
        &creds,
        admin.yuntu_origin_override.as_deref(),
        true,
    )
    .await;
    let (last_health, last_error) = match verify_res {
        Ok(_) => (Some("healthy".to_owned()), None),
        Err(err) => (Some("error".to_owned()), Some(err)),
    };

    let candidate = SavedYunTuSettings {
        enabled: prev_cfg.is_none_or(|c| c.enabled),
        environment: req.environment,
        app_id,
        app_secret,
        source_key,
        origin_code,
        last_health,
        last_checked_at: Some(Utc::now().to_rfc3339()),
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
    let prev = saved.as_ref().map(|(_, c)| c);
    let app_id = normal_text(req.app_id).or_else(|| prev.map(|c| c.app_id.clone()));
    let app_secret = normal_text(req.app_secret).or_else(|| prev.map(|c| c.app_secret.clone()));
    let source_key =
        normal_text(req.source_key).or_else(|| prev.and_then(|c| c.source_key.clone()));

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

    let dest_country = req.destination_country.trim().to_ascii_uppercase();
    if dest_country.len() != 2 || !dest_country.bytes().all(|b| b.is_ascii_alphabetic()) {
        return invalid();
    }
    let origin_country = req
        .origin_country
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("CN")
        .to_ascii_uppercase();
    if origin_country.len() != 2 || !origin_country.bytes().all(|b| b.is_ascii_alphabetic()) {
        return invalid();
    }
    if !req.weight.is_finite() || req.weight <= 0.0 || req.weight > 10_000.0 {
        return invalid();
    }

    let input = RateQueryInput {
        origin_country,
        origin_postal_code: normal_text(req.origin_postal_code),
        origin_city: normal_text(req.origin_city),
        destination_country: dest_country,
        destination_postal_code: normal_text(req.destination_postal_code),
        destination_city: normal_text(req.destination_city),
        destination_state_province: normal_text(req.destination_state_province),
        weight: req.weight,
        weight_unit: match req.weight_unit.unwrap_or(ShippingWeightUnit::Kg) {
            ShippingWeightUnit::Kg => WeightUnit::Kg,
            ShippingWeightUnit::Lb => WeightUnit::Lb,
        },
        length: req.length.filter(|v| v.is_finite() && *v > 0.0),
        width: req.width.filter(|v| v.is_finite() && *v > 0.0),
        height: req.height.filter(|v| v.is_finite() && *v > 0.0),
        dimension_unit: match req.dimension_unit.unwrap_or(ShippingDimensionUnit::Cm) {
            ShippingDimensionUnit::Cm => DimensionUnit::Cm,
            ShippingDimensionUnit::In => DimensionUnit::In,
        },
        ship_date: normal_text(req.ship_date),
    };

    let requested_filter: Option<Vec<String>> = req.providers.map(|list| {
        list.into_iter()
            .map(|p| p.trim().to_ascii_lowercase())
            .collect()
    });
    let wants = |id: &str| {
        requested_filter
            .as_ref()
            .is_none_or(|list| list.iter().any(|item| item == id))
    };

    let (fedex_row, ups_row, yuntu_row) = tokio::join!(
        admin.store.read::<SavedFedExSettings>(Provider::FedEx),
        admin.store.read::<SavedUpsSettings>(Provider::Ups),
        admin.store.read::<SavedYunTuSettings>(Provider::YunTu),
    );
    let Ok(fedex_row) = fedex_row else {
        return unavailable();
    };
    let Ok(ups_row) = ups_row else {
        return unavailable();
    };
    let Ok(yuntu_row) = yuntu_row else {
        return unavailable();
    };

    let mut carriers = Vec::new();
    let explicit = requested_filter.is_some();

    let fedex_fut = async {
        if !wants("fedex") {
            return None;
        }
        match fedex_row {
            Some((_, cfg)) if cfg.enabled => {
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
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "fedex".to_owned(),
                carrier_name: "FedEx".to_owned(),
                success: false,
                error: Some("FedEx 尚未配置凭据。".to_owned()),
                duration_ms: 0,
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
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "ups".to_owned(),
                carrier_name: "UPS".to_owned(),
                success: false,
                error: Some("UPS 尚未配置凭据。".to_owned()),
                duration_ms: 0,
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
                quotes: Vec::new(),
            }),
            None if explicit => Some(ShippingCarrierQuoteOutcome {
                provider_id: "yuntu".to_owned(),
                carrier_name: "YunTu".to_owned(),
                success: false,
                error: Some("云途 (YunTu) 尚未配置凭据。".to_owned()),
                duration_ms: 0,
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

    json_ok(StatusCode::OK, &ShippingRateQuoteResponse { carriers })
}
