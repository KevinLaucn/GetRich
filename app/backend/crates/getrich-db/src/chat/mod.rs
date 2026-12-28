//! Chat Core PostgreSQL 持久化层。
//!
//! 职责边界：
//! - `connections`：管理统一的 `facai.chat_connections`（Channel + Provider + auth_generation）。
//! - `conversations` / `messages`：独立站和微信共用的本地历史分页，写入各自校验连接与消息来源。
//! - `ilink`：微信入站消息去重、已接受回复及会话摘要。同一对端在不同连接上保持独立。
//!   第三方 Provider（Zernio / Meta）继续按需读取上游，不强制全量归档第三方消息正文。
//! - `receipts`：跨 Provider Webhook 幂等回执存储。

pub mod changes;
pub mod connections;
pub mod conversations;
pub mod ilink;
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
