use crate::{auth::AccountSessionStore, state::AppState};
use getrich_core::contracts::job_queue::{JobOutcome, JobQueueStore, compute_backoff_secs};
use getrich_core::routines::{ActionError, ActionRequest, RoutineAction};
use getrich_db::{routines::ROUTINE_JOB, tasks::TaskStore};
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{Duration, MissedTickBehavior},
};

pub fn start(state: &Arc<AppState>, mut stop: watch::Receiver<bool>) -> Option<JoinHandle<()>> {
    let state = state.clone();
    state.tasks.as_ref()?;
    state.sessions.as_ref().filter(|s| s.is_configured())?;
    Some(tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
        while !*stop.borrow() {
            tokio::select! {
                _ = interval.tick() => {
                    if let Err(stage) = tick_app(&state).await {
                        tracing::warn!(stage, "routine worker failed");
                    }
                },
                _ = stop.changed() => break,
            }
        }
    }))
}

pub(crate) fn script<'a>(
    code: &'a str,
    input: &'a serde_json::Value,
) -> getrich_core::routines::ScriptFuture<'a> {
    Box::pin(crate::routine_script::run(code, input, false))
}

pub async fn tick_app(state: &AppState) -> Result<(), &'static str> {
    let store = state.tasks.as_ref().ok_or("tasks")?;
    let sessions = state
        .sessions
        .as_deref()
        .filter(|s| s.is_configured())
        .ok_or("sessions")?;
    // Keep the largest provider future off the worker's nested queue stack.
    tick(store, sessions, |request| {
        Box::pin(dispatch(state, request))
    })
    .await
}

async fn dispatch(state: &AppState, request: ActionRequest) -> Result<Value, ActionError> {
    if let RoutineAction::AiAgent {
        instruction,
        body,
        json_output,
    } = &request.action
    {
        return crate::routine_ai::generate(
            state,
            &request.account,
            instruction,
            body,
            *json_output,
        )
        .await;
    }
    let send = async {
        match &request.action {
            RoutineAction::Http { .. } => crate::routine_http::send(&request).await,
            _ => crate::routine_delivery::deliver(state, &request).await,
        }
    };
    // Chat Core owns its 20-second provider deadline and must have time to
    // finalize its send intent before the outer job deadline.
    tokio::time::timeout(Duration::from_secs(45), send)
        .await
        .map_err(|_| ActionError::Uncertain("提交超时，请先核实目标服务的记录".into()))?
}

pub async fn tick<F>(
    store: &TaskStore,
    sessions: &AccountSessionStore,
    dispatch: impl Fn(ActionRequest) -> F + Copy,
) -> Result<(), &'static str>
where
    F: Future<Output = Result<Value, ActionError>>,
{
    let allowed = |email: &str| sessions.allows_account(email);
    store
        .dispatch_routine_inbox(allowed)
        .await
        .map_err(|_| "inbox")?;
    store
        .schedule_routines(allowed)
        .await
        .map_err(|_| "schedule")?;
    for ws in store.routine_workspaces().await.map_err(|_| "workspaces")? {
        let queue = store.routine_queue(ws);
        for _ in 0..32 {
            let Some(job) = JobQueueStore::claim(&queue, &[ROUTINE_JOB], 60_000)
                .await
                .map_err(|_| "claim")?
            else {
                break;
            };
            let Some(token) = job.lease_token else {
                continue;
            };
            let outcome = match store
                .execute_routine_step(&job, allowed, script, dispatch)
                .await
            {
                Ok(()) => JobOutcome::Succeeded,
                Err(_) if job.attempts < i32::from(job.max_attempts) => JobOutcome::Retry {
                    delay_secs: compute_backoff_secs(job.attempts, 2, 60),
                    error_code: "routine_step_retry".into(),
                },
                Err(_) => JobOutcome::Failed {
                    error_code: "routine_step_failed".into(),
                },
            };
            JobQueueStore::finish(&queue, job.id, token, &outcome)
                .await
                .map_err(|_| "finish")?;
        }
    }
    Ok(())
}
