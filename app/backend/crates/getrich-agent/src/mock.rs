use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_stream::try_stream;
use async_trait::async_trait;
use chrono::Utc;
use getrich_core::agent::{
    AgentEvent, AiModel, ModelCapabilities, ProviderHealth, ProviderHealthState, UsageInfo,
};

use crate::error::AgentError;
use crate::provider::{AiEventBoxStream, AiProvider, AiStreamRequest};

/// Test-only mock provider verifying multi-provider abstraction without Codex.
/// Never registered in production runtime.
#[derive(Clone)]
pub struct MockAiProvider {
    id: String,
    display_name: String,
    chunks: Vec<String>,
    delay_ms: u64,
    supports_reasoning: bool,
    supports_usage: bool,
    supports_native_sessions: bool,
    seen_history_counts: Arc<Mutex<Vec<usize>>>,
}

impl MockAiProvider {
    pub fn new(id: &str, display_name: &str, chunks: Vec<&str>) -> Self {
        Self {
            id: id.to_string(),
            display_name: display_name.to_string(),
            chunks: chunks.into_iter().map(ToString::to_string).collect(),
            delay_ms: 0,
            supports_reasoning: false,
            supports_usage: false,
            supports_native_sessions: false,
            seen_history_counts: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn with_delay(mut self, delay_ms: u64) -> Self {
        self.delay_ms = delay_ms;
        self
    }

    pub fn seen_history_counts(&self) -> Vec<usize> {
        self.seen_history_counts
            .lock()
            .expect("history counts")
            .clone()
    }
}

#[async_trait]
impl AiProvider for MockAiProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    async fn health(&self, _account_subject: &str) -> Result<ProviderHealth, AgentError> {
        Ok(ProviderHealth {
            provider_id: self.id.clone(),
            display_name: self.display_name.clone(),
            enabled: true,
            state: ProviderHealthState::Connected,
            message: None,
            runtime_version: Some("mock-1.0".to_string()),
            supports_account_auth: false,
            supports_usage: self.supports_usage,
            checked_at: Utc::now(),
        })
    }

    async fn models(&self, _account_subject: &str) -> Result<Vec<AiModel>, AgentError> {
        Ok(vec![AiModel {
            provider_id: self.id.clone(),
            model_id: "mock-standard".to_string(),
            display_name: "Mock Standard".to_string(),
            description: Some("Test-only provider without reasoning or usage".to_string()),
            capabilities: ModelCapabilities {
                streaming: true,
                vision: false,
                tools: false,
                structured_output: false,
                reasoning: self.supports_reasoning,
                native_sessions: self.supports_native_sessions,
                usage_reporting: self.supports_usage,
                supported_reasoning_levels: Vec::new(),
                max_context_tokens: Some(32_000),
            },
            is_default: true,
            available: true,
        }])
    }

    async fn capabilities(
        &self,
        _account_subject: &str,
        model_id: &str,
    ) -> Result<ModelCapabilities, AgentError> {
        if model_id != "mock-standard" {
            return Err(AgentError::ModelUnavailable(model_id.to_string()));
        }
        Ok(ModelCapabilities {
            streaming: true,
            vision: false,
            tools: false,
            structured_output: false,
            reasoning: self.supports_reasoning,
            native_sessions: self.supports_native_sessions,
            usage_reporting: self.supports_usage,
            supported_reasoning_levels: Vec::new(),
            max_context_tokens: Some(32_000),
        })
    }

    async fn stream(&self, request: AiStreamRequest) -> Result<AiEventBoxStream, AgentError> {
        self.seen_history_counts
            .lock()
            .expect("history counts")
            .push(request.history.len());
        let chunks = self.chunks.clone();
        let delay = self.delay_ms;
        let supports_usage = self.supports_usage;

        let s = try_stream! {
            let mut seq = 0_i64;
            seq += 1;
            yield AgentEvent::Started {
                run_id: request.run_id,
                session_id: request.session_id,
                message_id: request.message_id,
                sequence: seq,
                timestamp: Utc::now(),
            };
            for chunk in chunks {
                if request.cancel_token.is_cancelled() {
                    break;
                }
                if delay > 0 {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                if request.cancel_token.is_cancelled() {
                    break;
                }
                seq += 1;
                yield AgentEvent::TextDelta {
                    run_id: request.run_id,
                    session_id: request.session_id,
                    message_id: request.message_id,
                    sequence: seq,
                    timestamp: Utc::now(),
                    text: chunk,
                };
            }
            if !request.cancel_token.is_cancelled() {
                if supports_usage {
                    seq += 1;
                    yield AgentEvent::UsageUpdated {
                        run_id: request.run_id,
                        session_id: request.session_id,
                        message_id: request.message_id,
                        sequence: seq,
                        timestamp: Utc::now(),
                        usage: UsageInfo {
                            input_tokens: Some(12),
                            output_tokens: Some(8),
                            cached_tokens: None,
                        },
                    };
                }
                seq += 1;
                yield AgentEvent::Completed {
                    run_id: request.run_id,
                    session_id: request.session_id,
                    message_id: request.message_id,
                    sequence: seq,
                    timestamp: Utc::now(),
                };
            }
        };

        Ok(Box::pin(s))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use futures::StreamExt;
    use getrich_core::agent::{AgentMessageRole, AgentRunStatus, ReasoningEffort};
    use uuid::Uuid;

    use super::*;
    use crate::policy::AgentExecutionPolicy;
    use crate::provider::AgentContextMessage;
    use crate::registry::ProviderRegistry;
    use crate::runtime::{AgentRunInput, AgentRuntime};

    #[tokio::test]
    async fn mock_provider_handles_streaming_non_reasoning_history_and_aggregation() {
        let mock = Arc::new(MockAiProvider::new(
            "mock-alpha",
            "Mock Alpha",
            vec!["你好，", "这里是搞钱办", "统一助手。"],
        ));
        let registry = ProviderRegistry::new();
        registry.register(mock.clone());
        let runtime = AgentRuntime::new(registry, AgentExecutionPolicy::default());

        let result = runtime
            .generate(AgentRunInput {
                run_id: Uuid::new_v4(),
                session_id: Uuid::new_v4(),
                message_id: Uuid::new_v4(),
                account_subject: "user-1".to_string(),
                provider_id: "mock-alpha".to_string(),
                model_id: "mock-standard".to_string(),
                reasoning_effort: Some(ReasoningEffort::High),
                prompt: "帮我总结今天询盘".to_string(),
                system_instructions: None,
                history: vec![AgentContextMessage {
                    role: AgentMessageRole::User,
                    content: "上一轮问题".to_string(),
                }],
                provider_session_ref: Some("should-be-cleared-for-non-native".to_string()),
            })
            .await
            .expect("generate via mock provider");

        assert_eq!(result.status, AgentRunStatus::Completed);
        assert_eq!(result.content, "你好，这里是搞钱办统一助手。");
        assert_eq!(mock.seen_history_counts(), vec![1]);
    }

    #[tokio::test]
    async fn runtime_cancels_active_stream_and_releases_session() {
        let mock = Arc::new(
            MockAiProvider::new("mock-slow", "Slow", vec!["a", "b", "c", "d"]).with_delay(80),
        );
        let registry = ProviderRegistry::new();
        registry.register(mock);
        let runtime = AgentRuntime::new(registry, AgentExecutionPolicy::default());

        let session_id = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let mut stream = runtime
            .stream(AgentRunInput {
                run_id,
                session_id,
                message_id: Uuid::new_v4(),
                account_subject: "user-1".to_string(),
                provider_id: "mock-slow".to_string(),
                model_id: "mock-standard".to_string(),
                reasoning_effort: None,
                prompt: "测试停止".to_string(),
                system_instructions: None,
                history: vec![],
                provider_session_ref: None,
            })
            .await
            .expect("start stream");

        // Consume first event, then cancel
        let _ = stream.next().await;
        assert!(runtime.cancel(run_id));

        let mut saw_cancelled = false;
        while let Some(ev) = stream.next().await {
            if matches!(ev, Ok(AgentEvent::Cancelled { .. })) {
                saw_cancelled = true;
            }
        }
        assert!(saw_cancelled);

        // Session lock should be released after cancellation
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(runtime.active_run_count(), 0);
    }

    #[tokio::test]
    async fn runtime_rejects_unavailable_model_and_blank_prompt() {
        let mock = Arc::new(MockAiProvider::new("mock-beta", "Mock Beta", vec!["ok"]));
        let registry = ProviderRegistry::new();
        registry.register(mock);
        let runtime = AgentRuntime::new(registry, AgentExecutionPolicy::default());

        let bad_prompt = runtime
            .generate(AgentRunInput {
                run_id: Uuid::new_v4(),
                session_id: Uuid::new_v4(),
                message_id: Uuid::new_v4(),
                account_subject: "u".to_string(),
                provider_id: "mock-beta".to_string(),
                model_id: "mock-standard".to_string(),
                reasoning_effort: None,
                prompt: "   ".to_string(),
                system_instructions: None,
                history: vec![],
                provider_session_ref: None,
            })
            .await;
        assert!(matches!(bad_prompt, Err(AgentError::InvalidRequest(_))));

        let bad_model = runtime
            .generate(AgentRunInput {
                run_id: Uuid::new_v4(),
                session_id: Uuid::new_v4(),
                message_id: Uuid::new_v4(),
                account_subject: "u".to_string(),
                provider_id: "mock-beta".to_string(),
                model_id: "nonexistent".to_string(),
                reasoning_effort: None,
                prompt: "hello".to_string(),
                system_instructions: None,
                history: vec![],
                provider_session_ref: None,
            })
            .await;
        assert!(matches!(bad_model, Err(AgentError::ModelUnavailable(_))));
    }
}
