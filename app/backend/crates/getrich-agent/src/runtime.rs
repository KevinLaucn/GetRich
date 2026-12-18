use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use getrich_core::agent::{
    AgentEvent, AgentRunStatus, AiModel, ProviderHealth, ReasoningEffort, UsageInfo,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::AgentError;
use crate::policy::{
    AgentExecutionPolicy, normalize_reasoning_effort, validate_prompt, validate_provider_health,
};
use crate::provider::{AgentContextMessage, AiProvider, AiStreamRequest};
use crate::registry::ProviderRegistry;

#[derive(Debug, Clone)]
pub struct AgentRunInput {
    pub run_id: Uuid,
    pub session_id: Uuid,
    pub message_id: Uuid,
    pub account_subject: String,
    pub provider_id: String,
    pub model_id: String,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub prompt: String,
    pub system_instructions: Option<String>,
    pub history: Vec<AgentContextMessage>,
    pub provider_session_ref: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AgentGenerateResult {
    pub run_id: Uuid,
    pub session_id: Uuid,
    pub message_id: Uuid,
    pub content: String,
    pub status: AgentRunStatus,
    pub usage: UsageInfo,
}

#[derive(Clone)]
pub struct AgentRuntime {
    registry: ProviderRegistry,
    policy: AgentExecutionPolicy,
    active_runs: Arc<Mutex<HashMap<Uuid, CancellationToken>>>,
    active_sessions: Arc<Mutex<HashSet<Uuid>>>,
    concurrency_limit: Arc<Semaphore>,
}

struct RunGuard {
    run_id: Uuid,
    session_id: Uuid,
    active_runs: Arc<Mutex<HashMap<Uuid, CancellationToken>>>,
    active_sessions: Arc<Mutex<HashSet<Uuid>>>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if let Ok(mut runs) = self.active_runs.lock() {
            runs.remove(&self.run_id);
        }
        if let Ok(mut sessions) = self.active_sessions.lock() {
            sessions.remove(&self.session_id);
        }
    }
}

impl AgentRuntime {
    pub fn new(registry: ProviderRegistry, policy: AgentExecutionPolicy) -> Self {
        let max_conc = policy.max_concurrent_runs.max(1);
        Self {
            registry,
            policy,
            active_runs: Arc::new(Mutex::new(HashMap::new())),
            active_sessions: Arc::new(Mutex::new(HashSet::new())),
            concurrency_limit: Arc::new(Semaphore::new(max_conc)),
        }
    }

    pub fn registry(&self) -> &ProviderRegistry {
        &self.registry
    }

    pub async fn health(&self, account_subject: &str) -> Vec<ProviderHealth> {
        let providers = self.registry.list();
        let mut results = Vec::with_capacity(providers.len());
        for provider in providers {
            if let Ok(h) = provider.health(account_subject).await {
                results.push(h);
            }
        }
        results
    }

    pub async fn models(
        &self,
        account_subject: &str,
        provider_id: Option<&str>,
    ) -> Result<Vec<AiModel>, AgentError> {
        if let Some(pid) = provider_id {
            let provider = self.registry.get(pid)?;
            return provider.models(account_subject).await;
        }
        let mut all = Vec::new();
        for provider in self.registry.list() {
            if let Ok(models) = provider.models(account_subject).await {
                all.extend(models);
            }
        }
        Ok(all)
    }

    pub fn cancel(&self, run_id: Uuid) -> bool {
        let guard = self.active_runs.lock().expect("active runs lock");
        if let Some(token) = guard.get(&run_id) {
            token.cancel();
            true
        } else {
            false
        }
    }

    pub fn active_run_count(&self) -> usize {
        self.active_runs.lock().expect("active runs lock").len()
    }

    pub async fn stream(
        &self,
        input: AgentRunInput,
    ) -> Result<ReceiverStream<Result<AgentEvent, AgentError>>, AgentError> {
        let prompt = validate_prompt(&input.prompt, self.policy)?;
        let provider: Arc<dyn AiProvider> = self.registry.get(&input.provider_id)?;
        let health = provider.health(&input.account_subject).await?;
        validate_provider_health(&input.provider_id, health.enabled, health.state)?;

        let caps = provider
            .capabilities(&input.account_subject, &input.model_id)
            .await?;
        let reasoning_effort = normalize_reasoning_effort(input.reasoning_effort, &caps);

        let permit = self
            .concurrency_limit
            .clone()
            .try_acquire_owned()
            .map_err(|_| AgentError::ConcurrencyLimit)?;

        {
            let mut sessions = self.active_sessions.lock().expect("active sessions lock");
            if !sessions.insert(input.session_id) {
                return Err(AgentError::SessionBusy);
            }
        }

        let cancel_token = CancellationToken::new();
        {
            let mut runs = self.active_runs.lock().expect("active runs lock");
            runs.insert(input.run_id, cancel_token.clone());
        }

        let guard = RunGuard {
            run_id: input.run_id,
            session_id: input.session_id,
            active_runs: Arc::clone(&self.active_runs),
            active_sessions: Arc::clone(&self.active_sessions),
            _permit: permit,
        };

        let request = AiStreamRequest {
            run_id: input.run_id,
            session_id: input.session_id,
            message_id: input.message_id,
            account_subject: input.account_subject,
            provider_id: input.provider_id,
            model_id: input.model_id,
            reasoning_effort,
            prompt,
            system_instructions: input.system_instructions,
            history: input.history,
            provider_session_ref: if caps.native_sessions {
                input.provider_session_ref
            } else {
                None
            },
            cancel_token: cancel_token.clone(),
        };

        let mut upstream = match provider.stream(request).await {
            Ok(s) => s,
            Err(err) => {
                drop(guard);
                return Err(err);
            }
        };

        let (tx, rx) = mpsc::channel::<Result<AgentEvent, AgentError>>(64);
        let timeout_dur = Duration::from_secs(self.policy.run_timeout_secs.max(5));

        tokio::spawn(async move {
            let _guard = guard;
            let mut seq: i64 = 0;
            let mut terminal_emitted = false;
            let deadline = tokio::time::sleep(timeout_dur);
            tokio::pin!(deadline);

            loop {
                tokio::select! {
                    biased;
                    _ = cancel_token.cancelled() => {
                        if !terminal_emitted {
                            seq += 1;
                            let _ = tx.send(Ok(AgentEvent::Cancelled {
                                run_id: input.run_id,
                                session_id: input.session_id,
                                message_id: input.message_id,
                                sequence: seq,
                                timestamp: Utc::now(),
                            })).await;
                        }
                        break;
                    }
                    _ = &mut deadline => {
                        cancel_token.cancel();
                        if !terminal_emitted {
                            seq += 1;
                            let _ = tx.send(Ok(AgentEvent::Failed {
                                run_id: input.run_id,
                                session_id: input.session_id,
                                message_id: input.message_id,
                                sequence: seq,
                                timestamp: Utc::now(),
                                error: AgentError::Timeout.to_error_info(),
                            })).await;
                        }
                        break;
                    }
                    item = upstream.next() => {
                        match item {
                            Some(Ok(event)) => {
                                if terminal_emitted {
                                    continue;
                                }
                                let is_term = matches!(
                                    event,
                                    AgentEvent::Completed { .. }
                                        | AgentEvent::Cancelled { .. }
                                        | AgentEvent::Failed { .. }
                                );
                                if is_term {
                                    terminal_emitted = true;
                                }
                                seq += 1;
                                if tx.send(Ok(event)).await.is_err() {
                                    cancel_token.cancel();
                                    break;
                                }
                                if is_term {
                                    break;
                                }
                            }
                            Some(Err(err)) => {
                                if !terminal_emitted {
                                    seq += 1;
                                    let _ = tx.send(Ok(AgentEvent::Failed {
                                        run_id: input.run_id,
                                        session_id: input.session_id,
                                        message_id: input.message_id,
                                        sequence: seq,
                                        timestamp: Utc::now(),
                                        error: err.to_error_info(),
                                    })).await;
                                }
                                break;
                            }
                            None => {
                                if !terminal_emitted {
                                    seq += 1;
                                    let _ = tx.send(Ok(AgentEvent::Completed {
                                        run_id: input.run_id,
                                        session_id: input.session_id,
                                        message_id: input.message_id,
                                        sequence: seq,
                                        timestamp: Utc::now(),
                                    })).await;
                                }
                                break;
                            }
                        }
                    }
                }
            }
        });

        Ok(ReceiverStream::new(rx))
    }

    pub async fn generate(&self, input: AgentRunInput) -> Result<AgentGenerateResult, AgentError> {
        let mut stream = self.stream(input.clone()).await?;
        let mut content = String::new();
        let mut status = AgentRunStatus::Completed;
        let mut usage = UsageInfo::default();
        let mut last_error: Option<AgentError> = None;

        while let Some(item) = stream.next().await {
            match item {
                Ok(AgentEvent::TextDelta { text, .. }) => content.push_str(&text),
                Ok(AgentEvent::UsageUpdated { usage: u, .. }) => usage = u,
                Ok(AgentEvent::Cancelled { .. }) => {
                    status = AgentRunStatus::Cancelled;
                    break;
                }
                Ok(AgentEvent::Failed { error, .. }) => {
                    status = AgentRunStatus::Failed;
                    last_error = Some(AgentError::Upstream(error.message));
                    break;
                }
                Ok(AgentEvent::Completed { .. }) => {
                    status = AgentRunStatus::Completed;
                    break;
                }
                Ok(_) => {}
                Err(err) => {
                    status = AgentRunStatus::Failed;
                    last_error = Some(err);
                    break;
                }
            }
        }

        if let Some(err) = last_error {
            return Err(err);
        }

        Ok(AgentGenerateResult {
            run_id: input.run_id,
            session_id: input.session_id,
            message_id: input.message_id,
            content,
            status,
            usage,
        })
    }
}
