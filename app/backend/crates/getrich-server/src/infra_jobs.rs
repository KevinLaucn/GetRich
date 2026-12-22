use crate::state::AppState;
use futures::StreamExt;
use getrich_infra::InfraSignal;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::JoinHandle;

const SCHEDULER_TICK: Duration = Duration::from_millis(500);
const HEALTH_TICK: Duration = Duration::from_secs(30);

async fn wait_stop(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|s| *s).await;
}

pub struct InfraJobsHandle {
    _tasks: Vec<JoinHandle<()>>,
}

pub fn start(state: &Arc<AppState>, stop: watch::Receiver<bool>) -> Option<InfraJobsHandle> {
    if !state.infra.client.mode().cache_enabled() {
        return None;
    }
    let mut tasks = Vec::new();

    // 1. Periodic health ping & automatic reconnect recovery
    {
        let infra = Arc::clone(&state.infra);
        let mut stop_rx = stop.clone();
        tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(HEALTH_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = wait_stop(&mut stop_rx) => break,
                    _ = interval.tick() => {
                        let _ = infra.client.ping().await;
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
