//! Durable submit fence for providers without a native idempotency mechanism.
//! Incomplete claims are deliberately never recycled: after a crash a POST
//! might have reached the remote provider even if no receipt was committed.
use chrono::{DateTime, Utc};
use getrich_core::chat::SendMessageReceipt;
use sqlx::{PgPool, types::Json};
use uuid::Uuid;

pub struct ChatSendIntentStore {
    pool: PgPool,
}

pub struct ChatSendIntent<'a> {
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub auth_generation: Uuid,
    pub external_thread_key: &'a str,
    pub request_id: Uuid,
    pub content_digest: &'a str,
}

#[derive(Debug)]
pub enum ChatSendClaim {
    Claimed,
    Accepted(SendMessageReceipt),
    Uncertain,
    Conflict,
    Refused,
}

#[derive(Debug)]
pub struct UnresolvedChatSendIntent {
    pub request_id: Uuid,
    pub auth_generation: Uuid,
    pub created_at: DateTime<Utc>,
    pub status: String,
}

impl ChatSendIntentStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn claim(&self, intent: &ChatSendIntent<'_>) -> Result<ChatSendClaim, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        // Serialize only the short durable claim and same-digest lookup for this
        // connection. No provider HTTP request runs while this row is locked.
        let current: Option<Uuid> = sqlx::query_scalar(
            "SELECT auth_generation FROM facai.chat_connections
             WHERE workspace_id=$1 AND connection_id=$2 AND enabled AND provider='meta'
               AND authorization_state='authorized' AND connection_state='connected'
             FOR NO KEY UPDATE",
        )
        .bind(intent.workspace_id)
        .bind(intent.connection_id)
        .fetch_optional(&mut *tx)
        .await?;
        if current != Some(intent.auth_generation) {
            return Ok(ChatSendClaim::Conflict);
        }

        // Exact replay is authoritative even if another unresolved same-text
        // attempt exists; never recycle the original request id.
        let existing: Option<(Uuid, String, String, Option<Json<SendMessageReceipt>>)> =
            sqlx::query_as("SELECT auth_generation,content_digest,status,receipt
                FROM facai.chat_send_intents WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3 AND request_id=$4")
            .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.external_thread_key).bind(intent.request_id)
            .fetch_optional(&mut *tx).await?;
        if let Some((generation, digest, status, receipt)) = existing {
            tx.commit().await?;
            if generation != intent.auth_generation || digest != intent.content_digest {
                return Ok(ChatSendClaim::Conflict);
            }
            return Ok(match (status.as_str(), receipt) {
                ("accepted", Some(Json(receipt))) => ChatSendClaim::Accepted(receipt),
                ("refused", _) => ChatSendClaim::Refused,
                ("resolved", _) => ChatSendClaim::Conflict,
                _ => ChatSendClaim::Uncertain,
            });
        }

        // Browser storage can be lost or another device can generate a new key.
        // Do not submit matching text while a prior outcome is unknown, including
        // across reauthorization of the same stable provider connection.
        let unresolved = Self::find_unresolved_on(
            &mut *tx,
            intent.workspace_id,
            intent.connection_id,
            intent.external_thread_key,
            intent.content_digest,
        )
        .await?;
        if unresolved.is_some() {
            tx.commit().await?;
            return Ok(ChatSendClaim::Uncertain);
        }
        sqlx::query(
            "INSERT INTO facai.chat_send_intents
             (workspace_id,connection_id,auth_generation,external_thread_key,request_id,content_digest,status)
             VALUES ($1,$2,$3,$4,$5,$6,'claimed')")
            .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation)
            .bind(intent.external_thread_key).bind(intent.request_id).bind(intent.content_digest)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(ChatSendClaim::Claimed)
    }

    /// Search durable unknown attempts without disclosing message text. Accepted,
    /// refused and explicitly resolved attempts never block later identical text.
    pub async fn find_unresolved(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        external_thread_key: &str,
        content_digest: &str,
    ) -> Result<Option<UnresolvedChatSendIntent>, sqlx::Error> {
        Self::find_unresolved_on(
            &self.pool,
            workspace_id,
            connection_id,
            external_thread_key,
            content_digest,
        )
        .await
    }

    async fn find_unresolved_on<'e>(
        executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
        workspace_id: Uuid,
        connection_id: Uuid,
        external_thread_key: &str,
        content_digest: &str,
    ) -> Result<Option<UnresolvedChatSendIntent>, sqlx::Error> {
        let row: Option<(Uuid, Uuid, DateTime<Utc>, String)> = sqlx::query_as(
            "SELECT request_id,auth_generation,created_at,status
             FROM facai.chat_send_intents
             WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3
               AND content_digest=$4 AND status IN ('claimed','uncertain')
             ORDER BY created_at,request_id LIMIT 1",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(external_thread_key)
        .bind(content_digest)
        .fetch_optional(executor)
        .await?;
        Ok(row.map(
            |(request_id, auth_generation, created_at, status)| UnresolvedChatSendIntent {
                request_id,
                auth_generation,
                created_at,
                status,
            },
        ))
    }

    /// Return only the terminal/outstanding state of an exact scoped request.
    /// Never disclose a receipt or body when looking up an unknown client key.
    pub async fn find_intent_status(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        external_thread_key: &str,
        request_id: Uuid,
        content_digest: &str,
    ) -> Result<Option<(String, Option<String>)>, sqlx::Error> {
        sqlx::query_as(
            "SELECT status,resolution FROM facai.chat_send_intents
             WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3
               AND request_id=$4 AND content_digest=$5",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .bind(external_thread_key)
        .bind(request_id)
        .bind(content_digest)
        .fetch_optional(&self.pool)
        .await
    }

    /// Record explicit operator review, never a fabricated provider receipt.
    /// Callers must hold the Meta writer fence, excluding an active remote POST.
    /// The age guard additionally rejects fresh incomplete claims.
    pub async fn resolve_unconfirmed(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
        external_thread_key: &str,
        request_id: Uuid,
        content_digest: &str,
        resolution: &str,
    ) -> Result<bool, sqlx::Error> {
        if !matches!(
            resolution,
            "user_confirmed_sent" | "user_confirmed_not_sent"
        ) {
            return Err(sqlx::Error::Protocol("invalid chat send resolution".into()));
        }
        let mut tx = self.pool.begin().await?;
        let current: Option<Uuid> = sqlx::query_scalar(
            "SELECT connection_id FROM facai.chat_connections
             WHERE workspace_id=$1 AND connection_id=$2 AND provider='meta'
             FOR NO KEY UPDATE",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .fetch_optional(&mut *tx)
        .await?;
        if current.is_none() {
            return Ok(false);
        }
        let result = sqlx::query(
            "UPDATE facai.chat_send_intents SET status='resolved', resolution=$6, updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3
               AND request_id=$4 AND content_digest=$5
               AND (status='uncertain' OR (status='claimed' AND created_at < clock_timestamp() - interval '60 seconds'))",
        )
        .bind(workspace_id).bind(connection_id).bind(external_thread_key).bind(request_id)
        .bind(content_digest).bind(resolution)
        .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(result.rows_affected() == 1)
    }

    /// Record outcome only for this exact claim; never overwrite a known receipt.
    pub async fn finish(
        &self,
        intent: &ChatSendIntent<'_>,
        receipt: Option<&SendMessageReceipt>,
        definitely_refused: bool,
    ) -> Result<bool, sqlx::Error> {
        let status = if receipt.is_some() {
            "accepted"
        } else if definitely_refused {
            "refused"
        } else {
            "uncertain"
        };
        let result = sqlx::query(
            "UPDATE facai.chat_send_intents SET status=$7, receipt=$8, updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND external_thread_key=$4
             AND request_id=$5 AND content_digest=$6 AND status='claimed'")
            .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation)
            .bind(intent.external_thread_key).bind(intent.request_id).bind(intent.content_digest)
            .bind(status).bind(receipt.map(Json))
            .execute(&self.pool).await?;
        Ok(result.rows_affected() == 1)
    }
}
