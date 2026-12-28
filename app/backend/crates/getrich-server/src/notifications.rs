use crate::config::AppConfig;
use crate::integration_settings::SavedGmailSettings;
use crate::state::{
    AppState, MailForegroundHub, NotificationRuntime, PushRuntime, notification_subject,
    push_encryption_workspace,
};
use futures::{StreamExt, stream};
use getrich_core::chat::ChatChannel;
use getrich_core::contracts::{
    MailAccountHealthSummary, NotificationDeliveryAdapter, NotificationDeliveryEndpoint,
    NotificationDeliveryOutcome, NotificationKind, NotificationTarget, SocialInboxChannel,
    WorkspaceNotificationEvent,
};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use getrich_core::navigation::mail_thread_path;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::notifications::{
    NewNotificationEvent, NotificationTargetDevice, StoredNotificationEvent,
    UnifiedNotificationStore,
};
use getrich_integrations::web_push::send_web_push_with_client;
use getrich_integrations::zernio::valid_zernio_id;
use serde_json::json;
use sqlx::postgres::PgListener;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;

const POLL_INTERVAL: Duration = Duration::from_secs(30);
const PRUNE_INTERVAL: Duration = Duration::from_secs(3600);
const HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(120);
const TERMINAL_NOTICE_INTERVAL: Duration = Duration::from_secs(15);
const DEVICE_FANOUT: usize = 4;
const LEASE_DURATION_MS: i64 = 120_000;
const MAIL_SEND_FAILED_KEY: &str = "mail_health:send_failed:";
const MAIL_MUTATION_FAILED_KEY: &str = "mail_health:mutation_failed:";
const MAIL_MUTATION_FAILED_TITLE: &str = "邮件操作未全部完成";
const MAIL_MUTATION_FAILED_BODY: &str = "请刷新邮件并核对实际状态。";
const MAIL_SENT_PATH: &str = "/app/mail?tab=sent";
const MAIL_SEND_FAILED_TITLE: &str = "邮件未发送";
const MAIL_SEND_FAILED_BODY: &str = "请在邮件的发送记录中查看。";

pub(crate) fn mail_send_owner_scope(crypto: &CredentialCrypto, email: &str) -> String {
    crypto.stable_id("mail-send-owner-v1", &[email])
}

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

fn parse_chat_channel(raw: Option<&str>) -> Option<ChatChannel> {
    match raw? {
        "website" => Some(ChatChannel::Website),
        "instagram" => Some(ChatChannel::Instagram),
        "facebook" => Some(ChatChannel::Facebook),
        "whatsapp" => Some(ChatChannel::Whatsapp),
        "wechat" => Some(ChatChannel::Wechat),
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
            if let Some(connection) = stored.target_payload.get("connectionId") {
                let normalized = connection
                    .as_str()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .zip(
                        stored
                            .target_payload
                            .get("conversationId")
                            .and_then(|value| value.as_str())
                            .filter(|id| {
                                !id.is_empty()
                                    && id.len() <= 512
                                    && !id.chars().any(char::is_control)
                            }),
                    )
                    .zip(parse_chat_channel(stored.channel.as_deref()));
                if let Some(((connection_id, thread), channel)) = normalized {
                    let conversation = format!("{connection_id}:{thread}");
                    let query = url::form_urlencoded::Serializer::new(String::new())
                        .append_pair("conversation", &conversation)
                        .finish();
                    return (
                        NotificationTarget::ChatConnectionConversation {
                            connection_id,
                            external_thread_key: thread.to_owned(),
                            channel,
                        },
                        format!("/app/chat?{query}"),
                    );
                }
                return (
                    NotificationTarget::ChatInbox {
                        channel: parse_channel(stored.channel.as_deref()),
                    },
                    "/app/chat".to_owned(),
                );
            }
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
    // Recovery summaries deliberately reveal only the count, regardless of
    // preview preference. Navigate to inbox, never to one arbitrary thread.
    if stored.kind == "mail_new"
        && stored.target_type == "mail_thread"
        && let Some(count) = stored
            .target_payload
            .get("recoveredCount")
            .and_then(|v| v.as_u64())
            .filter(|n| (4..=1000).contains(n))
    {
        return WorkspaceNotificationEvent {
            id: stored.event_key.clone(),
            receipt: Uuid::new_v4().to_string(),
            kind,
            workspace_scope: stored.workspace_scope.clone(),
            recipient: stored.recipient_subject.clone(),
            source_account_id: stored.source_account_id.clone(),
            channel: None,
            created_at: stored.created_at.clone(),
            title: "邮件同步恢复".into(),
            subtitle: None,
            description: format!("已同步 {count} 封离线期间的新邮件。"),
            preview_redacted: !allow_preview,
            target: NotificationTarget::MailThread {
                thread_id: String::new(),
            },
            path: "/app/mail".into(),
        };
    }
    let failed_send = stored
        .event_key
        .strip_prefix(MAIL_SEND_FAILED_KEY)
        .and_then(|id| Uuid::parse_str(id).ok());
    let failed_mutation = stored
        .event_key
        .strip_prefix(MAIL_MUTATION_FAILED_KEY)
        .and_then(|id| Uuid::parse_str(id).ok());
    let (generic_title, generic_body) = if failed_send.is_some() {
        (MAIL_SEND_FAILED_TITLE, MAIL_SEND_FAILED_BODY)
    } else if failed_mutation.is_some() {
        (MAIL_MUTATION_FAILED_TITLE, MAIL_MUTATION_FAILED_BODY)
    } else {
        generic_copy(kind)
    };
    let (target, path) = resolve_target_and_path(stored);
    let channel = parse_chat_channel(stored.channel.as_deref());

    let event_id = if let Some(job_id) = failed_send.or(failed_mutation) {
        job_id.simple().to_string()
    } else if stored.event_key.starts_with("mail_health:") {
        stored.id.simple().to_string()
    } else {
        stored.event_key.clone()
    };

    if !allow_preview || failed_send.is_some() || failed_mutation.is_some() {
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
            preview_redacted: !allow_preview,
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
    // A queued notification can outlive an account's authorization. New
    // normalized events carry the canonical connection and authorization generation;
    // preserve delivery semantics of historical Zernio notifications without them.
    let current_chat_generation = if stored.kind == "chat_message"
        && let Some(fence) = stored.target_payload.get("zernioFence")
    {
        let parse_uuid = |value: Option<&serde_json::Value>| {
            value
                .and_then(|v| v.as_str())
                .and_then(|id| Uuid::parse_str(id).ok())
        };
        let revision = parse_uuid(fence.get("revision"));
        let projection = match (fence.get("connectionId"), fence.get("authGeneration")) {
            (None, None) => Some(None),
            (Some(connection), Some(generation)) => parse_uuid(Some(connection))
                .zip(parse_uuid(Some(generation)))
                .map(Some),
            _ => None,
        };
        match (revision, projection, stored.channel.as_deref()) {
            (Some(revision), Some(projection), Some(channel))
                if parse_channel(Some(channel)).is_some() =>
            {
                store
                    .zernio_notification_current(
                        revision,
                        &stored.source_account_id,
                        channel,
                        projection,
                    )
                    .await?
            }
            _ => false,
        }
    } else if stored.kind == "chat_message"
        && let Some(connection) = stored.target_payload.get("connectionId")
        && let Some(generation) = stored.target_payload.get("authGeneration")
    {
        match (
            connection
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok()),
            generation
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok()),
        ) {
            (Some(connection), Some(generation)) => {
                store
                    .chat_generation_current(connection, generation)
                    .await?
            }
            _ => false,
        }
    } else {
        true
    };
    let targets = store
        .list_pending_targets(stored.id, &stored.recipient_subject)
        .await?;
    let adapter = push.map(|p| WebPushDeliveryAdapter {
        push: Arc::clone(p),
    });
    let mut outcomes = stream::iter(targets)
        .map(|target| {
            let adapter = &adapter;
            async move {
                let device_str = target.device_id.to_string();
                if !current_chat_generation || !target_allows_event(&target, stored) {
                    store
                        .record_delivery(stored.id, target.device_id, "suppressed", attempt, None)
                        .await?;
                    return Ok(false);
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
                    return Ok(false);
                }
                if !target.browser_notifications_enabled {
                    store
                        .record_delivery(stored.id, target.device_id, "suppressed", attempt, None)
                        .await?;
                    return Ok(false);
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
                    return Ok(false);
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
                    return Ok(false);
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
                    return Ok(false);
                };
                let endpoint = NotificationDeliveryEndpoint::WebPush {
                    device_id: device_str,
                    subscription,
                };
                let mut needs_retry = false;
                match adapter_ref.deliver(&payload, &endpoint).await {
                    NotificationDeliveryOutcome::Sent => {
                        store
                            .record_delivery(
                                stored.id,
                                target.device_id,
                                "push_sent",
                                attempt,
                                None,
                            )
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

                Ok::<_, getrich_db::pool::DbError>(needs_retry)
            }
        })
        .buffer_unordered(DEVICE_FANOUT);
    let mut retry = false;
    let mut first_error = None;
    while let Some(outcome) = outcomes.next().await {
        // Let other in-flight devices finish even if one durable write fails.
        // A retry only sees unfinished devices and reuses the event identity.
        match outcome {
            Ok(value) => retry |= value,
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(retry), Err)
}

async fn check_mail_health_alerts(
    store: &UnifiedNotificationStore,
    config: &AppConfig,
    archive: &MailArchiveStore,
    cfg: &SavedGmailSettings,
) {
    if !cfg.enabled {
        return;
    }
    let Some(admin_email) = config.admin_email.as_deref() else {
        return;
    };
    let workspace_scope = push_encryption_workspace(config).to_owned();
    let recipient_subject = notification_subject(config, admin_email);
    let Ok(raw) = archive.health_summary(&cfg.client_id, "gmail").await else {
        return;
    };
    let bucket = chrono::Utc::now().timestamp() / 21_600;

    for alert in mail_health_alerts(&raw, cfg.sync_enabled, bucket) {
        let event = NewNotificationEvent {
            event_key: alert.key,
            kind: "mail_new".to_owned(),
            workspace_scope: workspace_scope.clone(),
            recipient_subject: recipient_subject.clone(),
            source_account_id: alert.account_id,
            channel: None,
            target_type: "mail_thread".to_owned(),
            target_payload: json!({ "path": "/app/settings/mail" }),
            sender_label: Some("邮件系统健康监控".to_owned()),
            title_label: Some(alert.title),
            preview_snippet: Some(alert.preview),
        };
        let _ = store.enqueue_event_tx(&event).await;
    }
}

fn mail_send_failed_event(job: Uuid, workspace: &str, recipient: &str) -> NewNotificationEvent {
    NewNotificationEvent {
        event_key: format!("{MAIL_SEND_FAILED_KEY}{job}"),
        kind: "mail_new".to_owned(),
        workspace_scope: workspace.to_owned(),
        recipient_subject: recipient.to_owned(),
        source_account_id: "system".to_owned(),
        channel: None,
        target_type: "mail_thread".to_owned(),
        target_payload: json!({ "path": MAIL_SENT_PATH }),
        sender_label: None,
        title_label: Some(MAIL_SEND_FAILED_TITLE.to_owned()),
        preview_snippet: None,
    }
}

fn mail_mutation_failed_event(
    job: Uuid,
    thread: Option<Uuid>,
    workspace: &str,
    recipient: &str,
) -> NewNotificationEvent {
    let path = thread
        .map(|id| mail_thread_path(&id.to_string()))
        .unwrap_or_else(|| "/app/mail".to_owned());
    NewNotificationEvent {
        event_key: format!("{MAIL_MUTATION_FAILED_KEY}{job}"),
        kind: "mail_new".to_owned(),
        workspace_scope: workspace.to_owned(),
        recipient_subject: recipient.to_owned(),
        source_account_id: "system".to_owned(),
        channel: None,
        target_type: "mail_thread".to_owned(),
        target_payload: json!({"path":path}),
        sender_label: None,
        title_label: Some(MAIL_MUTATION_FAILED_TITLE.to_owned()),
        preview_snippet: None,
    }
}

struct MailHealthAlert {
    key: String,
    account_id: String,
    title: String,
    preview: String,
}

fn mail_health_alerts(
    raw: &serde_json::Value,
    receive_sync_enabled: bool,
    bucket: i64,
) -> Vec<MailHealthAlert> {
    let mut alerts = Vec::new();
    // The outgoing queue and reconciliation keep running when only receive
    // sync is paused. Health notifications must reflect the same boundary.
    let send_unconfirmed = raw["sendUnconfirmed"].as_i64().unwrap_or(0);
    if send_unconfirmed > 0 {
        alerts.push(MailHealthAlert {
            key: format!("mail_health:send_issue:{bucket}"),
            account_id: "system".to_owned(),
            title: "发件核对尚未完成".to_owned(),
            preview: format!("有 {send_unconfirmed} 封邮件尚未完成发送核对，可能是服务商已受理但尚未核实已发送箱，也可能是提交结果未知。核实前请勿重复发送。"),
        });
    }

    if receive_sync_enabled {
        let accounts: Vec<MailAccountHealthSummary> = raw
            .get("accounts")
            .and_then(|value| serde_json::from_value(value.clone()).ok())
            .unwrap_or_default();
        for account in accounts {
            let label = if account.address.is_empty() {
                account.account_id.as_str()
            } else {
                account.address.as_str()
            };
            if !account.connected {
                alerts.push(MailHealthAlert {
                    key: format!("mail_health:disconnected:{}:{bucket}", account.account_id),
                    account_id: account.account_id.clone(),
                    title: format!("邮箱授权已断开：{label}"),
                    preview: "请前往系统设置重新授权邮箱，以免影响收发与同步。".to_owned(),
                });
            } else if account.sync_state == "failed" {
                alerts.push(MailHealthAlert {
                    key: format!("mail_health:sync_failed:{}:{bucket}", account.account_id),
                    account_id: account.account_id.clone(),
                    title: format!("邮件同步异常：{label}"),
                    preview: account
                        .sync_error
                        .unwrap_or_else(|| "邮件后台同步暂停，请检查邮箱连接状态。".to_owned()),
                });
            }
        }
    }

    alerts
}

struct NotificationWorker {
    runtime: Arc<NotificationRuntime>,
    config: AppConfig,
    crypto: Option<CredentialCrypto>,
    push: Option<Arc<PushRuntime>>,
    infra: Arc<getrich_infra::InfraRuntime>,
    listener_pool: Option<sqlx::PgPool>,
}

impl NotificationWorker {
    async fn deliver_job(
        &self,
        job: &getrich_db::jobs::BackgroundJob,
    ) -> (
        &'static str,
        Option<&'static str>,
        Option<chrono::DateTime<chrono::Utc>>,
    ) {
        let retry = |code| {
            (
                "failed",
                Some(code),
                Some(
                    chrono::Utc::now()
                        + chrono::Duration::seconds(30 * i64::from(job.attempts.max(1))),
                ),
            )
        };
        let Ok(id) = Uuid::parse_str(&job.subject_ref) else {
            return ("failed", Some("invalid_notification_ref"), None);
        };
        let stored = match self.runtime.store.read_event(id).await {
            Ok(Some(event)) => event,
            Ok(None) => return ("failed", Some("notification_event_missing"), None),
            Err(_) => return retry("notification_read_error"),
        };
        let attempt = i16::try_from(job.attempts).unwrap_or(i16::MAX);
        let result = deliver_stored_event(
            &self.runtime.store,
            &self.runtime.foreground,
            &self.config,
            self.crypto.as_ref(),
            self.push.as_ref(),
            &stored,
            attempt,
        )
        .await;
        match result {
            Ok(true) => retry("notification_retry"),
            Ok(false) => match self
                .runtime
                .store
                .has_acknowledged_or_accepted_delivery(id)
                .await
            {
                Ok(true) => ("succeeded", None, None),
                Ok(false) => ("succeeded", Some("notification_no_delivery"), None),
                Err(_) => retry("notification_db_error"),
            },
            Err(_) => retry("notification_db_error"),
        }
    }

    async fn delivery_lane(
        &self,
        critical: bool,
        mut wake: broadcast::Receiver<()>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        let queue = self.runtime.store.job_queue();
        while !*stop_rx.borrow() {
            match queue.claim_notification(LEASE_DURATION_MS, critical).await {
                Ok(Some(job)) => {
                    let Some(lease) = job.lease_token else {
                        continue;
                    };
                    let (status, error_code, retry_at) = self.deliver_job(&job).await;
                    if let Err(error) = queue
                        .finish(job.id, lease, status, error_code, retry_at)
                        .await
                    {
                        tracing::warn!(%error, critical, "Notification lease completion failed");
                    }
                    // Don't monopolize the executor if many already-suppressed events are due.
                    tokio::task::yield_now().await;
                    continue;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%error, critical, "Notification worker failed to claim job")
                }
            }
            tokio::select! {
                _ = stop_rx.changed() => {}
                _ = tokio::time::sleep(POLL_INTERVAL) => {}
                result = wake.recv() => {
                    if matches!(result, Err(broadcast::error::RecvError::Closed)) {
                        return;
                    }
                }
            }
        }
    }

    async fn relay_wakeup(&self, wake: broadcast::Sender<()>, mut stop_rx: watch::Receiver<bool>) {
        let queue = self.runtime.store.job_queue();
        let channel = queue.notify_channel_name();
        let mut listener = if let Some(pool) = &self.listener_pool {
            if let Ok(mut listener) = PgListener::connect_with(pool).await {
                listener.listen(&channel).await.ok().map(|_| listener)
            } else {
                None
            }
        } else {
            None
        };
        let mut signals = self
            .infra
            .client
            .mode()
            .queue_enabled()
            .then(|| self.infra.subscribe_signals());
        // LISTEN reserves a pooled connection. Both lanes share one listener
        // and one Redis subscription; delivery capacities remain independent.
        while !*stop_rx.borrow() {
            tokio::select! {
                _ = stop_rx.changed() => return,
                sig = async {
                    match signals.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match sig {
                        Ok(getrich_infra::InfraSignal::QueueDue { queue: ref q })
                            if q == "notifications" => { let _ = wake.send(()); }
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => { let _ = wake.send(()); }
                        Err(broadcast::error::RecvError::Closed) => { signals = None; }
                    }
                }
                msg = async {
                    match listener.as_mut() {
                        Some(listener) => listener.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if msg.is_err() { listener = None; }
                    let _ = wake.send(());
                }
            }
        }
    }

    async fn intake(
        &self,
        archive: Option<MailArchiveStore>,
        settings: Option<watch::Receiver<Option<SavedGmailSettings>>>,
        wake: broadcast::Sender<()>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        let mut pruned_at = Instant::now();
        let mut health_checked_at = Instant::now() - HEALTH_CHECK_INTERVAL;
        let mut ticker = tokio::time::interval(TERMINAL_NOTICE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !*stop_rx.borrow() {
            tokio::select! {
                _ = stop_rx.changed() => return,
                _ = ticker.tick() => {}
            }
            // Deliver terminal mutation warnings even if the mailbox or
            // integration was subsequently disabled. Match only the original
            // validated admin owner; do not expose old-account notifications to a new owner.
            if let (Some(crypto), Some(admin)) =
                (self.crypto.as_ref(), self.config.admin_email.as_deref())
            {
                let owner = mail_send_owner_scope(crypto, &admin.trim().to_ascii_lowercase());
                let workspace = push_encryption_workspace(&self.config);
                let subject = notification_subject(&self.config, admin);
                match self
                    .runtime
                    .store
                    .enqueue_mail_mutation_failure_notices(&owner, |job, thread| {
                        mail_mutation_failed_event(job, thread, workspace, &subject)
                    })
                    .await
                {
                    Ok(count) if count > 0 => {
                        let _ = wake.send(());
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(%error, "Failed to queue terminal mailbox mutation notices")
                    }
                }
            }
            let cfg = settings
                .as_ref()
                .and_then(|settings| settings.borrow().clone());
            if let Some(cfg) = cfg.as_ref().filter(|cfg| cfg.enabled) {
                if let (Some(crypto), Some(admin)) =
                    (self.crypto.as_ref(), self.config.admin_email.as_deref())
                {
                    let owner = mail_send_owner_scope(crypto, admin);
                    let workspace = push_encryption_workspace(&self.config);
                    let subject = notification_subject(&self.config, admin);
                    match self
                        .runtime
                        .store
                        .enqueue_mail_failure_notices(&owner, &cfg.client_id, "gmail", |job| {
                            mail_send_failed_event(job, workspace, &subject)
                        })
                        .await
                    {
                        Ok(count) if count > 0 => {
                            let _ = wake.send(());
                        }
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(%error, "Failed to queue terminal mail send notices")
                        }
                    }
                }
                if health_checked_at.elapsed() >= HEALTH_CHECK_INTERVAL {
                    if let Some(archive) = archive.as_ref() {
                        check_mail_health_alerts(&self.runtime.store, &self.config, archive, cfg)
                            .await;
                    }
                    health_checked_at = Instant::now();
                }
            }
            if pruned_at.elapsed() >= PRUNE_INTERVAL {
                if let Err(error) = self.runtime.store.prune().await {
                    tracing::warn!(%error, "Failed to prune processed notification history");
                }
                pruned_at = Instant::now();
            }
        }
    }
}

pub fn start(state: &AppState, stop_rx: watch::Receiver<bool>) -> Option<JoinHandle<()>> {
    let runtime = Arc::clone(state.notifications.as_ref()?);
    let listener_pool = state
        .gmail_store
        .as_ref()
        .map(|g| g.pool().clone())
        .or_else(|| state.tasks.as_ref().map(|t| t.pool().clone()));
    let worker = NotificationWorker {
        runtime,
        config: state.config.clone(),
        crypto: state.crypto.clone(),
        push: state.push.clone(),
        infra: Arc::clone(&state.infra),
        listener_pool,
    };
    let archive = state.mail.as_ref().and_then(|m| m.archive.clone());
    let settings = state.integrations.as_ref().map(|i| i.gmail.subscribe());
    let (wake, _) = broadcast::channel(8);
    Some(tokio::spawn(async move {
        // Critical and ordinary device fanout each have independent bounded
        // capacity. Neither ordinary delivery nor a healthy perpetually busy
        // queue can delay durable failure intake or critical dispatch.
        tokio::join!(
            worker.delivery_lane(false, wake.subscribe(), stop_rx.clone()),
            worker.delivery_lane(true, wake.subscribe(), stop_rx.clone()),
            worker.relay_wakeup(wake.clone(), stop_rx.clone()),
            worker.intake(archive, settings, wake, stop_rx),
        );
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalized_website_notification_preserves_channel_and_opaque_thread_key() {
        let connection = Uuid::new_v4();
        let stored = StoredNotificationEvent {
            id: Uuid::new_v4(),
            event_key: "fixture-chat-message".into(),
            kind: "chat_message".into(),
            workspace_scope: "fixture".into(),
            recipient_subject: "fixture-owner".into(),
            source_account_id: connection.to_string(),
            channel: Some("website".into()),
            target_type: "chat_conversation".into(),
            target_payload: json!({"connectionId": connection, "conversationId": "opaque/a?b&c", "channel": "website"}),
            sender_label: None,
            title_label: None,
            preview_snippet: None,
            created_at: "2026-12-26T00:00:00Z".into(),
        };
        let event = build_event_for_target(&stored, false);
        assert_eq!(event.channel, Some(ChatChannel::Website));
        assert_eq!(
            event.target,
            NotificationTarget::ChatConnectionConversation {
                connection_id: connection,
                external_thread_key: "opaque/a?b&c".into(),
                channel: ChatChannel::Website,
            }
        );
        let query = event.path.split_once('?').unwrap().1;
        assert_eq!(
            url::form_urlencoded::parse(query.as_bytes())
                .next()
                .unwrap()
                .1,
            format!("{connection}:opaque/a?b&c")
        );
        let mut legacy = stored;
        legacy.channel = Some("whatsapp".into());
        legacy.target_payload = json!({"accountId": "wa-1", "conversationId": "thread-1"});
        let event = build_event_for_target(&legacy, false);
        assert_eq!(event.path, "/app/chat?conversation=wa-1:thread-1");
        assert!(matches!(
            event.target,
            NotificationTarget::ChatConversation { .. }
        ));
    }

    #[test]
    fn terminal_mutation_warning_is_truthful_without_previews_and_links_to_local_thread() {
        let job = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let event = mail_mutation_failed_event(job, Some(thread), "fixture", "fixture-owner");
        let stored = StoredNotificationEvent {
            id: Uuid::new_v4(),
            event_key: event.event_key,
            kind: event.kind,
            workspace_scope: event.workspace_scope,
            recipient_subject: event.recipient_subject,
            source_account_id: event.source_account_id,
            channel: event.channel,
            target_type: event.target_type,
            target_payload: event.target_payload,
            sender_label: event.sender_label,
            title_label: event.title_label,
            preview_snippet: event.preview_snippet,
            created_at: "2026-12-24T00:00:00Z".into(),
        };
        for preview in [false, true] {
            let payload = build_event_for_target(&stored, preview);
            assert_eq!(payload.id, job.simple().to_string());
            assert_eq!(payload.title, MAIL_MUTATION_FAILED_TITLE);
            assert_eq!(payload.description, MAIL_MUTATION_FAILED_BODY);
            assert_eq!(payload.subtitle, None);
            assert_eq!(payload.path, mail_thread_path(&thread.to_string()));
        }
    }

    #[test]
    fn terminal_send_failure_has_truthful_copy_even_without_previews() {
        let job = Uuid::new_v4();
        let event = mail_send_failed_event(job, "fixture", "fixture-owner");
        assert!(event.sender_label.is_none());
        assert!(event.preview_snippet.is_none());
        assert_eq!(event.event_key, format!("{MAIL_SEND_FAILED_KEY}{job}"));
        let stored = StoredNotificationEvent {
            id: Uuid::new_v4(),
            event_key: event.event_key,
            kind: event.kind,
            workspace_scope: event.workspace_scope,
            recipient_subject: event.recipient_subject,
            source_account_id: event.source_account_id,
            channel: event.channel,
            target_type: event.target_type,
            target_payload: event.target_payload,
            sender_label: event.sender_label,
            title_label: event.title_label,
            preview_snippet: event.preview_snippet,
            created_at: "2026-12-22T00:00:00Z".to_owned(),
        };
        for allow_preview in [false, true] {
            let payload = build_event_for_target(&stored, allow_preview);
            assert_eq!(payload.id, job.simple().to_string());
            assert_eq!(payload.title, "邮件未发送");
            assert_eq!(payload.description, "请在邮件的发送记录中查看。");
            assert_eq!(payload.subtitle, None);
            assert_eq!(payload.path, "/app/mail?tab=sent");
            assert_eq!(payload.preview_redacted, !allow_preview);
        }
    }

    #[test]
    fn pausing_receive_sync_does_not_suppress_outbox_health() {
        let summary = json!({
            "sendUnconfirmed": 2,
            "accounts": [{
                "accountId": "fixture-mailbox", "address": "inbox@example.test",
                "provider": "google", "connected": true, "syncState": "failed",
                "syncAttempts": 8, "localMessageCount": 0,
            }],
        });

        let paused = mail_health_alerts(&summary, false, 17);
        assert_eq!(paused.len(), 1);
        assert_eq!(paused[0].account_id, "system");
        assert_eq!(paused[0].key, "mail_health:send_issue:17");
        assert_eq!(paused[0].title, "发件核对尚未完成");
        assert_eq!(
            paused[0].preview,
            "有 2 封邮件尚未完成发送核对，可能是服务商已受理但尚未核实已发送箱，也可能是提交结果未知。核实前请勿重复发送。"
        );

        let enabled = mail_health_alerts(&summary, true, 17);
        assert_eq!(enabled.len(), 2);
        assert_eq!(enabled[0].key, paused[0].key);
        assert_eq!(enabled[1].key, "mail_health:sync_failed:fixture-mailbox:17");
    }

    #[test]
    fn resolved_outbox_does_not_emit_an_alert_for_old_failures() {
        let summary = json!({ "sendUnconfirmed": 0, "sendFailed7d": 3 });
        assert!(mail_health_alerts(&summary, false, 18).is_empty());
        assert!(mail_health_alerts(&summary, true, 18).is_empty());
    }
}
