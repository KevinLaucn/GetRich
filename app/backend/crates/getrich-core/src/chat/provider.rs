use async_trait::async_trait;

use super::capabilities::ProviderCapabilities;
use super::error::ChatCoreError;
use super::models::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatProviderKind, ConversationPage,
    MessagePage, ProviderAccountSummary, SendMessageCommand, SendMessageReceipt,
};

/// 调用 Provider Adapter 时传入的鉴权凭据上下文。
///
/// 由服务端从加密存储解密后按单次请求传入，Adapter 本身不持有持久化的全局密钥或数据库连接。
#[derive(Clone, Debug)]
pub struct ProviderAuthContext {
    pub access_token: String,
    pub secondary_secret: Option<String>,
}

/// 统一 Chat Provider Adapter 契约。
///
/// 职责边界说明：
/// 1. `Channel` 表示消息实际来自哪个业务渠道（website/facebook/instagram/whatsapp）；
///    `Provider` 表示通过什么接入方式访问渠道（native_website/meta/zernio）。
/// 2. 本契约负责规范化消息业务能力，不强制抹平平台差异；不支持的能力必须通过
///    `capabilities_for` 声明为 false，并在调用时返回 `ChatCoreError::CapabilityUnsupported`。
/// 3. OAuth 流程、Webhook 验签、Token 刷新等厂商专属协议由各自集成模块内部负责，不进入本契约。
/// 4. 新增 Provider 时，在 `getrich-integrations` 实现本 trait，并在 `getrich-server/src/chat/routing.rs`
///    显式注册与测试，禁止按渠道名硬编码单一服务商。
#[async_trait]
pub trait ChatProviderAdapter: Send + Sync {
    /// 当前适配器所属的接入服务商类型。
    fn provider_kind(&self) -> ChatProviderKind;

    /// 当前适配器支持的业务渠道列表。
    fn supported_channels(&self) -> &'static [ChatChannel];

    /// 返回指定渠道在该服务商下的能力矩阵。
    fn capabilities_for(&self, channel: ChatChannel) -> ProviderCapabilities;

    /// 校验当前凭据并列出可访问的渠道账号。
    async fn list_accessible_accounts(
        &self,
        auth: &ProviderAuthContext,
    ) -> Result<Vec<ProviderAccountSummary>, ChatCoreError>;

    /// 检测指定连接的授权与健康状态。
    async fn check_authorization(
        &self,
        auth: &ProviderAuthContext,
    ) -> Result<AuthorizationState, ChatCoreError>;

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

    /// 在指定会话发送消息（内部应先校验会话归属与权限，并透传幂等键）。
    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError>;
}
