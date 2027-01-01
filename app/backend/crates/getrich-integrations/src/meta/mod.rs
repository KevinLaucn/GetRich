//! Meta 官方消息平台集成目录（Facebook Messenger 与 Instagram Unified Login）。
//!
//! 职责边界与隔离规范：
//! 1. Facebook Messenger（`facebook.rs`）使用 `graph.facebook.com` + Facebook Page Access Token，
//!    最小权限集：`pages_messaging`、`pages_manage_metadata`、`pages_read_engagement`、`pages_show_list`。
//! 2. Instagram（`instagram.rs`）使用 Unified Login + BISU，仅要求
//!    `instagram_basic`、`instagram_manage_messages` 两项聊天权限。
//! 3. 共用 Meta Graph、HTTP 客户端和签名校验，分别绑定配置、回调、Token 和账号标识。

pub mod client;
pub mod facebook;
pub mod instagram;
mod oauth;
pub mod webhook;

pub use facebook::MetaFacebookChatAdapter;
pub use instagram::MetaInstagramChatAdapter;
pub(crate) use oauth::report_oauth_failure;

#[cfg(test)]
mod tests;
