//! GetRich 公共 Chat Core 领域层入口。
//!
//! 本模块负责 GetRich 通用聊天领域及业务编排契约，不得依赖任何具体第三方服务商协议。
//! 新增渠道或接入服务商时，通过 `ChatProviderAdapter` 接入，而不是在本模块增加具体厂商 HTTP 请求。
//!
//! 依赖方向约束：`getrich-core` 不依赖数据库、Redis、HTTP 服务端或任何第三方集成 crate。

pub mod capabilities;
pub mod error;
pub mod interaction;
pub mod models;
pub use interaction::{ChatInteraction, ChatQuickReply, ReplyWindow, ReplyWindowState};
pub mod provider;

pub use capabilities::{
    ChatProviderPolicy, ChatSendMode, ProviderCapabilities, chat_provider_policy,
};
pub use error::ChatCoreError;
pub use models::{
    AuthorizationState, ChannelConnection, ChatAttachmentMeta, ChatChannel, ChatConversation,
    ChatMessage, ChatProviderKind, ConnectionState, ConversationPage, MediaUrl,
    MessageDeliveryStatus, MessageDirection, MessagePage, MessageVisibility,
    NormalizedWebhookEvent, NormalizedWebhookEventKind, PresenceStatus, SendAttachment,
    SendMessageCommand, SendMessageReceipt,
};
pub use provider::{ChatProviderAdapter, ProviderAuthContext};
