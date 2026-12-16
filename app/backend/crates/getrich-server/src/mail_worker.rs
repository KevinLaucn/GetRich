//! The production mailbox worker runs inside GetRich's Tokio runtime.
use crate::integration_settings::SavedNylasSettings;
use crate::mail_reconciliation::MailReconciliation;
use chrono::{Duration as ChronoDuration, Utc};
use getrich_db::pool::DbError;
use getrich_db::{
    mail_archive::MailArchiveStore, nylas_bindings::PostgresNylasStore,
    webhook_queue::NylasWebhookQueue,
};
use getrich_integrations::nylas::{NylasClient, NylasError, NylasSettings};
use sqlx::PgPool;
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
        let job = run(pool.clone(), config, destination, worker_rx);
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
        webhook_health: None,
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
    tasks.spawn(consume(queue, archive, client, settings, shutdown));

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

async fn consume(
    queue: NylasWebhookQueue,
    archive: MailArchiveStore,
    client: NylasClient,
    settings: NylasSettings,
    mut stopping: watch::Receiver<bool>,
) {
    let mut last_prune: Option<Instant> = None;
    let mut last_error: Option<Instant> = None;
    while poll_after(&mut stopping, Duration::from_secs(1)).await {
        let token = Uuid::new_v4();
        match queue.claim(token).await {
            Ok(Some(job)) => {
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
                            if archive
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
                                .is_ok()
                            {
                                let _ = queue.finish(job.id, token, None, None).await;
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
                        if job.event_kind == "message.deleted" && e.code == "provider_not_found" {
                            let stored = archive
                                .mark_missing(
                                    &settings.application_id,
                                    settings.region_str(),
                                    &job.grant_ref,
                                    msg_ref,
                                    &job.received_at.to_rfc3339(),
                                )
                                .await;
                            let retry = (stored.is_err() && job.attempts < MAX_ATTEMPTS)
                                .then(|| retry_delay(None, job.attempts));
                            let error = stored.is_err().then_some("storage_error");
                            let _ = queue.finish(job.id, token, retry, error).await;
                        } else {
                            let retryable = matches!(
                                e.code,
                                "provider_limit"
                                    | "provider_unavailable"
                                    | "provider_rejected"
                                    | "provider_not_found"
                                    | "invalid_response"
                            );
                            let code = if retryable || e.code == "provider_auth" {
                                e.code
                            } else {
                                "storage_error"
                            };
                            let retry = if job.attempts < MAX_ATTEMPTS && code != "provider_auth" {
                                Some(retry_delay(e.retry_after.as_deref(), job.attempts))
                            } else {
                                None
                            };
                            let _ = queue.finish(job.id, token, retry, Some(code)).await;
                        }
                    }
                }
            }
            Ok(None) => {}
            Err(_) => {
                if last_error.is_none_or(|last| last.elapsed() > Duration::from_secs(60)) {
                    last_error = Some(Instant::now());
                    eprintln!("Nylas webhook queue is temporarily unavailable.");
                }
            }
        }

        if last_prune.is_none_or(|last| last.elapsed() >= Duration::from_secs(3600)) {
            last_prune = Some(Instant::now());
            let _ = queue.prune().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stopped_or_disconnected_worker_does_not_start_another_poll() {
        let (send, mut receive) = watch::channel(true);
        assert!(!poll_after(&mut receive, Duration::ZERO).await);
        drop(send);
        let (send, mut receive) = watch::channel(false);
        drop(send);
        assert!(!poll_after(&mut receive, Duration::ZERO).await);
    }
}
