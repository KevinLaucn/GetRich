//! Chat Core PostgreSQL 持久化层。
//!
//! 职责边界：
//! - `connections`：管理统一的 `facai.chat_connections`（Channel + Provider + auth_generation）。
//! - `conversations` / `messages`：仅用于 Website Native 原生实时聊天权威存储；
//!   第三方 Provider（Zernio / Meta）继续按需读取上游，不强制全量归档第三方消息正文。
//! - `receipts`：跨 Provider Webhook 幂等回执存储。

pub mod changes;
pub mod connections;
pub mod conversations;
pub mod media;
pub mod messages;
pub mod receipts;

pub use connections::{ChatConnectionStore, UpsertChatConnection};
pub use conversations::{ChatConversationStore, WebsiteConversationRow};
pub use messages::{ChatMessageStore, WebsiteMessageRow};
pub use receipts::ChatWebhookReceiptStore;

pub mod send_intents;
pub use send_intents::{
    ChatSendClaim, ChatSendIntent, ChatSendIntentStore, UnresolvedChatSendIntent,
};
