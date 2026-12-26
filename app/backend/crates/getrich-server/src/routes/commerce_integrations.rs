use super::account::{parse_json_body, require_auth_and_origin};
use super::integration_settings::{
    changed, invalid, mask_secret_hint, normal_text, require_admin, unavailable,
    verify_expected_revision,
};
use super::{json_error, json_ok};
use crate::auth::{read_cookie, resolve_allowed_origin};
use crate::integration_settings::{
    CommerceVerifyResult, IntegrationAdministration, PendingCommerceOAuth, SavedAmazonAdsSettings,
    SavedAmazonSpApiSettings, SavedEtsySettings, SavedMedusaSettings, valid_ident, valid_key,
};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use getrich_core::contracts::{
    AmazonAdsConfigurationResponse, AmazonAdsOAuthStartResponse, AmazonAdsProfileInfo,
    AmazonAdsUpdateRequest, AmazonAdsVerifyResponse, AmazonMarketplaceInfo,
    AmazonSpApiConfigurationResponse, AmazonSpApiTestRequest, AmazonSpApiTestResponse,
    AmazonSpApiUpdateRequest, ApiErrorResponse, CommerceAmazonRegion, EtsyConfigurationResponse,
    EtsyOAuthStartResponse, EtsyShopInfo, EtsyUpdateRequest, EtsyVerifyResponse,
    IntegrationCapabilities, IntegrationDisconnectResponse, IntegrationLifecycleSummary,
    MedusaConfigurationResponse, MedusaStoreInfo, MedusaTestRequest, MedusaTestResponse,
    MedusaUpdateRequest,
};
use getrich_db::integration_settings::{IntegrationSettingsError, Provider};
use getrich_integrations::amazon::{
    AmazonApiError, AmazonRegion, exchange_lwa_authorization_code, fetch_ads_profiles,
    fetch_sp_api_marketplaces, refresh_lwa_access_token,
};
use getrich_integrations::etsy::{
    EtsyApiError, build_etsy_authorize_url, exchange_etsy_code, fetch_etsy_shops,
    refresh_etsy_token, sanitize_readonly_scopes,
};
use getrich_integrations::medusa::{validate_admin_secret_key, verify_medusa_admin};
use getrich_integrations::outbound::normalize_strict_https_origin;
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

fn amazon_ads_health(err: &AmazonApiError) -> &'static str {
    match err {
        AmazonApiError::InvalidCredentials(_) => "auth_expired",
        AmazonApiError::InsufficientAccess(_)
        | AmazonApiError::RateLimited
        | AmazonApiError::Unavailable(_) => "error",
    }
}

fn etsy_health(err: &EtsyApiError) -> &'static str {
    match err {
        EtsyApiError::InvalidCredentials(_) => "auth_expired",
        EtsyApiError::InsufficientAccess(_)
        | EtsyApiError::RateLimited
        | EtsyApiError::Unavailable(_) => "error",
    }
}

fn expect_verification_write(
    result: Result<Option<Uuid>, IntegrationSettingsError>,
) -> CommerceVerifyResult<Uuid> {
    match result {
        Ok(Some(revision)) => Ok(revision),
        Ok(None) => Err((StatusCode::CONFLICT, "integration_changed")),
        Err(_) => Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "integration_storage_unavailable",
        )),
    }
}

const MAX_CONFIG_BYTES: usize = 16 * 1024;
const OAUTH_TTL_MS: i64 = 10 * 60_000;
const OAUTH_COOKIE: &str = "fcj_commerce_oauth_state";
pub(crate) const AMAZON_ADS_CALLBACK_PATH: &str = "/api/integrations/amazon-ads/callback";
pub(crate) const ETSY_CALLBACK_PATH: &str = "/api/integrations/etsy/callback";

fn to_integration_region(region: CommerceAmazonRegion) -> AmazonRegion {
    match region {
        CommerceAmazonRegion::Na => AmazonRegion::Na,
        CommerceAmazonRegion::Eu => AmazonRegion::Eu,
        CommerceAmazonRegion::Fe => AmazonRegion::Fe,
    }
}

fn random_token(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn oauth_cookie_header(value: &str, max_age_secs: i64, secure: bool) -> Option<HeaderValue> {
    let secure_flag = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{OAUTH_COOKIE}={value}; Path=/api/integrations; HttpOnly; SameSite=Lax; Max-Age={max_age_secs}{secure_flag}"
    ))
    .ok()
}

fn redirect_settings_response(
    origin: &str,
    service: &str,
    outcome: &str,
    clear_cookie: bool,
) -> Response {
    let target = format!(
        "{}/app/settings/connections?category=commerce&service={}&oauth={}",
        origin.trim_end_matches('/'),
        service,
        url::form_urlencoded::byte_serialize(outcome.as_bytes()).collect::<String>()
    );
    let mut res = Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, target)
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::empty())
        .unwrap_or_else(|_| StatusCode::FOUND.into_response_fallback());
    if clear_cookie && let Some(val) = oauth_cookie_header("", 0, origin.starts_with("https://")) {
        res.headers_mut().append(header::SET_COOKIE, val);
    }
    res
}

trait IntoFallback {
    fn into_response_fallback(self) -> Response;
}
impl IntoFallback for StatusCode {
    fn into_response_fallback(self) -> Response {
        axum::response::IntoResponse::into_response(self)
    }
}

struct LifecycleInput<'a> {
    provider_id: &'a str,
    configured: bool,
    enabled: bool,
    health: Option<&'a str>,
    last_checked_at: Option<&'a str>,
    connected_accounts: Option<i64>,
    revision: Option<Uuid>,
    can_authorize: bool,
}

fn lifecycle_summary(input: LifecycleInput<'_>) -> IntegrationLifecycleSummary {
    let effective_health = if !input.configured {
        "not_connected".to_owned()
    } else if !input.enabled {
        "disabled".to_owned()
    } else {
        input.health.unwrap_or("unverified").to_owned()
    };
    let runtime_state = if !input.configured {
        "not_configured".to_owned()
    } else if !input.enabled {
        "disabled".to_owned()
    } else if effective_health == "healthy" {
        "connected".to_owned()
    } else {
        effective_health.clone()
    };
    IntegrationLifecycleSummary {
        provider_id: input.provider_id.to_owned(),
        enabled: input.enabled,
        configured: input.configured,
        health: effective_health,
        runtime_state,
        connected_accounts: input.connected_accounts,
        last_checked_at: input.last_checked_at.map(str::to_owned),
        updated_at: None,
        revision: input.revision.map(|r| r.to_string()),
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: true,
            can_authorize: input.can_authorize,
            can_sync: false,
            can_webhook: false,
            can_health_check: true,
        },
    }
}

pub(super) fn amazon_sp_lifecycle_summary(
    row: Option<(Uuid, &SavedAmazonSpApiSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => lifecycle_summary(LifecycleInput {
            provider_id: "amazon-sp-api",
            configured: true,
            enabled: cfg.enabled,
            health: cfg.last_health.as_deref(),
            last_checked_at: cfg.last_checked_at.as_deref(),
            connected_accounts: cfg.selected_marketplace_id.as_ref().map(|_| 1),
            revision: Some(rev),
            can_authorize: false,
        }),
        None => lifecycle_summary(LifecycleInput {
            provider_id: "amazon-sp-api",
            configured: false,
            enabled: false,
            health: None,
            last_checked_at: None,
            connected_accounts: None,
            revision: None,
            can_authorize: false,
        }),
    }
}

pub(super) fn amazon_ads_lifecycle_summary(
    row: Option<(Uuid, &SavedAmazonAdsSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => {
            let authorized = cfg.refresh_token.is_some();
            let health = if !authorized {
                Some("unverified")
            } else {
                cfg.last_health.as_deref()
            };
            lifecycle_summary(LifecycleInput {
                provider_id: "amazon-ads",
                configured: true,
                enabled: cfg.enabled,
                health,
                last_checked_at: cfg.last_checked_at.as_deref(),
                connected_accounts: cfg.selected_profile_id.as_ref().map(|_| 1),
                revision: Some(rev),
                can_authorize: true,
            })
        }
        None => lifecycle_summary(LifecycleInput {
            provider_id: "amazon-ads",
            configured: false,
            enabled: false,
            health: None,
            last_checked_at: None,
            connected_accounts: None,
            revision: None,
            can_authorize: true,
        }),
    }
}

pub(super) fn etsy_lifecycle_summary(
    row: Option<(Uuid, &SavedEtsySettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => {
            let configured = cfg.shared_secret.is_some();
            let authorized =
                configured && cfg.access_token.is_some() && cfg.refresh_token.is_some();
            let health = if !authorized {
                Some("unverified")
            } else {
                cfg.last_health.as_deref()
            };
            lifecycle_summary(LifecycleInput {
                provider_id: "etsy",
                configured,
                enabled: cfg.enabled,
                health,
                last_checked_at: cfg.last_checked_at.as_deref(),
                connected_accounts: cfg
                    .selected_shop_id
                    .as_ref()
                    .filter(|_| authorized)
                    .map(|_| 1),
                revision: Some(rev),
                can_authorize: true,
            })
        }
        None => lifecycle_summary(LifecycleInput {
            provider_id: "etsy",
            configured: false,
            enabled: false,
            health: None,
            last_checked_at: None,
            connected_accounts: None,
            revision: None,
            can_authorize: true,
        }),
    }
}

pub(super) fn medusa_lifecycle_summary(
    row: Option<(Uuid, &SavedMedusaSettings)>,
) -> IntegrationLifecycleSummary {
    match row {
        Some((rev, cfg)) => lifecycle_summary(LifecycleInput {
            provider_id: "medusa",
            configured: true,
            enabled: cfg.enabled,
            health: cfg.last_health.as_deref(),
            last_checked_at: cfg.last_checked_at.as_deref(),
            connected_accounts: cfg
                .selected_store_id
                .as_ref()
                .map(|_| 1)
                .or_else(|| (!cfg.stores.is_empty()).then_some(cfg.stores.len() as i64)),
            revision: Some(rev),
            can_authorize: false,
        }),
        None => lifecycle_summary(LifecycleInput {
            provider_id: "medusa",
            configured: false,
            enabled: false,
            health: None,
            last_checked_at: None,
            connected_accounts: None,
            revision: None,
            can_authorize: false,
        }),
    }
}

// ============================================================================
// Amazon SP-API
// ============================================================================

fn sp_to_public(
    row: Option<(Uuid, &SavedAmazonSpApiSettings)>,
) -> AmazonSpApiConfigurationResponse {
    match row {
        Some((rev, cfg)) => AmazonSpApiConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            region: cfg.region,
            client_id: Some(cfg.client_id.clone()),
            has_client_secret: true,
            has_refresh_token: true,
            selected_marketplace_id: cfg.selected_marketplace_id.clone(),
            marketplaces: cfg.marketplaces.clone(),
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
        None => AmazonSpApiConfigurationResponse {
            configured: false,
            enabled: false,
            region: CommerceAmazonRegion::Na,
            client_id: None,
            has_client_secret: false,
            has_refresh_token: false,
            selected_marketplace_id: None,
            marketplaces: Vec::new(),
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/amazon-sp-api",
    operation_id = "amazonSpApiConfigGet",
    responses(
        (status = 200, description = "Amazon SP-API configuration summary", body = AmazonSpApiConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_amazon_sp_api(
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
        .read::<SavedAmazonSpApiSettings>(Provider::AmazonSpApi)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &sp_to_public(row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/amazon-sp-api",
    operation_id = "amazonSpApiConfigUpdate",
    request_body = AmazonSpApiUpdateRequest,
    responses(
        (status = 200, description = "Amazon SP-API configuration saved", body = AmazonSpApiConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_amazon_sp_api(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<AmazonSpApiUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let client_id = req.client_id.trim().to_owned();
    if client_id.is_empty() || client_id.len() > 256 {
        return invalid();
    }
    let _guard = admin.amazon_sp_write.lock().await;
    let previous = match admin
        .store
        .read::<SavedAmazonSpApiSettings>(Provider::AmazonSpApi)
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
    let same_scope = prev_cfg.filter(|c| c.client_id == client_id && c.region == req.region);

    let Some(client_secret) = normal_text(req.client_secret)
        .or_else(|| same_scope.map(|c| c.client_secret.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };
    let Some(refresh_token) = normal_text(req.refresh_token)
        .or_else(|| same_scope.map(|c| c.refresh_token.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };

    let enabled = prev_cfg.is_none_or(|cfg| cfg.enabled);
    let same_credentials =
        same_scope.filter(|c| c.client_secret == client_secret && c.refresh_token == refresh_token);
    let marketplaces: Vec<AmazonMarketplaceInfo> = if enabled {
        let access_token = match refresh_lwa_access_token(
            &state.http_client,
            admin.amazon_lwa_origin_override.as_deref(),
            &client_id,
            &client_secret,
            &refresh_token,
        )
        .await
        {
            Ok(t) => t,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
        };

        match fetch_sp_api_marketplaces(
            &state.http_client,
            admin.amazon_sp_origin_override.as_deref(),
            to_integration_region(req.region),
            &access_token,
        )
        .await
        {
            Ok(items) => items
                .into_iter()
                .map(|m| AmazonMarketplaceInfo {
                    marketplace_id: m.marketplace_id,
                    name: m.name,
                    country_code: m.country_code,
                    default_currency_code: m.default_currency_code,
                    is_participating: m.is_participating,
                })
                .collect(),
            Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
        }
    } else {
        same_credentials
            .map(|c| c.marketplaces.clone())
            .unwrap_or_default()
    };
    let last_health = if enabled {
        Some("healthy".to_owned())
    } else {
        None
    };
    let last_checked_at = enabled.then(|| Utc::now().to_rfc3339());

    let requested_mp =
        normal_text(req.selected_marketplace_id).filter(|id| valid_ident(id) || id.len() <= 32);
    let selected_marketplace_id = requested_mp
        .filter(|id| {
            marketplaces.is_empty() || marketplaces.iter().any(|m| &m.marketplace_id == id)
        })
        .or_else(|| {
            same_credentials
                .and_then(|c| c.selected_marketplace_id.clone())
                .filter(|id| marketplaces.iter().any(|m| &m.marketplace_id == id))
        })
        .or_else(|| marketplaces.first().map(|m| m.marketplace_id.clone()));

    let candidate = SavedAmazonSpApiSettings {
        enabled,
        region: req.region,
        client_id,
        client_secret,
        refresh_token,
        selected_marketplace_id,
        marketplaces,
        last_health,
        last_checked_at,
        last_error: None,
    };

    match admin
        .store
        .write(Provider::AmazonSpApi, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(StatusCode::OK, &sp_to_public(Some((new_rev, &candidate)))),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/amazon-sp-api/test",
    operation_id = "amazonSpApiConfigTest",
    request_body = AmazonSpApiTestRequest,
    responses(
        (status = 200, description = "Amazon SP-API read-only verification", body = AmazonSpApiTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_amazon_sp_api(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<AmazonSpApiTestRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let saved = match admin
        .store
        .read::<SavedAmazonSpApiSettings>(Provider::AmazonSpApi)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let prev = saved.as_ref().map(|(_, c)| c);
    let client_id = normal_text(req.client_id).or_else(|| prev.map(|c| c.client_id.clone()));
    let client_secret =
        normal_text(req.client_secret).or_else(|| prev.map(|c| c.client_secret.clone()));
    let refresh_token =
        normal_text(req.refresh_token).or_else(|| prev.map(|c| c.refresh_token.clone()));

    let (Some(client_id), Some(client_secret), Some(refresh_token)) =
        (client_id, client_secret, refresh_token)
    else {
        return json_ok(
            StatusCode::OK,
            &AmazonSpApiTestResponse {
                state: "not_configured".to_owned(),
                marketplaces: Vec::new(),
                message: Some(
                    "请先填写 LWA Client ID、Client Secret 与 Refresh Token。".to_owned(),
                ),
            },
        );
    };

    let token = match refresh_lwa_access_token(
        &state.http_client,
        admin.amazon_lwa_origin_override.as_deref(),
        &client_id,
        &client_secret,
        &refresh_token,
    )
    .await
    {
        Ok(t) => t,
        Err(err) => {
            return json_ok(
                StatusCode::OK,
                &AmazonSpApiTestResponse {
                    state: err.code().to_owned(),
                    marketplaces: Vec::new(),
                    message: Some(err.message().to_owned()),
                },
            );
        }
    };

    match fetch_sp_api_marketplaces(
        &state.http_client,
        admin.amazon_sp_origin_override.as_deref(),
        to_integration_region(req.region),
        &token,
    )
    .await
    {
        Ok(items) => {
            let marketplaces: Vec<AmazonMarketplaceInfo> = items
                .into_iter()
                .map(|m| AmazonMarketplaceInfo {
                    marketplace_id: m.marketplace_id,
                    name: m.name,
                    country_code: m.country_code,
                    default_currency_code: m.default_currency_code,
                    is_participating: m.is_participating,
                })
                .collect();
            json_ok(
                StatusCode::OK,
                &AmazonSpApiTestResponse {
                    state: "verified".to_owned(),
                    message: Some(format!(
                        "只读验证通过，发现 {} 个站点。",
                        marketplaces.len()
                    )),
                    marketplaces,
                },
            )
        }
        Err(err) => json_ok(
            StatusCode::OK,
            &AmazonSpApiTestResponse {
                state: err.code().to_owned(),
                marketplaces: Vec::new(),
                message: Some(err.message().to_owned()),
            },
        ),
    }
}

// ============================================================================
// Amazon Ads
// ============================================================================

fn ads_to_public(
    state: &AppState,
    origin: &str,
    row: Option<(Uuid, &SavedAmazonAdsSettings)>,
) -> AmazonAdsConfigurationResponse {
    let callback_url = state
        .config
        .integration_callback_url(origin, AMAZON_ADS_CALLBACK_PATH);
    match row {
        Some((rev, cfg)) => AmazonAdsConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            authorized: cfg.refresh_token.is_some(),
            region: cfg.region,
            client_id: Some(cfg.client_id.clone()),
            has_client_secret: true,
            callback_url,
            selected_profile_id: cfg.selected_profile_id.clone(),
            profiles: cfg.profiles.clone(),
            health: if !cfg.enabled {
                "disabled".to_owned()
            } else if cfg.refresh_token.is_none() {
                "unverified".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            },
            last_checked_at: cfg.last_checked_at.clone(),
            last_error: cfg.last_error.clone(),
            revision: Some(rev.to_string()),
        },
        None => AmazonAdsConfigurationResponse {
            configured: false,
            enabled: false,
            authorized: false,
            region: CommerceAmazonRegion::Na,
            client_id: None,
            has_client_secret: false,
            callback_url,
            selected_profile_id: None,
            profiles: Vec::new(),
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/amazon-ads",
    operation_id = "amazonAdsConfigGet",
    responses(
        (status = 200, description = "Amazon Ads configuration summary", body = AmazonAdsConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_amazon_ads(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let row = match admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &ads_to_public(&state, &origin, row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/amazon-ads",
    operation_id = "amazonAdsConfigUpdate",
    request_body = AmazonAdsUpdateRequest,
    responses(
        (status = 200, description = "Amazon Ads configuration saved", body = AmazonAdsConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_amazon_ads(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<AmazonAdsUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let client_id = req.client_id.trim().to_owned();
    if client_id.is_empty() || client_id.len() > 256 {
        return invalid();
    }
    let previous = match admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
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
    let same_scope = prev_cfg.filter(|c| c.client_id == client_id && c.region == req.region);

    let Some(client_secret) = normal_text(req.client_secret)
        .or_else(|| same_scope.map(|c| c.client_secret.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };
    let refresh_token =
        normal_text(req.refresh_token).or_else(|| same_scope.and_then(|c| c.refresh_token.clone()));
    if refresh_token.as_deref().is_some_and(|v| !valid_key(v)) {
        return invalid();
    }

    let enabled = prev_cfg.is_none_or(|cfg| cfg.enabled);
    let same_credentials =
        same_scope.filter(|c| c.client_secret == client_secret && c.refresh_token == refresh_token);
    let mut profiles = same_credentials
        .map(|c| c.profiles.clone())
        .unwrap_or_default();
    let mut last_health = same_credentials.and_then(|c| c.last_health.clone());
    let mut last_checked_at = same_credentials.and_then(|c| c.last_checked_at.clone());
    let mut last_error = same_credentials.and_then(|c| c.last_error.clone());

    if enabled
        && let Some(ref rt) = refresh_token
        && same_credentials.is_none()
    {
        let token = match refresh_lwa_access_token(
            &state.http_client,
            admin.amazon_lwa_origin_override.as_deref(),
            &client_id,
            &client_secret,
            rt,
        )
        .await
        {
            Ok(t) => t,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
        };
        match fetch_ads_profiles(
            &state.http_client,
            admin.amazon_ads_origin_override.as_deref(),
            to_integration_region(req.region),
            &client_id,
            &token,
        )
        .await
        {
            Ok(items) => {
                profiles = items
                    .into_iter()
                    .map(|p| AmazonAdsProfileInfo {
                        profile_id: p.profile_id,
                        country_code: p.country_code,
                        currency_code: p.currency_code,
                        account_name: p.account_name,
                        account_type: p.account_type,
                        marketplace_string_id: p.marketplace_string_id,
                    })
                    .collect();
                last_health = Some("healthy".to_owned());
                last_checked_at = Some(Utc::now().to_rfc3339());
                last_error = None;
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
        }
    }

    let selected_profile_id = match req.selected_profile_id {
        Some(Some(val)) => {
            let trimmed = val.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else if !profiles.is_empty() && !profiles.iter().any(|p| p.profile_id == trimmed) {
                return invalid();
            } else {
                Some(trimmed)
            }
        }
        Some(None) => None,
        None => same_credentials
            .and_then(|c| c.selected_profile_id.clone())
            .filter(|id| profiles.is_empty() || profiles.iter().any(|p| &p.profile_id == id)),
    };

    let candidate = SavedAmazonAdsSettings {
        enabled,
        region: req.region,
        client_id,
        client_secret,
        refresh_token,
        selected_profile_id,
        profiles,
        last_health,
        last_checked_at,
        last_error,
    };

    let _guard = admin.amazon_ads_write.lock().await;
    match admin
        .store
        .write(Provider::AmazonAds, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(
            StatusCode::OK,
            &ads_to_public(&state, &origin, Some((new_rev, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/amazon-ads/oauth/start",
    operation_id = "amazonAdsOAuthStart",
    responses(
        (status = 200, description = "Amazon Ads OAuth authorization URL", body = AmazonAdsOAuthStartResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Amazon Ads not configured", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn start_amazon_ads_oauth(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, session_id, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let (admin, origin) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let (configuration_revision, saved) = match admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    {
        Ok(Some(record)) => record,
        Ok(None) => return json_error(StatusCode::CONFLICT, "missing_configuration"),
        Err(_) => return unavailable(),
    };
    let callback_url = state
        .config
        .integration_callback_url(&origin, AMAZON_ADS_CALLBACK_PATH);
    let oauth_state = random_token(32);
    let expires_ms = Utc::now().timestamp_millis() + OAUTH_TTL_MS;
    {
        let mut map = admin.commerce_oauth_states.lock().await;
        let now = Utc::now().timestamp_millis();
        map.retain(|_, entry| entry.expires_ms > now);
        map.insert(
            oauth_state.clone(),
            PendingCommerceOAuth {
                provider: "amazon-ads",
                configuration_revision,
                state: oauth_state.clone(),
                session_email: session.email,
                session_id,
                origin: origin.clone(),
                redirect_uri: callback_url.clone(),
                code_verifier: None,
                scopes: vec!["advertising::campaign_management".to_owned()],
                expires_ms,
            },
        );
    }

    let base = to_integration_region(saved.region).ads_authorize_url();
    let Ok(mut auth_url) = reqwest::Url::parse(base) else {
        return unavailable();
    };
    auth_url
        .query_pairs_mut()
        .append_pair("client_id", &saved.client_id)
        .append_pair("scope", "advertising::campaign_management")
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &callback_url)
        .append_pair("state", &oauth_state);

    let mut res = json_ok(
        StatusCode::OK,
        &AmazonAdsOAuthStartResponse {
            authorization_url: auth_url.to_string(),
            callback_url,
            expires_in_seconds: OAUTH_TTL_MS / 1000,
        },
    );
    if let Some(cookie) = oauth_cookie_header(
        &sha256_hex(&oauth_state),
        OAUTH_TTL_MS / 1000,
        origin.starts_with("https://"),
    ) {
        res.headers_mut().append(header::SET_COOKIE, cookie);
    }
    res
}

#[derive(Deserialize)]
pub struct OAuthCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

async fn verify_oauth_callback_session(
    state: &AppState,
    headers: &HeaderMap,
    provider: &'static str,
    query_state: Option<&str>,
) -> Result<(String, PendingCommerceOAuth), String> {
    let origin = resolve_allowed_origin(headers, &state.config)
        .ok_or_else(|| "invalid_origin".to_owned())?;
    let Some(raw_state) = query_state.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("missing_state".to_owned());
    };
    let Some(sessions) = state.sessions.as_ref() else {
        return Err("session_unavailable".to_owned());
    };
    let cookie_digest = read_cookie(headers, OAUTH_COOKIE);
    if cookie_digest.as_deref() != Some(sha256_hex(raw_state).as_str()) {
        return Err("state_mismatch".to_owned());
    }
    let Some(admin) = state.integrations.as_ref() else {
        return Err("storage_unavailable".to_owned());
    };
    let pending = {
        let mut map = admin.commerce_oauth_states.lock().await;
        map.remove(raw_state)
    };
    let Some(entry) = pending else {
        return Err("state_expired".to_owned());
    };
    if entry.provider != provider
        || entry.origin != origin
        || entry.expires_ms < Utc::now().timestamp_millis()
    {
        return Err("state_invalid".to_owned());
    }
    if sessions.is_configured() {
        let Some(ref sid) = entry.session_id else {
            return Err("login_required".to_owned());
        };
        if !sessions.is_admin_session(sid).await {
            return Err("login_required".to_owned());
        }
    }
    Ok((origin, entry))
}

pub async fn amazon_ads_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<OAuthCallbackQuery>,
) -> Response {
    let fallback_origin = resolve_allowed_origin(&headers, &state.config)
        .unwrap_or_else(|| "http://localhost".to_owned());
    let (origin, pending) =
        match verify_oauth_callback_session(&state, &headers, "amazon-ads", query.state.as_deref())
            .await
        {
            Ok(v) => v,
            Err(reason) => {
                return redirect_settings_response(&fallback_origin, "amazon-ads", &reason, true);
            }
        };
    if query.error.is_some() {
        return redirect_settings_response(&origin, "amazon-ads", "denied", true);
    }
    let Some(code) = query
        .code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return redirect_settings_response(&origin, "amazon-ads", "missing_code", true);
    };
    let Some(admin) = state.integrations.as_ref() else {
        return redirect_settings_response(&origin, "amazon-ads", "storage_unavailable", true);
    };
    let Ok(Some((rev, mut cfg))) = admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    else {
        return redirect_settings_response(&origin, "amazon-ads", "missing_configuration", true);
    };
    if rev != pending.configuration_revision {
        return redirect_settings_response(&origin, "amazon-ads", "save_conflict", true);
    }

    let (access_token, refresh_token) = match exchange_lwa_authorization_code(
        &state.http_client,
        admin.amazon_lwa_origin_override.as_deref(),
        &cfg.client_id,
        &cfg.client_secret,
        code,
        &pending.redirect_uri,
    )
    .await
    {
        Ok(tokens) => tokens,
        Err(err) => return redirect_settings_response(&origin, "amazon-ads", err.code(), true),
    };

    let (profiles, health, error, status) = match fetch_ads_profiles(
        &state.http_client,
        admin.amazon_ads_origin_override.as_deref(),
        to_integration_region(cfg.region),
        &cfg.client_id,
        &access_token,
    )
    .await
    {
        Ok(items) => (
            items
                .into_iter()
                .map(|p| AmazonAdsProfileInfo {
                    profile_id: p.profile_id,
                    country_code: p.country_code,
                    currency_code: p.currency_code,
                    account_name: p.account_name,
                    account_type: p.account_type,
                    marketplace_string_id: p.marketplace_string_id,
                })
                .collect::<Vec<_>>(),
            "healthy",
            None,
            "connected",
        ),
        Err(err) => (
            Vec::new(),
            amazon_ads_health(&err),
            Some(err.message().to_owned()),
            err.code(),
        ),
    };

    cfg.refresh_token = Some(refresh_token);
    if cfg
        .selected_profile_id
        .as_ref()
        .is_none_or(|id| !profiles.iter().any(|p| &p.profile_id == id))
    {
        cfg.selected_profile_id = profiles.first().map(|p| p.profile_id.clone());
    }
    cfg.profiles = profiles;
    cfg.last_health = Some(health.to_owned());
    cfg.last_checked_at = Some(Utc::now().to_rfc3339());
    cfg.last_error = error;

    let _guard = admin.amazon_ads_write.lock().await;
    match admin
        .store
        .write(Provider::AmazonAds, Some(rev), &cfg)
        .await
    {
        Ok(Some(_)) => redirect_settings_response(&origin, "amazon-ads", status, true),
        _ => redirect_settings_response(&origin, "amazon-ads", "save_conflict", true),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/amazon-ads/verify",
    operation_id = "amazonAdsVerifyProfiles",
    responses(
        (status = 200, description = "Amazon Ads profiles verification", body = AmazonAdsVerifyResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Not configured or disabled", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn verify_amazon_ads(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let result = admin
        .amazon_ads_refresh_flight
        .run(verify_amazon_ads_once(&state, admin))
        .await;
    match result {
        Ok(result) => json_ok(StatusCode::OK, &result),
        Err((status, code)) => json_error(status, code),
    }
}

async fn verify_amazon_ads_once(
    state: &AppState,
    admin: &IntegrationAdministration,
) -> CommerceVerifyResult<AmazonAdsVerifyResponse> {
    let Ok(Some((rev, mut cfg))) = admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    else {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    };
    if !cfg.enabled {
        return Err((StatusCode::CONFLICT, "integration_disabled"));
    }
    let Some(ref rt) = cfg.refresh_token else {
        return Ok(AmazonAdsVerifyResponse {
            state: "not_authorized".to_owned(),
            profiles: Vec::new(),
            message: Some("尚未完成 Amazon Ads LWA 授权。".to_owned()),
        });
    };

    let access_token = match refresh_lwa_access_token(
        &state.http_client,
        admin.amazon_lwa_origin_override.as_deref(),
        &cfg.client_id,
        &cfg.client_secret,
        rt,
    )
    .await
    {
        Ok(t) => t,
        Err(err) => {
            cfg.last_health = Some(amazon_ads_health(&err).to_owned());
            cfg.last_checked_at = Some(Utc::now().to_rfc3339());
            cfg.last_error = Some(err.message().to_owned());
            let _write_guard = admin.amazon_ads_write.lock().await;
            expect_verification_write(
                admin
                    .store
                    .write(Provider::AmazonAds, Some(rev), &cfg)
                    .await,
            )?;
            return Ok(AmazonAdsVerifyResponse {
                state: err.code().to_owned(),
                profiles: cfg.profiles,
                message: Some(err.message().to_owned()),
            });
        }
    };

    let fetch_res = fetch_ads_profiles(
        &state.http_client,
        admin.amazon_ads_origin_override.as_deref(),
        to_integration_region(cfg.region),
        &cfg.client_id,
        &access_token,
    )
    .await;

    let _write_guard = admin.amazon_ads_write.lock().await;
    let Ok(Some((latest_rev, mut latest_cfg))) = admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    else {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    };
    if latest_rev != rev || latest_cfg.refresh_token.is_none() {
        return Err((StatusCode::CONFLICT, "integration_changed"));
    }

    match fetch_res {
        Ok(items) => {
            let profiles: Vec<AmazonAdsProfileInfo> = items
                .into_iter()
                .map(|p| AmazonAdsProfileInfo {
                    profile_id: p.profile_id,
                    country_code: p.country_code,
                    currency_code: p.currency_code,
                    account_name: p.account_name,
                    account_type: p.account_type,
                    marketplace_string_id: p.marketplace_string_id,
                })
                .collect();
            latest_cfg.profiles = profiles.clone();
            if latest_cfg
                .selected_profile_id
                .as_ref()
                .is_none_or(|id| !profiles.iter().any(|p| &p.profile_id == id))
            {
                latest_cfg.selected_profile_id = profiles.first().map(|p| p.profile_id.clone());
            }
            latest_cfg.last_health = Some("healthy".to_owned());
            latest_cfg.last_checked_at = Some(Utc::now().to_rfc3339());
            latest_cfg.last_error = None;
            expect_verification_write(
                admin
                    .store
                    .write(Provider::AmazonAds, Some(latest_rev), &latest_cfg)
                    .await,
            )?;
            Ok(AmazonAdsVerifyResponse {
                state: "verified".to_owned(),
                message: Some(format!("验证通过，可见 {} 个广告账户。", profiles.len())),
                profiles,
            })
        }
        Err(err) => {
            let next_health = amazon_ads_health(&err);
            latest_cfg.last_health = Some(next_health.to_owned());
            latest_cfg.last_checked_at = Some(Utc::now().to_rfc3339());
            latest_cfg.last_error = Some(err.message().to_owned());
            expect_verification_write(
                admin
                    .store
                    .write(Provider::AmazonAds, Some(latest_rev), &latest_cfg)
                    .await,
            )?;
            Ok(AmazonAdsVerifyResponse {
                state: err.code().to_owned(),
                profiles: latest_cfg.profiles,
                message: Some(err.message().to_owned()),
            })
        }
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/amazon-ads/disconnect",
    operation_id = "amazonAdsDisconnect",
    responses(
        (status = 200, description = "Amazon Ads local authorization disconnected", body = IntegrationDisconnectResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn disconnect_amazon_ads(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let _guard = admin.amazon_ads_write.lock().await;
    let Ok(Some((rev, mut cfg))) = admin
        .store
        .read::<SavedAmazonAdsSettings>(Provider::AmazonAds)
        .await
    else {
        return json_ok(
            StatusCode::OK,
            &IntegrationDisconnectResponse {
                disconnected: true,
                message: "已清除本地授权状态。".to_owned(),
            },
        );
    };
    cfg.refresh_token = None;
    cfg.selected_profile_id = None;
    cfg.profiles.clear();
    cfg.last_health = Some("unverified".to_owned());
    cfg.last_error = None;
    match admin
        .store
        .write(Provider::AmazonAds, Some(rev), &cfg)
        .await
    {
        Ok(Some(_)) => json_ok(
            StatusCode::OK,
            &IntegrationDisconnectResponse {
                disconnected: true,
                message: "已断开本地 Amazon Ads 授权连接（未撤销 Amazon 账户侧的应用授权）。"
                    .to_owned(),
            },
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

// ============================================================================
// Etsy
// ============================================================================

fn etsy_to_public(
    state: &AppState,
    origin: &str,
    row: Option<(Uuid, &SavedEtsySettings)>,
) -> EtsyConfigurationResponse {
    let callback_url = state
        .config
        .integration_callback_url(origin, ETSY_CALLBACK_PATH);
    match row {
        Some((rev, cfg)) => {
            let configured = cfg.shared_secret.is_some();
            let authorized =
                configured && cfg.access_token.is_some() && cfg.refresh_token.is_some();
            EtsyConfigurationResponse {
                configured,
                enabled: cfg.enabled,
                authorized,
                keystring: Some(cfg.keystring.clone()),
                has_shared_secret: cfg.shared_secret.is_some(),
                scopes: if cfg.scopes.is_empty() {
                    vec!["shops_r".to_owned()]
                } else {
                    cfg.scopes.clone()
                },
                callback_url,
                selected_shop_id: cfg.selected_shop_id.clone(),
                shops: cfg.shops.clone(),
                token_expires_at: cfg.token_expires_at.clone(),
                health: if !cfg.enabled {
                    "disabled".to_owned()
                } else if !authorized {
                    "unverified".to_owned()
                } else {
                    cfg.last_health
                        .clone()
                        .unwrap_or_else(|| "unverified".to_owned())
                },
                last_checked_at: cfg.last_checked_at.clone(),
                last_error: cfg.last_error.clone(),
                revision: Some(rev.to_string()),
            }
        }
        None => EtsyConfigurationResponse {
            configured: false,
            enabled: false,
            authorized: false,
            keystring: None,
            has_shared_secret: false,
            scopes: vec!["shops_r".to_owned()],
            callback_url,
            selected_shop_id: None,
            shops: Vec::new(),
            token_expires_at: None,
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/etsy",
    operation_id = "etsyConfigGet",
    responses(
        (status = 200, description = "Etsy configuration summary", body = EtsyConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_etsy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let row = match admin.store.read::<SavedEtsySettings>(Provider::Etsy).await {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &etsy_to_public(&state, &origin, row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/etsy",
    operation_id = "etsyConfigUpdate",
    request_body = EtsyUpdateRequest,
    responses(
        (status = 200, description = "Etsy configuration saved", body = EtsyConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_etsy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, origin) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<EtsyUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let keystring = req.keystring.trim().to_owned();
    if !valid_ident(&keystring) {
        return invalid();
    }
    let _guard = admin.etsy_write.lock().await;
    let previous = match admin.store.read::<SavedEtsySettings>(Provider::Etsy).await {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let expected = match verify_expected_revision(&req.revision, previous.as_ref().map(|(r, _)| *r))
    {
        Ok(rev) => rev,
        Err(resp) => return resp,
    };
    let prev_cfg = previous.as_ref().map(|(_, c)| c);
    let same_app = prev_cfg.filter(|c| c.keystring == keystring);
    let Some(shared_secret) = normal_text(req.shared_secret)
        .or_else(|| same_app.and_then(|c| c.shared_secret.clone()))
        .filter(|value| valid_key(value) && !value.contains(':'))
    else {
        return invalid();
    };
    let scopes = sanitize_readonly_scopes(
        req.scopes
            .as_deref()
            .or_else(|| same_app.map(|cfg| cfg.scopes.as_slice())),
    );
    let same_grant = same_app.filter(|cfg| sanitize_readonly_scopes(Some(&cfg.scopes)) == scopes);
    let shops = same_grant.map(|c| c.shops.clone()).unwrap_or_default();
    let selected_shop_id = match req.selected_shop_id {
        Some(Some(val)) => {
            let trimmed = val.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else if !shops.is_empty() && !shops.iter().any(|s| s.shop_id == trimmed) {
                return invalid();
            } else {
                Some(trimmed)
            }
        }
        Some(None) => None,
        None => same_grant.and_then(|c| c.selected_shop_id.clone()),
    };

    let candidate = SavedEtsySettings {
        enabled: prev_cfg.is_none_or(|c| c.enabled),
        keystring,
        shared_secret: Some(shared_secret),
        scopes,
        access_token: same_grant.and_then(|c| c.access_token.clone()),
        refresh_token: same_grant.and_then(|c| c.refresh_token.clone()),
        token_expires_at: same_grant.and_then(|c| c.token_expires_at.clone()),
        selected_shop_id,
        shops,
        last_health: same_grant.and_then(|c| c.last_health.clone()),
        last_checked_at: same_grant.and_then(|c| c.last_checked_at.clone()),
        last_error: same_grant.and_then(|c| c.last_error.clone()),
    };

    match admin
        .store
        .write(Provider::Etsy, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(
            StatusCode::OK,
            &etsy_to_public(&state, &origin, Some((new_rev, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/etsy/oauth/start",
    operation_id = "etsyOAuthStart",
    responses(
        (status = 200, description = "Etsy OAuth 2.0 PKCE authorization URL", body = EtsyOAuthStartResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Etsy not configured", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn start_etsy_oauth(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, session_id, _) =
        match require_auth_and_origin(&state, &headers, "POST", &uri).await {
            Ok(v) => v,
            Err(e) => return e,
        };
    let (admin, origin) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let (configuration_revision, saved) =
        match admin.store.read::<SavedEtsySettings>(Provider::Etsy).await {
            Ok(Some(record)) => record,
            Ok(None) => return json_error(StatusCode::CONFLICT, "missing_configuration"),
            Err(_) => return unavailable(),
        };
    let scopes = sanitize_readonly_scopes(Some(&saved.scopes));
    if saved.shared_secret.is_none() {
        return json_error(StatusCode::CONFLICT, "missing_configuration");
    }
    let callback_url = state
        .config
        .integration_callback_url(&origin, ETSY_CALLBACK_PATH);
    let oauth_state = random_token(32);
    let code_verifier = random_token(48);
    let expires_ms = Utc::now().timestamp_millis() + OAUTH_TTL_MS;
    let Ok(authorization_url) = build_etsy_authorize_url(
        admin.etsy_connect_origin_override.as_deref(),
        &saved.keystring,
        &callback_url,
        &scopes,
        &oauth_state,
        &code_verifier,
    ) else {
        return unavailable();
    };
    {
        let mut map = admin.commerce_oauth_states.lock().await;
        let now = Utc::now().timestamp_millis();
        map.retain(|_, entry| entry.expires_ms > now);
        map.insert(
            oauth_state.clone(),
            PendingCommerceOAuth {
                provider: "etsy",
                configuration_revision,
                state: oauth_state.clone(),
                session_email: session.email,
                session_id,
                origin: origin.clone(),
                redirect_uri: callback_url.clone(),
                code_verifier: Some(code_verifier),
                scopes: scopes.clone(),
                expires_ms,
            },
        );
    }

    let mut res = json_ok(
        StatusCode::OK,
        &EtsyOAuthStartResponse {
            authorization_url,
            callback_url,
            scopes,
            expires_in_seconds: OAUTH_TTL_MS / 1000,
        },
    );
    if let Some(cookie) = oauth_cookie_header(
        &sha256_hex(&oauth_state),
        OAUTH_TTL_MS / 1000,
        origin.starts_with("https://"),
    ) {
        res.headers_mut().append(header::SET_COOKIE, cookie);
    }
    res
}

pub async fn etsy_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<OAuthCallbackQuery>,
) -> Response {
    let fallback_origin = resolve_allowed_origin(&headers, &state.config)
        .unwrap_or_else(|| "http://localhost".to_owned());
    let (origin, pending) =
        match verify_oauth_callback_session(&state, &headers, "etsy", query.state.as_deref()).await
        {
            Ok(v) => v,
            Err(reason) => {
                return redirect_settings_response(&fallback_origin, "etsy", &reason, true);
            }
        };
    if query.error.is_some() {
        return redirect_settings_response(&origin, "etsy", "denied", true);
    }
    let Some(code) = query
        .code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return redirect_settings_response(&origin, "etsy", "missing_code", true);
    };
    let Some(verifier) = pending.code_verifier.as_deref() else {
        return redirect_settings_response(&origin, "etsy", "missing_verifier", true);
    };
    let Some(admin) = state.integrations.as_ref() else {
        return redirect_settings_response(&origin, "etsy", "storage_unavailable", true);
    };
    let Ok(Some((rev, mut cfg))) = admin.store.read::<SavedEtsySettings>(Provider::Etsy).await
    else {
        return redirect_settings_response(&origin, "etsy", "missing_configuration", true);
    };
    if rev != pending.configuration_revision {
        return redirect_settings_response(&origin, "etsy", "save_conflict", true);
    }
    let Some(shared_secret) = cfg.shared_secret.as_deref() else {
        return redirect_settings_response(&origin, "etsy", "missing_configuration", true);
    };

    let bundle = match exchange_etsy_code(
        &state.http_client,
        admin.etsy_api_origin_override.as_deref(),
        &cfg.keystring,
        &pending.redirect_uri,
        code,
        verifier,
    )
    .await
    {
        Ok(b) => b,
        Err(err) => return redirect_settings_response(&origin, "etsy", err.code(), true),
    };

    let (shops, health, error, status) = match fetch_etsy_shops(
        &state.http_client,
        admin.etsy_api_origin_override.as_deref(),
        &cfg.keystring,
        shared_secret,
        &bundle.access_token,
    )
    .await
    {
        Ok(items) => (
            items
                .into_iter()
                .map(|s| EtsyShopInfo {
                    shop_id: s.shop_id,
                    shop_name: s.shop_name,
                    currency_code: s.currency_code,
                    url: s.url,
                })
                .collect::<Vec<_>>(),
            "healthy",
            None,
            "connected",
        ),
        Err(err) => (
            Vec::new(),
            etsy_health(&err),
            Some(err.message().to_owned()),
            err.code(),
        ),
    };

    cfg.access_token = Some(bundle.access_token);
    cfg.refresh_token = Some(bundle.refresh_token);
    cfg.token_expires_at =
        Some((Utc::now() + ChronoDuration::seconds(bundle.expires_in)).to_rfc3339());
    if cfg
        .selected_shop_id
        .as_ref()
        .is_none_or(|id| !shops.iter().any(|s| &s.shop_id == id))
    {
        cfg.selected_shop_id = shops.first().map(|s| s.shop_id.clone());
    }
    cfg.shops = shops;
    cfg.last_health = Some(health.to_owned());
    cfg.last_checked_at = Some(Utc::now().to_rfc3339());
    cfg.last_error = error;

    let _guard = admin.etsy_write.lock().await;
    match admin.store.write(Provider::Etsy, Some(rev), &cfg).await {
        Ok(Some(_)) => redirect_settings_response(&origin, "etsy", status, true),
        _ => redirect_settings_response(&origin, "etsy", "save_conflict", true),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/etsy/verify",
    operation_id = "etsyVerifyShops",
    responses(
        (status = 200, description = "Etsy shop read-only verification and token refresh", body = EtsyVerifyResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Not configured or disabled", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn verify_etsy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let result = admin
        .etsy_refresh_flight
        .run(verify_etsy_once(&state, admin))
        .await;
    match result {
        Ok(result) => json_ok(StatusCode::OK, &result),
        Err((status, code)) => json_error(status, code),
    }
}

async fn verify_etsy_once(
    state: &AppState,
    admin: &IntegrationAdministration,
) -> CommerceVerifyResult<EtsyVerifyResponse> {
    let Ok(Some((mut rev, mut cfg))) = admin.store.read::<SavedEtsySettings>(Provider::Etsy).await
    else {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    };
    if !cfg.enabled {
        return Err((StatusCode::CONFLICT, "integration_disabled"));
    }
    if cfg.shared_secret.is_none() {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    }
    let (Some(mut access_token), Some(refresh_token)) =
        (cfg.access_token.clone(), cfg.refresh_token.clone())
    else {
        return Ok(EtsyVerifyResponse {
            state: "not_authorized".to_owned(),
            refreshed: false,
            shops: Vec::new(),
            message: Some("尚未完成 Etsy OAuth 授权。".to_owned()),
        });
    };

    let needs_refresh = cfg
        .token_expires_at
        .as_deref()
        .and_then(|ts| DateTime::parse_from_rfc3339(ts).ok())
        .is_some_and(|exp| exp.with_timezone(&Utc) <= Utc::now() + ChronoDuration::minutes(10));

    let mut refreshed = false;
    if needs_refresh {
        match refresh_etsy_token(
            &state.http_client,
            admin.etsy_api_origin_override.as_deref(),
            &cfg.keystring,
            &refresh_token,
        )
        .await
        {
            Ok(bundle) => {
                // Atomically commit rotated OAuth credentials before fetching shops,
                // rejecting late writes if revision changed (e.g. disconnected or re-authorized).
                let _write_guard = admin.etsy_write.lock().await;
                let Ok(Some((latest_rev, mut latest_cfg))) =
                    admin.store.read::<SavedEtsySettings>(Provider::Etsy).await
                else {
                    return Err((StatusCode::CONFLICT, "missing_configuration"));
                };
                if latest_rev != rev || latest_cfg.refresh_token.is_none() {
                    return Err((StatusCode::CONFLICT, "integration_changed"));
                }
                access_token = bundle.access_token.clone();
                latest_cfg.access_token = Some(bundle.access_token);
                latest_cfg.refresh_token = Some(bundle.refresh_token);
                latest_cfg.token_expires_at =
                    Some((Utc::now() + ChronoDuration::seconds(bundle.expires_in)).to_rfc3339());
                match admin
                    .store
                    .write(Provider::Etsy, Some(latest_rev), &latest_cfg)
                    .await
                {
                    Ok(Some(new_rev)) => {
                        rev = new_rev;
                        cfg = latest_cfg;
                        refreshed = true;
                    }
                    Ok(None) => return Err((StatusCode::CONFLICT, "integration_changed")),
                    Err(_) => {
                        return Err((
                            StatusCode::SERVICE_UNAVAILABLE,
                            "integration_storage_unavailable",
                        ));
                    }
                }
            }
            Err(err) => {
                cfg.last_health = Some(etsy_health(&err).to_owned());
                cfg.last_checked_at = Some(Utc::now().to_rfc3339());
                cfg.last_error = Some(err.message().to_owned());
                let _write_guard = admin.etsy_write.lock().await;
                expect_verification_write(
                    admin.store.write(Provider::Etsy, Some(rev), &cfg).await,
                )?;
                return Ok(EtsyVerifyResponse {
                    state: err.code().to_owned(),
                    refreshed: false,
                    shops: cfg.shops,
                    message: Some(err.message().to_owned()),
                });
            }
        }
    }

    let Some(shared_secret) = cfg.shared_secret.as_deref() else {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    };
    let fetch_res = fetch_etsy_shops(
        &state.http_client,
        admin.etsy_api_origin_override.as_deref(),
        &cfg.keystring,
        shared_secret,
        &access_token,
    )
    .await;

    let _write_guard = admin.etsy_write.lock().await;
    let Ok(Some((latest_rev, mut latest_cfg))) =
        admin.store.read::<SavedEtsySettings>(Provider::Etsy).await
    else {
        return Err((StatusCode::CONFLICT, "missing_configuration"));
    };
    if latest_rev != rev || latest_cfg.access_token.is_none() {
        return Err((StatusCode::CONFLICT, "integration_changed"));
    }

    match fetch_res {
        Ok(items) => {
            let shops: Vec<EtsyShopInfo> = items
                .into_iter()
                .map(|s| EtsyShopInfo {
                    shop_id: s.shop_id,
                    shop_name: s.shop_name,
                    currency_code: s.currency_code,
                    url: s.url,
                })
                .collect();
            latest_cfg.shops = shops.clone();
            if latest_cfg
                .selected_shop_id
                .as_ref()
                .is_none_or(|id| !shops.iter().any(|s| &s.shop_id == id))
            {
                latest_cfg.selected_shop_id = shops.first().map(|s| s.shop_id.clone());
            }
            latest_cfg.last_health = Some("healthy".to_owned());
            latest_cfg.last_checked_at = Some(Utc::now().to_rfc3339());
            latest_cfg.last_error = None;
            expect_verification_write(
                admin
                    .store
                    .write(Provider::Etsy, Some(latest_rev), &latest_cfg)
                    .await,
            )?;
            Ok(EtsyVerifyResponse {
                state: "verified".to_owned(),
                refreshed,
                message: Some(format!("验证通过，已识别 {} 个店铺。", shops.len())),
                shops,
            })
        }
        Err(err) => {
            let next_health = etsy_health(&err);
            latest_cfg.last_health = Some(next_health.to_owned());
            latest_cfg.last_checked_at = Some(Utc::now().to_rfc3339());
            latest_cfg.last_error = Some(err.message().to_owned());
            expect_verification_write(
                admin
                    .store
                    .write(Provider::Etsy, Some(latest_rev), &latest_cfg)
                    .await,
            )?;
            Ok(EtsyVerifyResponse {
                state: err.code().to_owned(),
                refreshed,
                shops: latest_cfg.shops,
                message: Some(err.message().to_owned()),
            })
        }
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/etsy/disconnect",
    operation_id = "etsyDisconnect",
    responses(
        (status = 200, description = "Etsy local connection disconnected", body = IntegrationDisconnectResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn disconnect_etsy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let _guard = admin.etsy_write.lock().await;
    let Ok(Some((rev, mut cfg))) = admin.store.read::<SavedEtsySettings>(Provider::Etsy).await
    else {
        return json_ok(
            StatusCode::OK,
            &IntegrationDisconnectResponse {
                disconnected: true,
                message: "已清除本地授权状态（未撤销 Etsy 账户侧授权）。".to_owned(),
            },
        );
    };
    cfg.access_token = None;
    cfg.refresh_token = None;
    cfg.token_expires_at = None;
    cfg.selected_shop_id = None;
    cfg.shops.clear();
    cfg.last_health = Some("unverified".to_owned());
    cfg.last_error = None;
    match admin.store.write(Provider::Etsy, Some(rev), &cfg).await {
        Ok(Some(_)) => json_ok(
            StatusCode::OK,
            &IntegrationDisconnectResponse {
                disconnected: true,
                message: "已断开本地 Etsy 连接，未撤销 Etsy 账户侧的应用授权；如需彻底收回权限，请在 Etsy 账户设置中移除应用。".to_owned(),
            },
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

// ============================================================================
// Medusa v2 Admin
// ============================================================================

fn medusa_to_public(row: Option<(Uuid, &SavedMedusaSettings)>) -> MedusaConfigurationResponse {
    match row {
        Some((rev, cfg)) => MedusaConfigurationResponse {
            configured: true,
            enabled: cfg.enabled,
            base_url: Some(cfg.base_url.clone()),
            has_secret_api_key: true,
            secret_key_masked: Some(mask_secret_hint(&cfg.secret_api_key)),
            selected_store_id: cfg.selected_store_id.clone(),
            stores: cfg.stores.clone(),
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
        None => MedusaConfigurationResponse {
            configured: false,
            enabled: false,
            base_url: None,
            has_secret_api_key: false,
            secret_key_masked: None,
            selected_store_id: None,
            stores: Vec::new(),
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
            revision: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/medusa",
    operation_id = "medusaConfigGet",
    responses(
        (status = 200, description = "Medusa v2 Admin configuration summary", body = MedusaConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_medusa(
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
        .read::<SavedMedusaSettings>(Provider::Medusa)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &medusa_to_public(row.as_ref().map(|(r, c)| (*r, c))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/medusa",
    operation_id = "medusaConfigUpdate",
    request_body = MedusaUpdateRequest,
    responses(
        (status = 200, description = "Medusa v2 Admin configuration saved", body = MedusaConfigurationResponse),
        (status = 400, description = "Invalid configuration or forbidden target", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_medusa(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<MedusaUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let origin = match normalize_strict_https_origin(&req.base_url) {
        Ok((origin, _)) => origin,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
    };
    let previous = match admin
        .store
        .read::<SavedMedusaSettings>(Provider::Medusa)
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
    let same_origin = prev_cfg.filter(|c| c.base_url == origin);
    let Some(secret_api_key) = normal_text(req.secret_api_key)
        .or_else(|| same_origin.map(|c| c.secret_api_key.clone()))
        .filter(|v| valid_key(v))
    else {
        return invalid();
    };

    if let Err(err) = validate_admin_secret_key(&secret_api_key) {
        return json_error(StatusCode::BAD_REQUEST, err.code());
    }
    let enabled = prev_cfg.is_none_or(|cfg| cfg.enabled);
    let same_credentials = same_origin.filter(|c| c.secret_api_key == secret_api_key);
    let (normalized_origin, stores) = if enabled {
        let (normalized_origin, stores_raw) = match verify_medusa_admin(
            &origin,
            admin.medusa_origin_override.as_deref(),
            &secret_api_key,
        )
        .await
        {
            Ok(v) => v,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, err.code()),
        };

        let stores: Vec<MedusaStoreInfo> = stores_raw
            .into_iter()
            .map(|s| MedusaStoreInfo {
                id: s.id,
                name: s.name,
                default_currency_code: s.default_currency_code,
            })
            .collect();

        (normalized_origin, stores)
    } else {
        (
            origin,
            same_credentials
                .map(|c| c.stores.clone())
                .unwrap_or_default(),
        )
    };

    let selected_store_id = match req.selected_store_id {
        Some(Some(val)) => {
            let trimmed = val.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else if !stores.is_empty() && !stores.iter().any(|s| s.id == trimmed) {
                return invalid();
            } else {
                Some(trimmed)
            }
        }
        Some(None) => None,
        None => same_credentials
            .and_then(|c| c.selected_store_id.clone())
            .filter(|id| stores.is_empty() || stores.iter().any(|s| &s.id == id))
            .or_else(|| stores.first().map(|s| s.id.clone())),
    };

    let candidate = SavedMedusaSettings {
        enabled,
        base_url: normalized_origin,
        secret_api_key,
        selected_store_id,
        stores,
        last_health: enabled.then(|| "healthy".to_owned()),
        last_checked_at: enabled.then(|| Utc::now().to_rfc3339()),
        last_error: None,
    };

    let _guard = admin.medusa_write.lock().await;
    match admin
        .store
        .write(Provider::Medusa, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(
            StatusCode::OK,
            &medusa_to_public(Some((new_rev, &candidate))),
        ),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/medusa/test",
    operation_id = "medusaConfigTest",
    request_body = MedusaTestRequest,
    responses(
        (status = 200, description = "Medusa v2 Admin read-only verification", body = MedusaTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_medusa(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<MedusaTestRequest>(&headers, &body, MAX_CONFIG_BYTES) else {
        return invalid();
    };
    let origin = match normalize_strict_https_origin(&req.base_url) {
        Ok((origin, _)) => origin,
        Err(err) => {
            return json_ok(
                StatusCode::OK,
                &MedusaTestResponse {
                    state: err.code().to_owned(),
                    normalized_origin: None,
                    stores: Vec::new(),
                    message: Some(err.message().to_owned()),
                },
            );
        }
    };
    let saved = match admin
        .store
        .read::<SavedMedusaSettings>(Provider::Medusa)
        .await
    {
        Ok(r) => r,
        Err(_) => return unavailable(),
    };
    let secret_api_key = normal_text(req.secret_api_key).or_else(|| {
        saved
            .as_ref()
            .filter(|(_, c)| c.base_url == origin)
            .map(|(_, c)| c.secret_api_key.clone())
    });
    let Some(secret_api_key) = secret_api_key else {
        return json_ok(
            StatusCode::OK,
            &MedusaTestResponse {
                state: "not_configured".to_owned(),
                normalized_origin: None,
                stores: Vec::new(),
                message: Some("请先填写 Medusa v2 Admin Secret API Key。".to_owned()),
            },
        );
    };

    match verify_medusa_admin(
        &origin,
        admin.medusa_origin_override.as_deref(),
        &secret_api_key,
    )
    .await
    {
        Ok((origin, items)) => {
            let stores: Vec<MedusaStoreInfo> = items
                .into_iter()
                .map(|s| MedusaStoreInfo {
                    id: s.id,
                    name: s.name,
                    default_currency_code: s.default_currency_code,
                })
                .collect();
            json_ok(
                StatusCode::OK,
                &MedusaTestResponse {
                    state: "verified".to_owned(),
                    normalized_origin: Some(origin),
                    message: Some(format!("只读验证通过，识别到 {} 个 Store。", stores.len())),
                    stores,
                },
            )
        }
        Err(err) => json_ok(
            StatusCode::OK,
            &MedusaTestResponse {
                state: err.code().to_owned(),
                normalized_origin: None,
                stores: Vec::new(),
                message: Some(err.message().to_owned()),
            },
        ),
    }
}
