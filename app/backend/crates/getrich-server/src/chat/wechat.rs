//! iLink has no REST history endpoint. Read only the transcript recorded by
//! this installation, using the same scoped paging as the other local inbox.
use super::website::{decode_cursor, encode_cursor};
use async_trait::async_trait;
use chrono::DateTime;
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConversationPage, MessageDeliveryStatus,
    MessageDirection, MessagePage, MessageVisibility, ProviderAuthContext, SendMessageCommand,
    SendMessageReceipt,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::chat::{ChatConversationStore, ChatMessageStore, ilink};
use getrich_integrations::wechat_ilink::{Error, IlinkClient, InboundMessage};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

/// An unbound connection is retained for the same bot's history and durable
/// send intents, but has no live account to show in the workspace.
pub(super) fn project_directory(rows: &mut Vec<ChannelConnection>) {
    rows.retain(|conn| {
        conn.provider != ChatProviderKind::WechatIlink
            || conn.authorization_state != AuthorizationState::Unconfigured
    });
}

/// Called only after the polling worker has verified the binding owner. The
/// caller advances the cursor and creates any command job in the same transaction.
pub(crate) async fn record_inbound(
    tx: &mut Transaction<'_, Postgres>,
    conn: &ChannelConnection,
    msg: &InboundMessage,
) -> Result<Option<(Uuid, Uuid)>, sqlx::Error> {
    if conn.provider != ChatProviderKind::WechatIlink
        || conn.channel != ChatChannel::Wechat
        || msg.to != conn.provider_account_id
        || msg.from.is_empty()
        || msg.id.is_empty()
        || msg.timestamp_ms <= 0
    {
        return Ok(None);
    }
    let Some(sent_at) = DateTime::from_timestamp_millis(msg.timestamp_ms) else {
        return Ok(None);
    };
    ilink::record_inbound(tx, conn, &msg.from, &msg.id, &msg.text, sent_at).await
}

pub(super) struct WechatChatAdapter {
    pool: PgPool,
    crypto: CredentialCrypto,
}

impl WechatChatAdapter {
    pub(super) fn new(pool: PgPool, crypto: CredentialCrypto) -> Self {
        Self { pool, crypto }
    }
}

// The text key is part of the durable intent identity. Never allow another
// spelling of the same UUID to create a separate send fence.
fn thread_id(key: &str) -> Result<Uuid, ChatCoreError> {
    Uuid::parse_str(key)
        .ok()
        .filter(|id| id.to_string() == key)
        .ok_or(ChatCoreError::InvalidTarget)
}

fn send_error(error: Error) -> ChatCoreError {
    match error {
        Error::Expired => ChatCoreError::Unauthorized,
        Error::RateLimited => ChatCoreError::RateLimited,
        Error::Refused => ChatCoreError::Refused {
            // iLink can refuse in the protocol body with a successful HTTP code.
            status: 0,
            detail: None,
        },
        Error::Uncertain | Error::Unavailable => ChatCoreError::UncertainDelivery,
    }
}

#[async_trait]
impl ChatProviderAdapter for WechatChatAdapter {
    async fn list_conversations(
        &self,
        _auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError> {
        if archived {
            return Err(ChatCoreError::CapabilityUnsupported("list_archived"));
        }
        let limit = limit.clamp(1, 100);
        let mut rows = ChatConversationStore::new(self.pool.clone())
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
            .map(|row| ChatConversation {
                starred: false,
                connection_id: connection.connection_id,
                conversation_id: Some(row.id),
                display_number: None,
                channel: connection.channel,
                provider: connection.provider,
                external_account_id: connection.provider_account_id.clone(),
                external_thread_key: row.id.to_string(),
                account_display_name: Some(connection.display_name.clone()),
                participant_id: None,
                participant_name: Some(connection.display_name.clone()),
                participant_username: None,
                participant_avatar: None,
                last_message_preview: row.last_message_preview,
                updated_at: row.last_message_at.unwrap_or(row.created_at).to_rfc3339(),
                archived: false,
                unread_count: 0,
                unread_count_known: Some(false),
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
        _auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        external_thread_key: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MessagePage, ChatCoreError> {
        let thread = thread_id(external_thread_key)?;
        ChatConversationStore::new(self.pool.clone())
            .get_website_conversation_by_id(
                connection.workspace_id,
                connection.connection_id,
                thread,
            )
            .await
            .map_err(|_| ChatCoreError::UpstreamUnavailable)?
            .ok_or(ChatCoreError::InvalidTarget)?;
        let limit = limit.clamp(1, 100);
        let mut rows = ChatMessageStore::new(self.pool.clone())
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
                delivery_status: match row.delivery_status.as_str() {
                    "accepted" => MessageDeliveryStatus::Accepted,
                    "sent" => MessageDeliveryStatus::Sent,
                    _ => MessageDeliveryStatus::Unknown,
                },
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

    async fn send_message(
        &self,
        auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        if command.connection_id != connection.connection_id {
            return Err(ChatCoreError::InvalidTarget);
        }
        if command.attachment.is_some() || command.interaction.is_some() {
            return Err(ChatCoreError::CapabilityUnsupported("wechat_text_only"));
        }
        let thread = thread_id(&command.external_thread_key)?;
        let base_url = auth
            .secondary_secret
            .as_deref()
            .ok_or(ChatCoreError::Unauthorized)?;
        let (peer, context) =
            crate::wechat_bot::reply_target(&self.pool, &self.crypto, connection, thread)
                .await
                .map_err(|error| {
                    if error.is_definitely_not_sent() {
                        error
                    } else {
                        ChatCoreError::PreflightUnavailable
                    }
                })?;
        let id = IlinkClient::new()
            .map_err(|_| ChatCoreError::PreflightUnavailable)?
            .send(
                base_url,
                &auth.access_token,
                &peer,
                &context,
                &command.idempotency_key,
                &command.text,
            )
            .await
            .map_err(send_error)?;
        if id.trim().is_empty() {
            return Err(ChatCoreError::UncertainDelivery);
        }
        let external_id = format!("out:{id}");
        ilink::record_accepted(&self.pool, connection, thread, &peer, command, &external_id)
            .await
            .map_err(|_| ChatCoreError::UncertainDelivery)?;
        Ok(SendMessageReceipt {
            external_thread_key: command.external_thread_key.clone(),
            external_message_id: Some(external_id),
            delivery_status: MessageDeliveryStatus::Accepted,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use getrich_core::chat::ConnectionState;
    use getrich_db::chat::{ChatConnectionStore, UpsertChatConnection};

    #[test]
    fn canonical_threads_and_ambiguous_replies_keep_a_single_send_fence() {
        let id = Uuid::new_v4();
        assert_eq!(thread_id(&id.to_string()).unwrap(), id);
        assert!(thread_id(&id.simple().to_string()).is_err());
        assert!(thread_id(&id.urn().to_string()).is_err());
        for error in [Error::Unavailable, Error::Uncertain] {
            assert!(!send_error(error).is_definitely_not_sent());
        }
        for error in [Error::Expired, Error::RateLimited, Error::Refused] {
            assert!(send_error(error).is_definitely_not_sent());
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated migrated PostgreSQL (GETRICH_CHAT_CORE_TEST_DB_URL)"]
    async fn wechat_history_survives_reauth_and_scopes_ids_and_paging() {
        let url = std::env::var("GETRICH_CHAT_CORE_TEST_DB_URL").expect("isolated fixture");
        let pool = getrich_db::pool::open_url_pool(&url, 4).await.unwrap();
        let store = ChatConnectionStore::new(pool.clone());
        let workspace_id = store.studio_workspace_id().await.unwrap().unwrap();
        let bot = Uuid::new_v4().to_string();
        let other_bot = Uuid::new_v4().to_string();
        let input = UpsertChatConnection {
            workspace_id,
            account_subject: None,
            provider: ChatProviderKind::WechatIlink,
            channel: ChatChannel::Wechat,
            provider_integration_ref: "wechat-bot",
            provider_account_id: &bot,
            native_account_ref: None,
            display_name: "测试",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
        };
        let a = store.upsert(&input).await.unwrap();
        let b = store
            .upsert(&UpsertChatConnection {
                provider_account_id: &other_bot,
                ..input.clone()
            })
            .await
            .unwrap();
        let mut msg = InboundMessage {
            id: "same-id".into(),
            from: "fixture-peer".into(),
            to: bot.clone(),
            text: "最新".into(),
            context_token: Some("fixture-private-context".into()),
            timestamp_ms: 1_700_000_000_000,
        };
        let mut tx = pool.begin().await.unwrap();
        let (thread, message) = record_inbound(&mut tx, &a, &msg).await.unwrap().unwrap();
        assert!(record_inbound(&mut tx, &a, &msg).await.unwrap().is_none());
        assert!(record_inbound(&mut tx, &b, &msg).await.unwrap().is_none());
        msg.to = other_bot.clone();
        let (other_thread, _) = record_inbound(&mut tx, &b, &msg).await.unwrap().unwrap();
        assert_ne!(thread, other_thread);
        msg.to = bot.clone();
        msg.id = "older".into();
        msg.text = "较早".into();
        msg.timestamp_ms -= 1000;
        assert_eq!(
            record_inbound(&mut tx, &a, &msg).await.unwrap().unwrap().0,
            thread
        );
        sqlx::query(
            "INSERT INTO facai.chat_messages
            (workspace_id,connection_id,conversation_id,sender_kind,visibility,body_text)
            VALUES ($1,$2,$3,'staff','internal','private fixture note')",
        )
        .bind(workspace_id)
        .bind(a.connection_id)
        .bind(thread)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let updated = store
            .get_by_id(workspace_id, a.connection_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.change_revision, a.change_revision + 2);

        let crypto = CredentialCrypto::from_encoded(&"A".repeat(43)).unwrap();
        let adapter = WechatChatAdapter::new(pool.clone(), crypto);
        let auth = ProviderAuthContext {
            access_token: String::new(),
            secondary_secret: None,
        };
        let inbox = adapter
            .list_conversations(&auth, &a, false, None, 10)
            .await
            .unwrap();
        assert_eq!(inbox.items.len(), 1);
        assert_eq!(inbox.items[0].last_message_preview.as_deref(), Some("最新"));
        let key = thread.to_string();
        assert!(matches!(
            adapter.list_messages(&auth, &b, &key, None, 10).await,
            Err(ChatCoreError::InvalidTarget)
        ));
        let first = adapter
            .list_messages(&auth, &a, &key, None, 1)
            .await
            .unwrap();
        assert_eq!(first.items[0].message_id, Some(message));
        assert!(first.has_more);
        assert!(
            !serde_json::to_string(&first)
                .unwrap()
                .contains("fixture-private-context")
        );
        let older = adapter
            .list_messages(&auth, &a, &key, first.next_cursor.as_deref(), 1)
            .await
            .unwrap();
        assert_eq!(older.items[0].text, "较早");
        assert!(!older.has_more);

        let reply = SendMessageCommand {
            interaction: None,
            attachment: None,
            connection_id: a.connection_id,
            external_thread_key: key.clone(),
            text: "回复".into(),
            idempotency_key: Uuid::new_v4().to_string(),
        };
        ilink::record_accepted(&pool, &a, thread, &msg.from, &reply, "out:same-id")
            .await
            .unwrap();
        store
            .set_enabled(workspace_id, a.connection_id, false)
            .await
            .unwrap();
        let renewed = store.upsert(&input).await.unwrap();
        assert_ne!(a.auth_generation, renewed.auth_generation);
        let mut tx = pool.begin().await.unwrap();
        assert!(record_inbound(&mut tx, &a, &msg).await.is_err());
        assert!(
            record_inbound(&mut tx, &renewed, &msg)
                .await
                .unwrap()
                .is_none()
        );
        tx.rollback().await.unwrap();
        let all = adapter
            .list_messages(&auth, &renewed, &key, None, 10)
            .await
            .unwrap();
        assert_eq!(all.items.len(), 3);
        assert_eq!(
            all.items[2].delivery_status,
            MessageDeliveryStatus::Accepted
        );
        assert_eq!(all.items[2].external_message_id, "out:same-id");
        let mut rows = vec![renewed, b];
        rows[0].authorization_state = AuthorizationState::Unconfigured;
        project_directory(&mut rows);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].provider_account_id, other_bot);
    }
}
