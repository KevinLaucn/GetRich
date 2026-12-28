use super::conversations::{ChatConversationStore, WebsiteConversationRow};
use chrono::{DateTime, Utc};
use sqlx::{FromRow, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

#[derive(Clone)]
pub struct ChatMessageStore {
    pool: PgPool,
}

#[derive(Clone, Debug)]
pub struct WebsiteMessageRow {
    pub id: Uuid,
    pub external_id: Option<String>,
    pub workspace_id: Uuid,
    pub conversation_id: Uuid,
    pub connection_id: Option<Uuid>,
    pub sender_kind: String,
    pub visibility: String,
    pub body_text: String,
    pub delivery_status: String,
    pub sent_at: DateTime<Utc>,
}

impl<'r> FromRow<'r, PgRow> for WebsiteMessageRow {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            external_id: row.try_get("external_id")?,
            workspace_id: row.try_get("workspace_id")?,
            conversation_id: row.try_get("conversation_id")?,
            connection_id: row.try_get("connection_id")?,
            sender_kind: row.try_get("sender_kind")?,
            visibility: row.try_get("visibility")?,
            body_text: row.try_get("body_text")?,
            delivery_status: row.try_get("delivery_status")?,
            sent_at: row.try_get("sent_at")?,
        })
    }
}

impl ChatMessageStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Serialize against the authoritative conversation row, validate actor-scoped
    /// replays, and publish the summary exactly once only after a new message.
    #[allow(clippy::too_many_arguments)]
    pub async fn append_idempotent(
        &self,
        workspace_id: Uuid,
        conversation_id: Uuid,
        connection_id: Uuid,
        sender_kind: &str,
        visibility: &str,
        body_text: &str,
        idempotency_key: &str,
        expected_auth_generation: Uuid,
    ) -> Result<(WebsiteMessageRow, bool), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        ChatConversationStore::lock_native_connection(
            &mut tx,
            workspace_id,
            connection_id,
            expected_auth_generation,
        )
        .await?;
        let result = Self::append_within_tx(
            &mut tx,
            workspace_id,
            conversation_id,
            connection_id,
            sender_kind,
            visibility,
            body_text,
            idempotency_key,
        )
        .await?;
        tx.commit().await?;
        Ok(result)
    }

    /// First visitor send creates the conversation and message atomically.
    #[allow(clippy::too_many_arguments)]
    pub async fn append_visitor_first_message(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
        visitor_name: Option<&str>,
        body_text: &str,
        idempotency_key: &str,
        expected_auth_generation: Uuid,
    ) -> Result<(WebsiteConversationRow, WebsiteMessageRow, bool), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let result = Self::append_visitor_first_message_within_tx(
            &mut tx,
            workspace_id,
            connection_id,
            visitor_token_hash,
            visitor_name,
            body_text,
            idempotency_key,
            expected_auth_generation,
        )
        .await?;
        tx.commit().await?;
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn append_visitor_first_message_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
        visitor_name: Option<&str>,
        body_text: &str,
        idempotency_key: &str,
        expected_auth_generation: Uuid,
    ) -> Result<(WebsiteConversationRow, WebsiteMessageRow, bool), sqlx::Error> {
        ChatConversationStore::lock_native_connection(
            tx,
            workspace_id,
            connection_id,
            expected_auth_generation,
        )
        .await?;
        let conversation = ChatConversationStore::get_or_create_within_tx(
            tx,
            workspace_id,
            connection_id,
            visitor_token_hash,
            visitor_name,
        )
        .await?;
        let (row, inserted) = Self::append_within_tx(
            tx,
            workspace_id,
            conversation.id,
            connection_id,
            "visitor",
            "visitor",
            body_text,
            idempotency_key,
        )
        .await?;
        Ok((conversation, row, inserted))
    }

    #[allow(clippy::too_many_arguments)]
    async fn append_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        conversation_id: Uuid,
        connection_id: Uuid,
        sender_kind: &str,
        visibility: &str,
        body_text: &str,
        idempotency_key: &str,
    ) -> Result<(WebsiteMessageRow, bool), sqlx::Error> {
        if idempotency_key.is_empty() || idempotency_key.len() > 256 {
            return Err(sqlx::Error::Protocol("invalid chat idempotency key".into()));
        }
        sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.chat_conversations
             WHERE workspace_id = $1 AND connection_id = $2 AND id = $3
             FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .fetch_one(&mut **tx)
        .await?;

        let row: Option<WebsiteMessageRow> = sqlx::query_as(
            "INSERT INTO facai.chat_messages (
                workspace_id, conversation_id, connection_id, sender_kind, visibility,
                body_text, delivery_status, client_idempotency_key, sent_at
             ) VALUES ($1,$2,$3,$4,$5,$6,'sent',$7,clock_timestamp())
             ON CONFLICT (workspace_id, connection_id, conversation_id, sender_kind, visibility, client_idempotency_key)
               WHERE client_idempotency_key IS NOT NULL
             DO NOTHING
             RETURNING id, external_id, workspace_id, conversation_id, connection_id, sender_kind, visibility,
                       body_text, delivery_status, sent_at",
        )
        .bind(workspace_id)
        .bind(conversation_id)
        .bind(connection_id)
        .bind(sender_kind)
        .bind(visibility)
        .bind(body_text)
        .bind(idempotency_key)
        .fetch_optional(&mut **tx)
        .await?;

        let Some(row) = row else {
            let existing: WebsiteMessageRow = sqlx::query_as(
                "SELECT id, external_id, workspace_id, conversation_id, connection_id, sender_kind, visibility,
                        body_text, delivery_status, sent_at
                 FROM facai.chat_messages
                 WHERE workspace_id = $1 AND conversation_id = $2 AND connection_id = $3
                   AND sender_kind = $4 AND visibility = $5 AND client_idempotency_key = $6",
            )
            .bind(workspace_id)
            .bind(conversation_id)
            .bind(connection_id)
            .bind(sender_kind)
            .bind(visibility)
            .bind(idempotency_key)
            .fetch_one(&mut **tx)
            .await?;
            if existing.body_text != body_text {
                return Err(sqlx::Error::Protocol(
                    "chat idempotency key payload conflict".into(),
                ));
            }
            return Ok((existing, false));
        };

        if visibility == "visitor" {
            let preview: String = body_text.trim().chars().take(240).collect();
            let is_visitor = sender_kind == "visitor";
            sqlx::query(
                "UPDATE facai.chat_conversations
                 SET last_message_preview = CASE WHEN last_message_at IS NULL OR $5 >= last_message_at THEN $4 ELSE last_message_preview END,
                     last_message_at = GREATEST(last_message_at, $5),
                     unread_count = CASE WHEN $6 THEN unread_count + 1 ELSE unread_count END,
                     status = CASE WHEN $6 AND status = 'resolved' THEN 'open' ELSE status END,
                     visitor_presence = CASE WHEN $6 THEN 'online' ELSE visitor_presence END,
                     visitor_last_seen_at = CASE WHEN $6 THEN GREATEST(visitor_last_seen_at, $5) ELSE visitor_last_seen_at END,
                     updated_at = GREATEST(updated_at, $5)
                 WHERE workspace_id = $1 AND connection_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .bind(conversation_id)
            .bind(preview)
            .bind(row.sent_at)
            .bind(is_visitor)
            .execute(&mut **tx)
            .await?;
        }
        Ok((row, true))
    }

    /// Internal staff read acknowledgement through a visible message. Acquire exactly
    /// the same native generation/conversation locks as appending a message, and retain
    /// any incoming messages arriving after the acknowledged cursor. An older repeated
    /// acknowledgement cannot increase unread counts or hide a newer arrival.
    pub async fn mark_website_read(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
        expected_auth_generation: Uuid,
        seen_message_id: Uuid,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        ChatConversationStore::lock_native_connection(
            &mut tx,
            workspace_id,
            connection_id,
            expected_auth_generation,
        )
        .await?;
        sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM facai.chat_conversations
             WHERE workspace_id=$1 AND connection_id=$2 AND id=$3 FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        let seen_at: DateTime<Utc> = sqlx::query_scalar(
            "SELECT sent_at FROM facai.chat_messages WHERE workspace_id=$1 AND connection_id=$2
             AND conversation_id=$3 AND id=$4 AND visibility='visitor'",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .bind(seen_message_id)
        .fetch_one(&mut *tx)
        .await?;
        let unread: i32 = sqlx::query_scalar(
            "UPDATE facai.chat_conversations AS c
             SET unread_count=LEAST(c.unread_count, (
               SELECT count(*) FROM facai.chat_messages m
               WHERE m.workspace_id=c.workspace_id AND m.connection_id=c.connection_id
                 AND m.conversation_id=c.id AND m.sender_kind='visitor' AND m.visibility='visitor'
                 AND (m.sent_at,m.id) > ($4,$5)
             )::integer)
             WHERE c.workspace_id=$1 AND c.connection_id=$2 AND c.id=$3
             RETURNING unread_count",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .bind(seen_at)
        .bind(seen_message_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(unread.max(0) as u64)
    }

    /// Read scoped newest-first messages; visitor reads never include internal notes.
    /// Caller uses limit+1 to derive the older-page cursor, then reverses the visible page.
    pub async fn list_messages(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
        include_internal: bool,
        before: Option<(DateTime<Utc>, Uuid)>,
        limit: i64,
    ) -> Result<Vec<WebsiteMessageRow>, sqlx::Error> {
        Self::list_messages_on(
            &self.pool,
            workspace_id,
            connection_id,
            conversation_id,
            include_internal,
            before,
            limit,
        )
        .await
    }

    /// Use within a transaction already holding the native connection generation lock.
    pub async fn list_messages_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
        include_internal: bool,
        before: Option<(DateTime<Utc>, Uuid)>,
        limit: i64,
    ) -> Result<Vec<WebsiteMessageRow>, sqlx::Error> {
        Self::list_messages_on(
            &mut **tx,
            workspace_id,
            connection_id,
            conversation_id,
            include_internal,
            before,
            limit,
        )
        .await
    }

    async fn list_messages_on<'e>(
        executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
        include_internal: bool,
        before: Option<(DateTime<Utc>, Uuid)>,
        limit: i64,
    ) -> Result<Vec<WebsiteMessageRow>, sqlx::Error> {
        sqlx::query_as(
            "SELECT id, external_id, workspace_id, conversation_id, connection_id, sender_kind, visibility,
                    body_text, delivery_status, sent_at
             FROM facai.chat_messages
             WHERE workspace_id = $1 AND connection_id = $2 AND conversation_id = $3
               AND ($4 OR visibility = 'visitor')
               AND ($5::timestamptz IS NULL OR (sent_at,id) < ($5,$6))
             ORDER BY sent_at DESC, id DESC
             LIMIT $7",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .bind(include_internal)
        .bind(before.map(|v| v.0))
        .bind(before.map(|v| v.1))
        .bind(limit.clamp(1, 100) + 1)
        .fetch_all(executor)
        .await
    }
}
