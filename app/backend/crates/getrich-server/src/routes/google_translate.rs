use super::account::{parse_json_body, require_auth_and_origin};
use super::integration_settings::{
    changed, invalid, mask_secret_hint, normal_text, require_admin, unavailable,
    verify_expected_revision,
};
use super::{json_error, json_ok};
use crate::integration_settings::{SavedGoogleTranslateSettings, valid_key};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use chrono::Utc;
use getrich_core::contracts::{
    ApiErrorResponse, GoogleTranslateConfigurationResponse, GoogleTranslateTestRequest,
    GoogleTranslateTestResponse, GoogleTranslateTextItem, GoogleTranslateTextRequest,
    GoogleTranslateTextResponse, GoogleTranslateUpdateRequest, IntegrationCapabilities,
    IntegrationLifecycleSummary,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::google_translate::{
    GoogleTranslateError, translate_v2, validate_language_code,
};
use std::sync::Arc;
use uuid::Uuid;

const MAX_CONFIG_BYTES: usize = 8 * 1024;
const MAX_TRANSLATE_BODY_BYTES: usize = 64 * 1024;
const SYNTHETIC_TEST_TEXT: &str = "Hello, GetRich!";

pub(super) fn google_translate_lifecycle_summary(
    row: Option<(Uuid, &SavedGoogleTranslateSettings)>,
) -> IntegrationLifecycleSummary {
    let (configured, enabled, health, runtime_state, last_checked_at, revision) = match row {
        Some((rev, cfg)) => {
            let health = if !cfg.enabled {
                "disabled".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            };
            let runtime_state = if cfg.enabled {
                if health == "healthy" {
                    "connected".to_owned()
                } else {
                    health.clone()
                }
            } else {
                "disabled".to_owned()
            };
            (
                true,
                cfg.enabled,
                health,
                runtime_state,
                cfg.last_checked_at.clone(),
                Some(rev.to_string()),
            )
        }
        None => (
            false,
            false,
            "not_connected".to_owned(),
            "not_configured".to_owned(),
            None,
            None,
        ),
    };
    IntegrationLifecycleSummary {
        provider_id: "google-translate".to_owned(),
        enabled,
        configured,
        health,
        runtime_state,
        connected_accounts: None,
        last_checked_at,
        updated_at: None,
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

fn to_public(
    row: Option<(Uuid, &SavedGoogleTranslateSettings)>,
) -> GoogleTranslateConfigurationResponse {
    match row {
        Some((rev, cfg)) => {
            let health = if !cfg.enabled {
                "disabled".to_owned()
            } else {
                cfg.last_health
                    .clone()
                    .unwrap_or_else(|| "unverified".to_owned())
            };
            GoogleTranslateConfigurationResponse {
                configured: true,
                enabled: cfg.enabled,
                default_target_language: cfg.default_target_language.clone(),
                api_key_masked: Some(mask_secret_hint(&cfg.api_key)),
                revision: Some(rev.to_string()),
                health,
                last_checked_at: cfg.last_checked_at.clone(),
                last_error: cfg.last_error.clone(),
            }
        }
        None => GoogleTranslateConfigurationResponse {
            configured: false,
            enabled: false,
            default_target_language: "zh-CN".to_owned(),
            api_key_masked: None,
            revision: None,
            health: "not_connected".to_owned(),
            last_checked_at: None,
            last_error: None,
        },
    }
}

#[utoipa::path(
    get,
    path = "/api/account/integrations/google-translate",
    operation_id = "googleTranslateConfigGet",
    responses(
        (status = 200, description = "Google Translate configuration summary", body = GoogleTranslateConfigurationResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_google_translate(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "GET", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let row = match admin
        .store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    json_ok(
        StatusCode::OK,
        &to_public(row.as_ref().map(|(rev, cfg)| (*rev, cfg))),
    )
}

#[utoipa::path(
    put,
    path = "/api/account/integrations/google-translate",
    operation_id = "googleTranslateConfigUpdate",
    request_body = GoogleTranslateUpdateRequest,
    responses(
        (status = 200, description = "Google Translate configuration saved", body = GoogleTranslateConfigurationResponse),
        (status = 400, description = "Invalid configuration", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 409, description = "Configuration changed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_google_translate(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(req) =
        parse_json_body::<GoogleTranslateUpdateRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let _guard = admin.google_translate_write.lock().await;
    let previous = match admin
        .store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let expected =
        match verify_expected_revision(&req.revision, previous.as_ref().map(|(rev, _)| *rev)) {
            Ok(rev) => rev,
            Err(resp) => return resp,
        };
    let prev_cfg = previous.as_ref().map(|(_, cfg)| cfg);
    let submitted_key = normal_text(req.api_key);
    let api_key = submitted_key
        .clone()
        .or_else(|| prev_cfg.map(|cfg| cfg.api_key.clone()))
        .filter(|val| valid_key(val))
        .ok_or_else(invalid);
    let api_key = match api_key {
        Ok(val) => val,
        Err(resp) => return resp,
    };
    let default_target_language = normal_text(req.default_target_language)
        .or_else(|| prev_cfg.map(|cfg| cfg.default_target_language.clone()))
        .unwrap_or_else(|| "zh-CN".to_owned());
    if !validate_language_code(&default_target_language) {
        return invalid();
    }

    let enabled = prev_cfg.is_none_or(|old| old.enabled);
    let (last_health, last_error, last_checked_at) = if enabled {
        let outcome = translate_v2(
            &state.http_client,
            admin.google_translate_origin_override.as_deref(),
            &api_key,
            &[SYNTHETIC_TEST_TEXT.to_owned()],
            None,
            &default_target_language,
        )
        .await;
        let (health, error) = match outcome {
            Ok(_) => (Some("healthy".to_owned()), None),
            Err(err) => {
                if matches!(
                    err,
                    GoogleTranslateError::InvalidKey | GoogleTranslateError::InsufficientAccess
                ) {
                    return json_error(StatusCode::BAD_REQUEST, err.code());
                }
                (Some("error".to_owned()), Some(err.message()))
            }
        };
        (health, error, Some(Utc::now().to_rfc3339()))
    } else {
        // A normal edit while paused must never consume translation quota.
        // An explicit administrator Test is still allowed.
        (None, None, None)
    };
    let candidate = SavedGoogleTranslateSettings {
        enabled,
        api_key,
        default_target_language,
        last_health,
        last_checked_at,
        last_error,
    };

    match admin
        .store
        .write(Provider::GoogleTranslate, expected, &candidate)
        .await
    {
        Ok(Some(new_rev)) => json_ok(StatusCode::OK, &to_public(Some((new_rev, &candidate)))),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/google-translate/test",
    operation_id = "googleTranslateConfigTest",
    request_body = GoogleTranslateTestRequest,
    responses(
        (status = 200, description = "Google Translate synthetic test result", body = GoogleTranslateTestResponse),
        (status = 400, description = "Invalid request", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn test_google_translate(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(req) = parse_json_body::<GoogleTranslateTestRequest>(&headers, &body, MAX_CONFIG_BYTES)
    else {
        return invalid();
    };
    let saved = match admin
        .store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let draft_key = normal_text(req.api_key);
    let api_key = draft_key
        .clone()
        .or_else(|| saved.as_ref().map(|(_, cfg)| cfg.api_key.clone()));
    let Some(api_key) = api_key else {
        return json_ok(
            StatusCode::OK,
            &GoogleTranslateTestResponse {
                state: "not_configured".to_owned(),
                detected_source_language: None,
                translated_text: None,
                message: Some("请先填写 Google Cloud Translation API Key。".to_owned()),
            },
        );
    };
    if !valid_key(&api_key) {
        return invalid();
    }
    let target = normal_text(req.target_language)
        .or_else(|| {
            saved
                .as_ref()
                .map(|(_, cfg)| cfg.default_target_language.clone())
        })
        .unwrap_or_else(|| "zh-CN".to_owned());

    let res = translate_v2(
        &state.http_client,
        admin.google_translate_origin_override.as_deref(),
        &api_key,
        &[SYNTHETIC_TEST_TEXT.to_owned()],
        None,
        &target,
    )
    .await;

    let response_body = match res {
        Ok(ok) => {
            let first = ok.translations.into_iter().next();
            if draft_key.is_none()
                && let Some((rev, mut cfg)) = saved
            {
                cfg.last_health = Some("healthy".to_owned());
                cfg.last_checked_at = Some(Utc::now().to_rfc3339());
                cfg.last_error = None;
                let _ = admin
                    .store
                    .write(Provider::GoogleTranslate, Some(rev), &cfg)
                    .await;
            }
            GoogleTranslateTestResponse {
                state: "verified".to_owned(),
                detected_source_language: first
                    .as_ref()
                    .and_then(|t| t.detected_source_language.clone()),
                translated_text: first.map(|t| t.translated_text),
                message: Some("合成文本测试通过。".to_owned()),
            }
        }
        Err(err) => {
            if draft_key.is_none()
                && let Some((rev, mut cfg)) = saved
            {
                cfg.last_health = Some("error".to_owned());
                cfg.last_checked_at = Some(Utc::now().to_rfc3339());
                cfg.last_error = Some(err.message());
                let _ = admin
                    .store
                    .write(Provider::GoogleTranslate, Some(rev), &cfg)
                    .await;
            }
            GoogleTranslateTestResponse {
                state: err.code().to_owned(),
                detected_source_language: None,
                translated_text: None,
                message: Some(err.message()),
            }
        }
    };

    json_ok(StatusCode::OK, &response_body)
}

#[utoipa::path(
    post,
    path = "/api/account/integrations/google-translate/translate",
    operation_id = "googleTranslateTexts",
    request_body = GoogleTranslateTextRequest,
    responses(
        (status = 200, description = "Translated text segments", body = GoogleTranslateTextResponse),
        (status = 400, description = "Invalid input or batch limit exceeded", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin session required", body = ApiErrorResponse),
        (status = 409, description = "Google Translate is not configured or disabled", body = ApiErrorResponse),
        (status = 429, description = "Upstream rate or quota limit exceeded", body = ApiErrorResponse),
        (status = 502, description = "Upstream translation error", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn translate_texts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(error) = require_auth_and_origin(&state, &headers, "POST", &uri).await {
        return error;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return unavailable();
    };
    let Ok(req) =
        parse_json_body::<GoogleTranslateTextRequest>(&headers, &body, MAX_TRANSLATE_BODY_BYTES)
    else {
        return invalid();
    };
    let saved = match admin
        .store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
    {
        Ok(Some((_, cfg))) => cfg,
        Ok(None) => return json_error(StatusCode::CONFLICT, "missing_configuration"),
        Err(_) => return unavailable(),
    };
    if !saved.enabled {
        return json_error(StatusCode::CONFLICT, "integration_disabled");
    }
    let target = req
        .target
        .as_deref()
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .unwrap_or(&saved.default_target_language);

    match translate_v2(
        &state.http_client,
        admin.google_translate_origin_override.as_deref(),
        &saved.api_key,
        &req.texts,
        req.source.as_deref(),
        target,
    )
    .await
    {
        Ok(res) => json_ok(
            StatusCode::OK,
            &GoogleTranslateTextResponse {
                target_language: res.target_language,
                translations: res
                    .translations
                    .into_iter()
                    .map(|item| GoogleTranslateTextItem {
                        translated_text: item.translated_text,
                        detected_source_language: item.detected_source_language,
                    })
                    .collect(),
            },
        ),
        Err(err) => {
            let status = match err {
                GoogleTranslateError::InvalidRequest(_) => StatusCode::BAD_REQUEST,
                GoogleTranslateError::RateLimited(_) => StatusCode::TOO_MANY_REQUESTS,
                GoogleTranslateError::InvalidKey
                | GoogleTranslateError::InsufficientAccess
                | GoogleTranslateError::Unavailable(_) => StatusCode::BAD_GATEWAY,
            };
            json_error(status, err.code())
        }
    }
}
