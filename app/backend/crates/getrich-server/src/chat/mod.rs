//! GetRich 公共 Chat Core 应用服务层（getrich-server）。
//!
//! 职责边界：
//! - `routing`：根据 `connection_id` 选择对应 `ChatProviderAdapter`，严禁按渠道名称写死服务商。
//! - `service`：公共连接同步、会话/消息查询、Redis 授权代次隔离缓存、幂等发送。
//! - `inbound`：跨 Provider Webhook 规范化事件处理、幂等回执落库与统一通知入队。
//! - `website`：独立站原生实时聊天权威实现与访客会话鉴权边界。

pub mod inbound;
mod interaction;
pub mod media;
pub mod routing;
pub mod service;
mod transcript;
pub mod website;
pub(crate) mod wechat;
pub mod whatsapp;

pub mod meta_lifecycle;
pub mod zernio_lifecycle;
