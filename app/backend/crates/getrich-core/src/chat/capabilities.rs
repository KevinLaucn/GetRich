use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::models::{ChatChannel, ChatProviderKind};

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
    #[serde(default)]
    #[schema(required = false)]
    pub audio_attachments: bool,
    #[serde(default)]
    #[schema(required = false)]
    pub video_attachments: bool,
    #[serde(default)]
    #[schema(required = false)]
    pub attachment_max_bytes: u64,
    #[serde(default)]
    #[schema(required = false)]
    pub quote_reply: bool,
    #[serde(default)]
    #[schema(required = false)]
    pub quick_reply_limit: u8,
    #[serde(default)]
    #[schema(required = false)]
    pub mark_seen: bool,
    /// Additional on-demand profile for a verified conversation participant.
    #[serde(default)]
    #[schema(required = false)]
    pub participant_profile: bool,
    pub read_receipts: bool,
    pub edit_message: bool,
    pub unsend_message: bool,
    pub archive_conversation: bool,
    pub internal_notes: bool,
    pub presence: bool,
    pub reply_window_enforced: bool,
    /// Reading an archived inbox is distinct from modifying archive state.
    #[serde(default)]
    #[schema(required = false)]
    pub list_archived: bool,
    /// The server supports explicit durable-send reconciliation.
    #[serde(default)]
    #[schema(required = false)]
    pub manual_send_reconciliation: bool,
    /// Internal unread acknowledgement; does not claim provider read receipts.
    #[serde(default)]
    #[schema(required = false)]
    pub internal_mark_read: bool,
    /// Known provider-specific bound on available message history.
    pub recent_history_limit: Option<u32>,
    /// Whether unread count is meaningful for this connection.
    #[serde(default)]
    #[schema(required = false)]
    pub unread_counts: bool,
}

pub const CHAT_FILE_BYTES: usize = 10 * 1024 * 1024;

impl ProviderCapabilities {
    /// The directory advertises media only when private object storage is available.
    pub fn enable_media(&mut self, channel: ChatChannel) {
        if !self.text_reply || !channel.supports_media() {
            return;
        }
        self.image_attachments = true;
        self.video_attachments = true;
        self.audio_attachments = true;
        self.file_attachments = channel != ChatChannel::Instagram;
        self.attachment_max_bytes = CHAT_FILE_BYTES as u64;
    }

    /// 全不支持的最小基线，各 Provider/Channel 仅显式开启真实支持的能力。
    pub const fn none() -> Self {
        Self {
            text_reply: false,
            initiate_conversation: false,
            history_pagination: false,
            image_attachments: false,
            file_attachments: false,
            audio_attachments: false,
            video_attachments: false,
            attachment_max_bytes: 0,
            quote_reply: false,
            quick_reply_limit: 0,
            mark_seen: false,
            participant_profile: false,
            read_receipts: false,
            edit_message: false,
            unsend_message: false,
            archive_conversation: false,
            internal_notes: false,
            presence: false,
            reply_window_enforced: false,
            list_archived: false,
            manual_send_reconciliation: false,
            internal_mark_read: false,
            recent_history_limit: None,
            unread_counts: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatSendMode {
    /// The native message insert itself is idempotent and transactional.
    NativeAtomic,
    /// Provider has no idempotency key. Unknown claims require manual reconciliation.
    DurableFence,
    /// Provider supports exact-key retry within the same authorization generation.
    UpstreamKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChatProviderPolicy {
    pub integration_ref: &'static str,
    pub send_mode: ChatSendMode,
    /// Legacy settings scope supplies the public revision for Zernio bindings.
    pub integration_revision_visible: bool,
    /// Remote first-page cache is useful only when the DB is not authoritative.
    pub cache_remote_inbox: bool,
    pub capabilities: ProviderCapabilities,
}

impl ChatProviderPolicy {
    const fn zernio(channel: ChatChannel) -> Self {
        Self {
            integration_ref: "zernio",
            send_mode: ChatSendMode::UpstreamKey,
            integration_revision_visible: true,
            cache_remote_inbox: true,
            capabilities: ProviderCapabilities {
                text_reply: true,
                history_pagination: true,
                reply_window_enforced: true,
                read_receipts: true,
                mark_seen: true,
                quote_reply: !matches!(channel, ChatChannel::Instagram),
                quick_reply_limit: if matches!(channel, ChatChannel::Whatsapp) {
                    3
                } else {
                    13
                },
                list_archived: true,
                unread_counts: true,
                manual_send_reconciliation: true,
                ..ProviderCapabilities::none()
            },
        }
    }

    const fn meta(instagram: bool) -> Self {
        Self {
            integration_ref: if instagram {
                "meta-instagram"
            } else {
                "meta-facebook"
            },
            send_mode: ChatSendMode::DurableFence,
            integration_revision_visible: false,
            cache_remote_inbox: true,
            capabilities: ProviderCapabilities {
                text_reply: true,
                history_pagination: !instagram,
                quote_reply: true,
                quick_reply_limit: 13,
                read_receipts: true,
                mark_seen: true,
                participant_profile: true,
                unread_counts: !instagram,
                reply_window_enforced: true,
                manual_send_reconciliation: true,
                recent_history_limit: if instagram { Some(20) } else { None },
                ..ProviderCapabilities::none()
            },
        }
    }

    const fn whatsapp_cloud() -> Self {
        Self {
            integration_ref: "meta-whatsapp",
            send_mode: ChatSendMode::DurableFence,
            integration_revision_visible: false,
            cache_remote_inbox: false,
            capabilities: ProviderCapabilities {
                text_reply: true,
                history_pagination: true,
                quote_reply: true,
                read_receipts: true,
                mark_seen: true,
                unread_counts: true,
                reply_window_enforced: true,
                manual_send_reconciliation: true,
                ..ProviderCapabilities::none()
            },
        }
    }

    const fn wechat() -> Self {
        Self {
            integration_ref: "wechat-bot",
            send_mode: ChatSendMode::DurableFence,
            integration_revision_visible: false,
            cache_remote_inbox: false,
            capabilities: ProviderCapabilities {
                text_reply: true,
                history_pagination: true,
                reply_window_enforced: true,
                manual_send_reconciliation: true,
                ..ProviderCapabilities::none()
            },
        }
    }

    const fn website() -> Self {
        Self {
            integration_ref: "native_website",
            send_mode: ChatSendMode::NativeAtomic,
            integration_revision_visible: false,
            cache_remote_inbox: false,
            capabilities: ProviderCapabilities {
                text_reply: true,
                history_pagination: true,
                presence: true,
                quote_reply: true,
                quick_reply_limit: 13,
                read_receipts: true,
                unread_counts: true,
                internal_mark_read: true,
                list_archived: true,
                ..ProviderCapabilities::none()
            },
        }
    }
}

/// Explicit registration of supported pairs; absence fails closed. The same
/// descriptor governs DB projection, routing, send safety and public UI features.
pub const fn chat_provider_policy(
    provider: ChatProviderKind,
    channel: ChatChannel,
) -> Option<ChatProviderPolicy> {
    match (provider, channel) {
        (ChatProviderKind::Zernio, ChatChannel::Facebook | ChatChannel::Instagram) => {
            Some(ChatProviderPolicy::zernio(channel))
        }
        (ChatProviderKind::Zernio, ChatChannel::Whatsapp) => {
            Some(ChatProviderPolicy::zernio(channel))
        }
        (ChatProviderKind::Meta, ChatChannel::Facebook) => Some(ChatProviderPolicy::meta(false)),
        (ChatProviderKind::Meta, ChatChannel::Instagram) => Some(ChatProviderPolicy::meta(true)),
        (ChatProviderKind::Meta, ChatChannel::Whatsapp) => {
            Some(ChatProviderPolicy::whatsapp_cloud())
        }
        (ChatProviderKind::WechatIlink, ChatChannel::Wechat) => Some(ChatProviderPolicy::wechat()),
        (ChatProviderKind::NativeWebsite, ChatChannel::Website) => {
            Some(ChatProviderPolicy::website())
        }
        _ => None,
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;
    use crate::chat::{ChatChannel, ChatProviderKind};

    #[test]
    fn wechat_has_local_history_and_fenced_text_replies_only() {
        let provider = ChatProviderKind::WechatIlink;
        let policy = chat_provider_policy(provider, ChatChannel::Wechat).unwrap();
        assert_eq!(serde_json::to_value(provider).unwrap(), "wechat_ilink");
        assert_eq!(serde_json::to_value(ChatChannel::Wechat).unwrap(), "wechat");
        assert_eq!(policy.integration_ref, "wechat-bot");
        assert_eq!(policy.send_mode, ChatSendMode::DurableFence);
        assert!(!policy.cache_remote_inbox);
        let caps = policy.capabilities;
        assert!(caps.manual_send_reconciliation && caps.text_reply && caps.reply_window_enforced);
        assert!(caps.history_pagination && !caps.initiate_conversation);
        assert!(!caps.image_attachments && !caps.file_attachments && !caps.read_receipts);
        let mut with_storage = caps;
        with_storage.enable_media(ChatChannel::Wechat);
        assert_eq!(with_storage, caps);
        assert!(chat_provider_policy(ChatProviderKind::Zernio, ChatChannel::Wechat).is_none());
        assert!(chat_provider_policy(provider, ChatChannel::Whatsapp).is_none());
    }

    #[test]
    fn policy_separates_native_upstream_and_durable_reply_modes() {
        let meta = chat_provider_policy(ChatProviderKind::Meta, ChatChannel::Instagram).unwrap();
        let zernio =
            chat_provider_policy(ChatProviderKind::Zernio, ChatChannel::Instagram).unwrap();
        let website =
            chat_provider_policy(ChatProviderKind::NativeWebsite, ChatChannel::Website).unwrap();
        assert_eq!(meta.send_mode, ChatSendMode::DurableFence);
        assert_eq!(zernio.send_mode, ChatSendMode::UpstreamKey);
        assert_eq!(website.send_mode, ChatSendMode::NativeAtomic);
        assert!(!meta.capabilities.history_pagination);
        assert_eq!(meta.capabilities.recent_history_limit, Some(20));
        assert!(zernio.capabilities.list_archived);
        assert!(!zernio.capabilities.archive_conversation);
        assert!(
            meta.capabilities.manual_send_reconciliation
                && zernio.capabilities.manual_send_reconciliation
        );
        assert!(
            website.capabilities.internal_mark_read
                && !website.capabilities.manual_send_reconciliation
        );
        assert!(chat_provider_policy(ChatProviderKind::Zernio, ChatChannel::Website).is_none());
        assert!(meta.capabilities.mark_seen && !meta.capabilities.unread_counts);
        assert!(chat_provider_policy(ChatProviderKind::Meta, ChatChannel::Website).is_none());
        let cloud = chat_provider_policy(ChatProviderKind::Meta, ChatChannel::Whatsapp).unwrap();
        assert_eq!(cloud.integration_ref, "meta-whatsapp");
        assert_eq!(cloud.send_mode, ChatSendMode::DurableFence);
        assert!(!cloud.cache_remote_inbox && cloud.capabilities.history_pagination);
        assert!(cloud.capabilities.mark_seen && cloud.capabilities.unread_counts);
        assert!(cloud.capabilities.quote_reply && cloud.capabilities.reply_window_enforced);
        assert_eq!(cloud.capabilities.quick_reply_limit, 0);
        assert!(!cloud.capabilities.initiate_conversation);
    }
}
