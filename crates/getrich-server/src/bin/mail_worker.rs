use chrono::{Duration as ChronoDuration, Utc};
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::nylas_bindings::PostgresNylasStore;
use getrich_db::pool::{DbRole, open_role_pool};
use getrich_db::webhook_queue::NylasWebhookQueue;
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use getrich_server::mail_reconciliation::MailReconciliation;
use std::time::Duration;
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

#[tokio::main]
async fn main() {
    let settings = match NylasSettings::from_env() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    let pool = match open_role_pool(DbRole::MailSyncWorker).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Worker database connection failed: {e}");
            std::process::exit(1);
        }
    };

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
        webhook_destination: std::env::var("NYLAS_WEBHOOK_DESTINATION_ID")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        webhook_health: None,
    };
    let queue = NylasWebhookQueue::new(pool, &settings.application_id, settings.region_str());
    let (stop, mut stopping) = tokio::sync::watch::channel(false);
    let reconciliation_task = tokio::spawn(async move {
        let delay = Duration::from_millis(1200);
        let mut last_error = std::time::Instant::now() - Duration::from_secs(60);
        loop {
            tokio::select! {
                biased;
                _ = stopping.changed() => break,
                _ = tokio::time::sleep(delay) => {}
            }
            if reconciliation.tick().await.is_err()
                && last_error.elapsed() > Duration::from_secs(60)
            {
                last_error = std::time::Instant::now();
                eprintln!("Could not read mail archive accounts.");
            }
        }
    });
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("register SIGTERM");

    let mut last_prune = std::time::Instant::now() - Duration::from_secs(3600);
    let mut last_error = std::time::Instant::now() - Duration::from_secs(60);

    loop {
        tokio::select! {
            _ = terminate.recv() => break,
            _ = tokio::signal::ctrl_c() => {
                break;
            }
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
        }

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
                if last_error.elapsed() > Duration::from_secs(60) {
                    last_error = std::time::Instant::now();
                    eprintln!("Nylas webhook queue is temporarily unavailable.");
                }
            }
        }

        if last_prune.elapsed() >= Duration::from_secs(3600) {
            last_prune = std::time::Instant::now();
            let _ = queue.prune().await;
        }
    }
    let _ = stop.send(true);
    let _ = reconciliation_task.await;
}
