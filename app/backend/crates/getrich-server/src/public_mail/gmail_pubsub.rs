use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use axum::routing::post;
use chrono::{DateTime, Utc};
use getrich_db::gmail::PostgresGmailStore;
use getrich_integrations::gmail::{
    GmailClient, GmailPushPayload, PubSubPushEnvelope, decode_base64url,
};
use std::sync::Arc;
use tokio::sync::watch;

use crate::integration_settings::SavedGmailSettings;

pub const GMAIL_PUBSUB_PATH: &str = "/webhooks/gmail/pubsub";
const MAX_PUBSUB_BYTES: usize = 512 * 1024;

pub struct GmailPubSubState {
    pub allowed_hosts: Option<Vec<String>>,
    pub settings: watch::Receiver<Option<SavedGmailSettings>>,
    pub override_origin: Option<String>,
    pub client: GmailClient,
    pub store: PostgresGmailStore,
}

fn plain_reply(status: StatusCode, text: &str) -> Response {
    let mut res = Response::new(Body::from(text.to_string()));
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if status == StatusCode::SERVICE_UNAVAILABLE {
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("15"));
    }
    res
}

async fn handle_pubsub_push(
    State(state): State<Arc<GmailPubSubState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !super::host_allowed(&headers, state.allowed_hosts.as_deref()) {
        return plain_reply(StatusCode::NOT_FOUND, "");
    }

    let snapshot = state.settings.borrow().clone();
    let Some(saved) = snapshot else {
        return plain_reply(StatusCode::NOT_FOUND, "");
    };

    let Some(expected_aud) = saved
        .pubsub_audience
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return plain_reply(StatusCode::UNAUTHORIZED, "pubsub_audience_not_configured");
    };
    let Some(expected_sub) = saved.full_subscription_name() else {
        return plain_reply(StatusCode::FORBIDDEN, "pubsub_subscription_not_configured");
    };
    let Some(expected_sa) = saved
        .pubsub_service_account_email
        .as_deref()
        .map(str::trim)
        .filter(|s| s.contains('@') && !s.contains(char::is_whitespace))
    else {
        return plain_reply(StatusCode::UNAUTHORIZED, "pubsub_sa_not_configured");
    };

    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            let (scheme, rest) = v.split_once(' ')?;
            if scheme.eq_ignore_ascii_case("bearer") {
                Some(rest.trim())
            } else {
                None
            }
        });
    let Some(bearer) = token.filter(|t| !t.is_empty()) else {
        return plain_reply(StatusCode::UNAUTHORIZED, "missing_bearer_token");
    };
    let settings = saved.settings(state.override_origin.clone());
    if let Err(err) = state
        .client
        .verify_pubsub_jwt(&settings, bearer, expected_aud, expected_sa)
        .await
    {
        return if err.is_auth_failure() {
            plain_reply(StatusCode::UNAUTHORIZED, "invalid_pubsub_jwt")
        } else {
            plain_reply(
                StatusCode::SERVICE_UNAVAILABLE,
                "pubsub_verification_unavailable",
            )
        };
    }

    let Ok(envelope) = serde_json::from_slice::<PubSubPushEnvelope>(&body) else {
        return plain_reply(StatusCode::BAD_REQUEST, "invalid_pubsub_envelope");
    };

    let actual_sub = envelope
        .subscription
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    if actual_sub.is_empty() || actual_sub != expected_sub {
        return plain_reply(StatusCode::FORBIDDEN, "subscription_mismatch");
    }

    let Some(decoded_bytes) = decode_base64url(&envelope.message.data) else {
        return plain_reply(StatusCode::BAD_REQUEST, "invalid_pubsub_data");
    };
    let Ok(payload) = serde_json::from_slice::<GmailPushPayload>(&decoded_bytes) else {
        return plain_reply(StatusCode::BAD_REQUEST, "invalid_gmail_push_payload");
    };

    let email = payload.email_address.trim().to_ascii_lowercase();
    let Some(history_id) = payload.history_id.filter(|id| *id > 0) else {
        return plain_reply(StatusCode::BAD_REQUEST, "missing_history_id");
    };
    if email.is_empty() || !email.contains('@') || envelope.message.message_id.trim().is_empty() {
        return plain_reply(StatusCode::BAD_REQUEST, "invalid_push_fields");
    }

    let Some(publish_time) = envelope
        .message
        .publish_time
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc))
    else {
        return plain_reply(StatusCode::BAD_REQUEST, "missing_or_invalid_publish_time");
    };
    // Only after signature, subscription and event validation. Disabled or
    // superseded settings must not enqueue; periodic History catch-up remains.
    if !saved.enabled
        || !saved.sync_enabled
        || !saved.pubsub_enabled
        || state.settings.borrow().as_ref() != Some(&saved)
    {
        return plain_reply(StatusCode::NO_CONTENT, "");
    }

    // Resolve/bind immutable identity, enqueue and update the observed target in
    // one transaction before ACK. Duplicate or old-binding delivery has no
    // side-effect on the current mailbox.
    // HMAC the validated configuration; never persist or log credentials.
    let Ok(config_json) = serde_json::to_string(&saved) else {
        return plain_reply(StatusCode::SERVICE_UNAVAILABLE, "verification_unavailable");
    };
    let config_fingerprint = state.store.pubsub_verification_key(&config_json);
    match state
        .store
        .enqueue_pubsub_notification_verified(
            &email,
            history_id,
            envelope.message.message_id.trim(),
            publish_time,
            &saved.client_id,
            &config_fingerprint,
        )
        .await
    {
        // Unknown/disconnected/rebound mailbox is an obsolete authenticated
        // delivery, not a reason for Pub/Sub to retry indefinitely.
        Ok(_) => plain_reply(StatusCode::NO_CONTENT, ""),
        Err(_) => plain_reply(StatusCode::SERVICE_UNAVAILABLE, "storage_unavailable"),
    }
}

pub fn router(state: Arc<GmailPubSubState>) -> Router {
    Router::new()
        .route(GMAIL_PUBSUB_PATH, post(handle_pubsub_push))
        .layer(DefaultBodyLimit::max(MAX_PUBSUB_BYTES))
        .with_state(state)
}
