use std::pin::Pin;

use async_trait::async_trait;
use futures::Stream;
use getrich_core::agent::{
    AgentEvent, AgentMessageRole, AiModel, ModelCapabilities, ProviderHealth, ReasoningEffort,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::AgentError;

pub type AiEventBoxStream = Pin<Box<dyn Stream<Item = Result<AgentEvent, AgentError>> + Send>>;

#[derive(Debug, Clone)]
pub struct AgentContextMessage {
    pub role: AgentMessageRole,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct AiStreamRequest {
    /// One-off text processing. Do not persist a thread or enable tools.
    pub isolated: bool,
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
    pub cancel_token: CancellationToken,
}

#[derive(Debug, Clone, Default)]
pub struct ProviderThreadBinding {
    pub provider_session_ref: Option<String>,
}

#[async_trait]
pub trait AiProvider: Send + Sync {
    fn id(&self) -> &str;
    fn display_name(&self) -> &str;
    async fn health(&self, account_subject: &str) -> Result<ProviderHealth, AgentError>;
    async fn models(&self, account_subject: &str) -> Result<Vec<AiModel>, AgentError>;
    async fn capabilities(
        &self,
        account_subject: &str,
        model_id: &str,
    ) -> Result<ModelCapabilities, AgentError>;
    async fn stream(&self, request: AiStreamRequest) -> Result<AiEventBoxStream, AgentError>;
}
