use crate::{
    auth::resolve_allowed_origin, integration_settings::SavedZernioSettings, state::AppState,
};
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use getrich_db::integration_settings::Provider;
use getrich_integrations::zernio::valid_zernio_id;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use std::sync::Arc;

pub(super) const WEBHOOK_PATH: &str = "/webhooks/zernio";
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_CLOCK_SKEW_SECS: u64 = 300;

pub(super) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route(WEBHOOK_PATH, post(receive))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

fn signing_key(secret: &str) -> Option<Vec<u8>> {
    if let Some(encoded) = secret.strip_prefix("whsec_") {
        return STANDARD
            .decode(encoded)
            .or_else(|_| STANDARD_NO_PAD.decode(encoded))
            .ok()
            .filter(|key| (16..=256).contains(&key.len()));
    }
    // Zernio also supports a custom literal secret. Refuse short or non-printable values.
    ((24..=256).contains(&secret.len()) && secret.bytes().all(|byte| (0x21..=0x7e).contains(&byte)))
        .then(|| secret.as_bytes().to_vec())
}

pub(super) fn valid_secret(secret: &str) -> bool {
    signing_key(secret).is_some()
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let value = values.next()?.to_str().ok()?;
    (values.next().is_none()).then_some(value)
}

fn verified_id<'a>(headers: &'a HeaderMap, body: &[u8], key: &[u8], now: i64) -> Option<&'a str> {
    let id = single_header(headers, "webhook-id").filter(|id| valid_zernio_id(id))?;
    let time = single_header(headers, "webhook-timestamp")?;
    if time.is_empty() || time.len() > 18 || !time.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if time.parse::<i64>().ok()?.abs_diff(now) > MAX_CLOCK_SKEW_SECS {
        return None;
    }
    let signatures = single_header(headers, "webhook-signature").filter(|s| s.len() <= 1024)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(id.as_bytes());
    mac.update(b".");
    mac.update(time.as_bytes());
    mac.update(b".");
    mac.update(body);
    signatures
        .split_ascii_whitespace()
        .any(|value| {
            value
                .strip_prefix("v1,")
                .and_then(|v| STANDARD.decode(v).ok())
                .is_some_and(|signature| mac.clone().verify_slice(&signature).is_ok())
        })
        .then_some(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    api_version: u8,
    #[serde(default)]
    test: bool,
    data: Option<EventData>,
}

#[derive(Deserialize)]
struct EventData {
    object: Option<MessageScope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageScope {
    account_id: String,
    platform: Option<String>,
}

pub(super) fn message_event(kind: &str) -> bool {
    matches!(
        kind,
        "message.received"
            | "message.sent"
            | "message.delivered"
            | "message.read"
            | "message.failed"
            | "message.edited"
            | "message.deleted"
            | "message.played"
            | "message.held"
    )
}

async fn receive(State(state): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    receive_event(state, headers, body).await.into_response()
}

async fn receive_event(state: Arc<AppState>, headers: HeaderMap, body: Bytes) -> StatusCode {
    if resolve_allowed_origin(&headers, &state.config).is_none() {
        return StatusCode::FORBIDDEN;
    }
    if !super::is_json_content_type(&headers) {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE;
    }
    let Some(admin) = state.integrations.as_ref() else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let (revision, saved) = match admin
        .store
        .read::<SavedZernioSettings>(Provider::Zernio)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return StatusCode::UNAUTHORIZED,
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE,
    };
    if !saved.enabled {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let Some(key) = saved.webhook_secret.as_deref().and_then(signing_key) else {
        return StatusCode::UNAUTHORIZED;
    };
    let Some(generation) = saved.webhook_generation else {
        return StatusCode::UNAUTHORIZED;
    };
    let Some(id) = verified_id(&headers, &body, &key, chrono::Utc::now().timestamp()) else {
        return StatusCode::UNAUTHORIZED;
    };
    let Ok(event) = serde_json::from_slice::<Event>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if event.api_version != 2 || event.id != id {
        return StatusCode::BAD_REQUEST;
    }
    let account_id = if event.kind == "webhook.test" || (event.test && message_event(&event.kind)) {
        None
    } else if message_event(&event.kind) {
        let Some(object) = event.data.and_then(|data| data.object) else {
            return StatusCode::BAD_REQUEST;
        };
        let Some(bound) = saved
            .inbox_accounts
            .iter()
            .find(|a| a.id == object.account_id)
        else {
            return StatusCode::NO_CONTENT;
        };
        if object.platform.as_deref().is_some_and(|p| {
            !getrich_integrations::zernio::matches_inbox_platform(bound.channel, p)
        }) {
            return StatusCode::NO_CONTENT;
        }
        Some(object.account_id)
    } else {
        return StatusCode::NO_CONTENT;
    };
    match admin
        .store
        .record_social_inbox_receipt(revision, generation, id, account_id.as_deref())
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}
