use super::accounts::social_channel_to_chat;
use super::client::{Page, Pagination, ZernioClient};
use super::error::{ZernioReadError, ZernioSendError};
use super::{compact, platform, safe_picture_url, timestamp, valid_zernio_id};
use async_trait::async_trait;
use getrich_core::chat::{
    ChannelConnection, ChatChannel, ChatConversation, ChatCoreError, ChatMessage,
    ChatProviderAdapter, ChatProviderKind, ConversationPage, MessageDeliveryStatus,
    MessageDirection, MessagePage, MessageVisibility, ProviderAuthContext, SendMessageCommand,
    SendMessageReceipt,
};
use getrich_core::contracts::{
    SocialInboxAccount, SocialInboxChannel, SocialInboxConversation, SocialInboxMessage,
    SocialInboxMessages, SocialInboxReplyResponse,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamConversation {
    id: Option<String>,
    account_id: String,
    platform: String,
    account_username: Option<String>,
    participant_id: Option<String>,
    is_group: Option<bool>,
    participant_name: Option<String>,
    participant_username: Option<String>,
    participant_picture: Option<String>,
    last_message: Option<String>,
    updated_time: String,
    status: String,
    unread_count: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationList {
    data: Vec<UpstreamConversation>,
    pagination: Pagination,
    meta: ConversationMeta,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationMeta {
    accounts_failed: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamMessage {
    #[serde(default)]
    metadata: serde_json::Value,
    id: String,
    account_id: String,
    conversation_id: String,
    platform: String,
    direction: String,
    message: Option<String>,
    created_at: Option<String>,
    sent_at: Option<String>,
    #[serde(default)]
    attachments: Vec<serde_json::Value>,
    is_deleted: Option<bool>,
    content_not_retained: Option<bool>,
    delivery_status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyConversation {
    id: String,
    account_id: String,
    platform: String,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentReply {
    conversation_id: String,
    message_id: Option<String>,
}

#[derive(Deserialize)]
struct SendFailure {
    error: SendFailureDetail,
}

#[derive(Deserialize)]
struct SendFailureDetail {
    code: String,
    details: Option<serde_json::Value>,
}

/// Preserve the same provider idempotency namespace for legacy and unified API callers.
/// A retry sent via either route remains the same provider operation.
pub fn reply_idempotency_key(account_id: &str, conversation_id: &str, request_id: &str) -> String {
    hex::encode(Sha256::digest(format!(
        "getrich-social-reply:{account_id}:{conversation_id}:{request_id}"
    )))
}

fn page_limit(limit: usize) -> usize {
    limit.clamp(1, 50)
}

fn validate_cursor(cursor: Option<&str>) -> Result<(), ZernioReadError> {
    if cursor.is_some_and(|c| c.is_empty() || c.len() > 2048 || c.chars().any(char::is_control)) {
        return Err(ZernioReadError::Http(400));
    }
    Ok(())
}

fn next_page(
    cursor: Option<&str>,
    next: Option<String>,
) -> Result<Option<String>, ZernioReadError> {
    if next.is_some() && next.as_deref() == cursor {
        return Err(ZernioReadError::Unavailable);
    }
    Ok(next)
}

impl<'a> ZernioClient<'a> {
    pub async fn refresh_media(
        &self,
        account: &str,
        thread: &str,
        mid: &str,
        index: usize,
    ) -> Option<String> {
        if !valid_zernio_id(thread) || !valid_zernio_id(mid) || index >= 10 {
            return None;
        }
        #[derive(Deserialize)]
        struct Refresh {
            url: String,
        }
        let path = format!("/conversations/{thread}/messages/{mid}/attachments/{index}");
        let response: Refresh = self.get(&path, &[("accountId", account)]).await.ok()?;
        Some(response.url)
    }

    pub async fn verify_reply_target(
        &self,
        account: &SocialInboxAccount,
        id: &str,
    ) -> Result<(), ZernioReadError> {
        if !valid_zernio_id(id) {
            return Err(ZernioReadError::Http(404));
        }
        let target: ReplyConversation = self
            .get(
                &format!("/conversations/{id}"),
                &[("accountId", &account.id)],
            )
            .await?;
        if target.id != id
            || target.account_id != account.id
            || target.platform != platform(account.channel)
            || target.status != "active"
        {
            return Err(ZernioReadError::Http(404));
        }
        Ok(())
    }

    async fn send_reply(
        &self,
        account: &SocialInboxAccount,
        id: &str,
        text: &str,
        key: &str,
        attachment: Option<&getrich_core::chat::SendAttachment>,
        interaction: Option<&getrich_core::chat::ChatInteraction>,
    ) -> Result<SocialInboxReplyResponse, ZernioSendError> {
        let mut payload = serde_json::json!({"conversationId":id,"accountId":account.id});
        if let Some(media) = attachment {
            let url = &media
                .source
                .as_ref()
                .ok_or(ZernioSendError::NotSent(400))?
                .0;
            if !text.is_empty()
                || (account.channel == SocialInboxChannel::Instagram && media.kind == "file")
            {
                return Err(ZernioSendError::NotSent(400));
            }
            payload["attachmentUrl"] = serde_json::json!(url);
            payload["attachmentType"] = serde_json::json!(media.kind);
        } else {
            payload["message"] = serde_json::json!(text);
        }
        if let Some(data) = interaction {
            if let Some(mid) = &data.reply_to_external_message_id {
                if account.channel == SocialInboxChannel::Instagram {
                    return Err(ZernioSendError::NotSent(400));
                }
                payload["replyTo"] = serde_json::json!(mid);
            }
            if !data.quick_replies.is_empty() {
                payload["quickReplies"] = serde_json::json!(data.quick_replies);
            }
        }
        let response = self
            .client
            .post(format!("{}/messages", self.base))
            .bearer_auth(self.api_key)
            .header("Idempotency-Key", key)
            .json(&payload)
            .send()
            .await
            .map_err(|_| ZernioSendError::Uncertain)?;
        let status = response.status();
        if !status.is_success() {
            if status.is_server_error() || status.as_u16() == 408 {
                return Err(ZernioSendError::Uncertain);
            }
            let failure = Self::read_json::<SendFailure>(response).await.ok();
            let expired = failure.is_some_and(|failure| {
                let code = failure.error.code;
                code.eq_ignore_ascii_case("template_required")
                    || code.eq_ignore_ascii_case("messaging_window_closed")
                    || code.eq_ignore_ascii_case("reply_window_closed")
                    || failure
                        .error
                        .details
                        .as_ref()
                        .and_then(|details| details.pointer("/platformError/code"))
                        .is_some_and(|code| {
                            code.as_u64() == Some(131047) || code.as_str() == Some("131047")
                        })
            });
            return Err(if expired {
                ZernioSendError::WindowClosed
            } else {
                ZernioSendError::NotSent(status.as_u16())
            });
        }
        let sent: SentReply = Self::read_json(response)
            .await
            .map_err(|_| ZernioSendError::Uncertain)?;
        if sent.conversation_id != id {
            return Err(ZernioSendError::Uncertain);
        }
        Ok(SocialInboxReplyResponse {
            conversation_id: sent.conversation_id,
            message_id: sent
                .message_id
                .filter(|value| !value.is_empty() && value.len() <= 256),
        })
    }

    pub async fn inbox_conversations(
        &self,
        account: &SocialInboxAccount,
        archived: bool,
        cursor: Option<&str>,
    ) -> Result<(Vec<SocialInboxConversation>, Option<String>), ZernioReadError> {
        self.inbox_conversations_with_limit(account, archived, cursor, 50)
            .await
    }

    async fn inbox_conversations_with_limit(
        &self,
        account: &SocialInboxAccount,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<SocialInboxConversation>, Option<String>), ZernioReadError> {
        validate_cursor(cursor)?;
        let limit = page_limit(limit);
        let limit_str = limit.to_string();
        let platform = platform(account.channel);
        let status = if archived { "archived" } else { "active" };
        let mut query = vec![
            ("accountId", account.id.as_str()),
            ("platform", platform),
            ("status", status),
            ("limit", limit_str.as_str()),
            ("sort", "last-message-desc"),
            ("include", "unreadCount"),
        ];
        if let Some(c) = cursor {
            query.push(("cursor", c));
        }
        let page: ConversationList = self.get("/conversations", &query).await?;
        if page.data.len() > limit
            || page.meta.accounts_failed > 0
            || page.data.iter().any(|item| {
                item.account_id != account.id || item.platform != platform || item.status != status
            })
        {
            return Err(ZernioReadError::Unavailable);
        }
        let data = page
            .data
            .into_iter()
            .filter_map(|item| {
                let participant_username = compact(item.participant_username, 160);
                let name = compact(item.participant_name, 160)
                    .or_else(|| participant_username.clone())
                    .unwrap_or_else(|| "未命名联系人".to_owned());
                Some(SocialInboxConversation {
                    id: item.id.filter(|id| valid_zernio_id(id))?,
                    account_id: account.id.clone(),
                    channel: account.channel,
                    name,
                    participant_id: item.participant_id.filter(|id| {
                        item.is_group != Some(true)
                            && !id.is_empty()
                            && id.len() <= 256
                            && !id.chars().any(|ch| ch.is_control() || ch.is_whitespace())
                    }),
                    participant_username,
                    participant_picture: safe_picture_url(item.participant_picture),
                    account_username: compact(item.account_username, 160),
                    preview: compact(item.last_message, 500).unwrap_or_default(),
                    updated_at: timestamp(&item.updated_time)?,
                    archived,
                    unread: item.unread_count.unwrap_or_default() > 0,
                    unread_count: item.unread_count,
                })
            })
            .collect();
        Ok((data, next_page(cursor, page.pagination.next()?)?))
    }

    pub async fn inbox_messages(
        &self,
        account: &SocialInboxAccount,
        id: &str,
        cursor: Option<&str>,
    ) -> Result<SocialInboxMessages, ZernioReadError> {
        self.inbox_messages_with_limit(account, id, cursor, 50, false)
            .await
    }

    async fn inbox_messages_with_limit(
        &self,
        account: &SocialInboxAccount,
        id: &str,
        cursor: Option<&str>,
        limit: usize,
        include_media: bool,
    ) -> Result<SocialInboxMessages, ZernioReadError> {
        if !valid_zernio_id(id) {
            return Err(ZernioReadError::Http(404));
        }
        validate_cursor(cursor)?;
        let limit = page_limit(limit);
        let limit_str = limit.to_string();
        let mut query = vec![
            ("accountId", account.id.as_str()),
            ("limit", limit_str.as_str()),
            ("sort", "sent-desc"),
        ];
        if include_media {
            query.push(("include", "metadata"));
        }
        if let Some(cursor) = cursor {
            query.push(("cursor", cursor));
        }
        let page: Page<UpstreamMessage> = self
            .get(&format!("/conversations/{id}/messages"), &query)
            .await?;
        let platform = platform(account.channel);
        if page.data.len() > limit
            || page.data.iter().any(|item| {
                item.account_id != account.id
                    || item.platform != platform
                    || item.conversation_id != id
                    || !["incoming", "outgoing"].contains(&item.direction.as_str())
            })
        {
            return Err(ZernioReadError::Unavailable);
        }
        let mut seen = HashSet::new();
        let mut messages: Vec<_> = page
            .data
            .into_iter()
            .filter(|item| {
                !item.id.is_empty() && item.id.len() <= 256 && seen.insert(item.id.clone())
            })
            .map(|item| {
                let text = if item.is_deleted == Some(true) {
                    "消息已删除".to_owned()
                } else if item.content_not_retained == Some(true) {
                    "服务商未保留消息正文".to_owned()
                } else {
                    compact(item.message, 16_000).unwrap_or_else(|| {
                        if item.attachments.is_empty() {
                            "此消息没有可显示的文本".to_owned()
                        } else if include_media {
                            String::new()
                        } else {
                            format!("{} 个附件（暂不支持预览）", item.attachments.len())
                        }
                    })
                };
                let sent_at = item
                    .sent_at
                    .as_deref()
                    .and_then(timestamp)
                    .or_else(|| item.created_at.as_deref().and_then(timestamp));
                let attachments = if !include_media
                    || item.is_deleted == Some(true)
                    || item.content_not_retained == Some(true)
                {
                    Vec::new()
                } else {
                    item.attachments
                        .iter()
                        .take(10)
                        .map(|a| crate::chat_media::from_history(ChatProviderKind::Zernio, a))
                        .collect()
                };
                SocialInboxMessage {
                    interaction: if include_media
                        && item.is_deleted != Some(true)
                        && item.content_not_retained != Some(true)
                    {
                        super::interaction(&item.metadata)
                    } else {
                        None
                    },
                    media_unavailable: item.content_not_retained == Some(true),
                    attachments,
                    id: item.id,
                    text,
                    sent_at,
                    outgoing: item.direction == "outgoing",
                    delivery_status: if item.is_deleted == Some(true) {
                        Some("deleted".into())
                    } else {
                        item.delivery_status.filter(|status| {
                            matches!(
                                status.as_str(),
                                "pending"
                                    | "queued"
                                    | "sent"
                                    | "delivered"
                                    | "read"
                                    | "played"
                                    | "failed"
                                    | "deleted"
                            )
                        })
                    },
                }
            })
            .collect();
        messages.sort_by(|a, b| a.sent_at.cmp(&b.sent_at));
        let next_cursor = next_page(cursor, page.pagination.next()?)?;
        Ok(SocialInboxMessages {
            messages,
            next_cursor,
        })
    }
}

/// Zernio Chat Provider Adapter，实现 GetRich 公共 `ChatProviderAdapter` 契约。
///
/// 因 Zernio Facebook / Instagram / WhatsApp 共享同一套 v2 `/conversations` 与 `/messages` 协议，
/// 本适配器统一承接三者，仅在 WhatsApp 24h 回复窗口等真实平台限制处做能力声明与错误映射。
pub struct ZernioChatAdapter {
    http_client: reqwest::Client,
    override_base: Option<String>,
}

impl ZernioChatAdapter {
    pub fn new(http_client: reqwest::Client, override_base: Option<String>) -> Self {
        Self {
            http_client,
            override_base,
        }
    }

    fn client<'a>(&'a self, auth: &'a ProviderAuthContext) -> ZernioClient<'a> {
        ZernioClient::with_client(
            self.http_client.clone(),
            &auth.access_token,
            self.override_base.as_deref(),
        )
    }

    fn social_account(connection: &ChannelConnection) -> Result<SocialInboxAccount, ChatCoreError> {
        let channel = match connection.channel {
            ChatChannel::Facebook => SocialInboxChannel::Facebook,
            ChatChannel::Instagram => SocialInboxChannel::Instagram,
            ChatChannel::Whatsapp => SocialInboxChannel::Whatsapp,
            ChatChannel::Website => {
                return Err(ChatCoreError::CapabilityUnsupported("website_via_zernio"));
            }
            ChatChannel::Wechat => {
                return Err(ChatCoreError::CapabilityUnsupported(
                    "provider_channel_pair",
                ));
            }
        };
        Ok(SocialInboxAccount {
            id: connection.provider_account_id.clone(),
            channel,
            label: connection.display_name.clone(),
        })
    }
}

fn map_delivery_status(status: Option<&str>) -> MessageDeliveryStatus {
    match status {
        Some("pending") | Some("queued") => MessageDeliveryStatus::Pending,
        Some("sent") => MessageDeliveryStatus::Sent,
        Some("delivered") => MessageDeliveryStatus::Delivered,
        Some("read") | Some("played") => MessageDeliveryStatus::Read,
        Some("failed") => MessageDeliveryStatus::Failed,
        _ => MessageDeliveryStatus::Unknown,
    }
}

#[async_trait]
impl ChatProviderAdapter for ZernioChatAdapter {
    async fn list_conversations(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError> {
        let account = Self::social_account(connection)?;
        let client = self.client(auth);
        let mut cursor = cursor.map(str::to_owned);
        let mut resolved = None;
        for _ in 0..3 {
            let (items, next) = client
                .inbox_conversations_with_limit(&account, archived, cursor.as_deref(), limit)
                .await
                .map_err(ChatCoreError::from)?;
            if !items.is_empty() || next.is_none() {
                resolved = Some((items, next));
                break;
            }
            cursor = next;
        }
        let (rows, next_cursor) = resolved.ok_or(ChatCoreError::UpstreamUnavailable)?;
        let has_more = next_cursor.is_some();
        let items = rows
            .into_iter()
            .map(|row| ChatConversation {
                starred: false,
                connection_id: connection.connection_id,
                conversation_id: None,
                display_number: None,
                channel: social_channel_to_chat(row.channel),
                provider: ChatProviderKind::Zernio,
                external_account_id: row.account_id,
                external_thread_key: row.id,
                account_display_name: row
                    .account_username
                    .or_else(|| Some(connection.display_name.clone())),
                participant_name: Some(row.name),
                participant_id: row.participant_id,
                participant_username: row.participant_username,
                participant_avatar: row.participant_picture,
                last_message_preview: Some(row.preview).filter(|s| !s.is_empty()),
                updated_at: row.updated_at,
                archived: row.archived,
                unread_count: row.unread_count.unwrap_or_default(),
                unread_count_known: Some(row.unread_count.is_some()),
                presence: None,
            })
            .collect();
        Ok(ConversationPage {
            items,
            next_cursor,
            has_more,
        })
    }

    async fn list_messages(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, ChatCoreError> {
        let account = Self::social_account(connection)?;
        let client = self.client(auth);
        let mut cursor = cursor.map(str::to_owned);
        let mut resolved = None;
        for _ in 0..3 {
            let page = client
                .inbox_messages_with_limit(
                    &account,
                    external_thread_key,
                    cursor.as_deref(),
                    limit,
                    true,
                )
                .await
                .map_err(ChatCoreError::from)?;
            if !page.messages.is_empty() || page.next_cursor.is_none() {
                resolved = Some(page);
                break;
            }
            cursor = page.next_cursor;
        }
        let page = resolved.ok_or(ChatCoreError::UpstreamUnavailable)?;
        let has_more = page.next_cursor.is_some();
        let items = page
            .messages
            .into_iter()
            .map(|msg| ChatMessage {
                interaction: msg.interaction,
                echo: false,
                can_quote: false,
                connection_id: connection.connection_id,
                message_id: None,
                external_message_id: msg.id,
                external_thread_key: external_thread_key.to_owned(),
                channel: connection.channel,
                provider: ChatProviderKind::Zernio,
                direction: if msg.media_unavailable {
                    MessageDirection::System
                } else if msg.outgoing {
                    MessageDirection::Outbound
                } else {
                    MessageDirection::Inbound
                },
                visibility: MessageVisibility::Public,
                text: msg.text,
                sent_at: msg.sent_at.unwrap_or_default(),
                delivery_status: map_delivery_status(msg.delivery_status.as_deref()),
                deleted: msg.delivery_status.as_deref() == Some("deleted"),
                attachments: msg.attachments,
            })
            .collect();
        Ok(MessagePage {
            reply_window: None,
            items,
            next_cursor: page.next_cursor,
            has_more,
        })
    }

    async fn mark_seen(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        thread: &str,
    ) -> Result<bool, ChatCoreError> {
        if !valid_zernio_id(thread) {
            return Err(ChatCoreError::InvalidTarget);
        }
        let client = self.client(auth);
        let account = Self::social_account(connection)?;
        let response = client
            .client
            .post(format!("{}/conversations/{thread}/reads", client.base))
            .query(&[("accountId", account.id.as_str()), ("sendReceipt", "true")])
            .bearer_auth(client.api_key)
            .send()
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Ack {
            conversation_id: String,
            receipt_sent: bool,
        }
        if !response.status().is_success() {
            return Err(ChatCoreError::UpstreamUnavailable);
        }
        let ack: Ack = ZernioClient::read_json(response)
            .await
            .map_err(ChatCoreError::from)?;
        if ack.conversation_id != thread {
            return Err(ChatCoreError::InvalidTarget);
        }
        Ok(ack.receipt_sent)
    }

    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        let account = Self::social_account(connection)?;
        let client = self.client(auth);
        client
            .verify_reply_target(&account, &command.external_thread_key)
            .await
            .map_err(|error| match ChatCoreError::from(error) {
                ChatCoreError::UpstreamUnavailable => ChatCoreError::PreflightUnavailable,
                other => other,
            })?;
        let key = reply_idempotency_key(
            &account.id,
            &command.external_thread_key,
            &command.idempotency_key,
        );
        let sent = client
            .send_reply(
                &account,
                &command.external_thread_key,
                &command.text,
                &key,
                command.attachment.as_ref(),
                command.interaction.as_ref(),
            )
            .await
            .map_err(ChatCoreError::from)?;
        Ok(SendMessageReceipt {
            external_thread_key: sent.conversation_id,
            external_message_id: sent.message_id,
            delivery_status: MessageDeliveryStatus::Accepted,
        })
    }
}

#[cfg(test)]
mod chat_adapter_guards {
    use super::*;

    #[test]
    fn idempotency_matches_legacy_namespace_and_is_target_scoped() {
        let id = "3b4613eb-5295-49be-80da-8832796d02bb";
        let expected = hex::encode(Sha256::digest(format!(
            "getrich-social-reply:account:thread:{id}"
        )));
        assert_eq!(reply_idempotency_key("account", "thread", id), expected);
        assert_ne!(reply_idempotency_key("other", "thread", id), expected);
        assert_ne!(reply_idempotency_key("account", "other", id), expected);
    }

    #[test]
    fn pagination_guards_provider_cursor_and_limit() {
        assert_eq!(page_limit(3), 3);
        assert_eq!(page_limit(100), 50);
        assert!(validate_cursor(Some("")).is_err());
        assert!(next_page(Some("loop"), Some("loop".into())).is_err());
        assert!(next_page(Some("a"), Some("b".into())).is_ok());
    }
}
