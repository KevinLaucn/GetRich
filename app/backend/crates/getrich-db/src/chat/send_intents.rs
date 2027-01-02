//! Durable submit fence for registered external providers.
//! Incomplete claims are deliberately never recycled: after a crash a POST
//! might have reached the remote provider even if no receipt was committed.
use super::connections::checked_stored_policy;
use chrono::{DateTime, Utc};
use getrich_core::chat::{ChannelConnection, ChatSendMode, SendMessageCommand, SendMessageReceipt};
use getrich_core::crypto::CredentialCrypto;
use sqlx::{FromRow, PgPool, Row, postgres::PgRow, types::Json};
use uuid::Uuid;

pub struct ChatSendIntentStore {
    pool: PgPool,
}

#[derive(Default)]
pub struct ChatSendEffects<'a> {
    pub media: Option<(Uuid, Vec<u8>)>,
    pub sealed: Option<&'a str>,
    pub closed_at: Option<i64>,
    pub instagram_transcript: Option<(
        &'a CredentialCrypto,
        &'a ChannelConnection,
        &'a SendMessageCommand,
    )>,
    pub cloud_transcript: Option<(&'a ChannelConnection, &'a str)>,
    /// Template requests are keyed by the configured number, but Graph may
    /// return a canonical wa_id for subsequent history and status callbacks.
    pub cloud_template: bool,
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
    /// The same authorized upstream key is retrying a prior uncertain send.
    Retrying,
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
    pub updated_at: DateTime<Utc>,
    pub status: String,
}

impl<'r> FromRow<'r, PgRow> for UnresolvedChatSendIntent {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            request_id: row.try_get("request_id")?,
            auth_generation: row.try_get("auth_generation")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            status: row.try_get("status")?,
        })
    }
}

impl ChatSendIntentStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn claim(&self, intent: &ChatSendIntent<'_>) -> Result<ChatSendClaim, sqlx::Error> {
        self.claim_inner(intent, false).await
    }

    /// A verified Cloud number may send a test template before its first
    /// signed webhook. This exception never applies to ordinary replies.
    pub async fn claim_template(
        &self,
        intent: &ChatSendIntent<'_>,
    ) -> Result<ChatSendClaim, sqlx::Error> {
        self.claim_inner(intent, true).await
    }

    async fn lock_send_mode(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        intent: &ChatSendIntent<'_>,
        template: bool,
    ) -> Result<Option<ChatSendMode>, sqlx::Error> {
        // Serialize only the short durable claim and same-digest lookup for this
        // connection. No provider HTTP request runs while this row is locked.
        let current: Option<(Uuid, String, String, String)> = sqlx::query_as(
            "SELECT auth_generation,provider,channel,provider_integration_ref
             FROM facai.chat_connections
             WHERE workspace_id=$1 AND connection_id=$2 AND enabled
               AND authorization_state='authorized'
               AND (connection_state='connected' OR ($3 AND connection_state='pending_verification'))
               AND (NOT $3 OR (provider='meta' AND channel='whatsapp' AND provider_integration_ref='meta-whatsapp'))
             FOR NO KEY UPDATE",
        )
        .bind(intent.workspace_id)
        .bind(intent.connection_id)
        .bind(template)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((current_generation, provider, channel, integration_ref)) = current else {
            return Ok(None);
        };
        let policy = checked_stored_policy(&provider, &channel, &integration_ref)?;
        if current_generation != intent.auth_generation
            || !matches!(
                policy.send_mode,
                ChatSendMode::DurableFence | ChatSendMode::UpstreamKey
            )
        {
            return Ok(None);
        }
        Ok(Some(policy.send_mode))
    }

    async fn claim_inner(
        &self,
        intent: &ChatSendIntent<'_>,
        template: bool,
    ) -> Result<ChatSendClaim, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let Some(mode) = Self::lock_send_mode(&mut tx, intent, template).await? else {
            return Ok(ChatSendClaim::Conflict);
        };

        // Exact replay is authoritative even if another unresolved same-text
        // attempt exists; never recycle the original request id.
        let existing: Option<(Uuid, String, String, Option<Json<SendMessageReceipt>>)> =
            sqlx::query_as("SELECT auth_generation,content_digest,status,receipt
                FROM facai.chat_send_intents WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3 AND request_id=$4")
            .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.external_thread_key).bind(intent.request_id)
            .fetch_optional(&mut *tx).await?;
        if let Some((generation, digest, status, receipt)) = existing {
            if generation != intent.auth_generation || digest != intent.content_digest {
                return Ok(ChatSendClaim::Conflict);
            }
            // Only an upstream provider with registered request-key idempotency
            // can retry an explicitly uncertain completed/cancelled attempt with
            // the exact same authority and key. A still-claimed attempt is never
            // recycled, including after a crash.
            if status == "uncertain" && matches!(mode, ChatSendMode::UpstreamKey) {
                let changed = sqlx::query(
                    "UPDATE facai.chat_send_intents SET status='claimed', updated_at=clock_timestamp()
                     WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND external_thread_key=$4
                       AND request_id=$5 AND content_digest=$6 AND status='uncertain'",
                )
                .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation)
                .bind(intent.external_thread_key).bind(intent.request_id).bind(intent.content_digest)
                .execute(&mut *tx).await?.rows_affected();
                tx.commit().await?;
                return Ok(if changed == 1 {
                    ChatSendClaim::Retrying
                } else {
                    ChatSendClaim::Uncertain
                });
            }
            tx.commit().await?;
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
        sqlx::query_as(
            "SELECT request_id,auth_generation,created_at,updated_at,status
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
        .await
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
    /// Callers must hold the provider writer fence, excluding an active remote POST.
    /// The age guard additionally rejects fresh incomplete claims.
    /// Here intent.auth_generation is the current expected authority, not the old request generation.
    pub async fn resolve_unconfirmed(
        &self,
        intent: &ChatSendIntent<'_>,
        resolution: &str,
    ) -> Result<bool, sqlx::Error> {
        self.resolve_inner(intent, resolution, false).await
    }

    pub async fn resolve_template(
        &self,
        intent: &ChatSendIntent<'_>,
        resolution: &str,
    ) -> Result<bool, sqlx::Error> {
        self.resolve_inner(intent, resolution, true).await
    }

    async fn resolve_inner(
        &self,
        intent: &ChatSendIntent<'_>,
        resolution: &str,
        template: bool,
    ) -> Result<bool, sqlx::Error> {
        if !matches!(
            resolution,
            "user_confirmed_sent" | "user_confirmed_not_sent"
        ) {
            return Err(sqlx::Error::Protocol("invalid chat send resolution".into()));
        }
        let mut tx = self.pool.begin().await?;
        if Self::lock_send_mode(&mut tx, intent, template)
            .await?
            .is_none()
        {
            return Ok(false);
        }
        let result = sqlx::query(
            "UPDATE facai.chat_send_intents SET status='resolved', resolution=$6, updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND connection_id=$2 AND external_thread_key=$3
               AND request_id=$4 AND content_digest=$5
               AND status IN ('claimed','uncertain')
               AND ((status='uncertain' AND NOT $7) OR updated_at < clock_timestamp() - interval '60 seconds')",
        )
        .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.external_thread_key).bind(intent.request_id)
        .bind(intent.content_digest).bind(resolution).bind(template)
        .execute(&mut *tx).await?;
        if result.rows_affected() == 1 {
            super::changes::bump(&mut tx, intent.workspace_id, intent.connection_id).await?;
        }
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
        self.finish_with_effects(
            intent,
            receipt,
            definitely_refused,
            ChatSendEffects::default(),
        )
        .await
    }

    pub async fn finish_with_effects(
        &self,
        intent: &ChatSendIntent<'_>,
        receipt: Option<&SendMessageReceipt>,
        definitely_refused: bool,
        effects: ChatSendEffects<'_>,
    ) -> Result<bool, sqlx::Error> {
        let ChatSendEffects {
            media,
            sealed,
            closed_at,
            instagram_transcript,
            cloud_transcript,
            cloud_template,
        } = effects;
        let status = if receipt.is_some() {
            "accepted"
        } else if definitely_refused {
            "refused"
        } else {
            "uncertain"
        };
        let mut tx = self.pool.begin().await?;
        if media.is_some() {
            // Serialize receipt binding with concurrent echo/history registration.
            // The network send has already finished before we acquire this lock.
            sqlx::query("SELECT 1 FROM facai.chat_connections WHERE workspace_id=$1 AND connection_id=$2 FOR NO KEY UPDATE")
                .bind(intent.workspace_id).bind(intent.connection_id).execute(&mut *tx).await?;
        }
        let result = sqlx::query(
            "UPDATE facai.chat_send_intents SET status=$7, receipt=$8, updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND external_thread_key=$4
             AND request_id=$5 AND content_digest=$6 AND status='claimed'")
            .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation)
            .bind(intent.external_thread_key).bind(intent.request_id).bind(intent.content_digest)
            .bind(status).bind(receipt.map(Json))
            .execute(&mut *tx).await?;
        if result.rows_affected() == 1
            && let Some(ms) = closed_at
        {
            sqlx::query("INSERT INTO facai.chat_delivery_watermarks AS w(workspace_id,connection_id,auth_generation,thread_hash,window_closed_ms)
                VALUES ($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,connection_id,auth_generation,thread_hash)
                DO UPDATE SET window_closed_ms=GREATEST(w.window_closed_ms,EXCLUDED.window_closed_ms)")
                .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation).bind(super::changes::key(intent.external_thread_key)).bind(ms)
                .execute(&mut *tx).await?;
            if status == "refused" {
                super::changes::bump(&mut tx, intent.workspace_id, intent.connection_id).await?;
            }
        }
        if result.rows_affected() == 1 && status != "refused" {
            if let (Some((crypto, conn, command)), Some(receipt)) = (instagram_transcript, receipt)
            {
                if conn.workspace_id != intent.workspace_id
                    || conn.connection_id != intent.connection_id
                    || conn.auth_generation != intent.auth_generation
                    || command.connection_id != intent.connection_id
                    || command.external_thread_key != intent.external_thread_key
                    || command.idempotency_key != intent.request_id.to_string()
                    || receipt.external_thread_key != intent.external_thread_key
                    || receipt
                        .external_message_id
                        .as_deref()
                        .is_none_or(str::is_empty)
                {
                    return Err(sqlx::Error::Protocol(
                        "Instagram receipt scope mismatch".into(),
                    ));
                }
                super::instagram::save_sent(&mut tx, crypto, conn, command, receipt).await?;
            }
            let cloud = match (cloud_transcript, receipt) {
                (Some((c, body)), Some(r)) => {
                    let mid = r
                        .external_message_id
                        .as_deref()
                        .filter(|mid| !mid.is_empty())
                        .ok_or_else(|| sqlx::Error::Protocol("missing cloud receipt".into()))?;
                    if c.workspace_id != intent.workspace_id
                        || c.connection_id != intent.connection_id
                        || c.auth_generation != intent.auth_generation
                        || (!cloud_template && r.external_thread_key != intent.external_thread_key)
                    {
                        return Err(sqlx::Error::Protocol("cloud receipt scope mismatch".into()));
                    }
                    super::whatsapp::record_accepted(
                        &mut tx,
                        c,
                        &r.external_thread_key,
                        mid,
                        intent.request_id,
                        body,
                        r.delivery_status == getrich_core::chat::MessageDeliveryStatus::Pending,
                    )
                    .await?;
                    Some((c, &r.external_thread_key, mid))
                }
                _ => None,
            };
            if let (Some(data), Some(mid)) = (
                sealed,
                receipt.and_then(|r| r.external_message_id.as_deref()),
            ) {
                super::changes::store_interaction(
                    &mut tx,
                    (
                        intent.workspace_id,
                        intent.connection_id,
                        intent.auth_generation,
                    ),
                    intent.external_thread_key,
                    mid,
                    data,
                    true,
                )
                .await?;
            }
            if let Some((id, mid)) = media {
                // Prefer the already uploaded original over a transcoded echo
                // or a link which may expire before the worker can fetch it.
                sqlx::query("UPDATE facai.chat_attachments e SET retiring=true,
                      sealed_source=NULL,expires_at=now()
                    WHERE e.workspace_id=$1 AND e.connection_id=$2 AND e.auth_generation=$3
                      AND e.thread_key=$4 AND e.remote_mid_hash=$6 AND e.part=0 AND e.send_request IS NULL
                      AND NOT e.retiring AND EXISTS (SELECT 1 FROM facai.chat_attachments a
                        WHERE a.workspace_id=$1 AND a.connection_id=$2 AND a.auth_generation=$3
                        AND a.thread_key=$4 AND a.id=$5 AND a.remote_mid_hash IS NULL AND NOT a.retiring
                        AND a.content_sha IS NOT NULL AND a.expires_at>now())")
                    .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation)
                    .bind(intent.external_thread_key).bind(id).bind(&mid).execute(&mut *tx).await?;
                sqlx::query("WITH binding AS (SELECT media_scope FROM facai.chat_connections
                      WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3)
                    UPDATE facai.chat_attachments a SET remote_mid_hash=$6, send_request=$7, expires_at='infinity',
                      archive_scope=binding.media_scope FROM binding
                    WHERE workspace_id=$1 AND connection_id=$2 AND auth_generation=$3 AND thread_key=$4 AND id=$5
                    AND content_sha IS NOT NULL AND expires_at>now()
                    AND NOT EXISTS (SELECT 1 FROM facai.chat_message_state s
                      WHERE s.workspace_id=$1 AND s.connection_id=$2 AND (s.auth_generation=$3 OR s.deleted_media_scope=binding.media_scope)
                      AND s.thread_hash=sha256(convert_to($4,'UTF8')) AND s.message_hash=$6 AND s.deleted)
                    AND remote_mid_hash IS NULL AND NOT retiring AND NOT EXISTS (
                      SELECT 1 FROM facai.chat_attachments b WHERE b.workspace_id=$1 AND b.connection_id=$2
                      AND (b.auth_generation=$3 OR b.archive_scope=binding.media_scope)
                      AND b.thread_key=$4 AND b.remote_mid_hash=$6 AND b.part=0 AND NOT b.retiring)")
                    .bind(intent.workspace_id).bind(intent.connection_id).bind(intent.auth_generation).bind(intent.external_thread_key)
                    .bind(id).bind(mid).bind(intent.request_id).execute(&mut *tx).await?;
            }
            super::changes::bump(&mut tx, intent.workspace_id, intent.connection_id).await?;
            if let Some((c, peer, mid)) = cloud {
                super::whatsapp::project_status(&mut tx, c, peer, mid).await?;
            }
        }
        tx.commit().await?;
        Ok(result.rows_affected() == 1)
    }
}
