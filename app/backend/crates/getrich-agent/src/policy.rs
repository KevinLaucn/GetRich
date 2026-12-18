use getrich_core::agent::{ModelCapabilities, ProviderHealthState, ReasoningEffort};

use crate::error::AgentError;

#[derive(Debug, Clone, Copy)]
pub struct AgentExecutionPolicy {
    pub allow_tools: bool,
    pub allow_cross_provider_fallback: bool,
    pub max_prompt_chars: usize,
    pub max_concurrent_runs: usize,
    pub run_timeout_secs: u64,
}

impl Default for AgentExecutionPolicy {
    fn default() -> Self {
        Self {
            allow_tools: false,
            allow_cross_provider_fallback: false,
            max_prompt_chars: 32_000,
            max_concurrent_runs: 16,
            run_timeout_secs: 180,
        }
    }
}

pub fn validate_prompt(prompt: &str, policy: AgentExecutionPolicy) -> Result<String, AgentError> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err(AgentError::InvalidRequest("提问内容不能为空".to_string()));
    }
    if trimmed.chars().count() > policy.max_prompt_chars {
        return Err(AgentError::InvalidRequest(format!(
            "输入内容过长，最多支持 {} 个字符",
            policy.max_prompt_chars
        )));
    }
    Ok(trimmed.to_string())
}

pub fn validate_provider_health(
    provider_id: &str,
    enabled: bool,
    state: ProviderHealthState,
) -> Result<(), AgentError> {
    if !enabled || state == ProviderHealthState::Disabled {
        return Err(AgentError::ProviderDisabled(provider_id.to_string()));
    }
    match state {
        ProviderHealthState::Connected => Ok(()),
        ProviderHealthState::QuotaExhausted => {
            Err(AgentError::QuotaExhausted(provider_id.to_string()))
        }
        ProviderHealthState::ModelUnavailable => {
            Err(AgentError::ModelUnavailable(provider_id.to_string()))
        }
        ProviderHealthState::NotInstalled
        | ProviderHealthState::Disconnected
        | ProviderHealthState::Authorizing
        | ProviderHealthState::AuthExpired => {
            Err(AgentError::ProviderDisconnected(provider_id.to_string()))
        }
        ProviderHealthState::Disabled => Err(AgentError::ProviderDisabled(provider_id.to_string())),
        ProviderHealthState::RuntimeError => Err(AgentError::Upstream(format!(
            "供应商 {provider_id} 运行时异常"
        ))),
    }
}

pub fn normalize_reasoning_effort(
    requested: Option<ReasoningEffort>,
    capabilities: &ModelCapabilities,
) -> Option<ReasoningEffort> {
    let eff = requested?;
    if !capabilities.reasoning {
        return None;
    }
    if capabilities.supported_reasoning_levels.is_empty()
        || capabilities.supported_reasoning_levels.contains(&eff)
    {
        Some(eff)
    } else {
        capabilities.supported_reasoning_levels.first().copied()
    }
}
