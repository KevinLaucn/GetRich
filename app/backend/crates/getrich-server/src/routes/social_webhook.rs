use crate::{
    auth::resolve_allowed_origin,
    chat::inbound::{InboundSource, apply_received_event},
    integration_settings::SavedZernioSettings,
    state::AppState,
};
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use getrich_core::chat::NormalizedWebhookEventKind;
use getrich_db::integration_settings::Provider;
use getrich_integrations::zernio::webhook::{
    parse_webhook_event, signing_key, valid_secret as zernio_valid_secret, verify_webhook_signature,
};
use std::sync::Arc;

pub(super) const WEBHOOK_PATH: &str = "/webhooks/zernio";
const MAX_BODY_BYTES: usize = 1024 * 1024;

pub(super) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route(WEBHOOK_PATH, post(receive))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

pub(super) fn valid_secret(secret: &str) -> bool {
    zernio_valid_secret(secret)
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let value = values.next()?.to_str().ok()?;
    (values.next().is_none()).then_some(value)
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
    // 验签严格基于未解析的原始请求体，防止 JSON 重序列化破坏签名。
    let Some(id) = verify_webhook_signature(
        single_header(&headers, "webhook-id"),
        single_header(&headers, "webhook-timestamp"),
        single_header(&headers, "webhook-signature"),
        &body,
        &key,
        chrono::Utc::now().timestamp(),
    ) else {
        return StatusCode::UNAUTHORIZED;
    };
    let event = match parse_webhook_event(&body, id) {
        Ok(Some(event)) => event,
        Ok(None) => return StatusCode::NO_CONTENT,
        Err(_) => return StatusCode::BAD_REQUEST,
    };

    let (account_id, binding) = match event.kind {
        NormalizedWebhookEventKind::WebhookTest => (None, None),
        _ => {
            let Some(ref raw_account_id) = event.provider_account_id else {
                return StatusCode::BAD_REQUEST;
            };
            let Some(bound) = saved
                .inbox_accounts
                .iter()
                .find(|a| a.id == *raw_account_id)
            else {
                return StatusCode::NO_CONTENT;
            };
            if !saved.effective_channel_enabled(bound.channel) {
                return StatusCode::NO_CONTENT;
            }
            let channel = match bound.channel {
                getrich_core::contracts::SocialInboxChannel::Instagram => "instagram",
                getrich_core::contracts::SocialInboxChannel::Facebook => "facebook",
                getrich_core::contracts::SocialInboxChannel::Whatsapp => "whatsapp",
            };
            if event.channel.is_some_and(|ch| ch.as_str() != channel) {
                return StatusCode::NO_CONTENT;
            }
            (Some(raw_account_id.clone()), Some((bound, channel)))
        }
    };

    // The settings revision, legacy receipt and durable notification must be
    // committed together. A rotated configuration is retried/revalidated rather
    // than letting an earlier signature enqueue notices against a new owner.
    let Ok(mut tx) = admin.store.pool().begin().await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    let current = sqlx::query_scalar::<_, uuid::Uuid>(
        "SELECT revision FROM facai.integration_settings WHERE provider='zernio' AND revision=$1 FOR SHARE",
    ).bind(revision).fetch_optional(&mut *tx).await;
    if !matches!(current, Ok(Some(_))) {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let Ok(receipt) = sqlx::query(
        "INSERT INTO facai.social_inbox_webhook_receipts (hook_generation,event_id,account_id)
         VALUES ($1,$2,$3) ON CONFLICT (hook_generation,event_id) DO NOTHING",
    )
    .bind(generation)
    .bind(id)
    .bind(account_id.as_deref())
    .execute(&mut *tx)
    .await
    else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    // Read the migrated projection only when it exists. The authenticated,
    // revision-locked Zernio settings above remain authoritative even before
    // a legacy account has been projected into chat_connections.
    let connection = if let Some(account_id) = account_id.as_deref() {
        match sqlx::query_as::<_, (uuid::Uuid, uuid::Uuid, uuid::Uuid)>(
            "SELECT c.workspace_id,c.connection_id,c.auth_generation FROM facai.chat_connections c
             JOIN facai.workspaces w ON w.id=c.workspace_id AND w.slug='studio'
             WHERE c.provider='zernio' AND c.provider_integration_ref='zernio'
               AND c.provider_account_id=$1 AND c.enabled AND c.authorization_state='authorized'
               AND c.connection_state='connected'
             FOR SHARE OF c",
        )
        .bind(account_id)
        .fetch_optional(&mut *tx)
        .await
        {
            Ok(value) => value,
            Err(_) => return StatusCode::SERVICE_UNAVAILABLE,
        }
    } else {
        None
    };
    // Keep the original v2 receipt namespace across upgrades. Only the winning
    // transaction may project an event or enqueue its legacy notification.
    if receipt.rows_affected() == 1
        && let Some((account, channel)) = binding
        && apply_received_event(
            &state,
            &mut tx,
            &event,
            InboundSource::Zernio {
                account,
                channel,
                revision,
                projection: connection,
            },
        )
        .await
        .is_err()
    {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    if tx.commit().await.is_err() {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    if let Some((workspace_id, connection_id, _)) = connection {
        crate::chat::inbound::finish_inbound_connections(&state, [(workspace_id, connection_id)])
            .await;
    } else if let Some(notifications) = state.notifications.as_ref() {
        let _ = notifications.store.job_queue().notify_due().await;
    }
    StatusCode::NO_CONTENT
}
