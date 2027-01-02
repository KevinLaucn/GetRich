use async_trait::async_trait;

use super::error::ChatCoreError;
use super::models::{
    ChannelConnection, ConversationPage, MessagePage, SendMessageCommand, SendMessageReceipt,
};

/// 调用 Provider Adapter 时传入的鉴权凭据上下文。
///
/// 由服务端从加密存储解密后按单次请求传入，Adapter 本身不持有持久化的全局密钥或数据库连接。
#[derive(Clone)]
pub struct ProviderAuthContext {
    pub access_token: String,
    pub secondary_secret: Option<String>,
}

impl std::fmt::Debug for ProviderAuthContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderAuthContext")
            .field("access_token", &"[redacted]")
            .field(
                "secondary_secret",
                &self.secondary_secret.as_ref().map(|_| "[redacted]"),
            )
            .finish()
    }
}

/// Only after the provider confirms thread membership and a current photo.
/// Scope belongs to the server. No upstream URL or token enters storage.
#[async_trait]
pub trait ChatAvatarCache: Send + Sync {
    async fn get(&self, peer: &str, photo_path: &str) -> Option<Vec<u8>>;
    async fn put(&self, peer: &str, photo_path: &str, webp: &[u8]);
}

/// 统一 Chat Provider Adapter 契约。
///
/// 职责边界说明：
/// 1. `Channel` 表示消息实际来自哪个业务渠道（website/facebook/instagram/whatsapp）；
///    `Provider` 表示通过什么接入方式访问渠道（native_website/meta/zernio）。
/// 2. 本契约负责规范化消息业务能力，不强制抹平平台差异；不支持的能力必须通过
///    静态 provider/channel policy 声明为 false，并在调用时返回 `ChatCoreError::CapabilityUnsupported`。
/// 3. OAuth 流程、Webhook 验签、Token 刷新等厂商专属协议由各自集成模块内部负责，不进入本契约。
/// 4. 新增 Provider 时，在 `getrich-integrations` 实现本 trait，并在 `getrich-server/src/chat/routing.rs`
///    显式注册与测试，禁止按渠道名硬编码单一服务商。
#[async_trait]
pub trait ChatProviderAdapter: Send + Sync {
    /// 分页读取指定连接下的会话列表。
    async fn list_conversations(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError>;

    /// 分页读取指定会话下的历史消息。
    async fn list_messages(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, ChatCoreError>;

    async fn participant_profile(
        &self,
        _auth: &ProviderAuthContext,
        _connection: &ChannelConnection,
        _thread: &str,
        _avatars: Option<&dyn ChatAvatarCache>,
    ) -> Result<crate::contracts::ExternalContactProfile, ChatCoreError> {
        Err(ChatCoreError::CapabilityUnsupported("participant_profile"))
    }

    /// True only when the upstream acknowledged a recipient-facing receipt.
    async fn mark_seen(
        &self,
        _auth: &ProviderAuthContext,
        _connection: &ChannelConnection,
        _thread: &str,
    ) -> Result<bool, ChatCoreError> {
        Err(ChatCoreError::CapabilityUnsupported("mark_seen"))
    }

    /// Message-specific providers must acknowledge exactly the observed head.
    async fn mark_seen_through(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        thread: &str,
        _mid: &str,
    ) -> Result<bool, ChatCoreError> {
        self.mark_seen(auth, connection, thread).await
    }

    /// 在指定会话发送消息（内部应先校验会话归属与权限，并透传幂等键）。
    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError>;
}

#[cfg(test)]
mod auth_debug_tests {
    use super::*;
    #[test]
    fn debug_never_exposes_credentials() {
        let auth = ProviderAuthContext {
            access_token: "do-not-log-token".into(),
            secondary_secret: Some("do-not-log-secret".into()),
        };
        let debug = format!("{auth:?}");
        assert!(!debug.contains("do-not-log"));
    }
}
