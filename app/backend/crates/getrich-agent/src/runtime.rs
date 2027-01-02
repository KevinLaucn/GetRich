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
        self.stream_inner(input, false).await
    }

    pub async fn stream_isolated(
        &self,
        input: AgentRunInput,
    ) -> Result<ReceiverStream<Result<AgentEvent, AgentError>>, AgentError> {
        if input.provider_session_ref.is_some() || !input.history.is_empty() {
            return Err(AgentError::InvalidRequest(
                "独立处理不接受会话上下文".into(),
            ));
        }
        self.stream_inner(input, true).await
    }

    async fn stream_inner(
        &self,
        input: AgentRunInput,
        isolated: bool,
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
            isolated,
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
                        // Give upstream provider a bounded grace period to process cancel_token
                        // (e.g. send turn/interrupt) and emit its own Cancelled terminal event.
                        let grace = tokio::time::sleep(Duration::from_secs(3));
                        tokio::pin!(grace);
                        while !terminal_emitted {
                            tokio::select! {
                                biased;
                                _ = &mut grace => {
                                    break;
                                }
                                item = upstream.next() => {
                                    match item {
                                        Some(Ok(event)) => {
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
                                            let _ = tx.send(Ok(event)).await;
                                            if is_term {
                                                break;
                                            }
                                        }
                                        Some(Err(_)) | None => {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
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
                                    let _ = tx.send(Ok(AgentEvent::Failed {
                                        run_id: input.run_id,
                                        session_id: input.session_id,
                                        message_id: input.message_id,
                                        sequence: seq,
                                        timestamp: Utc::now(),
                                        error: AgentError::Upstream(
                                            "上游流意外中断，未收到完成事件".to_string(),
                                        )
                                        .to_error_info(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{AiEventBoxStream, AiProvider, AiStreamRequest};
    use async_trait::async_trait;
    use getrich_core::agent::{
        AiModel, ModelCapabilities, ProviderHealth, ProviderHealthState, ReasoningEffort,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    struct InterruptProbeProvider {
        upstream_interrupted: Arc<AtomicBool>,
        eof_without_terminal: bool,
    }

    #[async_trait]
    impl AiProvider for InterruptProbeProvider {
        fn id(&self) -> &str {
            "probe"
        }

        fn display_name(&self) -> &str {
            "Probe"
        }

        async fn models(&self, _account_subject: &str) -> Result<Vec<AiModel>, AgentError> {
            Ok(vec![AiModel {
                provider_id: "probe".to_string(),
                model_id: "probe-1".to_string(),
                display_name: "Probe 1".to_string(),
                description: None,
                capabilities: ModelCapabilities {
                    streaming: true,
                    vision: false,
                    tools: false,
                    structured_output: false,
                    reasoning: false,
                    native_sessions: false,
                    usage_reporting: false,
                    supported_reasoning_levels: vec![ReasoningEffort::Medium],
                    max_context_tokens: None,
                },
                is_default: true,
                available: true,
            }])
        }

        async fn capabilities(
            &self,
            _account_subject: &str,
            _model_id: &str,
        ) -> Result<ModelCapabilities, AgentError> {
            Ok(ModelCapabilities {
                streaming: true,
                vision: false,
                tools: false,
                structured_output: false,
                reasoning: false,
                native_sessions: false,
                usage_reporting: false,
                supported_reasoning_levels: vec![ReasoningEffort::Medium],
                max_context_tokens: None,
            })
        }

        async fn health(&self, _account_subject: &str) -> Result<ProviderHealth, AgentError> {
            Ok(ProviderHealth {
                provider_id: "probe".to_string(),
                display_name: "Probe".to_string(),
                enabled: true,
                state: ProviderHealthState::Connected,
                message: None,
                runtime_version: None,
                supports_account_auth: false,
                supports_usage: false,
                checked_at: Utc::now(),
            })
        }

        async fn stream(&self, request: AiStreamRequest) -> Result<AiEventBoxStream, AgentError> {
            let interrupted = Arc::clone(&self.upstream_interrupted);
            let eof_only = self.eof_without_terminal;
            let stream = async_stream::try_stream! {
                yield AgentEvent::Started {
                    run_id: request.run_id,
                    session_id: request.session_id,
                    message_id: request.message_id,
                    sequence: 1,
                    timestamp: Utc::now(),
                };
                if eof_only {
                    yield AgentEvent::TextDelta {
                        run_id: request.run_id,
                        session_id: request.session_id,
                        message_id: request.message_id,
                        sequence: 2,
                        timestamp: Utc::now(),
                        text: "partial".to_string(),
                    };
                    return;
                }
                request.cancel_token.cancelled().await;
                interrupted.store(true, Ordering::SeqCst);
                yield AgentEvent::Cancelled {
                    run_id: request.run_id,
                    session_id: request.session_id,
                    message_id: request.message_id,
                    sequence: 2,
                    timestamp: Utc::now(),
                };
            };
            Ok(Box::pin(stream))
        }
    }

    #[tokio::test]
    async fn cancel_drives_upstream_interrupt_before_dropping_stream() {
        let interrupted = Arc::new(AtomicBool::new(false));
        let registry = ProviderRegistry::new();
        registry.register(Arc::new(InterruptProbeProvider {
            upstream_interrupted: Arc::clone(&interrupted),
            eof_without_terminal: false,
        }));
        let runtime = AgentRuntime::new(registry, AgentExecutionPolicy::default());
        let run_id = Uuid::new_v4();
        let mut stream = runtime
            .stream(AgentRunInput {
                run_id,
                session_id: Uuid::new_v4(),
                message_id: Uuid::new_v4(),
                account_subject: "test@example.test".to_string(),
                provider_id: "probe".to_string(),
                model_id: "probe-1".to_string(),
                reasoning_effort: None,
                prompt: "hi".to_string(),
                system_instructions: None,
                history: vec![],
                provider_session_ref: None,
            })
            .await
            .unwrap();

        let first = stream.next().await.unwrap().unwrap();
        assert!(matches!(first, AgentEvent::Started { .. }));
        assert!(runtime.cancel(run_id));

        let second = stream.next().await.unwrap().unwrap();
        assert!(matches!(second, AgentEvent::Cancelled { .. }));
        assert!(interrupted.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn eof_without_terminal_event_emits_failed_not_completed() {
        let registry = ProviderRegistry::new();
        registry.register(Arc::new(InterruptProbeProvider {
            upstream_interrupted: Arc::new(AtomicBool::new(false)),
            eof_without_terminal: true,
        }));
        let runtime = AgentRuntime::new(registry, AgentExecutionPolicy::default());
        let mut stream = runtime
            .stream(AgentRunInput {
                run_id: Uuid::new_v4(),
                session_id: Uuid::new_v4(),
                message_id: Uuid::new_v4(),
                account_subject: "test@example.test".to_string(),
                provider_id: "probe".to_string(),
                model_id: "probe-1".to_string(),
                reasoning_effort: None,
                prompt: "hi".to_string(),
                system_instructions: None,
                history: vec![],
                provider_session_ref: None,
            })
            .await
            .unwrap();

        let mut events = Vec::new();
        while let Some(item) = stream.next().await {
            events.push(item.unwrap());
        }
        assert!(matches!(events.last(), Some(AgentEvent::Failed { .. })));
    }
}
