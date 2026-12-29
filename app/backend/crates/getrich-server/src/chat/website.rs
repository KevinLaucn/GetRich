use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use getrich_core::chat::{
    AuthorizationState, ChannelConnection, ChatChannel, ChatConversation, ChatCoreError,
    ChatMessage, ChatProviderAdapter, ChatProviderKind, ConnectionState, ConversationPage,
    MessageDeliveryStatus, MessageDirection, MessagePage, MessageVisibility, PresenceStatus,
    ProviderAuthContext, SendMessageCommand, SendMessageReceipt,
};
use getrich_db::chat::{ChatConversationStore, ChatMessageStore};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

/// 独立站原生实时聊天权威适配器。
///
/// 职责与数据权威说明：
/// 1. 独立站属于 GetRich 自有业务来源，PostgreSQL（`facai.chat_conversations` 与 `facai.chat_messages`）
///    是唯一权威存储，不依赖任何第三方服务商。
/// 2. 访客身份使用绑定连接与授权代次的有期限 HMAC-SHA256 签名凭据，
///    刷新、断线重连与多标签页保持同一会话身份。
/// 3. 访客端查询严格过滤 `visibility = 'visitor'`，严禁下发 `internal` 私人便签。
/// 4. 仅独立站返回 `PresenceStatus`（Online/Offline），社媒保持 `None`。
pub struct WebsiteNativeChatAdapter {
    pool: PgPool,
}

impl WebsiteNativeChatAdapter {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub fn hash_visitor_token(token: &str) -> String {
        hex::encode(Sha256::digest(token.as_bytes()))
    }

    pub fn sign_visitor_token(secret: &[u8], claims: &VisitorClaims) -> String {
        let payload = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(claims).expect("visitor claims serialization"));
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("hmac accepts any key length");
        mac.update(payload.as_bytes());
        let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("{payload}.{sig}")
    }

    pub fn verify_visitor_token(secret: &[u8], token: &str, now: i64) -> Option<VisitorClaims> {
        if token.len() > 2048 {
            return None;
        }
        let (payload, sig_b64) = token.split_once('.')?;
        let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).ok()?;
        mac.update(payload.as_bytes());
        mac.verify_slice(&sig).ok()?;
        let claims: VisitorClaims =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
        (claims.expires_at > now && claims.expires_at <= now.saturating_add(VISITOR_TTL_SECONDS))
            .then_some(claims)
    }
}

pub const VISITOR_TTL_SECONDS: i64 = 30 * 24 * 3600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisitorClaims {
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub visitor_id: Uuid,
    pub auth_generation: Uuid,
    pub expires_at: i64,
    pub visitor_name: Option<String>,
}

impl VisitorClaims {
    pub fn matches_connection(&self, connection: &ChannelConnection) -> bool {
        connection.enabled
            && connection.provider == ChatProviderKind::NativeWebsite
            && connection.channel == ChatChannel::Website
            && connection.authorization_state == AuthorizationState::Authorized
            && connection.connection_state == ConnectionState::Connected
            && self.workspace_id == connection.workspace_id
            && self.connection_id == connection.connection_id
            && self.auth_generation == connection.auth_generation
    }
}

/// Keyset cursors are opaque client hints, never authorization. Every read still binds
/// workspace, connection, conversation and visibility independently in PostgreSQL.
pub fn encode_cursor(at: DateTime<Utc>, id: Uuid) -> String {
    URL_SAFE_NO_PAD.encode(format!("{}:{id}", at.timestamp_micros()))
}

pub fn decode_cursor(cursor: Option<&str>) -> Result<Option<(DateTime<Utc>, Uuid)>, ChatCoreError> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    if cursor.len() > 128 {
        return Err(ChatCoreError::InvalidTarget);
    }
    let raw = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| ChatCoreError::InvalidTarget)?;
    let raw = std::str::from_utf8(&raw).map_err(|_| ChatCoreError::InvalidTarget)?;
    let (micros, id) = raw.split_once(':').ok_or(ChatCoreError::InvalidTarget)?;
    let at =
        DateTime::from_timestamp_micros(micros.parse().map_err(|_| ChatCoreError::InvalidTarget)?)
            .ok_or(ChatCoreError::InvalidTarget)?;
    let id = Uuid::parse_str(id).map_err(|_| ChatCoreError::InvalidTarget)?;
    Ok(Some((at, id)))
}

fn effective_presence(
    presence: Option<&str>,
    last_seen: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> PresenceStatus {
    // Browsers can disappear without a close callback. Online is a lease,
    // and closing one tab must not mark another still-active tab offline.
    if presence == Some("online")
        && last_seen.is_some_and(|seen| seen > now - chrono::Duration::seconds(90))
    {
        PresenceStatus::Online
    } else {
        PresenceStatus::Offline
    }
}

fn map_store_error(error: sqlx::Error) -> ChatCoreError {
    match error {
        sqlx::Error::RowNotFound => ChatCoreError::InvalidTarget,
        sqlx::Error::Protocol(ref detail)
            if detail == "chat idempotency key payload conflict"
                || detail == "invalid chat idempotency key" =>
        {
            ChatCoreError::Conflict("website_message_conflict")
        }
        e => ChatCoreError::Internal(e.to_string()),
    }
}

#[async_trait]
impl ChatProviderAdapter for WebsiteNativeChatAdapter {
    async fn list_conversations(
        &self,
        _auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        archived: bool,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ConversationPage, ChatCoreError> {
        let store = ChatConversationStore::new(self.pool.clone());
        let limit = limit.clamp(1, 100);
        let mut rows = store
            .list_website_conversations(
                connection.workspace_id,
                connection.connection_id,
                archived,
                decode_cursor(cursor)?,
                limit as i64,
            )
            .await
            .map_err(map_store_error)?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = if has_more {
            rows.last()
                .map(|row| encode_cursor(row.last_message_at.unwrap_or(row.created_at), row.id))
        } else {
            None
        };
        let now = Utc::now();
        let items = rows
            .into_iter()
            .map(|r| ChatConversation {
                starred: false,
                connection_id: connection.connection_id,
                conversation_id: Some(r.id),
                display_number: r.display_number.map(|n| n as u64),
                channel: ChatChannel::Website,
                provider: ChatProviderKind::NativeWebsite,
                external_account_id: connection.provider_account_id.clone(),
                external_thread_key: r.id.to_string(),
                account_display_name: Some(connection.display_name.clone()),
                participant_id: None,
                participant_name: r
                    .visitor_name
                    .or_else(|| r.display_number.map(|n| format!("访客 #{n:04}"))),
                participant_username: None,
                participant_avatar: None,
                last_message_preview: r.last_message_preview,
                updated_at: r.updated_at.to_rfc3339(),
                archived: r.status == "resolved",
                unread_count: r.unread_count.max(0) as u64,
                unread_count_known: Some(true),
                presence: Some(effective_presence(
                    r.visitor_presence.as_deref(),
                    r.visitor_last_seen_at,
                    now,
                )),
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
        let conversation_id =
            Uuid::parse_str(external_thread_key).map_err(|_| ChatCoreError::InvalidTarget)?;
        ChatConversationStore::new(self.pool.clone())
            .get_website_conversation_by_id(
                connection.workspace_id,
                connection.connection_id,
                conversation_id,
            )
            .await
            .map_err(map_store_error)?
            .ok_or(ChatCoreError::InvalidTarget)?;
        let store = ChatMessageStore::new(self.pool.clone());
        // 内部客服视图可读取包含 internal_note 在内的全部消息。
        let limit = limit.clamp(1, 100);
        let mut rows = store
            .list_messages(
                connection.workspace_id,
                connection.connection_id,
                conversation_id,
                true,
                decode_cursor(cursor)?,
                limit as i64,
            )
            .await
            .map_err(map_store_error)?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = if has_more {
            rows.last().map(|row| encode_cursor(row.sent_at, row.id))
        } else {
            None
        };
        rows.reverse();
        let items = rows
            .into_iter()
            .map(|m| ChatMessage {
                interaction: m.interaction,
                echo: false,
                can_quote: m.visibility == "visitor"
                    && matches!(m.sender_kind.as_str(), "visitor" | "staff"),
                connection_id: connection.connection_id,
                message_id: Some(m.id),
                external_message_id: m.id.to_string(),
                external_thread_key: external_thread_key.to_owned(),
                channel: ChatChannel::Website,
                provider: ChatProviderKind::NativeWebsite,
                direction: match (m.sender_kind.as_str(), m.visibility.as_str()) {
                    (_, "internal") => MessageDirection::InternalNote,
                    ("visitor", _) => MessageDirection::Inbound,
                    ("staff", _) => MessageDirection::Outbound,
                    _ => MessageDirection::System,
                },
                visibility: if m.visibility == "internal" {
                    MessageVisibility::Internal
                } else {
                    MessageVisibility::Public
                },
                text: m.body_text,
                sent_at: m.sent_at.to_rfc3339(),
                delivery_status: MessageDeliveryStatus::from_storage(&m.delivery_status),
                deleted: false,
                attachments: Vec::new(),
            })
            .collect();
        Ok(MessagePage {
            reply_window: Some(getrich_core::chat::ReplyWindow::at(false, 0, 0, 0)),
            items,
            next_cursor,
            has_more,
        })
    }

    async fn send_message(
        &self,
        _auth: &ProviderAuthContext,
        connection: &ChannelConnection,
        command: &SendMessageCommand,
    ) -> Result<SendMessageReceipt, ChatCoreError> {
        let conversation_id = Uuid::parse_str(&command.external_thread_key)
            .map_err(|_| ChatCoreError::InvalidTarget)?;
        let mut tx = self.pool.begin().await.map_err(map_store_error)?;
        ChatConversationStore::lock_native_connection(
            &mut tx,
            connection.workspace_id,
            connection.connection_id,
            connection.auth_generation,
        )
        .await
        .map_err(map_store_error)?;
        let (msg, inserted) = ChatMessageStore::append_within_tx(
            &mut tx,
            connection.workspace_id,
            conversation_id,
            connection.connection_id,
            "staff",
            "visitor",
            &command.text,
            &command.idempotency_key,
        )
        .await
        .map_err(map_store_error)?;
        ChatMessageStore::bind_interaction(&mut tx, &msg, inserted, command.interaction.as_ref())
            .await
            .map_err(map_store_error)?;
        getrich_db::chat::media::bind_native(
            &mut tx,
            connection,
            &msg,
            inserted,
            None,
            command.attachment.as_ref().map(|a| a.id),
        )
        .await
        .map_err(map_store_error)?;
        tx.commit().await.map_err(map_store_error)?;
        Ok(SendMessageReceipt {
            external_thread_key: command.external_thread_key.clone(),
            external_message_id: Some(msg.id.to_string()),
            delivery_status: MessageDeliveryStatus::Sent,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visitor_token_roundtrip_and_tamper_rejection() {
        let secret = b"test-secret-key-for-website-chat";
        let claims = VisitorClaims {
            workspace_id: Uuid::new_v4(),
            connection_id: Uuid::new_v4(),
            visitor_id: Uuid::new_v4(),
            auth_generation: Uuid::new_v4(),
            expires_at: 1000 + VISITOR_TTL_SECONDS,
            visitor_name: Some("测试".to_owned()),
        };
        let token = WebsiteNativeChatAdapter::sign_visitor_token(secret, &claims);
        assert_eq!(
            WebsiteNativeChatAdapter::verify_visitor_token(secret, &token, 1000),
            Some(claims.clone())
        );
        assert_eq!(
            WebsiteNativeChatAdapter::verify_visitor_token(secret, &format!("{token}x"), 1000),
            None
        );
        assert_eq!(
            WebsiteNativeChatAdapter::verify_visitor_token(b"wrong-key", &token, 1000),
            None
        );
        assert_eq!(
            WebsiteNativeChatAdapter::verify_visitor_token(secret, &token, claims.expires_at),
            None
        );
        assert_eq!(
            WebsiteNativeChatAdapter::verify_visitor_token(secret, &token, 999),
            None
        );
    }

    #[test]
    fn token_connection_binding_rejects_revoked_and_cross_workspace_sessions() {
        let now = Utc::now();
        let mut connection = ChannelConnection {
            connection_id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            account_subject: None,
            channel: ChatChannel::Website,
            provider: ChatProviderKind::NativeWebsite,
            provider_integration_ref: "native_website".to_owned(),
            provider_account_id: "default".to_owned(),
            native_account_ref: None,
            display_name: "test".to_owned(),
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::Connected,
            auth_generation: Uuid::new_v4(),
            configuration_revision: Uuid::new_v4(),
            change_revision: 0,
            capabilities: getrich_core::chat::chat_provider_policy(
                ChatProviderKind::NativeWebsite,
                ChatChannel::Website,
            )
            .unwrap()
            .capabilities,
            created_at: now,
            updated_at: now,
        };
        let claims = VisitorClaims {
            workspace_id: connection.workspace_id,
            connection_id: connection.connection_id,
            visitor_id: Uuid::new_v4(),
            auth_generation: connection.auth_generation,
            expires_at: now.timestamp() + VISITOR_TTL_SECONDS,
            visitor_name: None,
        };
        assert!(claims.matches_connection(&connection));
        connection.enabled = false;
        assert!(!claims.matches_connection(&connection));
        connection.enabled = true;
        connection.auth_generation = Uuid::new_v4();
        assert!(!claims.matches_connection(&connection));
        connection.auth_generation = claims.auth_generation;
        connection.workspace_id = Uuid::new_v4();
        assert!(!claims.matches_connection(&connection));
        connection.workspace_id = claims.workspace_id;
        connection.provider = ChatProviderKind::Meta;
        assert!(!claims.matches_connection(&connection));
    }

    #[test]
    fn cursor_and_presence_are_bounded() {
        let now = Utc::now();
        let id = Uuid::new_v4();
        let cursor = encode_cursor(now, id);
        assert_eq!(
            decode_cursor(Some(&cursor)).unwrap(),
            Some((
                DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap(),
                id
            ))
        );
        assert!(decode_cursor(Some("invalid")).is_err());
        assert!(decode_cursor(Some(&"a".repeat(129))).is_err());
        assert_eq!(
            effective_presence(Some("online"), Some(now), now),
            PresenceStatus::Online
        );
        assert_eq!(
            effective_presence(
                Some("online"),
                Some(now - chrono::Duration::seconds(90)),
                now
            ),
            PresenceStatus::Offline
        );
        assert_eq!(effective_presence(None, None, now), PresenceStatus::Offline);
    }
}
