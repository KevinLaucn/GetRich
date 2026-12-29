use crate::config::AppConfig;
use crate::integration_settings::SavedGmailSettings;
use crate::state::{
    AppState, MailForegroundHub, NotificationRuntime, NotificationSurface, OnlineOffer,
    PushRuntime, notification_subject, push_encryption_workspace,
};
use getrich_core::chat::ChatChannel;
use getrich_core::contracts::{
    MailAccountHealthSummary, MailNotice, MailPreferences, NotificationDeliveryAdapter,
    NotificationDeliveryEndpoint, NotificationDeliveryOutcome, NotificationKind,
    NotificationTarget, SocialInboxChannel, WorkspaceNotificationEvent,
};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use getrich_core::navigation::mail_thread_path;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::notifications::{
    DeliveryReservation, NewNotificationEvent, NotificationTargetDevice, StoredNotificationEvent,
    UnifiedNotificationStore,
};
use getrich_db::pool::DbError;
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
const LEASE_DURATION_MS: i64 = 120_000;
const MAIL_SEND_FAILED_KEY: &str = "mail_health:send_failed:";
const MAIL_SEND_UNCONFIRMED_KEY: &str = "mail_health:send_issue:";
const MAIL_MUTATION_FAILED_KEY: &str = "mail_health:mutation_failed:";
const MAIL_MUTATION_FAILED_TITLE: &str = "邮件操作未全部完成";
const MAIL_MUTATION_FAILED_BODY: &str = "请刷新邮件并核对实际状态。";
const MAIL_SENT_PATH: &str = "/app/mail?tab=sent";
const MAIL_SEND_FAILED_TITLE: &str = "邮件未发送";
const MAIL_SEND_FAILED_BODY: &str = "请在邮件的发送记录中查看。";

pub(crate) fn mail_send_owner_scope(crypto: &CredentialCrypto, email: &str) -> String {
    crypto.stable_id("mail-send-owner-v1", &[email])
}

/// The subscription envelope is freshly sealed on registration. Even a reused
/// endpoint changes binding on reassignment. The worker only sees this opaque
/// marker and has to check it against the current authenticated device.
pub(crate) fn push_binding(crypto: &CredentialCrypto, device: &str, sealed: &str) -> String {
    crypto.stable_id("mail-push-binding-v1", &[device, sealed])
}

/// Allow comparison against a changed mailbox filter without disclosing the
/// account identifier or providing a stable identifier across subscriptions.
pub(crate) fn push_mail_scope(crypto: &CredentialCrypto, binding: &str, account: &str) -> String {
    crypto.stable_id("mail-push-scope-v1", &[binding, account])
}

pub struct WebPushDeliveryAdapter {
    pub push: Arc<PushRuntime>,
    binding: String,
    mail_scope: Option<String>,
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
            let title = match event.sender_email.as_deref() {
                Some(address) if !event.title.eq_ignore_ascii_case(address) => {
                    format!("{}  {address}", event.title)
                }
                _ => event.title.clone(),
            };
            let mut payload = json!({
                "notificationId": event.id,
                "binding": self.binding,
                "kind": kind_tag,
                "title": title,
                "body": body,
                "path": event.path,
                "tag": format!("{kind_tag}:{}", event.id),
                "topic": event.id,
                "channel": event.channel,
            });
            if let Some(scope) = &self.mail_scope {
                payload["mailScope"] = json!(scope);
            }
            if let Some(notice) = event.mail_notice {
                payload["mailNotice"] = json!(notice);
            }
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
        let mut thread_id = String::new();
        let path = if stored.event_key.starts_with(MAIL_MUTATION_FAILED_KEY) {
            // Older queued mutations contain only a path. Rebuild a typed
            // target so the native, web, and in-app routes agree.
            let raw = stored.target_payload["path"].as_str().unwrap_or_default();
            let (page, search) = raw.split_once('?').unwrap_or((raw, ""));
            if let Some(id) = getrich_core::navigation::mail_thread_id_from_location(page, search) {
                thread_id = id.to_owned();
            }
            mail_thread_path(&thread_id)
        } else if stored.event_key.starts_with(MAIL_SEND_FAILED_KEY)
            || stored.event_key.starts_with(MAIL_SEND_UNCONFIRMED_KEY)
        {
            MAIL_SENT_PATH.to_owned()
        } else {
            "/app/settings/mail".to_owned()
        };
        return (NotificationTarget::MailThread { thread_id }, path);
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
            let path = if thread_id.is_empty() && is_mail_opened(stored) {
                MAIL_SENT_PATH.to_string()
            } else {
                mail_thread_path(&thread_id)
            };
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

fn is_mail_opened(stored: &StoredNotificationEvent) -> bool {
    stored.kind == "mail_new"
        && stored.target_type == "mail_thread"
        && stored.target_payload["opened"] == true
}

fn recent_open(stored: &StoredNotificationEvent) -> bool {
    chrono::DateTime::parse_from_rfc3339(&stored.created_at).is_ok_and(|created| {
        (chrono::Duration::zero()..=chrono::Duration::seconds(45))
            .contains(&chrono::Utc::now().signed_duration_since(created))
    })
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
            sender_email: None,
            mail_notice: Some(MailNotice::Recovered),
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
    let (mail_notice, (generic_title, generic_body)) = if failed_send.is_some() {
        (
            Some(MailNotice::SendFailed),
            (MAIL_SEND_FAILED_TITLE, MAIL_SEND_FAILED_BODY),
        )
    } else if failed_mutation.is_some() {
        (
            Some(MailNotice::MutationFailed),
            (MAIL_MUTATION_FAILED_TITLE, MAIL_MUTATION_FAILED_BODY),
        )
    } else if stored.event_key.starts_with("mail_health:disconnected:") {
        (
            Some(MailNotice::Disconnected),
            ("邮箱授权已断开", "请到邮箱设置重新授权。"),
        )
    } else if stored.event_key.starts_with("mail_health:sync_failed:") {
        (
            Some(MailNotice::SyncFailed),
            ("邮件同步失败", "请到邮箱设置查看同步状态。"),
        )
    } else if stored.event_key.starts_with(MAIL_SEND_UNCONFIRMED_KEY) {
        (
            Some(MailNotice::SendUnconfirmed),
            ("发件核对尚未完成", "请先核对发送记录，避免重复发送。"),
        )
    } else if stored.event_key.starts_with("mail_health:") {
        (
            Some(MailNotice::Health),
            ("邮件服务需要处理", "请到邮箱设置查看。"),
        )
    } else if is_mail_opened(stored) {
        (
            Some(MailNotice::Opened),
            ("邮件有打开记录", "请到「已发送」查看。"),
        )
    } else {
        (None, generic_copy(kind))
    };
    let (target, path) = resolve_target_and_path(stored);
    let channel = parse_chat_channel(stored.channel.as_deref());

    let event_id = if let Some(job_id) = failed_send.or(failed_mutation) {
        job_id.simple().to_string()
    } else if stored.event_key.starts_with("mail_health:")
        || is_mail_opened(stored)
        || kind == NotificationKind::TaskReminder
    {
        // Task dedupe keys include the revision and are too long for a Web Push topic.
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
            sender_email: None,
            mail_notice,
            subtitle: None,
            description: generic_body.to_owned(),
            preview_redacted: !allow_preview,
            target,
            path,
        };
    }

    let sender = compact_text(stored.sender_label.as_deref(), 120);
    let sender_email = if kind == NotificationKind::MailNew && mail_notice.is_none() {
        stored.target_payload["senderEmail"]
            .as_str()
            .map(str::trim)
            .filter(|addr| {
                addr.len() <= 254
                    && addr.contains('@')
                    && !addr.chars().any(|c| c.is_control() || c.is_whitespace())
            })
            .map(str::to_owned)
    } else {
        None
    };
    let subtitle = compact_text(stored.title_label.as_deref(), 180);
    let snippet = compact_text(stored.preview_snippet.as_deref(), 240);
    let (title, description) = if mail_notice == Some(MailNotice::Opened) {
        (
            generic_title.to_owned(),
            if sender.is_empty() {
                generic_body.to_owned()
            } else {
                sender
            },
        )
    } else {
        (
            if sender.is_empty() {
                sender_email
                    .clone()
                    .unwrap_or_else(|| generic_title.to_owned())
            } else {
                sender
            },
            if snippet.is_empty() {
                generic_body.to_owned()
            } else {
                snippet
            },
        )
    };

    WorkspaceNotificationEvent {
        id: event_id,
        receipt: Uuid::new_v4().to_string(),
        kind,
        workspace_scope: stored.workspace_scope.clone(),
        recipient: stored.recipient_subject.clone(),
        source_account_id: stored.source_account_id.clone(),
        channel,
        created_at: stored.created_at.clone(),
        title,
        sender_email,
        mail_notice,
        subtitle: (!subtitle.is_empty()).then_some(subtitle),
        description,
        preview_redacted: false,
        target,
        path,
    }
}

fn system_mail_alert(stored: &StoredNotificationEvent) -> bool {
    stored.source_account_id == "system" && stored.event_key.starts_with("mail_health:")
}

fn within_mail_scope(stored: &StoredNotificationEvent, scope: &str) -> bool {
    scope == "all" || scope == stored.source_account_id || system_mail_alert(stored)
}

fn source_enabled(stored: &StoredNotificationEvent, prefs: &MailPreferences) -> bool {
    match stored.kind.as_str() {
        "mail_new" => {
            prefs.mail_notifications_enabled
                && (!is_mail_opened(stored) || prefs.mail_open_tracking_enabled)
                && within_mail_scope(stored, &prefs.mail_notification_scope)
        }
        "chat_message" => prefs.chat_notifications_enabled,
        "task_reminder" => prefs.task_notifications_enabled,
        _ => false,
    }
}

fn target_allows_event(
    target: &NotificationTargetDevice,
    stored: &StoredNotificationEvent,
) -> bool {
    !target.quiet_now
        && match stored.kind.as_str() {
            "mail_new" => {
                target.mail_notifications_enabled
                    && within_mail_scope(stored, &target.mail_notification_scope)
            }
            "chat_message" => target.chat_notifications_enabled,
            "task_reminder" => target.task_notifications_enabled,
            _ => false,
        }
}

/// A long poll is an offer only. The receipt is single-use, session bound, and
/// acknowledged to the client only after the event has a durable winner.
async fn offer_online(
    store: &UnifiedNotificationStore,
    foreground: &MailForegroundHub,
    stored: &StoredNotificationEvent,
    surface: NotificationSurface,
    attempt: i16,
) -> Result<Option<DeliveryReservation>, DbError> {
    // The critical and ordinary lanes can see the same single-shot long
    // poll. Refresh the snapshot once if the other lane took that client.
    for _ in 0..2 {
        let candidates = foreground
            .online_candidates(&stored.recipient_subject, surface)
            .await;
        if candidates.is_empty() {
            return Ok(None);
        }
        let zones = candidates
            .iter()
            .map(|(_, zone)| zone.clone())
            .collect::<Vec<_>>();
        let (prefs, awake) = store
            .online_preferences(&stored.recipient_subject, &zones)
            .await?;
        if !source_enabled(stored, &prefs)
            || (surface != NotificationSurface::Foreground && !prefs.browser_notifications_enabled)
        {
            return Ok(None);
        }
        let mut replaced = false;
        // Bound stale tab timeouts within the notification job lease.
        for (id, _) in candidates
            .into_iter()
            .filter(|(_, zone)| awake.as_ref().is_none_or(|zones| zones.contains(zone)))
            .take(4)
        {
            if is_mail_opened(stored) && !recent_open(stored) {
                return Ok(None);
            }
            let event = build_event_for_target(stored, prefs.mail_notification_preview);
            match foreground.offer_online(id, event).await {
                OnlineOffer::Replaced => replaced = true,
                OnlineOffer::Declined => {}
                OnlineOffer::Accepted(decision) => {
                    if is_mail_opened(stored) && !recent_open(stored) {
                        let _ = decision.send(false);
                        return Ok(None);
                    }
                    if decision.is_closed() {
                        continue;
                    }
                    let result = store.reserve_delivery(stored.id, id, attempt, true).await?;
                    if decision
                        .send(result == DeliveryReservation::Selected)
                        .is_err()
                        && result == DeliveryReservation::Selected
                    {
                        // The HTTP waiter disappeared before it could obtain
                        // permission. No client is authorized by this receipt.
                        store
                            .release_unclaimed_offer(stored.id, id, attempt)
                            .await?;
                        continue;
                    }
                    return Ok(Some(result));
                }
            }
        }
        if !replaced {
            break;
        }
    }
    Ok(None)
}

async fn offer_handoff(
    store: &UnifiedNotificationStore,
    foreground: &MailForegroundHub,
    stored: &StoredNotificationEvent,
    attempt: i16,
) -> Result<bool, DbError> {
    let opened = is_mail_opened(stored);
    if !foreground
        .wait_for_handoff(&stored.recipient_subject, opened)
        .await
    {
        return Ok(false);
    }
    for surface in [
        NotificationSurface::Foreground,
        NotificationSurface::Windows,
        NotificationSurface::Browser,
    ] {
        if opened && surface != NotificationSurface::Foreground {
            break;
        }
        if let Some(result) = offer_online(store, foreground, stored, surface, attempt).await? {
            return Ok(result == DeliveryReservation::Busy);
        }
    }
    // A background browser can decline because it gained focus after the
    // first check. Its new waiter might still be opening the request.
    if !opened
        && foreground
            .wait_for_handoff(&stored.recipient_subject, true)
            .await
        && let Some(result) = offer_online(
            store,
            foreground,
            stored,
            NotificationSurface::Foreground,
            attempt,
        )
        .await?
    {
        return Ok(result == DeliveryReservation::Busy);
    }
    Ok(false)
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
    // Task ownership is stored as the login email. Preferences, subscribers
    // and live clients use the environment-qualified subject instead.
    let scoped_task;
    let stored = if stored.kind == "task_reminder"
        && !stored.recipient_subject.contains(':')
        && let Some(email) =
            getrich_core::validation::normalize_login_email(&stored.recipient_subject)
    {
        scoped_task = StoredNotificationEvent {
            recipient_subject: notification_subject(config, &email),
            ..stored.clone()
        };
        &scoped_task
    } else {
        stored
    };
    let workspace = push_encryption_workspace(config);
    let Some((scope, email)) = stored.recipient_subject.split_once(':') else {
        return Ok(false);
    };
    let task_workspace =
        stored.kind == "task_reminder" && Uuid::parse_str(&stored.workspace_scope).is_ok();
    if scope != workspace
        || email.is_empty()
        || (!task_workspace && stored.workspace_scope != workspace)
    {
        return Ok(false);
    }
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
        && (stored.target_payload.get("connectionId").is_some()
            || stored.target_payload.get("authGeneration").is_some())
    {
        match (
            stored.target_payload["connectionId"]
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok()),
            stored.target_payload["authGeneration"]
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok()),
        ) {
            (Some(connection), Some(generation))
                if stored.source_account_id == connection.to_string() =>
            {
                store
                    .chat_generation_current(connection, generation)
                    .await?
            }
            _ => false,
        }
    } else {
        true
    };
    if !current_chat_generation
        || (is_mail_opened(stored) && !recent_open(stored))
        || store
            .has_acknowledged_or_accepted_delivery(stored.id)
            .await?
    {
        return Ok(false);
    }
    let retry_device = store.retry_device(stored.id).await?;
    if retry_device.is_none()
        && let Some(outcome) = offer_online(
            store,
            foreground,
            stored,
            NotificationSurface::Foreground,
            attempt,
        )
        .await?
    {
        return Ok(outcome == DeliveryReservation::Busy);
    }
    // Tracking pixels indicate an open signal, never a guaranteed read. Do
    // not generate a background push or replay old signals on the next login.
    if is_mail_opened(stored) {
        return if retry_device.is_none() && recent_open(stored) {
            offer_handoff(store, foreground, stored, attempt).await
        } else {
            Ok(false)
        };
    }

    let mut targets = store
        .list_pending_targets(stored.id, &stored.recipient_subject)
        .await?;
    targets.retain(|target| {
        retry_device.is_none_or(|id| id == target.device_id) && target_allows_event(target, stored)
    });
    targets.sort_by_key(|target| target.device_id);
    if retry_device.is_none() {
        // Compatibility with subscribed browsers still on the legacy stream.
        let mut legacy_attempts = 0;
        for target in &targets {
            let device = target.device_id.to_string();
            if !foreground.has_stream(&device).await {
                continue;
            }
            if legacy_attempts >= 4 {
                break;
            }
            legacy_attempts += 1;
            match store
                .reserve_legacy_stream(stored.id, target.device_id, attempt)
                .await?
            {
                DeliveryReservation::AlreadyDelivered => return Ok(false),
                DeliveryReservation::Busy => return Ok(true),
                DeliveryReservation::Selected => {}
            }
            let event = build_event_for_target(stored, target.mail_notification_preview);
            if foreground.offer_unified(&device, event).await {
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
            store
                .record_delivery(
                    stored.id,
                    target.device_id,
                    "failed",
                    attempt,
                    Some("foreground_not_acknowledged"),
                )
                .await?;
        }
        if let Some(outcome) = offer_online(
            store,
            foreground,
            stored,
            NotificationSurface::Windows,
            attempt,
        )
        .await?
        {
            return Ok(outcome == DeliveryReservation::Busy);
        }
    }

    if let (Some(push), Some(crypto)) = (push, crypto) {
        // A window can take focus while an older client declines a receipt.
        // Check the preferred surface before committing to a push endpoint.
        if retry_device.is_none()
            && targets
                .iter()
                .any(|target| target.browser_notifications_enabled)
            && let Some(result) = offer_online(
                store,
                foreground,
                stored,
                NotificationSurface::Foreground,
                attempt,
            )
            .await?
        {
            return Ok(result == DeliveryReservation::Busy);
        }
        for target in targets
            .iter()
            .filter(|target| target.browser_notifications_enabled)
        {
            let device_id = target.device_id;
            let device = device_id.to_string();
            match store
                .reserve_delivery(stored.id, device_id, attempt, false)
                .await?
            {
                DeliveryReservation::AlreadyDelivered => return Ok(false),
                DeliveryReservation::Busy => return Ok(true),
                DeliveryReservation::Selected => {}
            }
            let ctx = EncryptionContext {
                purpose: "mail-web-push",
                workspace_id: push_encryption_workspace(config),
                record_id: &device,
            };
            let subscription = crypto
                .decrypt(&target.encrypted_subscription, &ctx)
                .map_err(|_| "subscription_scope_mismatch")
                .and_then(|text| serde_json::from_str(&text).map_err(|_| "invalid_subscription"));
            let subscription = match subscription {
                Ok(subscription) => subscription,
                Err(code) => {
                    store.remove_device(device_id).await?;
                    store
                        .record_delivery(stored.id, device_id, "gone", attempt, Some(code))
                        .await?;
                    continue;
                }
            };
            let payload = build_event_for_target(stored, target.mail_notification_preview);
            let binding = push_binding(crypto, &device, &target.encrypted_subscription);
            let mail_scope = (stored.kind == "mail_new").then(|| {
                if system_mail_alert(stored) {
                    "system".to_owned()
                } else {
                    push_mail_scope(crypto, &binding, &stored.source_account_id)
                }
            });
            let adapter = WebPushDeliveryAdapter {
                push: Arc::clone(push),
                binding,
                mail_scope,
            };
            let endpoint = NotificationDeliveryEndpoint::WebPush {
                device_id: device,
                subscription,
            };
            match adapter.deliver(&payload, &endpoint).await {
                NotificationDeliveryOutcome::Sent => {
                    store
                        .record_delivery(stored.id, device_id, "push_sent", attempt, None)
                        .await?;
                    return Ok(false);
                }
                NotificationDeliveryOutcome::Retry => {
                    // Service acceptance may have happened before the response was lost.
                    // Keep the next attempt on this endpoint with the same receipt ID.
                    store
                        .record_delivery(
                            stored.id,
                            device_id,
                            "failed",
                            attempt,
                            Some("push_delivery_retry"),
                        )
                        .await?;
                    return Ok(true);
                }
                NotificationDeliveryOutcome::Gone => {
                    store.remove_device(device_id).await?;
                    store
                        .record_delivery(
                            stored.id,
                            device_id,
                            "gone",
                            attempt,
                            Some("endpoint_gone"),
                        )
                        .await?;
                }
                NotificationDeliveryOutcome::Unsupported => {
                    store
                        .record_delivery(
                            stored.id,
                            device_id,
                            "suppressed",
                            attempt,
                            Some("unsupported_endpoint"),
                        )
                        .await?;
                }
            }
        }
    }
    // No secondary device or browser-page fallback after an ambiguous POST,
    // even when the original subscription has since disappeared.
    if retry_device.is_some() {
        return Ok(false);
    }
    offer_handoff(store, foreground, stored, attempt).await
}

async fn check_mail_health_alerts(
    store: &UnifiedNotificationStore,
    config: &AppConfig,
    crypto: Option<&CredentialCrypto>,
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
        let path = if alert.key.starts_with(MAIL_SEND_UNCONFIRMED_KEY) {
            MAIL_SENT_PATH
        } else {
            "/app/settings/mail"
        };
        let event = NewNotificationEvent {
            event_key: alert.key,
            kind: "mail_new".to_owned(),
            workspace_scope: workspace_scope.clone(),
            recipient_subject: recipient_subject.clone(),
            source_account_id: if alert.account_id == "system" {
                alert.account_id
            } else {
                crate::gmail_mail_ops::gmail_account_opaque_id(crypto, &alert.account_id)
            },
            channel: None,
            target_type: "mail_thread".to_owned(),
            target_payload: json!({ "path": path }),
            sender_label: Some(alert.title),
            title_label: None,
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

pub(crate) fn mail_health_accounts(raw: &serde_json::Value) -> Vec<MailAccountHealthSummary> {
    let mut accounts: Vec<MailAccountHealthSummary> = raw
        .get("accounts")
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .unwrap_or_default();
    // Gmail sets connected from disconnected_at only. Revocation leaves
    // that timestamp unset and reports the lost authorization in syncState.
    for account in &mut accounts {
        if matches!(
            account.sync_state.as_str(),
            "revoked" | "reauth_required" | "auth_blocked" | "disconnected"
        ) {
            account.connected = false;
        }
    }
    accounts
}

pub(crate) fn sync_failed(account: &MailAccountHealthSummary) -> bool {
    matches!(account.sync_state.as_str(), "failed" | "error")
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
            key: format!("{MAIL_SEND_UNCONFIRMED_KEY}{bucket}"),
            account_id: "system".to_owned(),
            title: "发件核对尚未完成".to_owned(),
            preview: format!("有 {send_unconfirmed} 封邮件尚未完成发送核对，可能是服务商已受理但尚未核实已发送箱，也可能是提交结果未知。核实前请勿重复发送。"),
        });
    }

    for account in mail_health_accounts(raw) {
        if !account.connected {
            alerts.push(MailHealthAlert {
                key: format!("mail_health:disconnected:{}:{bucket}", account.account_id),
                account_id: account.account_id,
                title: "邮箱授权已断开".to_owned(),
                preview: "请前往系统设置重新授权邮箱，以免影响收发与同步。".to_owned(),
            });
        } else if receive_sync_enabled && sync_failed(&account) {
            alerts.push(MailHealthAlert {
                key: format!("mail_health:sync_failed:{}:{bucket}", account.account_id),
                account_id: account.account_id,
                title: "邮件同步失败".to_owned(),
                preview: "请到邮箱设置查看同步状态。".to_owned(),
            });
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
        // LISTEN reserves one pooled connection shared by both lanes. Retry
        // independently so a full pool never delays Redis signals or shutdown.
        let postgres = async {
            let Some(pool) = &self.listener_pool else {
                return;
            };
            let channel = self.runtime.store.job_queue().notify_channel_name();
            let mut delay = Duration::from_secs(1);
            while !pool.is_closed() {
                if let Ok(mut listener) = PgListener::connect_with(pool).await
                    && listener.listen(&channel).await.is_ok()
                {
                    // NOTIFY does not replay commits made before LISTEN or
                    // during a disconnect. Rescan on every new subscription.
                    listener.eager_reconnect(false);
                    delay = Duration::from_secs(1);
                    let _ = wake.send(());
                    while let Ok(Some(_)) = listener.try_recv().await {
                        let _ = wake.send(());
                    }
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(POLL_INTERVAL);
            }
        };
        let redis = async {
            if !self.infra.client.mode().queue_enabled() {
                return;
            }
            let mut signals = self.infra.subscribe_signals();
            let _ = wake.send(());
            loop {
                match signals.recv().await {
                    Ok(getrich_infra::InfraSignal::QueueDue { queue })
                        if queue == "notifications" => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => return,
                    _ => continue,
                }
                let _ = wake.send(());
            }
        };
        if !*stop_rx.borrow() {
            tokio::select! {
                _ = stop_rx.changed() => {}
                _ = async { tokio::join!(postgres, redis); } => {}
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
                    if cfg.tracking_enabled {
                        match crate::mail_open_notices::enqueue(
                            &self.runtime.store,
                            crypto,
                            &owner,
                            &cfg.client_id,
                            workspace,
                            &subject,
                        )
                        .await
                        {
                            Ok(count) if count > 0 => {
                                let _ = wake.send(());
                            }
                            Ok(_) => {}
                            Err(_) => tracing::warn!("Failed to queue mail open notices"),
                        }
                    }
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
                        check_mail_health_alerts(
                            &self.runtime.store,
                            &self.config,
                            self.crypto.as_ref(),
                            archive,
                            cfg,
                        )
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
        // Each priority has two independent claimers. A slow client cannot
        // monopolize its lane or interfere with the independent intake loop.
        let lane = |critical| worker.delivery_lane(critical, wake.subscribe(), stop_rx.clone());
        tokio::join!(
            lane(false),
            lane(false),
            lane(true),
            lane(true),
            worker.relay_wakeup(wake.clone(), stop_rx.clone()),
            worker.intake(archive, settings, wake.clone(), stop_rx.clone()),
        );
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "isolated PostgreSQL push fixture"]
    async fn listener_startup_rescans_after_the_first_notify_was_missed() {
        use crate::config::{MailProviderMode, RuntimeMode};
        let dsn = std::env::var("GETRICH_PUSH_TEST_APP_URL").expect("isolated push fixture");
        let url = url::Url::parse(&dsn).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        assert!(url.port().is_some_and(|port| port > 1023 && port != 5432));
        assert_eq!(url.path(), "/getrich_push_test");
        assert_eq!(url.username(), "getrich_mail_app");
        let pool = getrich_db::pool::open_url_pool(&dsn, 2).await.unwrap();
        // Exhaust only the listener's private test pool through its first
        // acquire timeout. An initial outage must not disable LISTEN forever.
        let listeners = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_millis(300))
            .connect(&dsn)
            .await
            .unwrap();
        let occupied = listeners.acquire().await.unwrap();
        let store = UnifiedNotificationStore::new(pool.clone());
        let queue = store.job_queue();
        let worker = NotificationWorker {
            runtime: Arc::new(NotificationRuntime {
                store,
                foreground: Arc::new(MailForegroundHub::new()),
            }),
            config: AppConfig {
                runtime: RuntimeMode::Host,
                mail_provider: MailProviderMode::None,
                dev_mode: true,
                port: 0,
                public_port: 0,
                public_origin: String::new(),
                allowed_hosts: vec![],
                admin_email: None,
                admin_verifier: None,
                production_admin: false,
                local_mail_sync: false,
                frankfurter_defaults: None,
                web_push_enabled: false,
                web_push_vapid_file: String::new(),
                mail_pixel_origin: None,
                app_data_dir: Default::default(),
                dist_dir: Default::default(),
            },
            crypto: None,
            push: None,
            infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
            listener_pool: Some(listeners),
        };
        // Occupy the gap between the initial empty scan and PostgreSQL LISTEN.
        // NOTIFY commits before there is a listener and cannot be replayed.
        let (wake, mut scans) = broadcast::channel(8);
        let (_stop, stopping) = watch::channel(false);
        queue.notify_due().await.unwrap();
        tokio::select! {
            _ = worker.relay_wakeup(wake, stopping) => panic!("listener stopped"),
            _ = async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                drop(occupied);
                tokio::time::timeout(Duration::from_secs(4), scans.recv()).await
                    .expect("missed startup enqueue would wait for the 30s fallback").unwrap();
                queue.notify_due().await.unwrap();
                tokio::time::timeout(Duration::from_secs(2), scans.recv()).await
                    .expect("later inserts must wake an already listening worker").unwrap();
            } => {}
        }
    }

    fn inbox_event() -> StoredNotificationEvent {
        StoredNotificationEvent {
            id: Uuid::new_v4(),
            event_key: Uuid::new_v4().simple().to_string(),
            kind: "mail_new".into(),
            workspace_scope: "local-preview".into(),
            recipient_subject: "fixture-owner".into(),
            source_account_id: "mailbox".into(),
            channel: None,
            target_type: "mail_thread".into(),
            target_payload: json!({"senderEmail":"sender@example.test","threadId":Uuid::new_v4()}),
            sender_label: Some("sender".into()),
            title_label: Some("subject".into()),
            preview_snippet: Some("snippet".into()),
            created_at: chrono::Utc::now().to_rfc3339(),
        }
    }

    #[test]
    fn mail_identity_and_open_signals_are_redacted_before_offer() {
        let mut event = inbox_event();
        let mail = build_event_for_target(&event, true);
        assert_eq!(mail.sender_email.as_deref(), Some("sender@example.test"));
        assert_eq!(mail.mail_notice, None);
        let redacted = build_event_for_target(&event, false);
        assert_eq!(redacted.sender_email, None);
        assert_eq!(redacted.subtitle, None);
        assert_eq!(redacted.title, "收到新邮件");

        event.target_payload = json!({"opened":true});
        event.sender_label = Some("发给多位收件人".into());
        event.event_key = format!("mail_opened:{}", Uuid::new_v4());
        let opened = build_event_for_target(&event, true);
        assert_eq!(opened.id, event.id.simple().to_string());
        assert_eq!(opened.mail_notice, Some(MailNotice::Opened));
        assert_eq!(opened.title, "邮件有打开记录");
        assert_eq!(opened.description, "发给多位收件人");
        assert_eq!(opened.subtitle.as_deref(), Some("subject"));
        assert_eq!(opened.path, MAIL_SENT_PATH);
        let hidden = build_event_for_target(&event, false);
        assert_eq!(hidden.title, opened.title);
        assert_eq!(hidden.description, "请到「已发送」查看。");
        assert_eq!(hidden.subtitle, None);
        assert!(recent_open(&event));
        event.created_at = (chrono::Utc::now() - chrono::Duration::seconds(46)).to_rfc3339();
        assert!(!recent_open(&event));
    }

    #[test]
    fn task_reminder_uses_a_valid_stable_notification_topic() {
        let mut event = inbox_event();
        event.kind = "task_reminder".into();
        event.target_type = "task_detail".into();
        event.event_key = format!("task-reminder:{}:{}", Uuid::new_v4(), Uuid::new_v4());
        let payload = build_event_for_target(&event, true);
        assert_eq!(payload.id, event.id.simple().to_string());
        assert_eq!(payload.id, build_event_for_target(&event, false).id);
        assert_eq!(payload.sender_email, None);
    }

    #[test]
    fn mailbox_specific_alerts_obey_scope_while_account_wide_failures_remain_visible() {
        let mut event = inbox_event();
        event.event_key = "mail_health:disconnected:other".into();
        event.source_account_id = "other".into();
        assert!(!within_mail_scope(&event, "selected"));
        assert!(within_mail_scope(&event, "other"));
        assert!(within_mail_scope(&event, "all"));
        event.source_account_id = "system".into();
        event.event_key = "mail_health:send_issue:123".into();
        assert!(within_mail_scope(&event, "selected"));
        event.target_payload = json!({"path": "/app/settings/mail"});
        for preview in [false, true] {
            let notice = build_event_for_target(&event, preview);
            assert_eq!(notice.path, MAIL_SENT_PATH);
            assert_eq!(notice.mail_notice, Some(MailNotice::SendUnconfirmed));
        }
    }

    #[tokio::test]
    async fn handoff_waits_for_the_same_recipient_and_respects_foreground_only() {
        let hub = MailForegroundHub::new();
        let watch = |owner: &str, surface| {
            hub.wait_notification(owner.into(), "session".into(), surface, "UTC".into())
        };
        let other = watch("other", NotificationSurface::Foreground);
        let browser = watch("owner", NotificationSurface::Browser);
        let foreground = watch("owner", NotificationSurface::Foreground);
        let handoff = hub.wait_for_handoff("owner", true);
        tokio::pin!(handoff, other, browser, foreground);
        assert!(futures::poll!(&mut handoff).is_pending());
        assert!(futures::poll!(&mut other).is_pending());
        assert!(futures::poll!(&mut browser).is_pending());
        assert!(futures::poll!(&mut handoff).is_pending());
        assert!(futures::poll!(&mut foreground).is_pending());
        assert!(handoff.await);
    }

    #[tokio::test]
    async fn stale_and_rejected_offers_never_authorize_a_late_display() {
        let event = inbox_event();
        let hub = MailForegroundHub::new();
        let subject = &event.recipient_subject;
        let surface = NotificationSurface::Foreground;
        for decline in [true, false] {
            let wait =
                hub.wait_notification(subject.clone(), "session".into(), surface, "UTC".into());
            tokio::pin!(wait);
            assert!(futures::poll!(&mut wait).is_pending());
            assert!(
                hub.online_candidates("another-user", surface)
                    .await
                    .is_empty()
            );
            let id = hub.online_candidates(subject, surface).await[0].0;
            let payload = build_event_for_target(&event, true);
            let receipt = payload.receipt.clone();
            let (offer, ()) = tokio::join!(hub.offer_online(id, payload), async {
                assert_eq!(wait.await.unwrap().receipt, receipt);
                assert!(
                    !hub.claim_notification("another-user", "session", &receipt, true)
                        .await
                );
                if decline {
                    assert!(
                        !hub.claim_notification(subject, "session", &receipt, false)
                            .await
                    );
                }
            });
            assert!(matches!(offer, OnlineOffer::Declined));
            assert!(
                !hub.claim_notification(subject, "session", &receipt, true)
                    .await
            );
        }
    }

    #[tokio::test]
    async fn only_one_session_bound_claim_can_obtain_permission() {
        let event = inbox_event();
        let hub = MailForegroundHub::new();
        let subject = &event.recipient_subject;
        let surface = NotificationSurface::Windows;
        let wait = hub.wait_notification(subject.clone(), "session".into(), surface, "UTC".into());
        tokio::pin!(wait);
        assert!(futures::poll!(&mut wait).is_pending());
        let id = hub.online_candidates(subject, surface).await[0].0;
        let ((), ()) = tokio::join!(
            async {
                let OnlineOffer::Accepted(offer) = hub
                    .offer_online(id, build_event_for_target(&event, true))
                    .await
                else {
                    panic!("live claim was rejected")
                };
                offer.send(true).unwrap();
            },
            async {
                let receipt = wait.await.unwrap().receipt;
                assert!(
                    !hub.claim_notification(subject, "retired", &receipt, true)
                        .await
                );
                let (a, b) = tokio::join!(
                    hub.claim_notification(subject, "session", &receipt, true),
                    hub.claim_notification(subject, "session", &receipt, true)
                );
                assert_ne!(a, b);
            },
        );
        // The next burst member must not skip the desktop while it renews.
        let candidates = hub.online_candidates(subject, surface);
        tokio::pin!(candidates);
        assert!(futures::poll!(&mut candidates).is_pending());
        let renewed =
            hub.wait_notification(subject.clone(), "session".into(), surface, "UTC".into());
        tokio::pin!(renewed);
        assert!(futures::poll!(&mut renewed).is_pending());
        assert_eq!(candidates.await.len(), 1);
        hub.close().await;
        assert!(renewed.await.is_none());
    }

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
            assert_eq!(
                payload.target,
                NotificationTarget::MailThread {
                    thread_id: thread.to_string()
                }
            );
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
    fn gmail_health_distinguishes_sync_errors_from_expired_authorization() {
        for (state, alert) in [
            ("error", Some("sync_failed")),
            ("auth_blocked", Some("disconnected")),
            ("revoked", Some("disconnected")),
            ("reauth_required", Some("disconnected")),
            ("repair_needed", None),
            ("idle", None),
        ] {
            let raw = json!({"accounts":[{
                "accountId": "mailbox", "address": "fixture@example.test", "provider": "gmail",
                "connected": true, "syncState": state, "syncAttempts":0, "localMessageCount":1
            }]});
            let alerts = mail_health_alerts(&raw, true, 42);
            assert_eq!(
                mail_health_accounts(&raw)[0].connected,
                alert != Some("disconnected")
            );
            assert_eq!(
                alerts.first().map(|entry| entry.key.clone()),
                alert.map(|key| format!("mail_health:{key}:mailbox:42")),
                "{state}",
            );
            assert_eq!(alerts.len(), usize::from(alert.is_some()));
            let paused = mail_health_alerts(&raw, false, 42);
            assert_eq!(paused.len(), usize::from(alert == Some("disconnected")));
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
