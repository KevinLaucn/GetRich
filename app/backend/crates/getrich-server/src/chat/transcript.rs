//! Shared keyset paging for local provider transcripts. Bind the provider
//! thread to a scoped conversation before querying any message.
use super::website::{decode_cursor, encode_cursor};
use getrich_core::chat::{
    ChannelConnection, ChatConversation, ChatCoreError, ChatMessage, ConversationPage,
    MessageDeliveryStatus, MessageDirection, MessagePage, MessageVisibility,
};
use getrich_db::chat::{ChatConversationStore, ChatMessageStore};
use sqlx::PgPool;
use uuid::Uuid;
pub(super) async fn conversations(
    pool: &PgPool,
    connection: &ChannelConnection,
    archived: bool,
    cursor: Option<&str>,
    limit: usize,
) -> Result<ConversationPage, ChatCoreError> {
    let cloud = super::whatsapp::is_cloud(connection);
    if archived {
        return Err(ChatCoreError::CapabilityUnsupported("list_archived"));
    }
    let limit = limit.clamp(1, 100);
    let mut rows = ChatConversationStore::new(pool.clone())
        .list_website_conversations(
            connection.workspace_id,
            connection.connection_id,
            false,
            decode_cursor(cursor)?,
            limit as i64,
        )
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|row| encode_cursor(row.last_message_at.unwrap_or(row.created_at), row.id));
    let items = rows
        .into_iter()
        .map(|row| {
            let handle = cloud.then(|| {
                if row.external_id.contains('.') {
                    row.external_id.clone()
                } else {
                    format!("+{}", row.external_id)
                }
            });
            ChatConversation {
                starred: false,
                connection_id: connection.connection_id,
                conversation_id: Some(row.id),
                display_number: None,
                channel: connection.channel,
                provider: connection.provider,
                external_account_id: connection.provider_account_id.clone(),
                external_thread_key: if cloud {
                    row.external_id.clone()
                } else {
                    row.id.to_string()
                },
                account_display_name: Some(connection.display_name.clone()),
                participant_id: cloud.then_some(row.external_id),
                participant_name: if cloud {
                    row.visitor_name.or_else(|| handle.clone())
                } else {
                    Some(connection.display_name.clone())
                },
                participant_username: handle,
                participant_avatar: None,
                last_message_preview: row.last_message_preview,
                updated_at: row.last_message_at.unwrap_or(row.created_at).to_rfc3339(),
                archived: false,
                unread_count: if cloud {
                    row.unread_count.max(0) as u64
                } else {
                    0
                },
                unread_count_known: Some(cloud),
                presence: None,
            }
        })
        .collect();
    Ok(ConversationPage {
        items,
        next_cursor,
        has_more,
    })
}
pub(super) async fn messages(
    pool: &PgPool,
    connection: &ChannelConnection,
    external_thread_key: &str,
    thread: Uuid,
    cursor: Option<&str>,
    limit: usize,
) -> Result<MessagePage, ChatCoreError> {
    let limit = limit.clamp(1, 100);
    let mut rows = ChatMessageStore::new(pool.clone())
        .list_messages(
            connection.workspace_id,
            connection.connection_id,
            thread,
            false,
            decode_cursor(cursor)?,
            limit as i64,
        )
        .await
        .map_err(|_| ChatCoreError::UpstreamUnavailable)?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|row| encode_cursor(row.sent_at, row.id));
    rows.reverse();
    let items = rows
        .into_iter()
        .map(|row| ChatMessage {
            interaction: None,
            echo: false,
            can_quote: false,
            deleted: false,
            connection_id: connection.connection_id,
            message_id: Some(row.id),
            external_message_id: row.external_id.unwrap_or_else(|| row.id.to_string()),
            external_thread_key: external_thread_key.to_owned(),
            channel: connection.channel,
            provider: connection.provider,
            direction: match row.sender_kind.as_str() {
                "visitor" => MessageDirection::Inbound,
                "staff" => MessageDirection::Outbound,
                _ => MessageDirection::System,
            },
            visibility: MessageVisibility::Public,
            text: row.body_text,
            sent_at: row.sent_at.to_rfc3339(),
            delivery_status: MessageDeliveryStatus::from_storage(&row.delivery_status),
            attachments: Vec::new(),
        })
        .collect();
    Ok(MessagePage {
        reply_window: None,
        items,
        next_cursor,
        has_more,
    })
}
