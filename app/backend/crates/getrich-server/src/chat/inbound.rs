use super::service::ChatCoreService;
use crate::state::{AppState, notification_subject, push_encryption_workspace};
use getrich_core::chat::{ChannelConnection, NormalizedWebhookEvent, NormalizedWebhookEventKind};
use getrich_db::chat::ChatWebhookReceiptStore;
use getrich_db::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("chat inbound event could not be committed")]
pub struct InboundEventError;

/// 统一 Webhook 规范化事件处理器。
///
/// 职责边界：
/// - 厂商验签与原始 JSON 解析在 `getrich-integrations` 完成；
/// - 回执与通知入队同一事务提交；失败返回上游重试。
/// - 提交后失效对应连接缓存，重复事件可再次执行幂等失效。
pub async fn process_normalized_events(
    state: &AppState,
    provider_tag: &str,
    hook_generation: Uuid,
    settings_revision: Option<Uuid>,
    may_promote_connection: bool,
    connections: &[ChannelConnection],
    events: Vec<NormalizedWebhookEvent>,
) -> Result<(), InboundEventError> {
    let admin = state.integrations.as_ref().ok_or(InboundEventError)?;

    let mut committed = BTreeSet::new();
    for event in events {
        let Some(ref provider_account_id) = event.provider_account_id else {
            continue;
        };
        let Some(conn) = connections.iter().find(|c| {
            c.enabled
                && c.provider == event.provider
                && c.provider_integration_ref == provider_tag
                && event.channel.is_none_or(|channel| channel == c.channel)
                && (c.provider_account_id == *provider_account_id
                    || c.native_account_ref.as_deref() == Some(provider_account_id.as_str()))
        }) else {
            continue;
        };

        // Keep each provider event in its own transaction, but coalesce only
        // already committed connection invalidations and queue wakeups. If a
        // later event cannot commit, flush earlier successful peers before retry.
        let result = async {
            let mut tx = admin.store.pool().begin().await.map_err(|_| InboundEventError)?;
            if let Some(revision) = settings_revision {
                let current = sqlx::query_scalar::<_, Uuid>(
                    "SELECT revision FROM facai.integration_settings WHERE provider=$1 AND revision=$2 FOR SHARE",
                ).bind(provider_tag).bind(revision).fetch_optional(&mut *tx).await.map_err(|_| InboundEventError)?;
                if current.is_none() { return Err(InboundEventError); }
            }
            process_event_within_tx(state, &mut tx, provider_tag, hook_generation, may_promote_connection, conn, &event).await?;
            tx.commit().await.map_err(|_| InboundEventError)
        }.await;
        if let Err(error) = result {
            finish_inbound_connections(state, committed).await;
            return Err(error);
        }
        committed.insert((conn.workspace_id, conn.connection_id));
    }
    finish_inbound_connections(state, committed).await;
    Ok(())
}

/// Native messages already persist inside a transaction. Keep receipt and
/// notification in it as well, rather than depend on the visitor retrying a crash.
pub async fn process_native_event_within_tx(
    state: &AppState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    conn: &ChannelConnection,
    event: NormalizedWebhookEvent,
) -> Result<(), InboundEventError> {
    if conn.provider != getrich_core::chat::ChatProviderKind::NativeWebsite
        || conn.provider != event.provider
        || event.channel != Some(conn.channel)
        || event.provider_account_id.as_deref() != Some(conn.provider_account_id.as_str())
    {
        return Err(InboundEventError);
    }
    process_event_within_tx(
        state,
        tx,
        "native_website",
        conn.auth_generation,
        false,
        conn,
        &event,
    )
    .await
}

pub async fn finish_inbound_event(state: &AppState, conn: &ChannelConnection) {
    finish_inbound_connections(state, [(conn.workspace_id, conn.connection_id)]).await;
}

pub async fn finish_inbound_connections(
    state: &AppState,
    connections: impl IntoIterator<Item = (Uuid, Uuid)>,
) {
    let connections = connections.into_iter().collect::<BTreeSet<_>>();
    if connections.is_empty() {
        return;
    }
    let service = ChatCoreService::new(state);
    for (workspace_id, connection_id) in connections {
        service
            .invalidate_connection_cache(workspace_id, connection_id)
            .await;
    }
    if let Some(notifications) = state.notifications.as_ref() {
        let _ = notifications.store.job_queue().notify_due().await;
    }
}

async fn process_event_within_tx(
    state: &AppState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    provider_tag: &str,
    hook_generation: Uuid,
    may_promote_connection: bool,
    conn: &ChannelConnection,
    event: &NormalizedWebhookEvent,
) -> Result<(), InboundEventError> {
    // A signed event routed through the exact verified Meta configuration
    // is evidence that this bound subscription is functioning. Promote only
    // the pending verification state, leaving identity/credential revisions intact.
    if may_promote_connection
        && conn.provider == getrich_core::chat::ChatProviderKind::Meta
        && conn.connection_state == getrich_core::chat::ConnectionState::PendingVerification
    {
        sqlx::query("UPDATE facai.chat_connections SET connection_state='connected', updated_at=now()
                     WHERE workspace_id=$1 AND connection_id=$2 AND enabled
                       AND auth_generation=$3 AND configuration_revision=$4
                       AND authorization_state='authorized' AND connection_state='pending_verification'")
            .bind(conn.workspace_id).bind(conn.connection_id).bind(conn.auth_generation)
            .bind(conn.configuration_revision).execute(&mut **tx).await.map_err(|_| InboundEventError)?;
    }
    let current = sqlx::query_scalar::<_, Uuid>(
        "SELECT connection_id FROM facai.chat_connections
             WHERE workspace_id=$1 AND connection_id=$2 AND enabled
               AND auth_generation=$3 AND configuration_revision=$4
               AND provider=$5 AND provider_integration_ref=$6
               AND ((authorization_state='authorized' AND connection_state IN ('connected','pending_verification'))
                    OR (provider='meta' AND authorization_state='expired'
                        AND connection_state<>'disabled'))
             FOR SHARE",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(conn.auth_generation)
    .bind(conn.configuration_revision)
    .bind(conn.provider.as_str())
    .bind(provider_tag)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| InboundEventError)?;
    if current.is_none() {
        return Err(InboundEventError);
    }
    let connection_key = format!("{}:{}", conn.connection_id, conn.auth_generation);
    let inserted = ChatWebhookReceiptStore::record_idempotent_within_tx(
        tx,
        conn.provider.as_str(),
        hook_generation,
        &event.event_id,
        Some(&connection_key),
    )
    .await
    .map_err(|_| InboundEventError)?;

    // Receipt and notification are committed together. Replays of a committed
    // receipt must not reconstruct a notice whose retention window elapsed.
    // The caller still invalidates the affected cache on every delivery.
    if inserted
        && event.kind == NormalizedWebhookEventKind::MessageReceived
        && let Some(admin_email) = state
            .sessions
            .as_deref()
            .and_then(|s| s.super_admin_email())
        && state.notifications.is_some()
    {
        let stable_msg_id = event
            .external_message_id
            .as_deref()
            .unwrap_or(&event.event_id);
        let event_key = hex::encode(Sha256::digest(
            format!(
                "chat:{}:{}:{}:{stable_msg_id}",
                conn.workspace_id,
                conn.connection_id,
                event.external_thread_key.as_deref().unwrap_or("")
            )
            .as_bytes(),
        ))[..32]
            .to_owned();
        let channel_str = conn.channel.as_str();
        let (target_type, target_payload) = match event.external_thread_key.as_deref() {
            Some(tid) => (
                "chat_conversation".to_owned(),
                serde_json::json!({
                    "connectionId": conn.connection_id,
                    "authGeneration": conn.auth_generation,
                    "accountId": conn.provider_account_id,
                    "conversationId": tid,
                    "provider": conn.provider.as_str(),
                    "channel": channel_str,
                }),
            ),
            None => (
                "chat_inbox".to_owned(),
                serde_json::json!({ "channel": channel_str, "connectionId": conn.connection_id, "authGeneration": conn.auth_generation }),
            ),
        };
        let notif = NewNotificationEvent {
            event_key,
            kind: "chat_message".to_owned(),
            workspace_scope: push_encryption_workspace(&state.config).to_owned(),
            recipient_subject: notification_subject(&state.config, admin_email),
            source_account_id: conn.connection_id.to_string(),
            channel: Some(channel_str.to_owned()),
            target_type,
            target_payload,
            sender_label: event
                .sender_name
                .as_deref()
                .map(|text| text.chars().filter(|c| *c != '\0').take(120).collect()),
            title_label: Some(conn.display_name.clone()),
            preview_snippet: event
                .message_preview
                .as_deref()
                .map(|text| text.chars().filter(|c| *c != '\0').take(240).collect()),
        };
        UnifiedNotificationStore::enqueue_event_within_tx(tx, &notif)
            .await
            .map_err(|_| InboundEventError)?;
    }
    Ok(())
}
