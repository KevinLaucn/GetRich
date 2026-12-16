//! Local Web Push dispatcher. Use the same process as the SSE streams so an
//! acknowledged foreground notification doesn't also produce a browser push.

use crate::routes::mail::find_folder_id;
use crate::state::{
    AppState, MailForegroundHub, NylasRuntime, PushRuntime, push_encryption_workspace,
};
use getrich_core::contracts::{ForegroundMailEvent, PushSubscription};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use getrich_core::navigation::mail_thread_path;
use getrich_db::pool::DbError;
use getrich_db::push::{ClaimedPushDelivery, MailPushStore};
use getrich_integrations::web_push::send_web_push_with_client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use uuid::Uuid;

const SCAN_INTERVAL: Duration = Duration::from_secs(30);
const INBOX_TTL: Duration = Duration::from_secs(300);
const PRUNE_INTERVAL: Duration = Duration::from_secs(3600);
const WARN_INTERVAL: Duration = Duration::from_secs(60);
const CONCURRENCY: usize = 4;
const GENERIC_TITLE: &str = "收到新邮件";
const GENERIC_BODY: &str = "您有一封新邮件。";

#[derive(Default)]
struct ScanState {
    inboxes: HashMap<String, (Instant, String)>,
    pruned_at: Option<Instant>,
    warned_at: Option<Instant>,
}

impl ScanState {
    fn warn(&mut self) {
        if self.warned_at.is_none_or(|t| t.elapsed() >= WARN_INTERVAL) {
            self.warned_at = Some(Instant::now());
            tracing::warn!("Mail Web Push scan is temporarily unavailable.");
        }
    }
}

/// Start the mail Web Push scanner whenever Web Push and sessions are configured.
pub fn start(state: &AppState) -> Option<JoinHandle<()>> {
    if !state.config.is_docker()
        || !state.config.web_push_enabled
        || !state.sessions.as_ref().is_some_and(|s| s.is_configured())
    {
        return None;
    }
    let workspace_scope = push_encryption_workspace(&state.config);
    let (push, nylas, crypto) = (
        Arc::clone(state.push.as_ref()?),
        Arc::clone(state.nylas.as_ref()?),
        state.crypto.clone()?,
    );
    if !nylas.managed {
        return None;
    }

    Some(tokio::spawn(async move {
        let mut scan = ScanState::default();
        let mut tick = tokio::time::interval(SCAN_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            let send = |sub, payload, topic: String| {
                let vapid = &push.vapid;
                let client = &push.http_client;
                async move {
                    send_web_push_with_client(client, vapid, &sub, &payload, Some(&topic)).await
                }
            };
            if scan_accounts(&push, &nylas, &crypto, workspace_scope, &mut scan, &send)
                .await
                .is_err()
            {
                scan.warn();
            }
        }
    }))
}

async fn scan_accounts<F, SendFuture>(
    push: &PushRuntime,
    nylas: &NylasRuntime,
    crypto: &CredentialCrypto,
    workspace_scope: &str,
    scan: &mut ScanState,
    send: &F,
) -> Result<(), DbError>
where
    F: Fn(PushSubscription, Value, String) -> SendFuture,
    SendFuture: Future<Output = &'static str>,
{
    let scopes: HashSet<String> = push.store.list_scopes().await?.into_iter().collect();
    if scan.pruned_at.is_none_or(|t| t.elapsed() >= PRUNE_INTERVAL) {
        push.store.prune().await?;
        scan.pruned_at = Some(Instant::now());
    }
    if scopes.is_empty() {
        return Ok(());
    }
    let Some((stored, settings, store)) = nylas.saved_configuration() else {
        return Ok(());
    };
    if !stored.enabled {
        return Ok(());
    }
    scan.inboxes.retain(|_, (at, _)| at.elapsed() < INBOX_TTL);
    for account in store.list_accounts().await? {
        let local_id = crypto.stable_id("mail-account", &[&settings.application_id, &account.id]);
        if !scopes.contains("all") && !scopes.contains(&local_id) {
            continue;
        }
        let folder = if let Some((_, folder)) = scan.inboxes.get(&local_id) {
            folder.clone()
        } else {
            let Ok(folder) = find_folder_id(nylas, &settings, &account.id, "inbox").await else {
                scan.warn();
                continue;
            };
            if scan.inboxes.len() >= 128 {
                scan.inboxes.clear();
            }
            scan.inboxes
                .insert(local_id.clone(), (Instant::now(), folder.clone()));
            folder
        };
        let lease = Uuid::new_v4();
        let deliveries = push
            .store
            .claim_deliveries(
                &settings.application_id,
                settings.region_str(),
                &account.id,
                &local_id,
                &folder,
                lease,
            )
            .await;
        match deliveries {
            Ok(rows) => {
                let batch_ctx = FinishBatchContext {
                    store: &push.store,
                    foreground: &push.foreground,
                    crypto,
                    workspace_scope,
                    local_id: &local_id,
                    lease,
                };
                if finish_batch(&batch_ctx, rows, send).await.is_err() {
                    scan.warn();
                }
            }
            Err(_) => scan.warn(),
        }
    }
    Ok(())
}

struct FinishBatchContext<'a> {
    store: &'a MailPushStore,
    foreground: &'a MailForegroundHub,
    crypto: &'a CredentialCrypto,
    workspace_scope: &'a str,
    local_id: &'a str,
    lease: Uuid,
}

async fn finish_batch<F, SendFuture>(
    ctx: &FinishBatchContext<'_>,
    rows: Vec<ClaimedPushDelivery>,
    send: F,
) -> Result<(), DbError>
where
    F: Fn(PushSubscription, Value, String) -> SendFuture,
    SendFuture: Future<Output = &'static str>,
{
    let mut first_error = None;
    // The claim is at most 24 rows. Four at a time keeps the retry/ACK
    // deadlines safely inside the existing PostgreSQL lease.
    for batch in rows.chunks(CONCURRENCY) {
        let results = futures::future::join_all(batch.iter().map(|row| async {
            let result = dispatch(
                ctx.foreground,
                ctx.crypto,
                ctx.workspace_scope,
                ctx.local_id,
                row,
                &send,
            )
            .await;
            ctx.store
                .finish_delivery(row.device, row.ws, row.message_id, ctx.lease, result)
                .await
        }))
        .await;
        for error in results.into_iter().filter_map(Result::err) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn preview_text(value: Option<&str>, max_chars: usize) -> String {
    value
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn content(row: &ClaimedPushDelivery) -> (String, String, String, String) {
    if !row.preview {
        return (
            GENERIC_TITLE.into(),
            String::new(),
            GENERIC_BODY.into(),
            GENERIC_BODY.into(),
        );
    }
    let mut title = preview_text(row.sender.as_deref(), 120);
    let subtitle = preview_text(row.subject.as_deref(), 180);
    let summary = preview_text(row.snippet.as_deref(), 240);
    let mut body = [subtitle.as_str(), summary.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if title.is_empty() {
        title = GENERIC_TITLE.into();
    }
    if body.is_empty() {
        body = GENERIC_BODY.into();
    }
    let description = if summary.is_empty() {
        GENERIC_BODY.into()
    } else {
        summary
    };
    (title, subtitle, description, body)
}

async fn dispatch<F, SendFuture>(
    foreground: &MailForegroundHub,
    crypto: &CredentialCrypto,
    workspace_scope: &str,
    local_id: &str,
    row: &ClaimedPushDelivery,
    send: F,
) -> &'static str
where
    F: FnOnce(PushSubscription, Value, String) -> SendFuture,
    SendFuture: Future<Output = &'static str>,
{
    if row.quiet_now {
        return "failed";
    }
    let device = row.device.to_string();
    let message_id = row.message_id.to_string();
    let topic = hex::encode(Sha256::digest(message_id.as_bytes()))[..32].to_string();
    let path = mail_thread_path(&row.thread_id.map(|id| id.to_string()).unwrap_or_default());
    let (title, subtitle, description, body) = content(row);
    if foreground
        .offer(
            &device,
            ForegroundMailEvent {
                receipt: Uuid::new_v4().to_string(),
                id: topic.clone(),
                account: local_id.into(),
                title: title.clone(),
                subtitle,
                description,
                path: path.clone(),
            },
        )
        .await
    {
        return "sent";
    }
    let ctx = EncryptionContext {
        purpose: "mail-web-push",
        workspace_id: workspace_scope,
        record_id: &device,
    };
    let Ok(plain) = crypto.decrypt(&row.encrypted_subscription, &ctx) else {
        return "failed";
    };
    let Ok(sub) = serde_json::from_str::<PushSubscription>(&plain) else {
        return "failed";
    };
    let payload = json!({
        "title": title,
        "body": body,
        "path": path,
        "notificationId": topic,
        "tag": format!("mail:{topic}"),
        "topic": topic,
    });
    send(sub, payload, topic).await
}

#[cfg(test)]
mod tests;
