use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use getrich_core::contracts::ApiErrorResponse;
use getrich_core::mail_translation_contracts::{
    MailTranslationMessageQuery, MailTranslationMessageRequest, MailTranslationMessageResponse,
    MailTranslationPreferences, MailTranslationProvider, MailTranslationStatus,
    TextTranslationRequest, TextTranslationResponse,
};
use getrich_db::mail_translation::{MailTranslationMessageScope, MailTranslationScope};
use getrich_integrations::google_translate::validate_language_code;

use super::account::{
    parse_json_body, require_auth_and_origin, require_auth_and_origin_with_query,
};
use super::mail::{
    guard_mail_request, load_scoped_message, mail_error_response, resolve_message_ref,
    resolve_scoped_account,
};
use super::{json_error, json_ok};
use crate::state::{AppState, notification_subject};

const BODY_LIMIT: usize = 2048;

fn storage_error() -> Response {
    json_error(StatusCode::SERVICE_UNAVAILABLE, "storage_error")
}

#[utoipa::path(
    get, path = "/api/account/mail-translation/preferences", operation_id = "mailTranslationPreferencesGet",
    responses(
        (status = 200, description = "Current mail translation preferences", body = MailTranslationPreferences),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "GET", &uri).await {
        Ok(auth) => auth,
        Err(r) => return r,
    };
    let Some(store) = &state.mail_translation else {
        return storage_error();
    };
    let subject = notification_subject(&state.config, &session.email);
    match store.preferences(&subject).await {
        Ok(prefs) => json_ok(StatusCode::OK, &prefs),
        Err(_) => storage_error(),
    }
}

#[utoipa::path(
    put, path = "/api/account/mail-translation/preferences", operation_id = "mailTranslationPreferencesUpdate",
    request_body = MailTranslationPreferences,
    responses(
        (status = 200, description = "Saved mail translation preferences", body = MailTranslationPreferences),
        (status = 400, description = "Invalid preference", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn put_preferences(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "PUT", &uri).await {
        Ok(auth) => auth,
        Err(r) => return r,
    };
    if !state
        .sessions
        .as_ref()
        .is_some_and(|s| s.is_super_admin(&session.email))
    {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Some(store) = &state.mail_translation else {
        return storage_error();
    };
    let Ok(mut prefs) = parse_json_body::<MailTranslationPreferences>(&headers, &body, BODY_LIMIT)
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_preferences");
    };
    prefs.target_language = prefs.target_language.trim().replace('_', "-");
    prefs.ai_provider_id = prefs
        .ai_provider_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    prefs.ai_model_id = prefs
        .ai_model_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    if !validate_language_code(&prefs.target_language)
        || !prefs
            .target_language
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
        || prefs.ai_provider_id.as_ref().is_some_and(|v| v.len() > 128)
        || prefs.ai_model_id.as_ref().is_some_and(|v| v.len() > 128)
    {
        return json_error(StatusCode::BAD_REQUEST, "invalid_preferences");
    }
    let subject = notification_subject(&state.config, &session.email);
    match store.put_preferences(&subject, &prefs).await {
        Ok(()) => json_ok(StatusCode::OK, &prefs),
        Err(_) => storage_error(),
    }
}

#[utoipa::path(
    get, path = "/api/account/mail-translation/message", operation_id = "mailTranslationMessageGet",
    params(MailTranslationMessageQuery),
    responses(
        (status = 200, description = "Cached translation only; never calls a provider", body = MailTranslationMessageResponse),
        (status = 400, description = "Invalid mail identity", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 404, description = "Mail identity not found", body = ApiErrorResponse),
        (status = 409, description = "Mailbox not connected", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn get_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    query: Query<MailTranslationMessageQuery>,
) -> Response {
    let (_, session, _, _) =
        match require_auth_and_origin_with_query(&state, &headers, "GET", &query).await {
            Ok(auth) => auth,
            Err(r) => return r,
        };
    message(&state, &headers, &uri, &session.email, query.0, None).await
}

#[utoipa::path(
    post, path = "/api/account/mail-translation/message", operation_id = "mailTranslationMessageRun",
    request_body = MailTranslationMessageRequest,
    responses(
        (status = 200, description = "Queued or already available translation", body = MailTranslationMessageResponse),
        (status = 400, description = "Invalid mail identity", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin administrator required", body = ApiErrorResponse),
        (status = 404, description = "Archived original unavailable", body = ApiErrorResponse),
        (status = 409, description = "Translation disabled or mailbox not connected", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn post_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(auth) => auth,
        Err(r) => return r,
    };
    let Ok(req) = parse_json_body::<MailTranslationMessageRequest>(&headers, &body, BODY_LIMIT)
    else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    message(
        &state,
        &headers,
        &uri,
        &session.email,
        MailTranslationMessageQuery {
            account_id: req.account_id,
            thread_id: req.thread_id,
            message_id: req.message_id,
        },
        Some(req.retry.unwrap_or(false)),
    )
    .await
}

async fn message(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    session_email: &str,
    q: MailTranslationMessageQuery,
    retry: Option<bool>,
) -> Response {
    if !q.is_valid() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let method = if retry.is_some() { "POST" } else { "GET" };
    let (mail, cfg) = match guard_mail_request(state, headers, method, uri).await {
        Ok(pair) => pair,
        Err(r) => return r,
    };
    let Some(store) = &state.mail_translation else {
        return storage_error();
    };
    let (account, token_scope) =
        match resolve_scoped_account(state, &mail, &cfg, &q.account_id).await {
            Ok(pair) => pair,
            Err(r) => return r,
        };
    let (provider_msg, provider_thread) = match resolve_message_ref(
        &mail,
        &cfg,
        &token_scope,
        &account.grant_id,
        &q.message_id,
        &q.thread_id,
    )
    .await
    {
        Ok(pair) => pair,
        Err(err) => return mail_error_response(err),
    };
    let subject = notification_subject(&state.config, session_email);
    let scope = MailTranslationMessageScope {
        scope: MailTranslationScope {
            subject: &subject,
            app_id: &cfg.app_id,
            region: cfg.region,
        },
        grant: &account.grant_id,
        thread: &provider_thread,
        message: &provider_msg,
    };
    if let Some(retry) = retry {
        let prefs = match store.preferences(&subject).await {
            Ok(prefs) if prefs.enabled => prefs,
            Ok(_) => return json_error(StatusCode::CONFLICT, "mail_translation_disabled"),
            Err(_) => return storage_error(),
        };
        if prefs.provider == MailTranslationProvider::Ai {
            match store.message(scope).await {
                Ok(existing)
                    if !retry
                        && matches!(
                            existing.status,
                            MailTranslationStatus::Ready | MailTranslationStatus::Pending
                        ) =>
                {
                    return json_ok(StatusCode::OK, &existing);
                }
                Ok(_) => {}
                Err(_) => return storage_error(),
            }
            if let Err(err) =
                crate::ai_translation::availability(state, session_email, &prefs).await
            {
                return json_error(
                    if err.retryable {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::CONFLICT
                    },
                    err.code,
                );
            }
        }
        let result = store.request_message(scope, retry).await;
        if matches!(result, Ok(false))
            && let Err(err) = load_scoped_message(
                state,
                &mail,
                &cfg,
                &account,
                &provider_msg,
                &provider_thread,
            )
            .await
        {
            return mail_error_response(err);
        }
        match if matches!(result, Ok(false)) {
            store.request_message(scope, retry).await
        } else {
            result
        } {
            Ok(true) => {}
            Ok(false) => return json_error(StatusCode::NOT_FOUND, "source_missing"),
            Err(_) => return storage_error(),
        }
    }
    match store.message(scope).await {
        Ok(result) => json_ok(StatusCode::OK, &result),
        Err(_) => storage_error(),
    }
}

// Explicit manual text translation uses the same selected backend provider as
// mail without creating a mail job or persisting arbitrary user text.
#[utoipa::path(
    post, path = "/api/account/translation/text", operation_id = "translationTextRun",
    request_body = TextTranslationRequest,
    responses(
        (status = 200, description = "Translated text using shared preferences", body = TextTranslationResponse),
        (status = 400, description = "Invalid or oversized text", body = ApiErrorResponse),
        (status = 401, description = "Login required", body = ApiErrorResponse),
        (status = 403, description = "Same-origin session required", body = ApiErrorResponse),
        (status = 409, description = "Provider unavailable or settings changed", body = ApiErrorResponse),
        (status = 429, description = "Translation limit reached", body = ApiErrorResponse),
        (status = 502, description = "Provider failed", body = ApiErrorResponse),
        (status = 503, description = "Storage unavailable", body = ApiErrorResponse)
    )
)]
pub async fn post_text(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    use crate::ai_translation::TranslationNode;
    use crate::translation::{google_client, translate_nodes};
    use std::time::Duration;
    use tokio::sync::Semaphore;
    static MANUAL_SLOTS: Semaphore = Semaphore::const_new(4);

    let (_, session, _, _) = match require_auth_and_origin(&state, &headers, "POST", &uri).await {
        Ok(auth) => auth,
        Err(error) => return error,
    };
    let Some(store) = &state.mail_translation else {
        return storage_error();
    };
    let Ok(req) = parse_json_body::<TextTranslationRequest>(&headers, &body, 65_536) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if req.text.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "empty_text");
    }
    if req.text.chars().count() > getrich_integrations::google_translate::MAX_TRANSLATE_TOTAL_CHARS
    {
        return json_error(StatusCode::BAD_REQUEST, "text_too_long");
    }
    let subject = notification_subject(&state.config, &session.email);
    let Ok(prefs) = store.preferences(&subject).await else {
        return storage_error();
    };
    let Ok(_permit) = MANUAL_SLOTS.try_acquire() else {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    };
    let nodes = [TranslationNode {
        id: "text".to_owned(),
        text: req.text,
    }];
    let result = tokio::time::timeout(
        Duration::from_secs(35),
        translate_nodes(
            &state,
            google_client(),
            &subject,
            &prefs,
            prefs.provider,
            &nodes,
            &prefs.target_language,
        ),
    )
    .await;
    let translated = match result {
        Ok(Ok(mut translated)) if translated.len() == 1 => translated.remove(0).text,
        Ok(Ok(_)) => return json_error(StatusCode::BAD_GATEWAY, "invalid_response"),
        Ok(Err(error)) => {
            let status = match error.code {
                "empty_text" | "invalid_request" | "text_too_long" => StatusCode::BAD_REQUEST,
                "rate_limited" | "provider_limit" => StatusCode::TOO_MANY_REQUESTS,
                "missing_configuration" | "integration_disabled" | "settings_changed" => {
                    StatusCode::CONFLICT
                }
                "storage_error" => StatusCode::SERVICE_UNAVAILABLE,
                _ => StatusCode::BAD_GATEWAY,
            };
            return json_error(status, error.code);
        }
        Err(_) => return json_error(StatusCode::BAD_GATEWAY, "provider_unavailable"),
    };
    if translated.trim().is_empty() || translated.len() > 131_072 {
        return json_error(StatusCode::BAD_GATEWAY, "invalid_response");
    }
    let Ok(current) = store.preferences(&subject).await else {
        return storage_error();
    };
    if current.provider != prefs.provider
        || current.target_language != prefs.target_language
        || current.ai_provider_id != prefs.ai_provider_id
        || current.ai_model_id != prefs.ai_model_id
    {
        return json_error(StatusCode::CONFLICT, "settings_changed");
    }
    json_ok(
        StatusCode::OK,
        &TextTranslationResponse {
            translated_text: translated,
            target_language: prefs.target_language,
            provider: prefs.provider,
        },
    )
}
