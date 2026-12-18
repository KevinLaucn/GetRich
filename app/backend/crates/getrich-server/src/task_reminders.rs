use std::sync::Arc;
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use getrich_core::contracts::job_queue::compute_backoff_secs;
use getrich_core::task_contracts::TaskReminderJobPayload;
use getrich_db::jobs::BackgroundJobQueue;
use getrich_db::tasks::{TASK_REMINDER_JOB_TYPE, TaskStore};
use sqlx::postgres::PgListener;
use tokio::sync::watch;

use crate::state::AppState;

const LEASE_DURATION_MS: i64 = 60_000;
const POLL_INTERVAL: Duration = Duration::from_secs(15);

pub fn start(state: &Arc<AppState>, stop: watch::Receiver<bool>) -> tokio::task::JoinHandle<()> {
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let Some(store) = state.tasks.clone() else {
            return;
        };
        let pool = Some(store.pool().clone());
        let queue = store.reminder_job_queue();
        run_loop(store, queue, pool, stop).await;
    })
}

async fn run_loop(
    store: TaskStore,
    queue: BackgroundJobQueue,
    pool: Option<sqlx::PgPool>,
    mut stop: watch::Receiver<bool>,
) {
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

    let mut poll = tokio::time::interval(POLL_INTERVAL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if *stop.borrow() {
            break;
        }
        drain_due(&store, &queue).await;

        tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    break;
                }
            }
            _ = poll.tick() => {}
            res = async {
                match listener.as_mut() {
                    Some(l) => l.recv().await.ok(),
                    None => std::future::pending::<Option<sqlx::postgres::PgNotification>>().await,
                }
            } => {
                if res.is_none() {
                    listener = None;
                }
            }
        }
    }
}

async fn drain_due(store: &TaskStore, queue: &BackgroundJobQueue) {
    loop {
        let claimed = match queue
            .claim(&[TASK_REMINDER_JOB_TYPE], LEASE_DURATION_MS)
            .await
        {
            Ok(Some(job)) => job,
            Ok(None) => break,
            Err(err) => {
                tracing::warn!(error = %err, "task reminder claim failed");
                break;
            }
        };
        let Some(lease_token) = claimed.lease_token else {
            break;
        };

        let Ok(payload) = claimed
            .payload
            .clone()
            .ok_or(())
            .and_then(|v| serde_json::from_value::<TaskReminderJobPayload>(v).map_err(|_| ()))
        else {
            let _ = queue
                .finish(
                    claimed.id,
                    lease_token,
                    "failed",
                    Some("invalid_payload"),
                    None,
                )
                .await;
            continue;
        };

        match store.trigger_due_reminder(&payload).await {
            Ok(_) => {
                let _ = queue
                    .finish(claimed.id, lease_token, "succeeded", None, None)
                    .await;
            }
            Err(err) => {
                tracing::warn!(error = %err, task_id = %payload.task_id, "task reminder trigger failed");
                let retry_secs =
                    compute_backoff_secs(claimed.attempts.max(1) as i32, 15, 900) as i64;
                let retry_at = Utc::now() + ChronoDuration::seconds(retry_secs);
                let _ = queue
                    .finish(
                        claimed.id,
                        lease_token,
                        "failed",
                        Some("trigger_failed"),
                        Some(retry_at),
                    )
                    .await;
            }
        }
    }
}
