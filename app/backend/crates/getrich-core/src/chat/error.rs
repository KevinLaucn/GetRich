use thiserror::Error;

/// Chat Core 公共领域错误。
///
/// 保留必要的厂商与平台错误语义（如回复窗口关闭、发送结果未知、限流），
/// 不得为了统一而吞掉影响重试或安全边界的关键差异。
#[derive(Debug, Error)]
pub enum ChatCoreError {
    #[error("provider authorization is missing, expired, or invalid")]
    Unauthorized,

    #[error("provider permission denied")]
    PermissionDenied,

    #[error("chat connection or channel is disabled")]
    ConnectionDisabled,

    #[error("capability '{0}' is unsupported by this provider/channel")]
    CapabilityUnsupported(&'static str),

    #[error("upstream rate limit reached")]
    RateLimited,

    /// 平台客服回复窗口已关闭（例如 WhatsApp 24h 窗口或 Instagram 24h 窗口）。
    /// 此错误表示确定未发送，可安全清理本次幂等键，提示用户走模板或等待访客再次触发。
    #[error("platform reply window closed")]
    ReplyWindowClosed,

    /// 发送请求超时或网络/响应状态不明确。
    ///
    /// 注意：请求超时不代表消息未送达！严禁自动切换 Provider 进行重复发送，
    /// 必须保留原幂等键，引导用户刷新核对或使用同一幂等键安全重试。
    #[error("message delivery outcome is uncertain")]
    UncertainDelivery,

    #[error("target conversation or account is invalid or inaccessible")]
    InvalidTarget,

    #[error("provider refused message: status {status}")]
    Refused { status: u16, detail: Option<String> },

    #[error("configuration or conversation state conflict: {0}")]
    Conflict(&'static str),

    /// A read-only preflight failed before any send request was made.
    #[error("provider send preflight unavailable")]
    PreflightUnavailable,

    /// Authoritative replay of a durably persisted refusal, not a fresh provider error.
    #[error("previous send attempt definitively refused")]
    TerminalRefused,

    #[error("upstream provider unavailable")]
    UpstreamUnavailable,

    #[error("internal chat error: {0}")]
    Internal(String),
}

impl ChatCoreError {
    /// 判断错误是否可以确定消息「绝对没有发出」。
    /// 仅当返回 true 时，前端或调用方才可释放本次发送的幂等键。
    pub const fn is_definitely_not_sent(&self) -> bool {
        matches!(
            self,
            Self::Unauthorized
                | Self::PermissionDenied
                | Self::ConnectionDisabled
                | Self::CapabilityUnsupported(_)
                | Self::RateLimited
                | Self::ReplyWindowClosed
                | Self::InvalidTarget
                | Self::Refused { .. }
                | Self::TerminalRefused
                | Self::PreflightUnavailable
                | Self::Conflict(_)
        )
    }
}
