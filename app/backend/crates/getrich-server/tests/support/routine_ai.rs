use async_trait::async_trait;
use chrono::Utc;
use getrich_agent::{
    error::AgentError,
    provider::{AiEventBoxStream, AiProvider, AiStreamRequest},
    registry::ProviderRegistry,
    runtime::AgentRuntime,
};
use getrich_core::agent::{
    AgentEvent, AiModel, ModelCapabilities, ProviderHealth, ProviderHealthState,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

pub(super) const INSTRUCTION: &str = "请生成客户回复，使用 JSON 的 reply 字段。";
const OWNER: &str = "admin@example.test";
const MODEL: &str = "fixture-default";

struct FixtureAi(Arc<AtomicUsize>);

pub(super) fn runtime() -> (Arc<AgentRuntime>, Arc<AtomicUsize>) {
    let registry = ProviderRegistry::new();
    let calls = Arc::new(AtomicUsize::new(0));
    registry.register(Arc::new(FixtureAi(calls.clone())));
    (
        Arc::new(AgentRuntime::new(registry, Default::default())),
        calls,
    )
}

#[async_trait]
impl AiProvider for FixtureAi {
    fn id(&self) -> &str {
        "fixture-ai"
    }

    fn display_name(&self) -> &str {
        "Fixture AI"
    }

    async fn health(&self, account: &str) -> Result<ProviderHealth, AgentError> {
        assert_eq!(account, OWNER);
        Ok(ProviderHealth {
            provider_id: self.id().into(),
            display_name: self.display_name().into(),
            enabled: true,
            state: ProviderHealthState::Connected,
            message: None,
            runtime_version: None,
            supports_account_auth: false,
            supports_usage: false,
            checked_at: Utc::now(),
        })
    }

    async fn models(&self, account: &str) -> Result<Vec<AiModel>, AgentError> {
        let capabilities = self.capabilities(account, MODEL).await?;
        Ok(["other-model", MODEL]
            .into_iter()
            .map(|id| AiModel {
                provider_id: self.id().into(),
                model_id: id.into(),
                display_name: id.into(),
                description: None,
                capabilities: capabilities.clone(),
                is_default: id == MODEL,
                available: true,
            })
            .collect())
    }

    async fn capabilities(
        &self,
        account: &str,
        model: &str,
    ) -> Result<ModelCapabilities, AgentError> {
        assert_eq!(account, OWNER);
        assert_eq!(model, MODEL);
        Ok(ModelCapabilities {
            streaming: true,
            structured_output: true,
            native_sessions: true,
            ..Default::default()
        })
    }

    async fn stream(&self, request: AiStreamRequest) -> Result<AiEventBoxStream, AgentError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        assert_eq!(request.account_subject, OWNER);
        assert_eq!(request.provider_id, self.id());
        assert_eq!(request.model_id, MODEL);
        assert!(request.isolated);
        assert!(request.history.is_empty());
        assert!(request.provider_session_ref.is_none());
        let system = request.system_instructions.as_deref().unwrap();
        assert!(system.contains(if request.prompt == "节日备货计划" {
            "提炼主题"
        } else {
            INSTRUCTION
        }));
        assert!(!system.contains(&request.prompt) && !system.contains("team@example.test"));
        let text = match request.prompt.as_str() {
            "节日备货计划" => "节日备货",
            "收到 询价" => r#"{"reply":"请告知所需数量"}"#,
            "收到 无效输出" => "not-json",
            other => panic!("unexpected AI input: {other}"),
        };
        let events = [
            AgentEvent::TextDelta {
                run_id: request.run_id,
                session_id: request.session_id,
                message_id: request.message_id,
                sequence: 1,
                timestamp: Utc::now(),
                text: text.into(),
            },
            AgentEvent::Completed {
                run_id: request.run_id,
                session_id: request.session_id,
                message_id: request.message_id,
                sequence: 2,
                timestamp: Utc::now(),
            },
        ];
        Ok(Box::pin(futures::stream::iter(events.map(Ok))))
    }
}
