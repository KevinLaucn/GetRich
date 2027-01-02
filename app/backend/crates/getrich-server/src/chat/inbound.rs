use super::service::ChatCoreService;
use crate::state::{AppState, notification_subject, push_encryption_workspace};
use getrich_core::chat::{
    ChannelConnection, ChatChannel, ChatProviderKind, NormalizedWebhookEvent,
    NormalizedWebhookEventKind,
};
use getrich_core::contracts::SocialInboxAccount;
use getrich_db::chat::ChatWebhookReceiptStore;
use getrich_db::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("chat inbound event could not be committed")]
pub struct InboundEventError;

fn conversation_notice(conn: &ChannelConnection, thread: &str, mid: &str) -> String {
    format!(
        "chat:{}:{}:{thread}:{mid}",
        conn.workspace_id, conn.connection_id
    )
}

fn notice_id(key: &str) -> String {
    hex::encode(Sha256::digest(key.as_bytes()))[..32].to_owned()
}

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
    if inserted {
        if getrich_db::chat::instagram::applies(conn) {
            let crypto = state.crypto.as_ref().ok_or(InboundEventError)?;
            let current = getrich_db::chat::instagram::save_event(tx, crypto, conn, event)
                .await
                .map_err(|_| InboundEventError)?;
            if !current {
                return Ok(());
            }
            if event.kind == NormalizedWebhookEventKind::MessageDeleted
                && let (Some(thread), Some(mid)) =
                    (&event.external_thread_key, &event.external_message_id)
            {
                // Keep delivery deduplication, but never serve the withdrawn
                // text from a still-pending notification.
                sqlx::query(
                    "UPDATE facai.notification_events SET preview_snippet=NULL
                    WHERE event_key=$1 AND kind='chat_message' AND source_account_id=$2",
                )
                .bind(notice_id(&conversation_notice(conn, thread, mid)))
                .bind(conn.connection_id.to_string())
                .execute(&mut **tx)
                .await
                .map_err(|_| InboundEventError)?;
            }
        }
        if super::whatsapp::is_cloud(conn)
            && event.kind == NormalizedWebhookEventKind::MessageReceived
            && !getrich_db::chat::whatsapp::record_inbound(tx, conn, event)
                .await
                .map_err(|_| InboundEventError)?
        {
            return Ok(());
        }
        apply_received_event(state, tx, event, InboundSource::Connection(conn)).await?;
        if super::whatsapp::is_cloud(conn)
            && matches!(
                event.kind,
                NormalizedWebhookEventKind::MessageDeliveryUpdated(_)
            )
            && let (Some(peer), Some(mid)) = (
                event.external_thread_key.as_deref(),
                event.external_message_id.as_deref(),
            )
        {
            getrich_db::chat::whatsapp::project_status(tx, conn, peer, mid)
                .await
                .map_err(|_| InboundEventError)?;
        }
    }
    Ok(())
}

pub(crate) enum InboundSource<'a> {
    Connection(&'a ChannelConnection),
    // A signed legacy account can still receive callbacks while its startup
    // projection is being reconciled. Preserve its old link and dedupe key.
    Zernio {
        account: &'a SocialInboxAccount,
        channel: &'static str,
        revision: Uuid,
        projection: Option<(Uuid, Uuid, Uuid)>,
    },
}

/// The caller owns signature, binding, revision lock and the unique receipt.
/// Receipt, message state, unread projection and notification commit together.
pub(crate) async fn apply_received_event(
    state: &AppState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    event: &NormalizedWebhookEvent,
    source: InboundSource<'_>,
) -> Result<(), InboundEventError> {
    let remote = match &source {
        InboundSource::Connection(conn)
            if conn.provider == getrich_core::chat::ChatProviderKind::NativeWebsite =>
        {
            None
        }
        InboundSource::Connection(conn) => {
            Some((conn.workspace_id, conn.connection_id, conn.auth_generation))
        }
        InboundSource::Zernio { projection, .. } => *projection,
    };
    let notify = match remote {
        Some((workspace, connection, generation)) => {
            getrich_db::chat::changes::apply_event(tx, workspace, connection, generation, event)
                .await
                .map_err(|_| InboundEventError)?
        }
        // Native writes already include the message, unread count and revision.
        None => event.kind == NormalizedWebhookEventKind::MessageReceived,
    };
    if let (Some(scope), Some(thread), Some(mid), Some(data)) = (
        remote,
        event.external_thread_key.as_deref(),
        event.external_message_id.as_deref(),
        event.interaction.as_ref(),
    ) && (notify
        || matches!(
            event.kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(
                getrich_core::chat::MessageDeliveryStatus::Sent
            )
        ))
    {
        let sealed =
            super::interaction::seal(state, scope, thread, data).map_err(|_| InboundEventError)?;
        getrich_db::chat::changes::store_interaction(tx, scope, thread, mid, &sealed, false)
            .await
            .map_err(|_| InboundEventError)?;
    }
    if (notify
        || matches!(
            event.kind,
            NormalizedWebhookEventKind::MessageDeliveryUpdated(
                getrich_core::chat::MessageDeliveryStatus::Sent
            )
        ))
        && let Some(scope) = remote
        && !event.attachments.is_empty()
    {
        super::media::remember_inbound(state, tx, scope, event)
            .await
            .map_err(|_| InboundEventError)?;
    }
    if !notify || (state.notifications.is_none() && state.tasks.is_none()) {
        return Ok(());
    }
    let Some(admin_email) = state
        .sessions
        .as_deref()
        .and_then(|s| s.super_admin_email())
    else {
        return Ok(());
    };
    let mid = event
        .external_message_id
        .as_deref()
        .unwrap_or(&event.event_id);
    let thread = event.external_thread_key.as_deref();
    let target_type = if thread.is_some() {
        "chat_conversation"
    } else {
        "chat_inbox"
    }
    .to_owned();
    let workspace = match &source {
        InboundSource::Connection(conn) => Some(conn.workspace_id),
        InboundSource::Zernio { projection, .. } => projection.map(|p| p.0),
    };
    let (key, source_account_id, title, channel_str, target_payload) = match source {
        InboundSource::Connection(conn) => {
            let channel = conn.channel.as_str();
            let mut target = serde_json::json!({
                "connectionId":conn.connection_id, "authGeneration":conn.auth_generation, "channel":channel,
            });
            if let Some(thread) = thread {
                target["accountId"] = serde_json::json!(conn.provider_account_id);
                target["conversationId"] = serde_json::json!(thread);
                target["provider"] = serde_json::json!(conn.provider.as_str());
            }
            (
                conversation_notice(conn, thread.unwrap_or(""), mid),
                conn.connection_id.to_string(),
                &conn.display_name,
                channel,
                target,
            )
        }
        InboundSource::Zernio {
            account,
            channel,
            revision,
            projection,
        } => {
            let mut target = serde_json::json!({"channel":channel,"accountId":account.id});
            if let Some(thread) = thread {
                target["conversationId"] = serde_json::json!(thread);
            }
            target["zernioFence"] = match projection {
                Some((_, connection, generation)) => serde_json::json!({
                    "revision":revision, "connectionId":connection, "authGeneration":generation
                }),
                None => serde_json::json!({"revision":revision}),
            };
            (
                format!("chat:{}:{mid}", account.id),
                account.id.clone(),
                &account.label,
                channel,
                target,
            )
        }
    };
    let event_key = notice_id(&key);
    let notif = NewNotificationEvent {
        event_key,
        kind: "chat_message".to_owned(),
        workspace_scope: push_encryption_workspace(&state.config).to_owned(),
        recipient_subject: notification_subject(&state.config, admin_email),
        source_account_id,
        channel: Some(channel_str.to_owned()),
        target_type,
        target_payload,
        sender_label: event
            .sender_name
            .as_deref()
            .map(|text| text.chars().filter(|c| *c != '\0').take(120).collect()),
        title_label: Some(title.clone()),
        preview_snippet: event
            .message_preview
            .as_deref()
            .map(|text| match (event.provider, event.channel) {
                (ChatProviderKind::Meta, Some(ChatChannel::Instagram)) => text.trim(),
                _ => text,
            })
            .filter(|text| !text.trim().is_empty())
            .map(|text| text.chars().filter(|c| *c != '\0').take(240).collect())
            .or_else(|| (!event.attachments.is_empty()).then(|| "[附件]".into())),
    };
    if state.tasks.is_some() && event.kind == NormalizedWebhookEventKind::MessageReceived {
        let received = event
            .event_ms
            .and_then(chrono::DateTime::from_timestamp_millis)
            .unwrap_or_else(chrono::Utc::now);
        let data = serde_json::json!({
            "name":notif.sender_label.as_deref().unwrap_or_default(),
            "text":notif.preview_snippet.as_deref().unwrap_or_default(),
            "sourceAccountId":notif.target_payload["zernioFence"]["connectionId"].as_str().unwrap_or(&notif.source_account_id)
        });
        getrich_db::routines::stage_chat(
            tx,
            workspace,
            admin_email,
            &notif.event_key,
            received,
            data,
            &notif.target_payload,
        )
        .await
        .map_err(|_| InboundEventError)?;
    }
    if state.notifications.is_none() {
        return Ok(());
    }
    UnifiedNotificationStore::enqueue_event_within_tx(tx, &notif)
        .await
        .map_err(|_| InboundEventError)?;
    Ok(())
}
