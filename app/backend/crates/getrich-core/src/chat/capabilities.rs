use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// 能力支持状态。
///
/// 不支持的功能必须显式声明为 `Unsupported`，严禁用空实现或假成功伪装支持。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CapabilitySupport {
    Supported,
    Unsupported,
}

impl CapabilitySupport {
    pub const fn is_supported(self) -> bool {
        matches!(self, Self::Supported)
    }
}

/// 公共聊天能力声明。
///
/// 仅表达当前 UI、业务编排与测试实际需要的功能；未来需要扩展时再增量增加。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub text_reply: bool,
    pub initiate_conversation: bool,
    pub history_pagination: bool,
    pub image_attachments: bool,
    pub file_attachments: bool,
    pub read_receipts: bool,
    pub edit_message: bool,
    pub unsend_message: bool,
    pub archive_conversation: bool,
    pub internal_notes: bool,
    pub presence: bool,
    pub reply_window_enforced: bool,
}

impl ProviderCapabilities {
    /// 全不支持的最小基线，各 Provider/Channel 仅显式开启真实支持的能力。
    pub const fn none() -> Self {
        Self {
            text_reply: false,
            initiate_conversation: false,
            history_pagination: false,
            image_attachments: false,
            file_attachments: false,
            read_receipts: false,
            edit_message: false,
            unsend_message: false,
            archive_conversation: false,
            internal_notes: false,
            presence: false,
            reply_window_enforced: false,
        }
    }

    /// Zernio 当前在 GetRich 已验证的收件箱能力基线（只读历史分页 + 现有会话纯文本回复）。
    pub const fn zernio_social(reply_window_enforced: bool) -> Self {
        Self {
            text_reply: true,
            initiate_conversation: false,
            history_pagination: true,
            image_attachments: false,
            file_attachments: false,
            read_receipts: false,
            edit_message: false,
            unsend_message: false,
            archive_conversation: false,
            internal_notes: false,
            presence: false,
            reply_window_enforced,
        }
    }

    /// Meta 官方 Messenger / Instagram 能力基线。
    pub const fn meta_messaging(reply_window_enforced: bool) -> Self {
        Self {
            text_reply: true,
            initiate_conversation: false,
            history_pagination: true,
            image_attachments: false,
            file_attachments: false,
            read_receipts: false,
            edit_message: false,
            unsend_message: false,
            archive_conversation: false,
            internal_notes: false,
            presence: false,
            reply_window_enforced,
        }
    }

    /// Instagram Graph only exposes a bounded recent message history.
    pub const fn meta_instagram() -> Self {
        Self {
            history_pagination: false,
            ..Self::meta_messaging(true)
        }
    }

    /// 独立站原生实时聊天能力基线。
    pub const fn native_website() -> Self {
        Self {
            text_reply: true,
            initiate_conversation: false,
            history_pagination: true,
            image_attachments: false,
            file_attachments: false,
            read_receipts: false,
            edit_message: false,
            unsend_message: false,
            archive_conversation: false,
            internal_notes: false,
            presence: true,
            reply_window_enforced: false,
        }
    }
}
