//! Chat Core PostgreSQL 持久化层。
//!
//! 职责边界：
//! - `connections`：管理统一的 `facai.chat_connections`（Channel + Provider + auth_generation）。
//! - `conversations` / `messages`：独立站、微信与 WhatsApp Cloud 共用的本地历史分页。
//! - `ilink`：微信入站消息去重、已接受回复及会话摘要。同一对端在不同连接上保持独立。
//! - `whatsapp`：Cloud API 只提供事件，持久化已验证的入站消息与已接受的出站消息。
//! - `instagram`：官方最近消息、签名事件和发送结果合并为加密历史。Zernio、Facebook 继续按需读取上游。
//! - `receipts`：跨 Provider Webhook 幂等回执存储。

pub mod changes;
pub mod connections;
pub mod conversations;
pub mod ilink;
pub mod instagram;
pub mod media;
pub mod messages;
pub mod receipts;
pub mod whatsapp;

pub use connections::{ChatConnectionStore, UpsertChatConnection};
pub use conversations::{ChatConversationStore, WebsiteConversationRow};
pub use messages::{ChatMessageStore, WebsiteMessageRow};
pub use receipts::ChatWebhookReceiptStore;

pub mod send_intents;
pub use send_intents::{
    ChatSendClaim, ChatSendIntent, ChatSendIntentStore, UnresolvedChatSendIntent,
};
