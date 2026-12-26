use crate::{
    auth::resolve_allowed_origin,
    integration_settings::SavedZernioSettings,
    state::{AppState, notification_subject, push_encryption_workspace},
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
use getrich_db::notifications::UnifiedNotificationStore;
use getrich_integrations::zernio::webhook::{
    parse_webhook_event, signing_key, valid_secret as zernio_valid_secret, verify_webhook_signature,
};
use sha2::{Digest, Sha256};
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

    let (account_id, inbound_notification) = match event.kind {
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
            if let Some(ch) = event.channel
                && ch.as_str()
                    != match bound.channel {
                        getrich_core::contracts::SocialInboxChannel::Instagram => "instagram",
                        getrich_core::contracts::SocialInboxChannel::Facebook => "facebook",
                        getrich_core::contracts::SocialInboxChannel::Whatsapp => "whatsapp",
                    }
            {
                return StatusCode::NO_CONTENT;
            }

            let notif = if event.kind == NormalizedWebhookEventKind::MessageReceived {
                state
                    .sessions
                    .as_deref()
                    .and_then(|s| s.super_admin_email())
                    .map(|admin_email| {
                        let stable_msg_id = event.external_message_id.as_deref().unwrap_or(id);
                        let event_key = hex::encode(Sha256::digest(
                            format!("chat:{}:{stable_msg_id}", bound.id).as_bytes(),
                        ))[..32]
                            .to_owned();
                        let channel_str = match bound.channel {
                            getrich_core::contracts::SocialInboxChannel::Instagram => "instagram",
                            getrich_core::contracts::SocialInboxChannel::Facebook => "facebook",
                            getrich_core::contracts::SocialInboxChannel::Whatsapp => "whatsapp",
                        };
                        let (target_type, target_payload) =
                            match event.external_thread_key.as_deref() {
                                Some(cid) => (
                                    "chat_conversation".to_owned(),
                                    serde_json::json!({
                                        "accountId": bound.id,
                                        "conversationId": cid,
                                        "channel": channel_str,
                                    }),
                                ),
                                None => (
                                    "chat_inbox".to_owned(),
                                    serde_json::json!({ "channel": channel_str }),
                                ),
                            };
                        getrich_db::notifications::NewNotificationEvent {
                            event_key,
                            kind: "chat_message".to_owned(),
                            workspace_scope: push_encryption_workspace(&state.config).to_owned(),
                            recipient_subject: notification_subject(&state.config, admin_email),
                            source_account_id: bound.id.clone(),
                            channel: Some(channel_str.to_owned()),
                            target_type,
                            target_payload,
                            sender_label: event.sender_name.clone(),
                            title_label: Some(bound.label.clone()),
                            preview_snippet: event.message_preview.clone(),
                        }
                    })
            } else {
                None
            };
            (Some(raw_account_id.clone()), notif)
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
    if sqlx::query(
        "INSERT INTO facai.social_inbox_webhook_receipts (hook_generation,event_id,account_id)
         VALUES ($1,$2,$3) ON CONFLICT (hook_generation,event_id) DO NOTHING",
    )
    .bind(generation)
    .bind(id)
    .bind(account_id.as_deref())
    .execute(&mut *tx)
    .await
    .is_err()
    {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    if let (Some(_), Some(event)) = (state.notifications.as_ref(), inbound_notification)
        && UnifiedNotificationStore::enqueue_event_within_tx(&mut tx, &event)
            .await
            .is_err()
    {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let connections = if let Some(account_id) = account_id.as_deref() {
        match sqlx::query_as::<_, (uuid::Uuid, uuid::Uuid)>(
            "SELECT workspace_id,connection_id FROM facai.chat_connections
             WHERE provider='zernio' AND provider_account_id=$1 AND enabled",
        )
        .bind(account_id)
        .fetch_all(&mut *tx)
        .await
        {
            Ok(value) => value,
            Err(_) => return StatusCode::SERVICE_UNAVAILABLE,
        }
    } else {
        Vec::new()
    };
    if tx.commit().await.is_err() {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let service = crate::chat::service::ChatCoreService::new(&state);
    for (workspace_id, connection_id) in connections {
        service
            .invalidate_connection_cache(workspace_id, connection_id)
            .await;
    }
    if let Some(notifications) = state.notifications.as_ref() {
        let _ = notifications.store.job_queue().notify_due().await;
    }
    StatusCode::NO_CONTENT
}
