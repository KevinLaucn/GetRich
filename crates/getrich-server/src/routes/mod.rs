pub mod account;
pub mod mail;
pub mod nylas;
pub mod static_spa;

use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use getrich_core::contracts::ApiErrorResponse;
use std::sync::Arc;

use crate::state::AppState;

pub fn json_ok<T: serde::Serialize>(status: StatusCode, payload: &T) -> Response {
    let mut res = (status, Json(payload)).into_response();
    apply_api_headers(res.headers_mut());
    res
}

pub fn json_error(status: StatusCode, error: &str) -> Response {
    let mut res = (status, Json(ApiErrorResponse::new(error))).into_response();
    apply_api_headers(res.headers_mut());
    res
}

pub fn json_error_retry_after(status: StatusCode, error: &str, retry_after: u64) -> Response {
    let mut res = (
        status,
        Json(ApiErrorResponse::with_retry_after(error, retry_after)),
    )
        .into_response();
    apply_api_headers(res.headers_mut());
    if let Ok(val) = HeaderValue::from_str(&retry_after.to_string()) {
        res.headers_mut().insert(header::RETRY_AFTER, val);
    }
    res
}

pub fn apply_api_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

pub fn is_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false)
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let account_enabled = state.sessions.as_ref().is_some_and(|s| s.is_configured());
    let nylas_enabled = state.config.is_nylas_enabled() || state.nylas.is_some();
    let mut router = Router::new();

    if account_enabled {
        router = router
            // Account & Integrations
            .route("/api/account/session", get(account::get_session))
            .route("/api/account/login", post(account::post_login))
            .route("/api/account/logout", post(account::post_logout))
            .route(
                "/api/account/mail-preferences",
                get(account::get_preferences).patch(account::patch_preferences),
            )
            .route(
                "/api/account/integrations/zernio/status",
                get(account::get_zernio_status),
            )
            .route(
                "/api/account/integrations/frankfurter",
                get(account::get_frankfurter).patch(account::patch_frankfurter),
            )
            .route(
                "/api/account/integrations/frankfurter/test",
                post(account::post_frankfurter_test),
            )
            .route(
                "/api/account/mail-push",
                get(account::get_push_status)
                    .post(account::post_push_subscribe)
                    .delete(account::delete_push),
            )
            .route("/api/account/mail-push/test", post(account::post_push_test))
            .route(
                "/api/account/mail-push/foreground/ack",
                post(account::post_push_ack),
            )
            .route(
                "/api/account/mail-push/foreground",
                get(account::get_push_foreground),
            );
    }

    if nylas_enabled {
        router = router
            // Nylas setup & OAuth
            .route("/api/integrations/nylas/status", get(nylas::get_status))
            .route("/api/integrations/nylas/test", post(nylas::post_test))
            .route("/api/integrations/nylas/save", post(nylas::post_save))
            .route(
                "/api/integrations/nylas/authorize",
                post(nylas::post_authorize),
            )
            .route("/api/integrations/nylas/callback", get(nylas::get_callback))
            // Mail API
            .route(
                "/api/integrations/nylas/mail/accounts",
                get(mail::get_accounts),
            )
            .route(
                "/api/integrations/nylas/mail/contact-picture",
                get(mail::get_contact_picture),
            )
            .route("/api/integrations/nylas/mail/inbox", get(mail::get_inbox))
            .route("/api/integrations/nylas/mail/thread", get(mail::get_thread))
            .route(
                "/api/integrations/nylas/mail/thread-route",
                get(mail::get_thread_route),
            )
            .route(
                "/api/integrations/nylas/mail/message",
                get(mail::get_message),
            )
            .route(
                "/api/integrations/nylas/mail/inline-image",
                get(mail::get_inline_image),
            )
            .route(
                "/api/integrations/nylas/mail/raw-message",
                get(mail::get_raw_message),
            )
            .route(
                "/api/integrations/nylas/mail/attachment",
                get(mail::get_attachment),
            )
            .route(
                "/api/integrations/nylas/mail/unread-count",
                get(mail::get_unread_count),
            )
            .route(
                "/api/integrations/nylas/mail/total-count",
                get(mail::get_total_count),
            )
            .route(
                "/api/integrations/nylas/mail/notification-preview",
                get(mail::get_notification_preview),
            )
            .route(
                "/api/integrations/nylas/mail/sync-status",
                get(mail::get_sync_status),
            )
            .route(
                "/api/integrations/nylas/mail/sync-retry",
                post(mail::post_sync_retry),
            )
            .route(
                "/api/integrations/nylas/mail/resync",
                post(mail::post_resync),
            )
            .route(
                "/api/integrations/nylas/mail/connection-check",
                get(mail::get_connection_check),
            )
            .route(
                "/api/integrations/nylas/mail/connection-details",
                get(mail::get_connection_details),
            )
            .route(
                "/api/integrations/nylas/mail/connection-test",
                get(mail::get_connection_test),
            )
            .route(
                "/api/integrations/nylas/mail/webhook-status",
                get(mail::get_webhook_status),
            )
            .route(
                "/api/integrations/nylas/mail/aliases",
                get(mail::get_aliases),
            )
            .route(
                "/api/integrations/nylas/mail/unread",
                post(mail::post_unread),
            )
            .route(
                "/api/integrations/nylas/mail/archive",
                post(mail::post_archive),
            )
            .route("/api/integrations/nylas/mail/spam", post(mail::post_spam))
            .route("/api/integrations/nylas/mail/trash", post(mail::post_trash))
            .route("/api/integrations/nylas/mail/send", post(mail::post_send))
            .route(
                "/api/integrations/nylas/mail/sender-name",
                post(mail::post_sender_name),
            )
            .route(
                "/api/integrations/nylas/mail/signature",
                post(mail::post_signature),
            )
            .route(
                "/api/integrations/nylas/mail/sender-defaults",
                post(mail::post_sender_defaults),
            )
            .route(
                "/api/integrations/nylas/mail/disconnect",
                post(mail::post_disconnect),
            );
    }

    router
        // Fallback: API 404 or SPA/Static
        .fallback(static_spa::handle_request)
        .with_state(state)
}
