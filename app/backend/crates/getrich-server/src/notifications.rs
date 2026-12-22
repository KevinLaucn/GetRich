use crate::config::AppConfig;
use crate::integration_settings::SavedNylasSettings;
use crate::state::{
    AppState, MailForegroundHub, PushRuntime, notification_subject, push_encryption_workspace,
};
use getrich_core::contracts::{
    MailAccountHealthSummary, NotificationDeliveryAdapter, NotificationDeliveryEndpoint,
    NotificationDeliveryOutcome, NotificationKind, NotificationTarget, SocialInboxChannel,
    WorkspaceNotificationEvent,
};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use getrich_core::navigation::mail_thread_path;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::notifications::{
    NOTIFICATION_JOB_TYPE, NewNotificationEvent, NotificationTargetDevice, StoredNotificationEvent,
    UnifiedNotificationStore,
};
use getrich_integrations::web_push::send_web_push_with_client;
use getrich_integrations::zernio::valid_zernio_id;
use serde_json::json;
use sqlx::postgres::PgListener;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

const POLL_INTERVAL: Duration = Duration::from_secs(30);
const PRUNE_INTERVAL: Duration = Duration::from_secs(3600);
const HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(120);
const LEASE_DURATION_MS: i64 = 120_000;

pub struct WebPushDeliveryAdapter {
    pub push: Arc<PushRuntime>,
}

impl NotificationDeliveryAdapter for WebPushDeliveryAdapter {
    fn deliver<'a>(
        &'a self,
        event: &'a WorkspaceNotificationEvent,
        endpoint: &'a NotificationDeliveryEndpoint,
    ) -> Pin<Box<dyn std::future::Future<Output = NotificationDeliveryOutcome> + Send + 'a>> {
        Box::pin(async move {
            let NotificationDeliveryEndpoint::WebPush { subscription, .. } = endpoint else {
                return NotificationDeliveryOutcome::Unsupported;
            };
            let body = event
                .subtitle
                .as_deref()
                .filter(|s| !s.is_empty())
                .map_or_else(
                    || event.description.clone(),
                    |sub| format!("{sub}\n{}", event.description),
                );
            let kind_tag = match event.kind {
                NotificationKind::MailNew => "mail",
                NotificationKind::ChatMessage => "chat",
                NotificationKind::TaskReminder => "task",
            };
            let payload = json!({
                "notificationId": event.id,
                "kind": kind_tag,
                "title": event.title,
                "body": body,
                "path": event.path,
                "tag": format!("{kind_tag}:{}", event.id),
                "topic": event.id,
                "channel": event.channel,
            });
            match send_web_push_with_client(
                &self.push.http_client,
                &self.push.vapid,
                subscription,
                &payload,
                Some(&event.id),
            )
            .await
            {
                "sent" => NotificationDeliveryOutcome::Sent,
                "gone" => NotificationDeliveryOutcome::Gone,
                _ => NotificationDeliveryOutcome::Retry,
            }
        })
    }
}

fn compact_text(value: Option<&str>, max_chars: usize) -> String {
    value
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn parse_channel(raw: Option<&str>) -> Option<SocialInboxChannel> {
    match raw? {
        "instagram" => Some(SocialInboxChannel::Instagram),
        "facebook" => Some(SocialInboxChannel::Facebook),
        "whatsapp" => Some(SocialInboxChannel::Whatsapp),
        _ => None,
    }
}

fn resolve_target_and_path(stored: &StoredNotificationEvent) -> (NotificationTarget, String) {
    if stored.event_key.starts_with("mail_health:") {
        let path = stored
            .target_payload
            .get("path")
            .and_then(|v| v.as_str())
            .filter(|p| p.starts_with('/'))
            .unwrap_or("/app/settings/mail")
            .to_owned();
        return (
            NotificationTarget::MailThread {
                thread_id: String::new(),
            },
            path,
        );
    }
    match stored.target_type.as_str() {
        "mail_thread" => {
            let thread_id = stored
                .target_payload
                .get("threadId")
                .and_then(|v| v.as_str())
                .filter(|id| Uuid::parse_str(id).is_ok())
                .unwrap_or_default()
                .to_owned();
            let path = mail_thread_path(&thread_id);
            (NotificationTarget::MailThread { thread_id }, path)
        }
        "chat_conversation" => {
            let account_id = stored
                .target_payload
                .get("accountId")
                .and_then(|v| v.as_str())
                .filter(|id| valid_zernio_id(id))
                .unwrap_or(&stored.source_account_id)
                .to_owned();
            let conversation_id = stored
                .target_payload
                .get("conversationId")
                .and_then(|v| v.as_str())
                .filter(|id| valid_zernio_id(id))
                .unwrap_or_default()
                .to_owned();
            let channel =
                parse_channel(stored.channel.as_deref()).unwrap_or(SocialInboxChannel::Whatsapp);
            if conversation_id.is_empty() {
                (
                    NotificationTarget::ChatInbox {
                        channel: Some(channel),
                    },
                    "/app/chat".to_owned(),
                )
            } else {
                let path = format!("/app/chat?conversation={account_id}:{conversation_id}");
                (
                    NotificationTarget::ChatConversation {
                        account_id,
                        conversation_id,
                        channel,
                    },
                    path,
                )
            }
        }
        "task_detail" => {
            let task_id = stored
                .target_payload
                .get("taskId")
                .and_then(|v| v.as_str())
                .filter(|id| Uuid::parse_str(id).is_ok())
                .unwrap_or_default()
                .to_owned();
            let path = if task_id.is_empty() {
                "/app/tasks".to_owned()
            } else {
                format!("/app/tasks?task={task_id}")
            };
            (NotificationTarget::TaskDetail { task_id }, path)
        }
        _ => {
            let channel = parse_channel(stored.channel.as_deref());
            (
                NotificationTarget::ChatInbox { channel },
                "/app/chat".to_owned(),
            )
        }
    }
}

fn generic_copy(kind: NotificationKind) -> (&'static str, &'static str) {
    match kind {
        NotificationKind::MailNew => ("收到新邮件", "您有一封新邮件。"),
        NotificationKind::ChatMessage => ("收到新私信", "您有一条新私信。"),
        NotificationKind::TaskReminder => ("任务提醒", "您有一条新的任务提醒。"),
    }
}

pub fn build_event_for_target(
    stored: &StoredNotificationEvent,
    allow_preview: bool,
) -> WorkspaceNotificationEvent {
    let kind = match stored.kind.as_str() {
        "mail_new" => NotificationKind::MailNew,
        "chat_message" => NotificationKind::ChatMessage,
        _ => NotificationKind::TaskReminder,
    };
    let (generic_title, generic_body) = generic_copy(kind);
    let (target, path) = resolve_target_and_path(stored);
    let channel = parse_channel(stored.channel.as_deref());

    let event_id = if stored.event_key.starts_with("mail_health:") {
        stored.id.simple().to_string()
    } else {
        stored.event_key.clone()
    };

    if !allow_preview {
        return WorkspaceNotificationEvent {
            id: event_id,
            receipt: Uuid::new_v4().to_string(),
            kind,
            workspace_scope: stored.workspace_scope.clone(),
            recipient: stored.recipient_subject.clone(),
            source_account_id: stored.source_account_id.clone(),
            channel,
            created_at: stored.created_at.clone(),
            title: generic_title.to_owned(),
            subtitle: None,
            description: generic_body.to_owned(),
            preview_redacted: true,
            target,
            path,
        };
    }

    let sender = compact_text(stored.sender_label.as_deref(), 120);
    let subtitle = compact_text(stored.title_label.as_deref(), 180);
    let snippet = compact_text(stored.preview_snippet.as_deref(), 240);

    WorkspaceNotificationEvent {
        id: event_id,
        receipt: Uuid::new_v4().to_string(),
        kind,
        workspace_scope: stored.workspace_scope.clone(),
        recipient: stored.recipient_subject.clone(),
        source_account_id: stored.source_account_id.clone(),
        channel,
        created_at: stored.created_at.clone(),
        title: if sender.is_empty() {
            generic_title.to_owned()
        } else {
            sender
        },
        subtitle: (!subtitle.is_empty()).then_some(subtitle),
        description: if snippet.is_empty() {
            generic_body.to_owned()
        } else {
            snippet
        },
        preview_redacted: false,
        target,
        path,
    }
}

fn target_allows_event(
    target: &NotificationTargetDevice,
    stored: &StoredNotificationEvent,
) -> bool {
    if target.quiet_now {
        return false;
    }
    if stored.event_key.starts_with("mail_health:") {
        return target.mail_notifications_enabled;
    }
    match stored.kind.as_str() {
        "mail_new" => {
            target.mail_notifications_enabled
                && (target.mail_notification_scope == "all"
                    || target.mail_notification_scope == stored.source_account_id)
        }
        "chat_message" => target.chat_notifications_enabled,
        "task_reminder" => target.task_notifications_enabled,
        _ => true,
    }
}

pub async fn deliver_stored_event(
    store: &UnifiedNotificationStore,
    foreground: &MailForegroundHub,
    config: &AppConfig,
    crypto: Option<&CredentialCrypto>,
    push: Option<&Arc<PushRuntime>>,
    stored: &StoredNotificationEvent,
    attempt: i16,
) -> Result<bool, getrich_db::pool::DbError> {
    let targets = store
        .list_pending_targets(stored.id, &stored.recipient_subject)
        .await?;
    let mut needs_retry = false;
    let adapter = push.map(|p| WebPushDeliveryAdapter {
        push: Arc::clone(p),
    });

    for target in targets {
        let device_str = target.device_id.to_string();
        if !target_allows_event(&target, stored) {
            store
                .record_delivery(stored.id, target.device_id, "suppressed", attempt, None)
                .await?;
            continue;
        }
        let payload = build_event_for_target(stored, target.mail_notification_preview);
        if foreground.offer_unified(&device_str, payload.clone()).await {
            store
                .record_delivery(
                    stored.id,
                    target.device_id,
                    "foreground_sent",
                    attempt,
                    None,
                )
                .await?;
            continue;
        }
        if !target.browser_notifications_enabled {
            store
                .record_delivery(stored.id, target.device_id, "suppressed", attempt, None)
                .await?;
            continue;
        }
        let (Some(adapter_ref), Some(crypto_ref)) = (adapter.as_ref(), crypto) else {
            store
                .record_delivery(
                    stored.id,
                    target.device_id,
                    "suppressed",
                    attempt,
                    Some("web_push_unconfigured"),
                )
                .await?;
            continue;
        };
        let ctx = EncryptionContext {
            purpose: "mail-web-push",
            workspace_id: push_encryption_workspace(config),
            record_id: &device_str,
        };
        let Ok(plain) = crypto_ref.decrypt(&target.encrypted_subscription, &ctx) else {
            let _ = store.remove_device(target.device_id).await;
            store
                .record_delivery(
                    stored.id,
                    target.device_id,
                    "gone",
                    attempt,
                    Some("subscription_scope_mismatch"),
                )
                .await?;
            continue;
        };
        let Ok(subscription) = serde_json::from_str(&plain) else {
            let _ = store.remove_device(target.device_id).await;
            store
                .record_delivery(
                    stored.id,
                    target.device_id,
                    "gone",
                    attempt,
                    Some("invalid_subscription"),
                )
                .await?;
            continue;
        };
        let endpoint = NotificationDeliveryEndpoint::WebPush {
            device_id: device_str,
            subscription,
        };
        match adapter_ref.deliver(&payload, &endpoint).await {
            NotificationDeliveryOutcome::Sent => {
                store
                    .record_delivery(stored.id, target.device_id, "push_sent", attempt, None)
                    .await?;
            }
            NotificationDeliveryOutcome::Gone => {
                let _ = store.remove_device(target.device_id).await;
                store
                    .record_delivery(
                        stored.id,
                        target.device_id,
                        "gone",
                        attempt,
                        Some("endpoint_gone"),
                    )
                    .await?;
            }
            NotificationDeliveryOutcome::Retry => {
                needs_retry = true;
                store
                    .record_delivery(
                        stored.id,
                        target.device_id,
                        "failed",
                        attempt,
                        Some("push_delivery_retry"),
                    )
                    .await?;
            }
            NotificationDeliveryOutcome::Unsupported => {
                store
                    .record_delivery(
                        stored.id,
                        target.device_id,
                        "suppressed",
                        attempt,
                        Some("unsupported_endpoint"),
                    )
                    .await?;
            }
        }
    }
    Ok(needs_retry)
}

async fn check_mail_health_alerts(
    store: &UnifiedNotificationStore,
    config: &AppConfig,
    archive: &MailArchiveStore,
    cfg: &SavedNylasSettings,
) {
    if !cfg.enabled || !cfg.sync_enabled {
        return;
    }
    let Some(admin_email) = config.admin_email.as_deref() else {
        return;
    };
    let settings = cfg.settings(None);
    let Ok(raw) = archive
        .health_summary(&settings.application_id, settings.region_str())
        .await
    else {
        return;
    };
    let accounts: Vec<MailAccountHealthSummary> = raw
        .get("accounts")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let send_unconfirmed = raw["sendUnconfirmed"].as_i64().unwrap_or(0);

    let bucket = chrono::Utc::now().timestamp() / 21_600;
    let workspace_scope = push_encryption_workspace(config).to_owned();
    let recipient_subject = notification_subject(config, admin_email);

    let mut alerts: Vec<(String, String, String, String)> = Vec::new();
    for account in &accounts {
        let label = if account.address.is_empty() {
            account.account_id.as_str()
        } else {
            account.address.as_str()
        };
        if !account.connected {
            alerts.push((
                format!("mail_health:disconnected:{}:{bucket}", account.account_id),
                account.account_id.clone(),
                format!("邮箱授权已断开：{label}"),
                "请前往系统设置重新授权邮箱，以免影响收发与同步。".to_owned(),
            ));
        } else if account.sync_state == "failed" {
            alerts.push((
                format!("mail_health:sync_failed:{}:{bucket}", account.account_id),
                account.account_id.clone(),
                format!("邮件同步异常：{label}"),
                account
                    .sync_error
                    .clone()
                    .unwrap_or_else(|| "邮件后台同步暂停，请检查邮箱连接状态。".to_owned()),
            ));
        }
    }
    if send_unconfirmed > 0 {
        alerts.push((
            format!("mail_health:send_issue:{bucket}"),
            "system".to_owned(),
            "存在待确认的发件任务".to_owned(),
            format!("当前有 {send_unconfirmed} 封已发邮件待确认状态。"),
        ));
    }

    for (event_key, source_account_id, title_label, preview_snippet) in alerts {
        let event = NewNotificationEvent {
            event_key,
            kind: "mail_new".to_owned(),
            workspace_scope: workspace_scope.clone(),
            recipient_subject: recipient_subject.clone(),
            source_account_id,
            channel: None,
            target_type: "mail_thread".to_owned(),
            target_payload: json!({ "path": "/app/settings/mail" }),
            sender_label: Some("邮件系统健康监控".to_owned()),
            title_label: Some(title_label),
            preview_snippet: Some(preview_snippet),
        };
        let _ = store.enqueue_event_tx(&event).await;
    }
}

pub fn start(state: &AppState, mut stop_rx: watch::Receiver<bool>) -> Option<JoinHandle<()>> {
    let runtime = Arc::clone(state.notifications.as_ref()?);
    let pool = state
        .nylas
        .as_ref()
        .and_then(|n| n.persisted.as_ref().map(|p| p.pool.clone()));
    let mail_archive = state.nylas.as_ref().and_then(|n| n.archive.clone());
    let nylas_settings = state
        .nylas
        .as_ref()
        .and_then(|n| n.persisted.as_ref().map(|p| p.settings.clone()));
    let config = state.config.clone();
    let crypto = state.crypto.clone();
    let push = state.push.clone();

    let infra = Arc::clone(&state.infra);
    let mut signals = if infra.client.mode().queue_enabled() {
        Some(infra.subscribe_signals())
    } else {
        None
    };

    Some(tokio::spawn(async move {
        let queue = runtime.store.job_queue();
        let channel = queue.notify_channel_name();
        let mut listener = if let Some(ref p) = pool {
            match PgListener::connect_with(p).await {
                Ok(mut l) => {
                    let _ = l.listen(&channel).await;
                    Some(l)
                }
                Err(_) => None,
            }
        } else {
            None
        };
        let mut pruned_at = Instant::now();
        let mut health_checked_at = Instant::now() - HEALTH_CHECK_INTERVAL;

        loop {
            loop {
                let claimed = match queue
                    .claim(&[NOTIFICATION_JOB_TYPE], LEASE_DURATION_MS)
                    .await
                {
                    Ok(Some(job)) => job,
                    Ok(None) => break,
                    Err(err) => {
                        tracing::warn!(error = ?err, "Notification worker failed to claim job");
                        break;
                    }
                };
                let lease_token = match claimed.lease_token {
                    Some(token) => token,
                    None => break,
                };
                let (status, error_code, retry_at): (
                    &str,
                    Option<&str>,
                    Option<chrono::DateTime<chrono::Utc>>,
                ) = match Uuid::parse_str(&claimed.subject_ref) {
                    Ok(event_id) => match runtime.store.read_event(event_id).await {
                        Ok(Some(stored)) => {
                            let attempt = i16::try_from(claimed.attempts).unwrap_or(i16::MAX);
                            match deliver_stored_event(
                                &runtime.store,
                                &runtime.foreground,
                                &config,
                                crypto.as_ref(),
                                push.as_ref(),
                                &stored,
                                attempt,
                            )
                            .await
                            {
                                Ok(true) => (
                                    "failed",
                                    Some("notification_retry"),
                                    Some(
                                        chrono::Utc::now()
                                            + chrono::Duration::seconds(
                                                30 * i64::from(claimed.attempts.max(1)),
                                            ),
                                    ),
                                ),
                                Ok(false) => ("succeeded", None, None),
                                Err(_) => (
                                    "failed",
                                    Some("notification_db_error"),
                                    Some(chrono::Utc::now() + chrono::Duration::seconds(30)),
                                ),
                            }
                        }
                        Ok(None) => ("succeeded", None, None),
                        Err(_) => (
                            "failed",
                            Some("notification_read_error"),
                            Some(chrono::Utc::now() + chrono::Duration::seconds(30)),
                        ),
                    },
                    Err(_) => ("failed", Some("invalid_notification_ref"), None),
                };
                let _ = queue
                    .finish(claimed.id, lease_token, status, error_code, retry_at)
                    .await;
            }

            if pruned_at.elapsed() >= PRUNE_INTERVAL {
                let _ = runtime.store.prune().await;
                pruned_at = Instant::now();
            }

            if health_checked_at.elapsed() >= HEALTH_CHECK_INTERVAL {
                if let (Some(archive), Some(settings_rx)) =
                    (mail_archive.as_ref(), nylas_settings.as_ref())
                {
                    let maybe_cfg = settings_rx.borrow().clone();
                    if let Some(cfg) = maybe_cfg {
                        check_mail_health_alerts(&runtime.store, &config, archive, &cfg).await;
                    }
                }
                health_checked_at = Instant::now();
            }

            let adaptive_wait = if infra.client.mode().queue_enabled()
                && infra.client.is_available()
                && listener.is_some()
            {
                Duration::from_secs(60)
            } else {
                POLL_INTERVAL
            };
            let sleep = tokio::time::sleep(adaptive_wait);
            tokio::pin!(sleep);
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            return;
                        }
                    }
                    _ = &mut sleep => break,
                    sig = async {
                        match signals.as_mut() {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        match sig {
                            Ok(getrich_infra::InfraSignal::QueueDue { queue: ref q })
                                if q == "notifications" => break,
                            Ok(_) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                signals = None;
                                continue;
                            }
                        }
                    }
                    msg = async {
                        match listener.as_mut() {
                            Some(l) => l.recv().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        if msg.is_err() {
                            listener = None;
                        }
                        break;
                    }
                }
            }
        }
    }))
}
