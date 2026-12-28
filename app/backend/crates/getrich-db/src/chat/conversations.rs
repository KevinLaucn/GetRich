use chrono::{DateTime, Utc};
use sqlx::{FromRow, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

#[derive(Clone)]
pub struct ChatConversationStore {
    pool: PgPool,
}

#[derive(Clone, Debug)]
pub struct WebsiteConversationRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub connection_id: Option<Uuid>,
    pub display_number: Option<i64>,
    pub external_id: String,
    pub visitor_name: Option<String>,
    pub status: String,
    pub last_message_preview: Option<String>,
    pub last_message_at: Option<DateTime<Utc>>,
    pub unread_count: i32,
    pub visitor_presence: Option<String>,
    pub visitor_last_seen_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl<'r> FromRow<'r, PgRow> for WebsiteConversationRow {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            channel_id: row.try_get("channel_id")?,
            connection_id: row.try_get("connection_id")?,
            display_number: row.try_get("display_number")?,
            external_id: row.try_get("external_id")?,
            visitor_name: row.try_get("visitor_name")?,
            status: row.try_get("status")?,
            last_message_preview: row.try_get("last_message_preview")?,
            last_message_at: row.try_get("last_message_at")?,
            unread_count: row.try_get("unread_count")?,
            visitor_presence: row.try_get("visitor_presence")?,
            visitor_last_seen_at: row.try_get("visitor_last_seen_at")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

impl ChatConversationStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Fence a native read or mutation against connection disable/reauthorization.
    pub async fn lock_native_connection(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        expected_auth_generation: Uuid,
    ) -> Result<(), sqlx::Error> {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT connection_id FROM facai.chat_connections
             WHERE workspace_id = $1 AND connection_id = $2 AND auth_generation = $3
               AND provider = 'native_website' AND channel = 'website' AND enabled
               AND authorization_state = 'authorized' AND connection_state = 'connected'
             FOR SHARE",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(expected_auth_generation)
        .fetch_one(&mut **tx)
        .await?;
        Ok(())
    }

    /// The legacy channel row is unique per connection rather than a shared default.
    pub(super) async fn ensure_website_channel_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
    ) -> Result<Uuid, sqlx::Error> {
        sqlx::query_scalar(
            "INSERT INTO facai.chat_channels (workspace_id, provider, external_id, name)
             VALUES ($1, 'native_website', $2, '独立站实时聊天')
             ON CONFLICT (workspace_id, provider, external_id)
             DO UPDATE SET name = EXCLUDED.name
             RETURNING id",
        )
        .bind(workspace_id)
        .bind(connection_id.to_string())
        .fetch_one(&mut **tx)
        .await
    }

    pub async fn get_or_create_website_conversation(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
        visitor_name: Option<&str>,
        expected_auth_generation: Uuid,
    ) -> Result<WebsiteConversationRow, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        Self::lock_native_connection(
            &mut tx,
            workspace_id,
            connection_id,
            expected_auth_generation,
        )
        .await?;
        let row = Self::get_or_create_within_tx(
            &mut tx,
            workspace_id,
            connection_id,
            visitor_token_hash,
            visitor_name,
        )
        .await?;
        tx.commit().await?;
        Ok(row)
    }

    pub(super) async fn get_or_create_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
        visitor_name: Option<&str>,
    ) -> Result<WebsiteConversationRow, sqlx::Error> {
        let existing: Option<WebsiteConversationRow> = sqlx::query_as(
            "SELECT id, workspace_id, channel_id, connection_id, display_number, external_id,
                    visitor_name, status, last_message_preview, last_message_at, unread_count,
                    visitor_presence, visitor_last_seen_at, created_at, updated_at
             FROM facai.chat_conversations
             WHERE workspace_id = $1 AND connection_id = $2 AND visitor_token_hash = $3
             FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(visitor_token_hash)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some(row) = existing {
            return Ok(row);
        }
        let channel_id =
            Self::ensure_website_channel_within_tx(tx, workspace_id, connection_id).await?;
        sqlx::query_as(
            "INSERT INTO facai.chat_conversations (
                workspace_id, channel_id, connection_id, display_number, external_id,
                visitor_token_hash, visitor_name, status, visitor_presence, visitor_last_seen_at
             ) VALUES ($1,$2,$3,nextval('facai.chat_conversation_display_seq'),$4,$4,$5,'open','online',clock_timestamp())
             ON CONFLICT (workspace_id, connection_id, visitor_token_hash)
               WHERE visitor_token_hash IS NOT NULL
             DO UPDATE SET visitor_token_hash = EXCLUDED.visitor_token_hash
             RETURNING id, workspace_id, channel_id, connection_id, display_number, external_id,
                       visitor_name, status, last_message_preview, last_message_at, unread_count,
                       visitor_presence, visitor_last_seen_at, created_at, updated_at",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(connection_id)
        .bind(visitor_token_hash)
        .bind(visitor_name)
        .fetch_one(&mut **tx)
        .await
    }

    pub async fn find_by_visitor_token(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
    ) -> Result<Option<WebsiteConversationRow>, sqlx::Error> {
        Self::find_by_visitor_token_on(&self.pool, workspace_id, connection_id, visitor_token_hash)
            .await
    }

    /// Use within a transaction already holding the native connection generation lock.
    pub async fn find_by_visitor_token_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
    ) -> Result<Option<WebsiteConversationRow>, sqlx::Error> {
        Self::find_by_visitor_token_on(&mut **tx, workspace_id, connection_id, visitor_token_hash)
            .await
    }

    async fn find_by_visitor_token_on<'e>(
        executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        visitor_token_hash: &str,
    ) -> Result<Option<WebsiteConversationRow>, sqlx::Error> {
        sqlx::query_as(
            "SELECT id, workspace_id, channel_id, connection_id, display_number, external_id,
                    visitor_name, status, last_message_preview, last_message_at, unread_count,
                    visitor_presence, visitor_last_seen_at, created_at, updated_at
             FROM facai.chat_conversations
             WHERE workspace_id = $1 AND connection_id = $2 AND visitor_token_hash = $3",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(visitor_token_hash)
        .fetch_optional(executor)
        .await
    }

    pub async fn get_website_conversation_by_id(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
    ) -> Result<Option<WebsiteConversationRow>, sqlx::Error> {
        sqlx::query_as(
            "SELECT id, workspace_id, channel_id, connection_id, display_number, external_id,
                    visitor_name, status, last_message_preview, last_message_at, unread_count,
                    visitor_presence, visitor_last_seen_at, created_at, updated_at
             FROM facai.chat_conversations
             WHERE workspace_id = $1 AND connection_id = $2 AND id = $3",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await
    }

    /// Marking read deliberately doesn't change last_message_at. Reconcile
    /// loaded unread rows beyond the first page without scanning their history.
    pub async fn website_unread_counts(
        &self,
        workspace: Uuid,
        connection: Uuid,
        archived: bool,
        conversations: &[Uuid],
    ) -> Result<std::collections::BTreeMap<String, u64>, sqlx::Error> {
        let rows = sqlx::query_as::<_, (Uuid, i32)>(
            "SELECT id, unread_count FROM facai.chat_conversations
             WHERE workspace_id=$1 AND connection_id=$2 AND (status='resolved')=$3 AND id=ANY($4)",
        )
        .bind(workspace)
        .bind(connection)
        .bind(archived)
        .bind(conversations)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, count)| (id.to_string(), count.max(0) as u64))
            .collect())
    }

    /// Keyset pagination returns at most limit+1 rows in newest-first order.
    pub async fn list_website_conversations(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        archived: bool,
        before: Option<(DateTime<Utc>, Uuid)>,
        limit: i64,
    ) -> Result<Vec<WebsiteConversationRow>, sqlx::Error> {
        sqlx::query_as(
            "SELECT id, workspace_id, channel_id, connection_id, display_number, external_id,
                    visitor_name, status, last_message_preview, last_message_at, unread_count,
                    visitor_presence, visitor_last_seen_at, created_at, updated_at
             FROM facai.chat_conversations
             WHERE workspace_id = $1 AND connection_id = $2
               AND (status = 'resolved') = $3
               AND ($4::timestamptz IS NULL OR (COALESCE(last_message_at, created_at), id) < ($4, $5))
             ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC
             LIMIT $6",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(archived)
        .bind(before.map(|v| v.0))
        .bind(before.map(|v| v.1))
        .bind(limit.clamp(1, 100) + 1)
        .fetch_all(&self.pool)
        .await
    }

    /// Heartbeats must not reorder the inbox or mark an active second tab offline.
    pub async fn update_visitor_presence(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        conversation_id: Uuid,
        presence: &str,
        expected_auth_generation: Uuid,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        Self::lock_native_connection(
            &mut tx,
            workspace_id,
            connection_id,
            expected_auth_generation,
        )
        .await?;
        if presence == "online" {
            let result = sqlx::query(
                "UPDATE facai.chat_conversations
                 SET visitor_presence = 'online', visitor_last_seen_at = GREATEST(visitor_last_seen_at, clock_timestamp())
                 WHERE workspace_id = $1 AND connection_id = $2 AND id = $3",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
            if result.rows_affected() == 0 {
                return Err(sqlx::Error::RowNotFound);
            }
        }
        tx.commit().await?;
        Ok(())
    }
}
