//! Meta 官方消息平台集成目录（Facebook Messenger & Instagram API with Instagram Login）。
//!
//! 职责边界与隔离规范：
//! 1. Facebook Messenger（`facebook.rs`）使用 `graph.facebook.com` + Facebook Page Access Token，
//!    最小权限集：`pages_messaging`、`pages_manage_metadata`、`pages_read_engagement`、`pages_show_list`。
//! 2. Instagram（`instagram.rs`）采用官方 Instagram API with Instagram Login（`graph.instagram.com`
//!    与 `api.instagram.com`），最小权限集：`instagram_business_basic`、`instagram_business_manage_messages`。
//! 3. 严禁混用 Facebook Login 与 Instagram Login 的 OAuth 流程、Token 类型、API 域名或账号标识。
//! 4. 仅共享底层安全 HTTP Client（`client.rs`）与 `X-Hub-Signature-256` Webhook 验签工具（`webhook.rs`）。

pub mod client;
pub mod facebook;
pub mod instagram;
pub mod webhook;

pub use facebook::MetaFacebookChatAdapter;
pub use instagram::MetaInstagramChatAdapter;

#[cfg(test)]
mod tests;
