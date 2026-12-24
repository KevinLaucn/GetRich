//! The production mailbox worker runs inside GetRich's Tokio runtime.
use crate::integration_settings::SavedNylasSettings;
use crate::mail_reconciliation::MailReconciliation;
use crate::mail_send_recovery;
use chrono::{Duration as ChronoDuration, Utc};
use getrich_db::jobs::{BackgroundJob, BackgroundJobQueue, SYSTEM_WORKSPACE_ID};
use getrich_db::pool::DbError;
use getrich_db::{
    mail_archive::MailArchiveStore, nylas_bindings::PostgresNylasStore,
    webhook_queue::NylasWebhookQueue,
};
use getrich_integrations::nylas::{
    CORROBORATE_MESSAGE_ABSENCE, NylasClient, NylasError, NylasSettings,
};
use sqlx::PgPool;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::{
    sync::watch,
    task::{JoinError, JoinSet},
};
use uuid::Uuid;

const MAX_ATTEMPTS: i32 = 8;

fn retry_delay(retry_after: Option<&str>, attempts: i32) -> chrono::DateTime<Utc> {
    let hint_secs: i64 = retry_after
        .filter(|s| s.len() <= 6 && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let exp_ms = (15_000i64).saturating_mul(2i64.saturating_pow((attempts - 1).max(0) as u32));
    let backoff_ms = exp_ms.min(30 * 60_000).max(hint_secs * 1000);
    Utc::now() + ChronoDuration::milliseconds(backoff_ms)
}

/// Wait for Ctrl-C or the SIGTERM sent by container runtimes.
pub async fn shutdown_signal() {
    #[cfg(unix)]
    {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = terminate.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
                return;
            }
            Err(error) => eprintln!("Could not subscribe to SIGTERM: {error}"),
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

/// Wait for a stop request or the next poll. A closed channel also requests stop.
async fn poll_after(shutdown: &mut watch::Receiver<bool>, delay: Duration) -> bool {
    tokio::select! {
        biased;
        _ = shutdown.wait_for(|stop| *stop) => false,
        _ = tokio::time::sleep(delay) => true,
    }
}

async fn stop_requested(stopping: &mut watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stop| *stop).await;
}

/// Adopt durable configuration changes without restarting HTTP. Keep a single
/// worker and let its in-flight operation finish before adopting the next key.
pub async fn supervise_persisted(
    pool: PgPool,
    mut settings: watch::Receiver<Option<SavedNylasSettings>>,
    override_origin: Option<String>,
    mut stopping: watch::Receiver<bool>,
    infra: Option<Arc<getrich_infra::InfraRuntime>>,
) {
    let mut backoff = Duration::from_secs(1);
    loop {
        if *stopping.borrow() {
            return;
        }
        let snapshot = settings.borrow_and_update().clone();
        let Some(snapshot) = snapshot.filter(|config| config.enabled && config.sync_enabled) else {
            tokio::select! {
                _ = stop_requested(&mut stopping) => return,
                changed = settings.changed() => if changed.is_err() { return; },
            }
            continue;
        };
        let (stop_worker, worker_rx) = watch::channel(false);
        let config = snapshot.settings(override_origin.clone());
        let destination = snapshot
            .webhook_active()
            .then_some(snapshot.webhook_destination_id)
            .flatten();
        let job = run(pool.clone(), config, destination, worker_rx, infra.clone());
        tokio::pin!(job);
        let started = Instant::now();
        tokio::select! {
            biased;
            _ = stop_requested(&mut stopping) => {
                let _ = stop_worker.send(true);
                let _ = job.await;
                return;
            }
            changed = settings.changed() => {
                let _ = stop_worker.send(true);
                let _ = job.await;
                if changed.is_err() { return; }
                backoff = Duration::from_secs(1);
            }
            result = &mut job => {
                if result.is_err() {
                    tracing::error!("Mail worker exited unexpectedly; retrying after backoff.");
                }
                if started.elapsed() >= Duration::from_secs(60) {
                    backoff = Duration::from_secs(1);
                }
                tokio::select! {
                    _ = stop_requested(&mut stopping) => return,
                    changed = settings.changed() => if changed.is_err() { return; },
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

/// Mail consumption, archive reconciliation and derived-text cleanup share neither database
/// credentials with HTTP ingress nor in-memory queue state. On shutdown finish
/// the current item/page before exiting. A crash leaves an expiring DB lease;
/// its successful reclaim and lease-token check protect against stale completions.
pub async fn run(
    pool: PgPool,
    settings: NylasSettings,
    webhook_destination: Option<String>,
    shutdown: watch::Receiver<bool>,
    infra: Option<Arc<getrich_infra::InfraRuntime>>,
) -> Result<(), JoinError> {
    let client = NylasClient::new();
    let archive = MailArchiveStore::new(pool.clone());
    let mut reconciliation = MailReconciliation {
        archive: archive.clone(),
        accounts: PostgresNylasStore::new(
            pool.clone(),
            &settings.application_id,
            settings.region_str(),
            &settings.api_key,
            false,
        ),
        client: client.clone(),
        settings: settings.clone(),
        webhook_destination,
        webhook_health: Arc::new(tokio::sync::Mutex::new(None)),
        infra: infra.clone(),
        archive_dirty: false,
    };
    let clean_accounts = reconciliation.accounts.clone();
    let queue = NylasWebhookQueue::new(pool, &settings.application_id, settings.region_str());
    let mut tasks = JoinSet::new();
    let mut stopping = shutdown.clone();
    tasks.spawn(async move {
        let delay = Duration::from_millis(1200);
        let mut last_error: Option<Instant> = None;
        while poll_after(&mut stopping, delay).await {
            if reconciliation
                .tick_until(|| *stopping.borrow() || stopping.has_changed().is_err())
                .await
                .is_err()
                && last_error.is_none_or(|last| last.elapsed() > Duration::from_secs(60))
            {
                last_error = Some(Instant::now());
                eprintln!("Could not read mail archive accounts.");
            }
        }
    });
    tasks.spawn(clean_archived_bodies(
        clean_accounts,
        archive.clone(),
        client.clone(),
        settings.clone(),
        shutdown.clone(),
    ));
    tasks.spawn(consume(queue, archive, client, settings, shutdown, infra));

    // JoinSet cancels the sibling if one panics. The app supervisor decides
    // whether to restart; none of the failed worker's leases are cleared early.
    while let Some(result) = tasks.join_next().await {
        result?;
    }
    Ok(())
}

#[derive(Debug)]
pub enum CleanArchiveError {
    Storage,
    Provider(NylasError),
}

impl From<DbError> for CleanArchiveError {
    fn from(_: DbError) -> Self {
        Self::Storage
    }
}

pub async fn clean_archive_batch(
    archive: &MailArchiveStore,
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    batch_size: i32,
) -> Result<Option<usize>, CleanArchiveError> {
    let scope = (
        settings.application_id.as_str(),
        settings.region_str(),
        grant,
    );
    let lease = Uuid::new_v4();
    let ids = archive
        .claim_clean_batch(scope.0, scope.1, scope.2, lease, batch_size)
        .await?;
    if ids.is_empty() {
        return Ok(None);
    }
    let cleaned = client
        .clean_messages(settings, grant, &ids)
        .await
        .map_err(CleanArchiveError::Provider)?;
    let mut written = 0;
    for (id, body) in cleaned {
        if archive.finish_clean_body(scope, &id, lease, &body).await? {
            written += 1;
        }
    }
    if written < ids.len() {
        tracing::debug!(
            requested = ids.len(),
            saved = written,
            "Some clean results were absent or superseded."
        );
    }
    Ok(Some(written))
}

async fn recover_uncertain_mail(
    accounts: PostgresNylasStore,
    archive: MailArchiveStore,
    client: NylasClient,
    settings: NylasSettings,
    mut stop: watch::Receiver<bool>,
) {
    let mut offset = 0;
    while poll_after(&mut stop, Duration::from_secs(15)).await {
        let Ok(mut mailboxes) = accounts.list_accounts().await else {
            continue;
        };
        mailboxes.retain(|account| mail_send_recovery::google(account.provider.as_deref()));
        mailboxes.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        for _ in 0..mailboxes.len() {
            if *stop.borrow() || stop.has_changed().is_err() {
                return;
            }
            offset %= mailboxes.len();
            let grant = &mailboxes[offset].id;
            offset += 1;
            match mail_send_recovery::check_one(&archive, &client, &settings, grant).await {
                Ok(false) => continue,
                Ok(true) => break, // one bounded provider lookup per timer across mailboxes
                Err(_) => {
                    tracing::warn!("Could not verify an ambiguous mail send");
                    break;
                }
            }
        }
    }
}

async fn clean_archived_bodies(
    accounts: PostgresNylasStore,
    archive: MailArchiveStore,
    client: NylasClient,
    settings: NylasSettings,
    mut shutdown: watch::Receiver<bool>,
) {
    const INTERVAL: Duration = Duration::from_secs(60);
    let mut delay = INTERVAL;
    let mut offset = 0;
    let mut batch_size = 10;
    while poll_after(&mut shutdown, delay).await {
        delay = INTERVAL;
        let Ok(mut mailboxes) = accounts.list_accounts().await else {
            tracing::warn!("Could not read mailbox scope for clean text.");
            continue;
        };
        mailboxes.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        for _ in 0..mailboxes.len() {
            if *shutdown.borrow() || shutdown.has_changed().is_err() {
                return;
            }
            offset %= mailboxes.len();
            let grant = &mailboxes[offset].id;
            offset += 1;
            match clean_archive_batch(&archive, &client, &settings, grant, batch_size).await {
                Ok(None) => continue,
                Ok(Some(_)) => {
                    batch_size = 10;
                }
                Err(CleanArchiveError::Storage) => {
                    tracing::warn!("Could not persist clean text.");
                }
                Err(CleanArchiveError::Provider(error)) => {
                    if matches!(
                        error.code,
                        "provider_not_found" | "provider_rejected" | "mail_size_limit"
                    ) {
                        // A single stale or large message should not stall the rest of a batch.
                        batch_size = 1;
                    }
                    if let Ok(wait) =
                        (retry_delay(error.retry_after.as_deref(), 1) - Utc::now()).to_std()
                    {
                        delay = delay.max(wait);
                    }
                    tracing::warn!(
                        code = error.code,
                        "Nylas clean text request failed; original archive remains available."
                    );
                }
            }
            // Bound additional Nylas traffic to one batch per interval across accounts.
            break;
        }
    }
}

fn webhook_cooldown_until(
    retry_after: Option<&str>,
    now: chrono::DateTime<Utc>,
) -> chrono::DateTime<Utc> {
    let fallback = now + ChronoDuration::seconds(15);
    let Some(hint) = retry_after.map(str::trim).filter(|hint| !hint.is_empty()) else {
        return fallback;
    };
    if hint.bytes().all(|b| b.is_ascii_digit()) {
        let deadline = hint
            .parse::<i64>()
            .ok()
            .and_then(ChronoDuration::try_seconds)
            .and_then(|duration| now.checked_add_signed(duration))
            .unwrap_or(chrono::DateTime::<Utc>::MAX_UTC);
        return fallback.max(deadline);
    }
    chrono::DateTime::parse_from_rfc2822(hint)
        .map(|deadline| fallback.max(deadline.with_timezone(&Utc)))
        .unwrap_or(fallback)
}

async fn consume(
    queue: NylasWebhookQueue,
    archive: MailArchiveStore,
    client: NylasClient,
    settings: NylasSettings,
    mut stopping: watch::Receiver<bool>,
    infra: Option<Arc<getrich_infra::InfraRuntime>>,
) {
    let mut last_prune: Option<Instant> = None;
    let mut last_error: Option<Instant> = None;
    let mut infra_rx = infra.as_ref().map(|i| i.subscribe_signals());
    loop {
        if *stopping.borrow() {
            return;
        }
        let mut drained_any = false;
        for _ in 0..64 {
            if *stopping.borrow() {
                return;
            }
            let token = Uuid::new_v4();
            match queue.claim(token).await {
                Ok(Some(job)) => {
                    drained_any = true;
                    let observed = Utc::now();
                    let Some(ref msg_ref) = job.message_ref else {
                        let _ = queue
                            .finish(job.id, token, None, Some("invalid_response"))
                            .await;
                        continue;
                    };

                    match client.message(&settings, &job.grant_ref, msg_ref).await {
                        Ok(res) => {
                            let data = res.get("data");
                            let valid = data.is_some_and(|d| {
                                d.get("id").and_then(|v| v.as_str()) == Some(msg_ref.as_str())
                                    && d.get("thread_id")
                                        .and_then(|v| v.as_str())
                                        .is_some_and(|s| !s.is_empty())
                                    && d.get("body").and_then(|v| v.as_str()).is_some()
                            });
                            if valid {
                                let d = data.unwrap();
                                if let Ok(archive_changed) = archive
                                    .write_message(
                                        &settings.application_id,
                                        settings.region_str(),
                                        &job.grant_ref,
                                        job.email.as_deref(),
                                        d,
                                        observed,
                                        None,
                                    )
                                    .await
                                {
                                    if archive
                                        .confirm_synced_sent_copies(
                                            &settings.application_id,
                                            settings.region_str(),
                                            &job.grant_ref,
                                            Some(msg_ref),
                                        )
                                        .await
                                        .is_err()
                                    {
                                        tracing::warn!(
                                            "Could not persist Sent folder observation after webhook"
                                        );
                                    }
                                    let _ = queue.finish(job.id, token, None, None).await;
                                    if archive_changed && let Some(ref infra) = infra {
                                        crate::state::invalidate_mail_scope_with_infra(
                                            infra,
                                            &settings.application_id,
                                            settings.region_str(),
                                            &job.grant_ref,
                                        )
                                        .await;
                                    }
                                } else {
                                    let retry = if job.attempts < MAX_ATTEMPTS {
                                        Some(retry_delay(None, job.attempts))
                                    } else {
                                        None
                                    };
                                    let _ = queue
                                        .finish(job.id, token, retry, Some("storage_error"))
                                        .await;
                                }
                            } else {
                                let retry = if job.attempts < MAX_ATTEMPTS {
                                    Some(retry_delay(None, job.attempts))
                                } else {
                                    None
                                };
                                let _ = queue
                                    .finish(job.id, token, retry, Some("invalid_response"))
                                    .await;
                            }
                        }
                        Err(e) => {
                            if job.event_kind == "message.deleted"
                                && e.code == CORROBORATE_MESSAGE_ABSENCE
                            {
                                let stored = archive
                                    .mark_missing(
                                        &settings.application_id,
                                        settings.region_str(),
                                        &job.grant_ref,
                                        msg_ref,
                                        observed,
                                    )
                                    .await;
                                let retry = (stored.is_err() && job.attempts < MAX_ATTEMPTS)
                                    .then(|| retry_delay(None, job.attempts));
                                let error = stored.is_err().then_some("storage_error");
                                let _ = queue.finish(job.id, token, retry, error).await;
                                if stored.is_ok()
                                    && let Some(ref infra) = infra
                                {
                                    crate::state::invalidate_mail_scope_with_infra(
                                        infra,
                                        &settings.application_id,
                                        settings.region_str(),
                                        &job.grant_ref,
                                    )
                                    .await;
                                }
                            } else if e.code == "provider_limit" {
                                let cooldown =
                                    webhook_cooldown_until(e.retry_after.as_deref(), Utc::now());
                                let retry = (job.attempts < MAX_ATTEMPTS)
                                    .then(|| retry_delay(None, job.attempts).max(cooldown));
                                if queue
                                    .finish_rate_limited(job.id, token, retry, cooldown)
                                    .await
                                    .is_err()
                                {
                                    tracing::warn!("Could not persist inbound Webhook rate limit.");
                                    break;
                                }
                            } else {
                                let retryable = matches!(
                                    e.code,
                                    "provider_unavailable"
                                        | "provider_rejected"
                                        | "provider_not_found"
                                        | CORROBORATE_MESSAGE_ABSENCE
                                        | "invalid_response"
                                );
                                let code = if retryable || e.code == "provider_auth" {
                                    e.code
                                } else {
                                    "storage_error"
                                };
                                let retry =
                                    if job.attempts < MAX_ATTEMPTS && code != "provider_auth" {
                                        Some(retry_delay(e.retry_after.as_deref(), job.attempts))
                                    } else {
                                        None
                                    };
                                let _ = queue.finish(job.id, token, retry, Some(code)).await;
                            }
                        }
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    if last_error.is_none_or(|last| last.elapsed() > Duration::from_secs(60)) {
                        last_error = Some(Instant::now());
                        eprintln!("Nylas webhook queue is temporarily unavailable.");
                    }
                    break;
                }
            }
        }

        if last_prune.is_none_or(|last| last.elapsed() >= Duration::from_secs(3600)) {
            last_prune = Some(Instant::now());
            let _ = queue.prune().await;
        }

        if drained_any {
            tokio::task::yield_now().await;
            continue;
        }

        let idle_wait = if infra
            .as_ref()
            .is_some_and(|i| i.client.mode().queue_enabled() && i.client.is_available())
        {
            Duration::from_secs(10)
        } else {
            Duration::from_secs(1)
        };
        let sleep = tokio::time::sleep(idle_wait);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                biased;
                _ = stop_requested(&mut stopping) => return,
                sig = async {
                    match infra_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match sig {
                        Ok(getrich_infra::InfraSignal::QueueDue { queue: ref q })
                            if q == "mail_webhook" => break,
                        Ok(_) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            infra_rx = None;
                            continue;
                        }
                    }
                }
                _ = &mut sleep => break,
            }
        }
    }
}

pub const MAIL_SEND_QUEUE: &str = "mail_send";
pub const MAIL_SEND_KIND: &str = "mail.send";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ReplyArchiveTarget {
    pub thread: String,
    #[serde(default)]
    pub inbox_folder: Option<String>,
    #[serde(default)]
    pub gmail: bool,
}

pub(crate) const MAIL_SENT_ARCHIVE_FAILED: &str = "mail_sent_archive_failed";
pub(crate) const MAIL_SENT_ARCHIVE_PENDING: &str = "mail_sent_archive_pending";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct MailSendFollowupPayload {
    send_job_id: Uuid,
    app_id: String,
    region: String,
    account_id: String,
    #[serde(default)]
    source_message: Option<String>,
    #[serde(default)]
    archive_target: Option<ReplyArchiveTarget>,
    #[serde(default)]
    restore_inbox_target: Option<ReplyArchiveTarget>,
    #[serde(default)]
    archive_snapshot: Option<ReplyArchiveSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reader_receipt: Option<SentReaderReceipt>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SentReaderReceipt {
    message_id: String,
    thread_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct ReplyArchiveSnapshot {
    inbox: String,
    destination: Option<String>,
    members: std::collections::HashSet<String>,
}

async fn resolve_reply_archive_folders(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive_store: Option<&MailArchiveStore>,
    target: &ReplyArchiveTarget,
) -> Result<(String, Option<String>), NylasError> {
    let mut inbox = target
        .inbox_folder
        .as_deref()
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned);
    if target.gmail {
        return Ok((inbox.unwrap_or_else(|| "INBOX".to_owned()), None));
    }
    let find_pair = |entries: &[getrich_integrations::nylas::FolderRoleEntry],
                     initial_inbox: Option<String>| {
        let mut inbox_id = initial_inbox;
        let mut archive_id = None;
        for entry in entries {
            if inbox_id.is_none()
                && (entry.id.eq_ignore_ascii_case("INBOX")
                    || entry.attributes.iter().any(|a| a == "\\inbox"))
            {
                inbox_id = Some(entry.id.clone());
            }
            if archive_id.is_none() && entry.attributes.iter().any(|a| a == "\\archive") {
                archive_id = Some(entry.id.clone());
            }
            if let (Some(i), Some(a)) = (&inbox_id, &archive_id)
                && i != a
            {
                return Some((i.clone(), Some(a.clone())));
            }
        }
        None
    };

    let entries = crate::routes::mail::resolve_cached_folder_roles(
        client,
        archive_store,
        settings,
        grant,
        false,
    )
    .await?;
    if let Some(pair) = find_pair(&entries, inbox.clone()) {
        return Ok(pair);
    }

    let refreshed = crate::routes::mail::resolve_cached_folder_roles(
        client,
        archive_store,
        settings,
        grant,
        true,
    )
    .await?;
    if let Some(pair) = find_pair(&refreshed, inbox.take()) {
        return Ok(pair);
    }
    Err(NylasError::new("provider_not_found", None))
}

/// Best effort at admission: keep later arrivals outside this send's
/// authority even during undo, provider failure, or an app restart.
pub(crate) async fn capture_reply_archive(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive: &MailArchiveStore,
    target: &ReplyArchiveTarget,
) -> Option<ReplyArchiveSnapshot> {
    tokio::time::timeout(Duration::from_secs(4), async {
        let (inbox, destination) =
            resolve_reply_archive_folders(client, settings, grant, Some(archive), target).await?;
        let members = client
            .snapshot_inbox_archive_members(settings, grant, &target.thread, &inbox, target.gmail)
            .await?
            .into_iter()
            .collect();
        Ok::<_, NylasError>(ReplyArchiveSnapshot {
            inbox,
            destination,
            members,
        })
    })
    .await
    .ok()
    .and_then(Result::ok)
}

pub(crate) async fn archive_verified_reply(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive: Option<&MailArchiveStore>,
    target: &ReplyArchiveTarget,
) -> Result<(), NylasError> {
    let (inbox, destination) = tokio::time::timeout(
        Duration::from_secs(10),
        resolve_reply_archive_folders(client, settings, grant, archive, target),
    )
    .await
    .map_err(|_| NylasError::new("provider_unavailable", None))??;
    apply_verified_archive(
        client,
        settings,
        grant,
        archive,
        target,
        &inbox,
        destination.as_deref(),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn apply_verified_archive(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive: Option<&MailArchiveStore>,
    target: &ReplyArchiveTarget,
    inbox: &str,
    destination: Option<&str>,
    members: Option<&std::collections::HashSet<String>>,
) -> Result<(), NylasError> {
    let report = client
        .archive_selected_inbox_messages(
            settings,
            grant,
            &target.thread,
            inbox,
            destination,
            members,
        )
        .await;
    if let Some(archive) = archive
        && !report.confirmed.is_empty()
    {
        let proofs: Vec<_> = report
            .confirmed
            .iter()
            .map(|proof| {
                serde_json::json!({
                    "id":proof.provider_id, "observed_at":proof.observed_at,
                })
            })
            .collect();
        archive
            .patch_verified_archive_members(
                &settings.application_id,
                settings.region_str(),
                grant,
                &target.thread,
                inbox,
                destination,
                &serde_json::Value::Array(proofs),
            )
            .await
            .map_err(|_| NylasError::new("storage_error", None))?;
    }
    // A partial provider update is not success, even though its verified
    // members are already mirrored and must not be silently forgotten.
    report.error.map_or(Ok(()), Err)
}

#[cfg(test)]
pub(crate) async fn archive_sent_reply(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive: Option<&MailArchiveStore>,
    target: &ReplyArchiveTarget,
) -> bool {
    archive_verified_reply(client, settings, grant, archive, target)
        .await
        .is_ok()
}

pub(crate) async fn restore_archived_reply_to_inbox(
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
    archive: Option<&MailArchiveStore>,
    target: &ReplyArchiveTarget,
    preferred_message_id: Option<&str>,
) -> Result<bool, NylasError> {
    let (inbox, archive_folder) = if target.gmail {
        (
            target
                .inbox_folder
                .as_deref()
                .filter(|id| !id.is_empty())
                .unwrap_or("INBOX")
                .to_owned(),
            None,
        )
    } else {
        let (inbox, archive_opt) = tokio::time::timeout(
            Duration::from_secs(10),
            resolve_reply_archive_folders(client, settings, grant, archive, target),
        )
        .await
        .map_err(|_| NylasError::new("provider_unavailable", None))??;
        let Some(arch) = archive_opt.filter(|id| !id.is_empty()) else {
            return Ok(false);
        };
        (inbox, Some(arch))
    };
    let Some((data, observed_at)) = client
        .restore_archived_thread_to_inbox(
            settings,
            grant,
            &target.thread,
            preferred_message_id,
            &inbox,
            archive_folder.as_deref(),
            target.gmail,
        )
        .await?
    else {
        return Ok(false);
    };
    if let Some(archive) = archive
        && data.get("body").and_then(|v| v.as_str()).is_some()
        && let Err(err) = archive
            .write_message(
                &settings.application_id,
                settings.region_str(),
                grant,
                None,
                &data,
                observed_at,
                None,
            )
            .await
    {
        tracing::warn!(
            "Restored archived reply to Inbox on provider but local mirror failed: {err}"
        );
    }
    Ok(true)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MailSendPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_scope: Option<String>,
    pub account_id: String,
    pub app_id: String,
    pub region: String,
    pub request_key: String,
    pub payload: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_target: Option<ReplyArchiveTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) archive_snapshot: Option<ReplyArchiveSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_inbox_target: Option<ReplyArchiveTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_thread: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendFailureDisposition {
    RetryRateLimit,
    TerminalFailed,
    UnconfirmedBlocked,
}

pub fn classify_send_error(code: &str) -> SendFailureDisposition {
    if code == "provider_limit" {
        SendFailureDisposition::RetryRateLimit
    } else if matches!(
        code,
        "invalid_mail_input"
            | "provider_not_found"
            | "mail_reply_unavailable"
            | "provider_auth"
            | "integration_disabled"
    ) {
        SendFailureDisposition::TerminalFailed
    } else {
        // Timeout, 5xx, or network uncertainty must never blindly re-send an email.
        SendFailureDisposition::UnconfirmedBlocked
    }
}

/// Supervise durable `mail_send` jobs using PostgreSQL `LISTEN/NOTIFY` with a 1s fallback scan.
pub async fn supervise_mail_send(
    pool: PgPool,
    mut settings: watch::Receiver<Option<SavedNylasSettings>>,
    override_origin: Option<String>,
    mut stopping: watch::Receiver<bool>,
    infra: Option<Arc<getrich_infra::InfraRuntime>>,
) {
    let mut backoff = Duration::from_secs(1);
    loop {
        if *stopping.borrow() {
            return;
        }
        let snapshot = settings.borrow_and_update().clone();
        let Some(snapshot) = snapshot.filter(|config| config.enabled) else {
            tokio::select! {
                _ = stop_requested(&mut stopping) => return,
                changed = settings.changed() => if changed.is_err() { return; },
            }
            continue;
        };
        let (stop_worker, worker_rx) = watch::channel(false);
        let config = snapshot.settings(override_origin.clone());
        let recovery = recover_uncertain_mail(
            PostgresNylasStore::new(
                pool.clone(),
                &config.application_id,
                config.region_str(),
                &config.api_key,
                false,
            ),
            MailArchiveStore::new(pool.clone()),
            NylasClient::new(),
            config.clone(),
            worker_rx.clone(),
        );
        // Send and read-back have independent network schedules. Ordinary
        // inbound auto-sync can be off while the outbound supervisor runs.
        let sending = run_mail_send(
            pool.clone(),
            config,
            settings.clone(),
            worker_rx,
            infra.clone(),
        );
        let job = async {
            tokio::pin!(sending, recovery);
            tokio::select! {
                biased;
                result = &mut sending => result,
                _ = &mut recovery => Ok(()),
            }
        };
        tokio::pin!(job);
        let started = Instant::now();
        tokio::select! {
            biased;
            _ = stop_requested(&mut stopping) => {
                let _ = stop_worker.send(true);
                let _ = job.await;
                return;
            }
            changed = settings.changed() => {
                let _ = stop_worker.send(true);
                let _ = job.await;
                if changed.is_err() { return; }
                backoff = Duration::from_secs(1);
            }
            result = &mut job => {
                if let Err(err) = result {
                    tracing::error!("Mail send worker exited unexpectedly: {err}");
                }
                if started.elapsed() >= Duration::from_secs(60) {
                    backoff = Duration::from_secs(1);
                }
                tokio::select! {
                    _ = stop_requested(&mut stopping) => return,
                    changed = settings.changed() => if changed.is_err() { return; },
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

async fn run_mail_send(
    pool: PgPool,
    settings: NylasSettings,
    live_settings: watch::Receiver<Option<SavedNylasSettings>>,
    mut shutdown: watch::Receiver<bool>,
    infra: Option<Arc<getrich_infra::InfraRuntime>>,
) -> Result<(), DbError> {
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, MAIL_SEND_QUEUE)?;
    let archive = MailArchiveStore::new(pool.clone());
    let accounts = PostgresNylasStore::new(
        pool.clone(),
        &settings.application_id,
        settings.region_str(),
        &settings.api_key,
        false,
    );
    let client = NylasClient::new();
    let channel = queue.notify_channel_name();
    let mut listener = match sqlx::postgres::PgListener::connect_with(&pool).await {
        Ok(mut listener) => {
            if let Err(err) = listener.listen(&channel).await {
                tracing::warn!("Mail send worker LISTEN failed, using fallback scan: {err}");
                None
            } else {
                Some(listener)
            }
        }
        Err(err) => {
            tracing::warn!("Mail send worker PgListener unavailable, using fallback scan: {err}");
            None
        }
    };

    // Own at most this many provider follow-ups; excess work stays pending in
    // PostgreSQL rather than taking a lease while waiting for an I/O slot.
    const FOLLOWUP_CONCURRENCY: usize = 2;
    let mut followups = JoinSet::new();
    let mut infra_rx = infra.as_ref().map(|i| i.subscribe_signals());
    loop {
        if *shutdown.borrow() || !live_settings.borrow().as_ref().is_some_and(|c| c.enabled) {
            return Ok(());
        }

        loop {
            if *shutdown.borrow() || !live_settings.borrow().as_ref().is_some_and(|c| c.enabled) {
                return Ok(());
            }
            while let Some(completed) = followups.try_join_next() {
                if let Err(err) = completed {
                    tracing::warn!("Mail send followup task ended: {err}");
                }
            }
            let mut progressed = false;
            if let Some(job) = queue.claim_mail_send(120_000).await? {
                progressed = true;
                if *shutdown.borrow() || !live_settings.borrow().as_ref().is_some_and(|c| c.enabled)
                {
                    return Ok(());
                }
                if let Err(err) = execute_mail_send_job(
                    &queue,
                    &archive,
                    &accounts,
                    &client,
                    &settings,
                    &live_settings,
                    infra.as_ref(),
                    job,
                )
                .await
                {
                    tracing::error!(
                        "Mail send job execution failed without stopping worker: {err}"
                    );
                }
            }
            if followups.len() < FOLLOWUP_CONCURRENCY
                && let Some(followup) = queue.claim_mail_followup(120_000).await?
            {
                progressed = true;
                let f_queue = queue.clone();
                let f_archive = archive.clone();
                let f_client = client.clone();
                let f_settings = settings.clone();
                let f_live = live_settings.clone();
                let f_infra = infra.clone();
                followups.spawn(async move {
                    if let Err(err) = execute_mail_followup_job(
                        &f_queue,
                        &f_archive,
                        &f_client,
                        &f_settings,
                        &f_live,
                        f_infra.as_ref(),
                        followup,
                    )
                    .await
                    {
                        tracing::warn!("Mail send followup job failed: {err}");
                    }
                });
            }
            if !progressed {
                break;
            }
        }

        let redis_active = infra
            .as_ref()
            .is_some_and(|i| i.client.mode().queue_enabled() && i.client.is_available());
        let mut wait_dur = if redis_active && listener.is_some() {
            Duration::from_secs(30)
        } else {
            Duration::from_secs(1)
        };
        if followups.len() == FOLLOWUP_CONCURRENCY {
            // A due follow-up cannot run yet. Avoid busy-looping on its
            // deadline but continue polling for independent outgoing sends.
            wait_dur = wait_dur.min(Duration::from_secs(1));
        } else if let Ok(Some(next_at)) = queue.next_pending_run_at().await {
            let until = (next_at - Utc::now())
                .to_std()
                .unwrap_or(Duration::from_millis(50))
                .max(Duration::from_millis(50));
            wait_dur = wait_dur.min(until);
        }

        let fallback = tokio::time::sleep(wait_dur);
        tokio::pin!(fallback);
        loop {
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|stop| *stop) => return Ok(()),
                res = async {
                    match listener.as_mut() {
                        Some(pg_listener) => pg_listener.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Err(err) = res {
                        tracing::warn!("Mail send worker LISTEN disconnected, falling back to scan: {err}");
                        listener = None;
                    }
                    break;
                }
                sig = async {
                    match infra_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match sig {
                        Ok(getrich_infra::InfraSignal::QueueDue { queue: ref q })
                            if q == MAIL_SEND_QUEUE || q == "delayed" => break,
                        Ok(_) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            infra_rx = None;
                            continue;
                        }
                    }
                }
                completed = followups.join_next(), if !followups.is_empty() => {
                    if let Some(Err(err)) = completed {
                        tracing::warn!("Mail send followup task ended: {err}");
                    }
                    break;
                }
                _ = &mut fallback => break,
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_mail_send_job(
    queue: &BackgroundJobQueue,
    archive: &MailArchiveStore,
    accounts: &PostgresNylasStore,
    client: &NylasClient,
    settings: &NylasSettings,
    live_settings: &watch::Receiver<Option<SavedNylasSettings>>,
    infra: Option<&Arc<getrich_infra::InfraRuntime>>,
    job: BackgroundJob,
) -> Result<(), DbError> {
    let Some(lease_token) = job.lease_token else {
        return Ok(());
    };
    if !live_settings.borrow().as_ref().is_some_and(|c| c.enabled) {
        let retry_at = Utc::now() + ChronoDuration::seconds(60);
        queue
            .finish(
                job.id,
                lease_token,
                "failed",
                Some("integration_disabled"),
                Some(retry_at),
            )
            .await?;
        return Ok(());
    }

    let send_job: MailSendPayload = match job
        .payload
        .as_ref()
        .and_then(|v| serde_json::from_value(v.clone()).ok())
    {
        Some(p) => p,
        None => {
            queue
                .finish(job.id, lease_token, "failed", Some("invalid_payload"), None)
                .await?;
            return Ok(());
        }
    };

    let mailbox =
        if send_job.app_id == settings.application_id && send_job.region == settings.region_str() {
            accounts
                .list_accounts()
                .await?
                .into_iter()
                .find(|account| account.id == send_job.account_id)
        } else {
            None
        };
    let Some(mailbox) = mailbox else {
        queue
            .finish(
                job.id,
                lease_token,
                "failed",
                Some("mail_not_connected"),
                None,
            )
            .await?;
        return Ok(());
    };
    // Do not submit a queued editor snapshot if its provider draft changed
    // after enqueue. Nothing has gone to the provider on this attempt yet.
    if let Some(source) = queue.draft_source_for_mail_job(job.id).await?
        && source.provider_draft_id.is_some()
    {
        let same_scope = source.grant_ref == send_job.account_id
            && source.app_id == send_job.app_id
            && source.region == send_job.region;
        let checked = if same_scope {
            crate::routes::mail_drafts::draft_send_version_matches(client, settings, &source).await
        } else {
            Ok(false)
        };
        let issue = match checked {
            Ok(true) => None,
            Ok(false) => Some(("mail_draft_conflict", None)),
            Err(err) if err.code == "provider_not_found" => Some(("mail_draft_conflict", None)),
            Err(err) if err.code == "provider_auth" => Some(("provider_auth", None)),
            Err(err) => Some((
                "mail_draft_check_unavailable",
                send_retry_at(err.retry_after.as_deref(), job.attempts),
            )),
        };
        if let Some((code, retry_at)) = issue {
            queue
                .finish(job.id, lease_token, "failed", Some(code), retry_at)
                .await?;
            return Ok(());
        }
    }
    let admission = match tokio::time::timeout(
        Duration::from_secs(8),
        client.admit_send(settings, &send_job.account_id),
    )
    .await
    {
        Ok(Ok(admission)) => admission,
        result => {
            // Capacity waits have not touched the provider. Pending/failed is
            // definite and may be retried safely without evidence read-back.
            let (code, hint) = match &result {
                Ok(Err(error)) => (error.code, error.retry_after.as_deref()),
                _ => ("provider_unavailable", None),
            };
            queue
                .finish(
                    job.id,
                    lease_token,
                    "failed",
                    Some(code),
                    send_retry_at(hint, job.attempts),
                )
                .await?;
            return Ok(());
        }
    };
    let mut provider_payload = send_job.payload;
    let sent_evidence_supported = mail_send_recovery::google(mailbox.provider.as_deref());
    if !queue
        .begin_mail_submission(job.id, lease_token, sent_evidence_supported)
        .await?
    {
        return Ok(());
    }
    if sent_evidence_supported {
        mail_send_recovery::attach_marker(&mut provider_payload, job.id);
    }
    // An additional attempt is only made after a definitive rejection (429)
    // or no provider call. Nylas caches 429s against the old key, so a new
    // provider key must represent this distinct, durable attempt.
    let provider_key = if job.attempts == 1 {
        send_job.request_key.clone()
    } else {
        format!("{}.{}", send_job.request_key, job.attempts)
    };
    match admission.send(&provider_payload, &provider_key).await {
        Ok(receipt) => {
            let archive_snapshot = send_job.archive_snapshot;
            let sent_id = receipt.message_id.as_str();
            let sent_thread = receipt.thread_id.as_deref();
            // A sent message should appear promptly even when the provider webhook
            // arrives late. Run the exact read-back outside the send slot.
            let reader_receipt = sent_thread
                .filter(|thread| !thread.is_empty() && !sent_id.is_empty())
                .map(|thread| SentReaderReceipt {
                    message_id: sent_id.to_owned(),
                    thread_id: thread.to_owned(),
                });
            let followup_payload = (archive_snapshot.is_some()
                || send_job.restore_inbox_target.is_some()
                || reader_receipt.is_some())
            .then(|| {
                serde_json::to_value(MailSendFollowupPayload {
                    send_job_id: job.id,
                    app_id: send_job.app_id.clone(),
                    region: send_job.region.clone(),
                    account_id: send_job.account_id.clone(),
                    source_message: send_job.source_message.clone(),
                    archive_target: send_job.archive_target.clone(),
                    restore_inbox_target: send_job.restore_inbox_target.clone(),
                    archive_snapshot: archive_snapshot.clone(),
                    reader_receipt,
                })
            })
            .transpose()
            .unwrap_or(None);
            if !queue
                .record_mail_accept_with_followup(
                    job.id,
                    lease_token,
                    sent_id,
                    sent_thread,
                    send_job.archive_target.as_ref().map(|_| {
                        if followup_payload.is_some() {
                            MAIL_SENT_ARCHIVE_PENDING
                        } else {
                            MAIL_SENT_ARCHIVE_FAILED
                        }
                    }),
                    followup_payload.as_ref(),
                )
                .await?
            {
                tracing::warn!(job_id = %job.id, "Mail send accepted but its local lease was already superseded");
                return Ok(());
            }
            if archive
                .confirm_synced_sent_copies(
                    &send_job.app_id,
                    &send_job.region,
                    &send_job.account_id,
                    Some(sent_id),
                )
                .await
                .is_err()
            {
                tracing::warn!(job_id = %job.id, "Could not persist existing Sent folder observation");
            }
            if let Some(ref digest) = send_job.prepared_digest
                && archive
                    .confirm_receipt(
                        &send_job.app_id,
                        &send_job.region,
                        &send_job.account_id,
                        digest,
                        sent_id,
                        sent_thread,
                    )
                    .await
                    .is_err()
            {
                tracing::warn!(job_id = %job.id, "Mail send accepted but tracking could not be linked");
            }
            if send_job.source_thread.is_some() {
                let conv_store = getrich_db::mail_conversations::MailConversationStore::new(
                    archive.pool().clone(),
                );
                if let Err(err) = conv_store
                    .complete_send_link(
                        &send_job.app_id,
                        &send_job.region,
                        &send_job.account_id,
                        &send_job.request_key,
                        sent_id,
                        sent_thread,
                    )
                    .await
                {
                    tracing::warn!(
                        "Mail send confirmed but logical conversation link deferred for reconciliation: {err}"
                    );
                }
            }
            if let Some(infra) = infra {
                crate::state::invalidate_mail_scope_with_infra(
                    infra,
                    &send_job.app_id,
                    &send_job.region,
                    &send_job.account_id,
                )
                .await;
            }
            // 归档与恢复收件箱已由 record_mail_accept_with_followup 原子入队，
            // 交由独立 mail.send_followup 任务异步执行，不阻塞后续发信队列。
        }
        Err(err) => match classify_send_error(err.code) {
            SendFailureDisposition::RetryRateLimit
                if job.attempts < i32::from(job.max_attempts) =>
            {
                let retry_at = send_retry_at(err.retry_after.as_deref(), job.attempts);
                queue
                    .finish(job.id, lease_token, "failed", Some(err.code), retry_at)
                    .await?;
            }
            SendFailureDisposition::UnconfirmedBlocked => {
                queue
                    .finish(
                        job.id,
                        lease_token,
                        "blocked",
                        Some("send_unconfirmed"),
                        None,
                    )
                    .await?;
            }
            SendFailureDisposition::TerminalFailed | SendFailureDisposition::RetryRateLimit => {
                queue
                    .finish(job.id, lease_token, "failed", Some(err.code), None)
                    .await?;
            }
        },
    }
    Ok(())
}

async fn execute_mail_followup_job(
    queue: &BackgroundJobQueue,
    archive: &MailArchiveStore,
    client: &NylasClient,
    settings: &NylasSettings,
    live_settings: &watch::Receiver<Option<SavedNylasSettings>>,
    infra: Option<&Arc<getrich_infra::InfraRuntime>>,
    job: BackgroundJob,
) -> Result<(), DbError> {
    let Some(lease_token) = job.lease_token else {
        return Ok(());
    };
    if !live_settings.borrow().as_ref().is_some_and(|c| c.enabled) {
        let retry_at = Utc::now() + ChronoDuration::seconds(60);
        queue
            .finish(
                job.id,
                lease_token,
                "failed",
                Some("integration_disabled"),
                Some(retry_at),
            )
            .await?;
        return Ok(());
    }
    let Some(followup) = job
        .payload
        .as_ref()
        .and_then(|v| serde_json::from_value::<MailSendFollowupPayload>(v.clone()).ok())
    else {
        queue
            .finish(job.id, lease_token, "failed", Some("invalid_payload"), None)
            .await?;
        return Ok(());
    };

    let mut outcome: Result<(), NylasError> = Ok(());
    if followup.app_id != settings.application_id || followup.region != settings.region_str() {
        outcome = Err(NylasError::new("mail_not_connected", None));
    } else if let Some(target) = &followup.archive_target {
        outcome = if let Some(snapshot) = &followup.archive_snapshot {
            apply_verified_archive(
                client,
                settings,
                &followup.account_id,
                Some(archive),
                target,
                &snapshot.inbox,
                snapshot.destination.as_deref(),
                Some(&snapshot.members),
            )
            .await
        } else {
            // An older, unfenced job has no authority to move today’s Inbox members.
            Err(NylasError::new("mail_archive_snapshot_unavailable", None))
        };
    } else if let Some(target) = &followup.restore_inbox_target {
        outcome = restore_archived_reply_to_inbox(
            client,
            settings,
            &followup.account_id,
            Some(archive),
            target,
            followup.source_message.as_deref(),
        )
        .await
        .map(|_| ());
    }

    if outcome.is_ok()
        && let Some(receipt) = &followup.reader_receipt
    {
        let readback =
            mirror_sent_reply(client, settings, archive, &followup.account_id, receipt).await;
        if followup.archive_target.is_none() && followup.restore_inbox_target.is_none() {
            outcome = readback;
        } else if let Err(error) = readback {
            // Reader sync is not evidence that the folder mutation failed.
            tracing::warn!(
                code = error.code,
                "Accepted reply read-back deferred to mailbox sync"
            );
        }
    }
    if (followup.archive_target.is_some()
        || followup.restore_inbox_target.is_some()
        || followup.reader_receipt.is_some())
        && let Some(infra) = infra
    {
        // Even on partial Err, some messages in the thread may have committed
        // archive/inbox folder updates, so always invalidate this account scope.
        crate::state::invalidate_mail_scope_with_infra(
            infra,
            &settings.application_id,
            settings.region_str(),
            &followup.account_id,
        )
        .await;
    }
    match outcome {
        Ok(()) => {
            queue
                .finish(job.id, lease_token, "succeeded", None, None)
                .await?;
        }
        Err(err) => {
            let retry_at = if matches!(
                err.code,
                "provider_limit"
                    | "provider_unavailable"
                    | "nylas_timeout"
                    | "storage_error"
                    | "sent_reply_not_visible"
            ) && job.attempts < i32::from(job.max_attempts)
            {
                send_retry_at(err.retry_after.as_deref(), job.attempts)
            } else {
                None
            };
            queue
                .finish(job.id, lease_token, "failed", Some(err.code), retry_at)
                .await?;
        }
    }
    Ok(())
}

async fn mirror_sent_reply(
    client: &NylasClient,
    settings: &NylasSettings,
    archive: &MailArchiveStore,
    grant: &str,
    receipt: &SentReaderReceipt,
) -> Result<(), NylasError> {
    let observed = Utc::now();
    let response = client
        .message(settings, grant, &receipt.message_id)
        .await
        .map_err(|error| {
            if error.code == "provider_not_found" {
                NylasError::new("sent_reply_not_visible", None)
            } else {
                error
            }
        })?;
    let data = response.get("data").unwrap_or(&response);
    if data.get("id").and_then(|v| v.as_str()) != Some(receipt.message_id.as_str())
        || data.get("thread_id").and_then(|v| v.as_str()) != Some(receipt.thread_id.as_str())
        || data.get("body").and_then(|v| v.as_str()).is_none()
    {
        return Err(NylasError::new("sent_reply_not_visible", None));
    }
    archive
        .write_message(
            &settings.application_id,
            settings.region_str(),
            grant,
            None,
            data,
            observed,
            None,
        )
        .await
        .map_err(|_| NylasError::new("storage_error", None))?;
    Ok(())
}

fn send_retry_at(retry_after: Option<&str>, attempts: i32) -> Option<chrono::DateTime<Utc>> {
    let now = Utc::now();
    let retry_at = retry_delay(retry_after, attempts).max(webhook_cooldown_until(retry_after, now));
    (retry_at <= now + ChronoDuration::minutes(30)).then_some(retry_at)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unrecognized_404_is_not_message_absence_and_archive_keeps_partial_proofs() {
        use axum::{
            Json, Router,
            extract::Path,
            http::StatusCode,
            response::IntoResponse,
            routing::{get, put},
        };
        use getrich_core::contracts::NylasRegion;
        use serde_json::json;
        let provider = Router::new()
            .route(
                "/v3/grants/fixture/messages",
                get(|| async {
                    Json(json!({"data":[
                        {"id":"one","thread_id":"target","folders":["INBOX"]},
                        {"id":"two","thread_id":"target","folders":["INBOX"]}
                    ]}))
                }),
            )
            .route(
                "/v3/grants/fixture/messages/{id}",
                get(|Path(id): Path<String>| async move {
                    if id == "html" {
                        (
                            StatusCode::NOT_FOUND,
                            "<html>missing reverse proxy route</html>",
                        )
                            .into_response()
                    } else {
                        let kind = match id.as_str() {
                            "grant" => "grant.not_found",
                            "listed" => "api.not_found_error",
                            "partial" => "api.partial_not_found_error",
                            _ => "unexpected.kind",
                        };
                        (
                            StatusCode::NOT_FOUND,
                            Json(json!({"request_id":"fixture","error":{"type":kind}})),
                        )
                            .into_response()
                    }
                })
                .merge(put(|Path(id): Path<String>| async move {
                    if id == "one" {
                        Json(json!({"data":{"id":"one","thread_id":"target","folders":[]}}))
                    } else {
                        // An HTTP 2xx response for the wrong id is not proof.
                        Json(json!({"data":{"id":"sibling","thread_id":"target","folders":[]}}))
                    }
                })),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
        let settings = NylasSettings {
            application_id: "fixture".into(),
            api_key: "fixture-key".into(),
            region: NylasRegion::Us,
            base_url_override: Some(format!("http://{addr}")),
        };
        let client = NylasClient::new();
        for (id, code) in [
            ("grant", "provider_auth"),
            ("listed", CORROBORATE_MESSAGE_ABSENCE),
            ("partial", "invalid_response"),
            ("html", "invalid_response"),
            ("unknown", "invalid_response"),
        ] {
            assert_eq!(
                client
                    .message(&settings, "fixture", id)
                    .await
                    .unwrap_err()
                    .code,
                code
            );
        }
        let report = client
            .archive_inbox_messages(&settings, "fixture", "target", "INBOX", None)
            .await;
        assert_eq!(report.confirmed.len(), 1);
        assert_eq!(report.confirmed[0].provider_id, "one");
        assert_eq!(report.error.unwrap().code, "invalid_response");
        server.abort();
    }

    #[tokio::test]
    async fn stopped_or_disconnected_worker_does_not_start_another_poll() {
        let (send, mut receive) = watch::channel(true);
        assert!(!poll_after(&mut receive, Duration::ZERO).await);
        drop(send);
        let (send, mut receive) = watch::channel(false);
        drop(send);
        assert!(!poll_after(&mut receive, Duration::ZERO).await);
    }

    #[tokio::test]
    async fn reply_archive_moves_single_folder_members_and_never_guesses_missing_labels() {
        use axum::{
            Json, Router,
            extract::Query,
            routing::{get, put},
        };
        use getrich_core::contracts::NylasRegion;
        use serde_json::{Value, json};
        use std::collections::HashMap;
        let (writes, mut written) = tokio::sync::mpsc::unbounded_channel();
        let provider = Router::new()
            .route("/v3/grants/fixture/folders", get(|| async {
                Json(json!({"data":[{"id":"archive-folder","attributes":["\\Archive"]}]}))
            }))
            .route("/v3/grants/fixture/messages", get(|Query(q): Query<HashMap<String,String>>| async move {
                let row = match q["thread_id"].as_str() {
                    "reply" => json!({"id":"one","thread_id":"reply","folders":["INBOX"]}),
                    "unknown-cursor" => return Json(json!({"data":[],"next_cursor":1})),
                    "already-archived" => json!({"id":"two","thread_id":"already-archived","folders":["archive-folder"]}),
                    _ => json!({"id":"three","thread_id":"missing-labels"}),
                };
                Json(json!({"data":[row]}))
            }))
            .route("/v3/grants/fixture/messages/one", put(move |Json(value):Json<Value>| {
                let writes = writes.clone();
                async move {
                    writes.send(value).unwrap();
                    Json(json!({"data":{"id":"one","thread_id":"reply","folders":["archive-folder"]}}))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, provider).await.unwrap();
        });
        let settings = NylasSettings {
            application_id: "fixture".into(),
            api_key: "fixture-key".into(),
            region: NylasRegion::Us,
            base_url_override: Some(format!("http://{addr}")),
        };
        let client = NylasClient::new();
        for (thread, succeeded) in [
            ("reply", true),
            ("already-archived", true),
            ("missing-labels", false),
            ("unknown-cursor", false),
        ] {
            let target = ReplyArchiveTarget {
                thread: thread.into(),
                inbox_folder: Some("INBOX".into()),
                gmail: false,
            };
            assert_eq!(
                archive_sent_reply(&client, &settings, "fixture", None, &target).await,
                succeeded
            );
        }
        assert_eq!(
            written.try_recv().unwrap(),
            json!({"folders":["archive-folder"]})
        );
        assert!(written.try_recv().is_err());
        task.abort();
    }

    #[tokio::test]
    async fn send_archive_snapshot_cannot_move_a_later_reply() {
        use axum::{
            Json, Router,
            extract::Path,
            routing::{get, put},
        };
        use getrich_core::contracts::NylasRegion;
        use serde_json::{Value, json};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let calls = Arc::new(AtomicUsize::new(0));
        let provider = Router::new()
            .route("/v3/grants/fixture/messages", get(move || {
                let calls = calls.clone();
                async move {
                    let mut data = vec![json!({"id":"during-admission","thread_id":"thread","grant_id":"fixture","folders":["INBOX","CUSTOM"]})];
                    if calls.fetch_add(1, Ordering::SeqCst) > 0 {
                        data.push(json!({"id":"later-reply","thread_id":"thread","grant_id":"fixture","folders":["INBOX","CUSTOM"]}));
                    }
                    Json(json!({"data":data}))
                }
            }))
            .route("/v3/grants/fixture/messages/{id}", put(|Path(id):Path<String>, Json(body):Json<Value>| async move {
                assert_eq!(id,"during-admission");
                assert_eq!(body["folders"], json!(["CUSTOM"]));
                Json(json!({"data":{"id":id,"thread_id":"thread","grant_id":"fixture","folders":["CUSTOM"]}}))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
        let settings = NylasSettings {
            application_id: "fixture".into(),
            api_key: "fixture-key".into(),
            region: NylasRegion::Us,
            base_url_override: Some(format!("http://{addr}")),
        };
        let client = NylasClient::new();
        let members = client
            .snapshot_inbox_archive_members(&settings, "fixture", "thread", "INBOX", true)
            .await
            .unwrap()
            .into_iter()
            .collect();
        let report = client
            .archive_selected_inbox_messages(
                &settings,
                "fixture",
                "thread",
                "INBOX",
                None,
                Some(&members),
            )
            .await;
        assert!(report.error.is_none());
        assert_eq!(report.confirmed.len(), 1);
        assert_eq!(report.confirmed[0].provider_id, "during-admission");
        task.abort();
    }

    #[tokio::test]
    async fn gmail_archive_updates_each_inbox_message_without_writing_sent_label() {
        use axum::{Json, Router, routing::get};
        use getrich_core::contracts::NylasRegion;
        use serde_json::{Value, json};
        let (writes, mut written) = tokio::sync::mpsc::unbounded_channel();
        let provider = Router::new()
            .route(
                "/v3/grants/fixture/messages",
                get(|| async {
                    Json(json!({"data":[
                        {"id":"one","thread_id":"target","folders":["INBOX","SENT","IMPORTANT","CUSTOM"]},
                        {"id":"two","thread_id":"target","folders":["DIFFERENT"]},
                    ]}))
                }),
            )
            .route(
                "/v3/grants/fixture/messages/one",
                axum::routing::put(move |Json(body): Json<Value>| {
                    let writes = writes.clone();
                    async move {
                        writes.send(body).unwrap();
                        Json(json!({"data":{"id":"one","thread_id":"target","folders":["SENT","IMPORTANT","CUSTOM"]}}))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, provider).await.unwrap();
        });
        let settings = NylasSettings {
            application_id: "fixture".into(),
            api_key: "fixture-key".into(),
            region: NylasRegion::Us,
            base_url_override: Some(format!("http://{addr}")),
        };
        let target = ReplyArchiveTarget {
            thread: "target".into(),
            inbox_folder: Some("INBOX".into()),
            gmail: true,
        };
        assert!(archive_sent_reply(&NylasClient::new(), &settings, "fixture", None, &target).await);
        assert_eq!(
            written.try_recv().unwrap(),
            json!({"folders":["IMPORTANT","CUSTOM"]})
        );
        assert!(written.try_recv().is_err());
        task.abort();
    }

    #[tokio::test]
    async fn gmail_reply_restores_archived_thread_to_inbox_preserving_labels() {
        use axum::{Json, Router, routing::get};
        use getrich_core::contracts::NylasRegion;
        use serde_json::json;

        let (tx, mut written) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
        let provider = Router::new()
            .route(
                "/v3/grants/fixture/messages",
                get(|| async {
                    Json(json!({
                        "data": [
                            {"id": "archived-msg", "thread_id": "t-arch", "grant_id": "fixture", "folders": ["IMPORTANT", "CUSTOM"]},
                            {"id": "sent-msg", "thread_id": "t-arch", "grant_id": "fixture", "folders": ["SENT"]}
                        ]
                    }))
                }),
            )
            .route(
                "/v3/grants/fixture/messages/archived-msg",
                axum::routing::put({
                    let tx = tx.clone();
                    move |Json(body): Json<serde_json::Value>| async move {
                        tx.send(body).unwrap();
                        Json(json!({
                            "data": {
                                "id": "archived-msg",
                                "thread_id": "t-arch",
                                "grant_id": "fixture",
                                "folders": ["IMPORTANT", "CUSTOM", "INBOX"]
                            }
                        }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, provider).await.unwrap();
        });
        let settings = NylasSettings {
            application_id: "fixture".into(),
            api_key: "fixture-key".into(),
            region: NylasRegion::Us,
            base_url_override: Some(format!("http://{addr}")),
        };
        let target = ReplyArchiveTarget {
            thread: "t-arch".into(),
            inbox_folder: Some("INBOX".into()),
            gmail: true,
        };
        assert!(
            restore_archived_reply_to_inbox(
                &NylasClient::new(),
                &settings,
                "fixture",
                None,
                &target,
                Some("archived-msg"),
            )
            .await
            .unwrap()
        );
        assert_eq!(
            written.try_recv().unwrap(),
            json!({"folders": ["IMPORTANT", "CUSTOM", "INBOX"]})
        );
        task.abort();
    }

    #[test]
    fn classify_send_error_never_retries_ambiguous_failures() {
        assert_eq!(
            classify_send_error("provider_limit"),
            SendFailureDisposition::RetryRateLimit
        );
        assert_eq!(
            classify_send_error("invalid_mail_input"),
            SendFailureDisposition::TerminalFailed
        );
        assert_eq!(
            classify_send_error("nylas_timeout"),
            SendFailureDisposition::UnconfirmedBlocked
        );
        assert_eq!(
            classify_send_error("provider_unavailable"),
            SendFailureDisposition::UnconfirmedBlocked
        );
    }
}
