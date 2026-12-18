use getrich_core::agent::AgentErrorInfo;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("provider not found: {0}")]
    ProviderNotFound(String),
    #[error("provider disabled: {0}")]
    ProviderDisabled(String),
    #[error("provider not connected: {0}")]
    ProviderDisconnected(String),
    #[error("model unavailable: {0}")]
    ModelUnavailable(String),
    #[error("unsupported capability: {0}")]
    UnsupportedCapability(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("session busy: active run already in progress")]
    SessionBusy,
    #[error("concurrency limit reached")]
    ConcurrencyLimit,
    #[error("run cancelled")]
    Cancelled,
    #[error("run timed out")]
    Timeout,
    #[error("quota exhausted: {0}")]
    QuotaExhausted(String),
    #[error("upstream protocol error: {0}")]
    Upstream(String),
}

impl AgentError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ProviderNotFound(_) => "provider_not_found",
            Self::ProviderDisabled(_) => "provider_disabled",
            Self::ProviderDisconnected(_) => "provider_disconnected",
            Self::ModelUnavailable(_) => "model_unavailable",
            Self::UnsupportedCapability(_) => "unsupported_capability",
            Self::InvalidRequest(_) => "invalid_request",
            Self::SessionBusy => "session_busy",
            Self::ConcurrencyLimit => "concurrency_limit",
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
            Self::QuotaExhausted(_) => "quota_exhausted",
            Self::Upstream(_) => "upstream_error",
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::Timeout | Self::ConcurrencyLimit | Self::Upstream(_)
        )
    }

    pub fn to_error_info(&self) -> AgentErrorInfo {
        AgentErrorInfo {
            code: self.code().to_string(),
            message: self.to_string(),
            retryable: self.is_retryable(),
        }
    }
}
