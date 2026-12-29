use super::capabilities::ProviderCapabilities;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

/// 业务渠道标识（消息实际来自哪个业务渠道）。
///
/// Channel 与 Provider 完全分离：同一 Channel 可由官方 API 或第三方聚合服务接入。
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ChatChannel {
    Website,
    Facebook,
    Instagram,
    Whatsapp,
    Wechat,
}

impl ChatChannel {
    pub const fn supports_media(self) -> bool {
        matches!(
            self,
            Self::Website | Self::Facebook | Self::Instagram | Self::Whatsapp
        )
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Website => "website",
            Self::Facebook => "facebook",
            Self::Instagram => "instagram",
            Self::Whatsapp => "whatsapp",
            Self::Wechat => "wechat",
        }
    }
}

/// 接入服务商标识（通过什么接入方式访问渠道）。
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ChatProviderKind {
    NativeWebsite,
    Meta,
    Zernio,
    WechatIlink,
}

impl ChatProviderKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NativeWebsite => "native_website",
            Self::Meta => "meta",
            Self::Zernio => "zernio",
            Self::WechatIlink => "wechat_ilink",
        }
    }
}

/// 授权状态（与连接绑定状态、启用状态分离）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AuthorizationState {
    Authorized,
    Unconfigured,
    Expired,
    InsufficientPermissions,
    BillingLimited,
    Unavailable,
}

/// 账号连接状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connected,
    Disconnected,
    Disabled,
    PendingVerification,
}

/// 统一 Channel Connection 模型。
///
/// 每个实际授权并绑定的消息账号对应一个稳定连接，路由严格依据 `connection_id`，
/// 禁止将 Zernio Account ID 或渠道名称当作通用路由键。
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChannelConnection {
    pub connection_id: Uuid,
    pub workspace_id: Uuid,
    pub account_subject: Option<String>,
    pub channel: ChatChannel,
    pub provider: ChatProviderKind,
    /// 所属 Provider 集成配置标识（例如 `zernio` / `meta_facebook` / `meta_instagram` / `native_website`）。
    pub provider_integration_ref: String,
    /// 服务商侧账号 ID（不可用于跨 Provider 合并）。
    pub provider_account_id: String,
    /// 原生平台账号引用（例如 Meta Page ID / IG User ID，可验证时填写）。
    pub native_account_ref: Option<String>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub enabled: bool,
    pub authorization_state: AuthorizationState,
    pub connection_state: ConnectionState,
    /// 授权代次，密钥轮换或重新授权时递增，使旧代次缓存与事件立即失效。
    pub auth_generation: Uuid,
    pub configuration_revision: Uuid,
    #[serde(default)]
    #[schema(required = false)]
    pub change_revision: i64,
    pub capabilities: ProviderCapabilities,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// 消息方向与类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageDirection {
    Inbound,
    Outbound,
    System,
    InternalNote,
}

/// 消息可见性：私人便签绝对不可下发给访客或外部渠道。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageVisibility {
    Public,
    Internal,
}

/// 统一消息投递生命周期。
/// HTTP 成功不等于已送达，平台未提供时保持 `Unknown`。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageDeliveryStatus {
    Pending,
    Sending,
    Accepted,
    Sent,
    Delivered,
    Read,
    Failed,
    Unknown,
}

impl MessageDeliveryStatus {
    /// Stable order persisted in chat_message_state. A failure supersedes a
    /// submission, but cannot undo positive delivery or read evidence.
    pub const fn evidence(self) -> i16 {
        match self {
            Self::Unknown => 0,
            Self::Pending => 1,
            Self::Sending => 2,
            Self::Accepted => 3,
            Self::Sent => 4,
            Self::Failed => 5,
            Self::Delivered => 6,
            Self::Read => 7,
        }
    }

    pub fn merge(&mut self, evidence: i16) {
        if evidence > self.evidence() {
            *self = match evidence {
                1 => Self::Pending,
                2 => Self::Sending,
                3 => Self::Accepted,
                4 => Self::Sent,
                5 => Self::Failed,
                6 => Self::Delivered,
                7 => Self::Read,
                _ => return,
            };
        }
    }

    pub fn from_storage(value: &str) -> Self {
        match value {
            "pending" => Self::Pending,
            "sending" => Self::Sending,
            "accepted" => Self::Accepted,
            "sent" => Self::Sent,
            "failed" => Self::Failed,
            "delivered" => Self::Delivered,
            "read" => Self::Read,
            _ => Self::Unknown,
        }
    }
}

/// 仅独立站原生实时聊天使用的在线状态。社媒或未知来源保持 `None`。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PresenceStatus {
    Online,
    Offline,
}

/// 统一聊天附件元数据。
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentMeta {
    pub id: String,
    pub media_type: String,
    pub filename: String,
    pub byte_size: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub url: Option<String>,
    pub thumbnail_url: Option<String>,
    /// Only provider adapters and Chat Core exchange temporary source URLs.
    #[serde(skip)]
    pub source: Option<MediaUrl>,
    #[serde(skip)]
    pub external_only: bool,
}

#[derive(Clone)]
pub struct MediaUrl(pub String);
impl std::fmt::Debug for MediaUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[private media]")
    }
}

#[derive(Clone, Debug)]
pub struct SendAttachment {
    pub id: Uuid,
    pub kind: &'static str,
    pub source: Option<MediaUrl>,
}

/// 统一会话模型。
///
/// 严格区分内部 `connection_id` / `conversation_id` / `display_number` 与
/// 外部 `external_account_id` / `external_thread_key`：
/// 不同连接的同值外部 ID 绝不合并。
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatConversation {
    #[serde(default)]
    #[schema(required = false)]
    pub starred: bool,
    pub connection_id: Uuid,
    pub conversation_id: Option<Uuid>,
    pub display_number: Option<u64>,
    pub channel: ChatChannel,
    pub provider: ChatProviderKind,
    pub external_account_id: String,
    pub external_thread_key: String,
    pub account_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participant_id: Option<String>,
    pub participant_name: Option<String>,
    pub participant_username: Option<String>,
    pub participant_avatar: Option<String>,
    pub last_message_preview: Option<String>,
    pub updated_at: String,
    pub archived: bool,
    pub unread_count: u64,
    /// None on pre-upgrade cached rows. An unavailable count is never a confirmed zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_count_known: Option<bool>,
    pub presence: Option<PresenceStatus>,
}

/// 统一消息模型。
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub interaction: Option<super::ChatInteraction>,
    #[serde(default)]
    #[schema(required = false)]
    pub echo: bool,
    #[serde(default)]
    #[schema(required = false)]
    pub can_quote: bool,
    pub connection_id: Uuid,
    pub message_id: Option<Uuid>,
    pub external_message_id: String,
    pub external_thread_key: String,
    pub channel: ChatChannel,
    pub provider: ChatProviderKind,
    pub direction: MessageDirection,
    pub visibility: MessageVisibility,
    pub text: String,
    pub sent_at: String,
    pub delivery_status: MessageDeliveryStatus,
    pub attachments: Vec<ChatAttachmentMeta>,
    #[serde(default)]
    #[schema(required = false)]
    pub deleted: bool,
}

/// 分页查询会话结果。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConversationPage {
    pub items: Vec<ChatConversation>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

/// 分页查询消息结果。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MessagePage {
    pub reply_window: Option<super::ReplyWindow>,
    pub items: Vec<ChatMessage>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

/// 发送消息命令。
#[derive(Clone, Debug)]
pub struct SendMessageCommand {
    pub interaction: Option<super::ChatInteraction>,
    pub connection_id: Uuid,
    pub external_thread_key: String,
    pub text: String,
    pub idempotency_key: String,
    pub attachment: Option<SendAttachment>,
}

/// 发送消息回执。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SendMessageReceipt {
    pub external_thread_key: String,
    pub external_message_id: Option<String>,
    pub delivery_status: MessageDeliveryStatus,
}

/// 规范化 Webhook 事件类型。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NormalizedWebhookEventKind {
    WebhookTest,
    MessageReceived,
    MessageDeliveryUpdated(MessageDeliveryStatus),
    DeliveryWatermark {
        status: MessageDeliveryStatus,
        through_ms: i64,
    },
    MessageEdited,
    MessageDeleted,
}

/// 厂商 Webhook 验签并解析后的公共领域事件。
/// 不包含完整原始厂商载荷，仅携带公共业务编排所需最小字段。
#[derive(Clone, Debug)]
pub struct NormalizedWebhookEvent {
    pub interaction: Option<super::ChatInteraction>,
    pub event_ms: Option<i64>,
    pub provider: ChatProviderKind,
    pub channel: Option<ChatChannel>,
    pub event_id: String,
    pub provider_account_id: Option<String>,
    pub external_thread_key: Option<String>,
    pub external_message_id: Option<String>,
    pub sender_name: Option<String>,
    pub message_preview: Option<String>,
    pub attachments: Vec<ChatAttachmentMeta>,
    pub kind: NormalizedWebhookEventKind,
}
