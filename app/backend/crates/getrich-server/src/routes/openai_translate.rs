use super::account::parse_json_body;
use super::integration_settings::{
    changed, invalid, mask_secret_hint, require_admin, unavailable, verify_expected_revision,
};
use super::{json_error, json_ok};
use crate::ai_translation::Settings;
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{
    ApiErrorResponse, IntegrationCapabilities, IntegrationLifecycleSummary, OpenAiTranslateConfig,
    OpenAiTranslateUpdate,
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::openai_translate::{
    AiTranslationError, DEFAULT_MODEL, translate_with, valid_settings,
};
use std::sync::Arc;
use uuid::Uuid;

fn public(row: Option<(Uuid, &Settings)>) -> OpenAiTranslateConfig {
    OpenAiTranslateConfig {
        configured: row.is_some(),
        enabled: row.is_some_and(|(_, settings)| settings.enabled),
        model: row.map_or_else(
            || DEFAULT_MODEL.to_owned(),
            |(_, settings)| settings.model.clone(),
        ),
        api_key_masked: row.map(|(_, settings)| mask_secret_hint(&settings.api_key)),
        revision: row.map(|(rev, _)| rev.to_string()),
        verified: row.is_some_and(|(_, settings)| settings.verified),
    }
}

pub(super) fn lifecycle(row: Option<(Uuid, &Settings)>) -> IntegrationLifecycleSummary {
    let config = public(row);
    let (health, runtime_state) = match (config.configured, config.enabled, config.verified) {
        (false, _, _) => ("not_connected", "not_configured"),
        (true, false, _) => ("disabled", "disabled"),
        (true, true, false) => ("unverified", "unverified"),
        (true, true, true) => ("healthy", "connected"),
    };
    IntegrationLifecycleSummary {
        provider_id: "openai-translate".into(),
        enabled: config.enabled,
        configured: config.configured,
        health: health.into(),
        runtime_state: runtime_state.into(),
        connected_accounts: None,
        last_checked_at: None,
        updated_at: None,
        revision: config.revision,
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

#[utoipa::path(get, path="/api/account/integrations/openai-translate", operation_id="openAiTranslateConfigGet",
    responses((status=200, body=OpenAiTranslateConfig), (status=401, body=ApiErrorResponse), (status=403, body=ApiErrorResponse), (status=503, body=ApiErrorResponse)))]
pub async fn get_config(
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
        .read::<Settings>(Provider::OpenAiTranslate)
        .await
    {
        Ok(row) => json_ok(
            StatusCode::OK,
            &public(row.as_ref().map(|(rev, cfg)| (*rev, cfg))),
        ),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(put, path="/api/account/integrations/openai-translate", operation_id="openAiTranslateConfigUpdate",
    request_body=OpenAiTranslateUpdate,
    responses((status=200, body=OpenAiTranslateConfig), (status=400, body=ApiErrorResponse), (status=401, body=ApiErrorResponse), (status=403, body=ApiErrorResponse), (status=409, body=ApiErrorResponse), (status=429, body=ApiErrorResponse), (status=502, body=ApiErrorResponse), (status=503, body=ApiErrorResponse)))]
pub async fn put_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "PUT", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(request) = parse_json_body::<OpenAiTranslateUpdate>(&headers, &body, 4096) else {
        return invalid();
    };
    let previous = match admin
        .store
        .read::<Settings>(Provider::OpenAiTranslate)
        .await
    {
        Ok(row) => row,
        Err(_) => return unavailable(),
    };
    let expected =
        match verify_expected_revision(&request.revision, previous.as_ref().map(|(rev, _)| *rev)) {
            Ok(value) => value,
            Err(response) => return response,
        };
    let previous = previous.map(|(_, cfg)| cfg);
    let Some(api_key) = request
        .api_key
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
        .or_else(|| previous.as_ref().map(|cfg| cfg.api_key.clone()))
    else {
        return invalid();
    };
    let model = request.model.trim().to_owned();
    if !valid_settings(&api_key, &model) {
        return invalid();
    }
    let enabled = previous.as_ref().is_none_or(|cfg| cfg.enabled);
    let verified = previous
        .as_ref()
        .is_some_and(|cfg| cfg.verified && cfg.api_key == api_key && cfg.model == model);
    let verified = if enabled && !verified {
        if let Err(error) = translate_with(&api_key, &model, "Hello, GetRich!", "zh-CN").await {
            return provider_error(error);
        }
        true
    } else {
        verified
    };
    let config = Settings {
        enabled,
        api_key,
        model,
        verified,
    };
    match admin
        .store
        .write(Provider::OpenAiTranslate, expected, &config)
        .await
    {
        Ok(Some(rev)) => json_ok(StatusCode::OK, &public(Some((rev, &config)))),
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(post, path="/api/account/integrations/openai-translate/test", operation_id="openAiTranslateConfigTest",
    responses((status=200, body=OpenAiTranslateConfig), (status=401, body=ApiErrorResponse), (status=403, body=ApiErrorResponse), (status=409, body=ApiErrorResponse), (status=429, body=ApiErrorResponse), (status=502, body=ApiErrorResponse), (status=503, body=ApiErrorResponse)))]
pub async fn test_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, _) = match require_admin(&state, &headers, "POST", &uri).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let (revision, mut config) = match admin
        .store
        .read::<Settings>(Provider::OpenAiTranslate)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::CONFLICT, "missing_configuration"),
        Err(_) => return unavailable(),
    };
    // This admin-only capability check intentionally does not send mail or run an agent.
    if !config.enabled {
        return json_error(StatusCode::CONFLICT, "integration_disabled");
    }
    let outcome = translate_with(&config.api_key, &config.model, "Hello, GetRich!", "zh-CN").await;
    if config.verified != outcome.is_ok() {
        config.verified = outcome.is_ok();
        match admin
            .store
            .write(Provider::OpenAiTranslate, Some(revision), &config)
            .await
        {
            Ok(Some(rev)) if config.verified => {
                return json_ok(StatusCode::OK, &public(Some((rev, &config))));
            }
            Ok(Some(_)) => {}
            Ok(None) => return changed(),
            Err(_) => return unavailable(),
        }
    }
    match outcome {
        Ok(_) => json_ok(StatusCode::OK, &public(Some((revision, &config)))),
        Err(error) => provider_error(error),
    }
}

fn provider_error(error: AiTranslationError) -> Response {
    json_error(
        if error.code == "rate_limited" {
            StatusCode::TOO_MANY_REQUESTS
        } else {
            StatusCode::BAD_GATEWAY
        },
        error.code,
    )
}
