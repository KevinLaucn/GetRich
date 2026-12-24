use crate::state::AppState;
use futures::StreamExt;
use getrich_db::jobs::BackgroundJobQueue;
use getrich_infra::{InfraSignal, JobRef, QueuePriority};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::JoinHandle;

const SCHEDULER_TICK: Duration = Duration::from_millis(500);
const HEALTH_TICK: Duration = Duration::from_secs(30);

async fn wait_stop(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|s| *s).await;
}

// Bounded durable recovery for commits whose immediate Redis invalidation
// failed (including process crashes). No DB lookup on cache-hit reads.
async fn recover_mail_cache_invalidations(
    infra: &getrich_infra::InfraRuntime,
    pool: &sqlx::PgPool,
) {
    type Pending = (
        uuid::Uuid,
        uuid::Uuid,
        String,
        String,
        String,
        chrono::DateTime<chrono::Utc>,
    );
    let rows=sqlx::query_as::<_,Pending>(
        "SELECT workspace_id,account_id,app_id,region,grant_id,revision FROM facai.gmail_pending_cache_invalidations(32)"
    ).fetch_all(pool).await;
    let Ok(rows) = rows else {
        tracing::warn!("Gmail cache invalidation recovery could not read pending revisions");
        return;
    };
    for (ws, acct, app_id, region, grant_id, revision) in rows {
        if !crate::state::invalidate_mail_scope_with_infra(infra, &app_id, &region, &grant_id).await
        {
            // Retry on next health tick; avoid flooding a failed Redis instance.
            break;
        }
        if let Err(err) = sqlx::query("SELECT facai.gmail_ack_cache_revision($1,$2,$3)")
            .bind(ws)
            .bind(acct)
            .bind(revision)
            .execute(pool)
            .await
        {
            tracing::warn!(error=%err,"Gmail cache revision recovery acknowledgment failed");
            break;
        }
    }
}

pub struct InfraJobsHandle {
    _tasks: Vec<JoinHandle<()>>,
}

pub fn start(state: &Arc<AppState>, stop: watch::Receiver<bool>) -> Option<InfraJobsHandle> {
    if !state.infra.client.mode().cache_enabled() {
        return None;
    }
    let mut tasks = Vec::new();

    // 1. Periodic health ping, automatic reconnect recovery, and delayed ZSET backfill
    {
        let infra = Arc::clone(&state.infra);
        let pg_pool = state
            .gmail_store
            .as_ref()
            .map(|g| g.pool().clone())
            .or_else(|| state.tasks.as_ref().map(|t| t.pool().clone()));
        let gmail_pool = state.gmail_store.as_ref().map(|g| g.pool().clone());
        let mut stop_rx = stop.clone();
        tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(HEALTH_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut was_available = false;
            loop {
                tokio::select! {
                    biased;
                    _ = wait_stop(&mut stop_rx) => break,
                    _ = interval.tick() => {
                        let available = infra.client.ping().await;
                        if available {
                            infra.cache.flush_pending_invalidations().await;
                            if let Some(pool)=gmail_pool.as_ref() {
                                recover_mail_cache_invalidations(&infra,pool).await;
                            }
                            if !was_available
                                && infra.dispatcher.is_enabled()
                                && let Some(ref pool) = pg_pool
                                && let Ok(pending) = BackgroundJobQueue::list_upcoming_pending(pool, 900, 256).await
                            {
                                for job in pending {
                                    let prio = QueuePriority::from_queue_name(&job.queue);
                                    let job_ref = JobRef {
                                        job_id: job.id,
                                        workspace_id: job.workspace_id,
                                        queue: job.queue,
                                        job_type: job.kind,
                                        run_at_ms: job.run_at.timestamp_millis(),
                                        version: 1,
                                    };
                                    let _ = infra.dispatcher.dispatch(&job_ref, prio).await;
                                }
                            }
                        } else {
                            infra.cache.prune_expired_fences().await;
                        }
                        was_available = available;
                    }
                }
            }
        }));
    }

    // 2. Hybrid mode: delayed ZSET scheduler + single shared Pub/Sub listener
    if state.infra.client.mode().queue_enabled() {
        let infra = Arc::clone(&state.infra);
        let mut stop_rx = stop.clone();
        tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(SCHEDULER_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = wait_stop(&mut stop_rx) => break,
                    _ = interval.tick() => {
                        if !infra.scheduler.is_enabled() {
                            continue;
                        }
                        if let Ok(queues) = infra.scheduler.promote_due(64).await {
                            for queue in queues {
                                infra.emit_local_signal(InfraSignal::QueueDue { queue });
                            }
                        }
                    }
                }
            }
        }));

        let infra_sub = Arc::clone(&state.infra);
        let mut stop_sub = stop;
        tasks.push(tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            loop {
                if *stop_sub.borrow() {
                    break;
                }
                match infra_sub.events.subscribe().await {
                    Ok(mut pubsub) => {
                        backoff = Duration::from_secs(1);
                        let mut stream = pubsub.on_message();
                        loop {
                            tokio::select! {
                                biased;
                                _ = wait_stop(&mut stop_sub) => return,
                                msg = stream.next() => {
                                    let Some(msg) = msg else { break; };
                                    if let Ok(payload) = msg.get_payload::<String>()
                                        && let Ok(sig) = serde_json::from_str::<InfraSignal>(&payload)
                                    {
                                        infra_sub.emit_local_signal(sig);
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => {
                        tokio::select! {
                            biased;
                            _ = wait_stop(&mut stop_sub) => return,
                            _ = tokio::time::sleep(backoff) => {}
                        }
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                    }
                }
            }
        }));
    }

    Some(InfraJobsHandle { _tasks: tasks })
}
