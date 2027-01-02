use chrono::{DateTime, Utc};
use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use uuid::Uuid;
use zeroize::Zeroize;

use crate::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use crate::pool::DbError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredGmailAccount {
    pub account_id: Uuid,
    pub grant_id: String,
    pub email: String,
    pub auth_status: String,
    pub reauth_reason: Option<String>,
    pub sender_name: String,
    pub signature_html: String,
    pub reply_to: String,
    pub aliases: Vec<String>,
    pub default_new_signature: bool,
    pub default_reply_signature: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct GmailOAuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at_ms: i64,
    pub scopes: Vec<String>,
    pub token_type: String,
}

impl GmailOAuthTokens {
    const READ: u8 = 1;
    const SEND: u8 = 2;
    const MODIFY: u8 = 4;
    const COMPOSE: u8 = 8;
    const SETTINGS: u8 = 16;
    const SHARING: u8 = 32;

    fn mail_capabilities(&self) -> u8 {
        self.scopes.iter().fold(0, |capabilities, scope| {
            let granted = match scope.as_str() {
                "https://mail.google.com/" | "https://www.googleapis.com/auth/gmail.modify" => {
                    Self::READ | Self::SEND | Self::MODIFY | Self::COMPOSE
                }
                "https://www.googleapis.com/auth/gmail.readonly" => Self::READ,
                "https://www.googleapis.com/auth/gmail.send" => Self::SEND,
                "https://www.googleapis.com/auth/gmail.compose" => Self::SEND | Self::COMPOSE,
                "https://www.googleapis.com/auth/gmail.settings.basic" => Self::SETTINGS,
                "https://www.googleapis.com/auth/gmail.settings.sharing" => Self::SHARING,
                _ => 0,
            };
            capabilities | granted
        })
    }

    pub fn can_read_mail(&self) -> bool {
        self.mail_capabilities() & Self::READ != 0
    }

    pub fn can_send_mail(&self) -> bool {
        self.mail_capabilities() & Self::SEND != 0
    }
}

impl std::fmt::Debug for GmailOAuthTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GmailOAuthTokens")
            .field("access_token", &"[REDACTED]")
            .field("refresh_token", &"[REDACTED]")
            .field("expires_at_ms", &self.expires_at_ms)
            .field("scopes", &self.scopes)
            .field("token_type", &self.token_type)
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct StoredGmailCredentials {
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub google_sub: Option<String>,
    pub verified_email: String,
    pub tokens: GmailOAuthTokens,
    pub token_version: i64,
    pub auth_state: String,
    pub last_error: Option<String>,
    pub oauth_client_id: Option<String>,
    pub auth_generation: i32,
}

#[derive(Clone)]
pub struct StoredOAuthPendingState {
    pub client_id: String,
    pub expected_email: Option<String>,
    pub code_verifier: String,
    pub return_to: Option<String>,
    pub issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for StoredOAuthPendingState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredOAuthPendingState")
            .field("code_verifier", &"[redacted]")
            .field("issued_at", &self.issued_at)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl Drop for StoredOAuthPendingState {
    fn drop(&mut self) {
        self.code_verifier.zeroize();
    }
}

// AAD uses a bounded, deterministic state digest, not the plaintext verifier.
fn gmail_oauth_intent_context_id(state: &str) -> String {
    format!("{:x}", Sha256::digest(state.as_bytes()))
}

#[derive(Debug, Clone)]
pub struct GmailMailboxSyncState {
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub history_id: Option<u64>,
    pub observed_latest_history_id: Option<u64>,
    pub last_observed_at: Option<DateTime<Utc>>,
    pub watch_expiration: Option<DateTime<Utc>>,
    pub watch_renewed_at: Option<DateTime<Utc>>,
    pub watch_last_error: Option<String>,
    pub watch_retry_at: Option<DateTime<Utc>>,
    pub watch_retry_key: Option<String>,
    pub watch_retry_generation: Option<i32>,
    pub watch_topic: Option<String>,
    pub watch_client_id: Option<String>,
    pub watch_generation: i32,
    pub last_history_sync_at: Option<DateTime<Utc>>,
    pub last_full_sync_at: Option<DateTime<Utc>>,
    pub sync_status: String,
    pub last_error: Option<String>,
    pub cooldown_until: Option<DateTime<Utc>>,
    pub bootstrap_page_token: Option<String>,
    pub provider_messages_total: Option<i64>,
    pub provider_total_checked_at: Option<DateTime<Utc>>,
    pub baseline_history_id: Option<u64>,
    pub scan_generation: i64,
    pub scan_started_at: Option<DateTime<Utc>>,
    pub bootstrap_list_complete: bool,
    pub history_page_token: Option<String>,
    pub history_target_id: Option<u64>,
    pub bootstrap_live_history_id: Option<u64>,
    pub bootstrap_live_page_token: Option<String>,
    pub bootstrap_work_digest: Option<String>,
    pub bootstrap_work_after_id: Option<String>,
    pub bootstrap_page_trail: Vec<String>,
    pub history_page_trail: Vec<String>,
    pub bootstrap_live_page_trail: Vec<String>,
    pub history_work_digest: Option<String>,
    pub history_work_after_id: Option<String>,
    pub bootstrap_absence_after_id: Option<String>,
    pub bootstrap_absence_complete: bool,
    pub manual_resync_requested: bool,
    pub sync_requested_at: Option<DateTime<Utc>>,
    pub sync_lease_token: Option<Uuid>,
    pub sync_lease_until: Option<DateTime<Utc>>,
    pub unresolved_bad_messages: i64,
}

#[derive(Debug, Clone)]
pub struct ClaimedPubSubNotification {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub account_id: Uuid,
    pub auth_generation: i32,
    pub email_address: String,
    pub history_id: u64,
    pub message_id: String,
    pub attempts: i32,
}

#[derive(Clone)]
pub struct PostgresGmailStore {
    pool: PgPool,
    crypto: CredentialCrypto,
}

#[derive(Clone, Copy)]
pub enum GmailArchiveEvent {
    Arrival {
        received_at: DateTime<Utc>,
        unread: bool,
    },
    NoticeOnly {
        recovery: bool,
    },
}

impl PostgresGmailStore {
    pub fn new(pool: PgPool, crypto: CredentialCrypto) -> Self {
        Self { pool, crypto }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    fn token_context(workspace_id: Uuid, account_id: Uuid) -> (String, String) {
        (workspace_id.to_string(), account_id.to_string())
    }

    fn encrypt_tokens(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        tokens: &GmailOAuthTokens,
    ) -> Result<String, DbError> {
        let (ws, acct) = Self::token_context(workspace_id, account_id);
        let ctx = EncryptionContext {
            purpose: "gmail-oauth-tokens",
            workspace_id: &ws,
            record_id: &acct,
        };
        let json = serde_json::to_string(tokens)
            .map_err(|_| DbError::InvalidInput("Failed to serialize OAuth tokens".into()))?;
        self.crypto
            .encrypt(&json, &ctx)
            .map_err(|_| DbError::InvalidSecret)
    }

    fn decrypt_tokens(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        sealed: &str,
    ) -> Result<GmailOAuthTokens, DbError> {
        let (ws, acct) = Self::token_context(workspace_id, account_id);
        let ctx = EncryptionContext {
            purpose: "gmail-oauth-tokens",
            workspace_id: &ws,
            record_id: &acct,
        };
        let raw = self
            .crypto
            .decrypt(sealed, &ctx)
            .map_err(|_| DbError::InvalidSecret)?;
        serde_json::from_str(&raw)
            .map_err(|_| DbError::InvalidInput("Malformed stored OAuth tokens".into()))
    }

    pub async fn upsert_account_with_tokens(
        &self,
        client_id: &str,
        account_grant: &str,
        verified_email: &str,
        google_sub: Option<&str>,
        sender_name: Option<&str>,
        tokens: &GmailOAuthTokens,
    ) -> Result<(Uuid, Uuid), DbError> {
        self.store_account_tokens(
            client_id,
            account_grant,
            verified_email,
            google_sub,
            sender_name,
            tokens,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn commit_oauth_intent(
        &self,
        intent: &StoredOAuthPendingState,
        account_grant: &str,
        verified_email: &str,
        google_sub: &str,
        sender_name: Option<&str>,
        tokens: &GmailOAuthTokens,
    ) -> Result<(Uuid, Uuid), DbError> {
        if !tokens.can_read_mail() {
            return Err(DbError::InvalidInput("insufficient_scope".into()));
        }
        self.store_account_tokens(
            &intent.client_id,
            account_grant,
            verified_email,
            Some(google_sub),
            sender_name,
            tokens,
            Some(intent),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn store_account_tokens(
        &self,
        client_id: &str,
        account_grant: &str,
        verified_email: &str,
        google_sub: Option<&str>,
        sender_name: Option<&str>,
        tokens: &GmailOAuthTokens,
        intent: Option<&StoredOAuthPendingState>,
    ) -> Result<(Uuid, Uuid), DbError> {
        let sub = google_sub
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DbError::InvalidInput("missing_google_sub".into()))?;
        let mut tx = self.pool.begin().await?;
        let statement = if intent.is_some() {
            "SELECT workspace_id, account_id, auth_generation, identity_reset
             FROM facai.gmail_commit_oauth_intent($1, $2, $3, $4, $5, $6, $7)"
        } else {
            "SELECT workspace_id, account_id, auth_generation, identity_reset
             FROM facai.gmail_upsert_account_with_sub($1, $2, $3, $4, $5)"
        };
        let mut query = sqlx::query(statement)
            .bind(client_id)
            .bind(account_grant)
            .bind(verified_email)
            .bind(sub)
            .bind(sender_name);
        if let Some(intent) = intent {
            query = query.bind(intent.issued_at).bind(intent.expires_at);
        }
        let row = query.fetch_one(&mut *tx).await.map_err(|e| {
            let message = e.as_database_error().map(|error| error.message());
            match message {
                Some("identity_mismatch") => DbError::InvalidInput("identity_mismatch".into()),
                Some("stale_oauth_intent") => DbError::InvalidInput("stale_oauth_intent".into()),
                _ => DbError::from(e),
            }
        })?;

        let workspace_id: Uuid = row.try_get("workspace_id")?;
        let account_id: Uuid = row.try_get("account_id")?;
        let next_gen: i32 = row.try_get("auth_generation")?;
        let identity_reset: bool = row.try_get("identity_reset")?;

        // The identity function holds its transaction lock; lock the credentials
        // row too, before preserving any refresh token. A preflight read in the
        // HTTP handler could copy an old token over a concurrent rotation.
        let existing = sqlx::query(
            "SELECT oauth_client_id, google_sub, auth_state, encrypted_tokens
             FROM facai.gmail_oauth_credentials
             WHERE workspace_id = $1 AND account_id = $2
             FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(account_id)
        .fetch_optional(&mut *tx)
        .await?;

        let mut effective_tokens = tokens.clone();
        let mut client_changed = identity_reset;
        if let Some(ref ex) = existing {
            let existing_client: Option<String> = ex.try_get("oauth_client_id")?;
            let existing_sub: Option<String> = ex.try_get("google_sub")?;
            let existing_state: String = ex.try_get("auth_state")?;
            if existing_sub.as_deref().is_some_and(|s| s != sub) {
                return Err(DbError::InvalidInput("identity_mismatch".into()));
            }
            client_changed |= existing_client.as_deref() != Some(client_id);
            if existing_sub.as_deref() == Some(sub) && existing_state == "active" {
                let sealed: String = ex.try_get("encrypted_tokens")?;
                let prior = self.decrypt_tokens(workspace_id, account_id, &sealed)?;
                // A partial/reduced consent may not silently degrade a working mailbox.
                // Compare only Gmail capabilities; OpenID aliases are not Gmail permissions.
                if intent.is_some()
                    && prior.mail_capabilities() & !effective_tokens.mail_capabilities() != 0
                {
                    return Err(DbError::InvalidInput("insufficient_scope".into()));
                }
                if effective_tokens.refresh_token.trim().is_empty() && !client_changed {
                    effective_tokens.refresh_token = prior.refresh_token;
                }
            }
        }
        if effective_tokens.refresh_token.trim().is_empty() {
            return Err(DbError::InvalidInput("missing_refresh_token".into()));
        }

        let sealed = self.encrypt_tokens(workspace_id, account_id, &effective_tokens)?;
        sqlx::query(
            "INSERT INTO facai.gmail_oauth_credentials
               (workspace_id, account_id, google_sub, verified_email, encrypted_tokens,
                token_version, auth_state, last_error, oauth_client_id, auth_generation, updated_at)
             VALUES ($1, $2, $3, $4, $5, 1, 'active', NULL, $6, $7, clock_timestamp())
             ON CONFLICT (workspace_id, account_id) DO UPDATE SET
               google_sub = EXCLUDED.google_sub,
               verified_email = EXCLUDED.verified_email,
               encrypted_tokens = EXCLUDED.encrypted_tokens,
               token_version = facai.gmail_oauth_credentials.token_version + 1,
               auth_state = 'active',
               last_error = NULL,
               oauth_client_id = EXCLUDED.oauth_client_id,
               auth_generation = EXCLUDED.auth_generation,
               updated_at = clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(sub)
        .bind(verified_email)
        .bind(sealed)
        .bind(client_id)
        .bind(next_gen)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO facai.gmail_mailbox_sync (workspace_id, account_id, watch_generation, sync_requested_at)
             VALUES ($1, $2, $3, CASE WHEN $5 THEN clock_timestamp() ELSE NULL END)
             ON CONFLICT (workspace_id, account_id) DO UPDATE SET
               sync_status = 'idle',
               sync_requested_at = EXCLUDED.sync_requested_at,
               history_id = CASE WHEN $4 THEN NULL ELSE facai.gmail_mailbox_sync.history_id END,
               observed_latest_history_id = CASE WHEN $4 THEN NULL ELSE facai.gmail_mailbox_sync.observed_latest_history_id END,
               last_full_sync_at = CASE WHEN $4 THEN NULL ELSE facai.gmail_mailbox_sync.last_full_sync_at END,
               last_history_sync_at = CASE WHEN $4 THEN NULL ELSE facai.gmail_mailbox_sync.last_history_sync_at END,
               watch_expiration = NULL,
               watch_topic = NULL,
               watch_client_id = NULL,
               watch_generation = facai.gmail_mailbox_sync.watch_generation + 1,
               sync_lease_token = NULL,
               sync_lease_until = NULL,
               bootstrap_page_token = NULL,
               scan_page_token = NULL,
               baseline_history_id = NULL,
               provider_messages_total = NULL,
               provider_total_checked_at = NULL,
               scan_generation = facai.gmail_mailbox_sync.scan_generation + 1,
               scan_started_at = NULL,
               bootstrap_list_complete = FALSE,
               history_page_token = NULL,
               history_target_id = NULL,
               last_error = NULL,
               updated_at = clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(next_gen)
        .bind(client_changed)
        .bind(intent.is_some())
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok((workspace_id, account_id))
    }

    pub async fn list_accounts(&self) -> Result<Vec<StoredGmailAccount>, DbError> {
        let rows = sqlx::query(
            "SELECT account_id, grant_id, email, auth_status, reauth_reason,
                    sender_name, signature_html, reply_to, aliases,
                    default_new_signature, default_reply_signature
             FROM facai.gmail_list_accounts()",
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|r| {
                Ok(StoredGmailAccount {
                    account_id: r.try_get("account_id")?,
                    grant_id: r.try_get("grant_id")?,
                    email: r.try_get("email")?,
                    auth_status: r.try_get("auth_status")?,
                    reauth_reason: r.try_get("reauth_reason")?,
                    sender_name: r.try_get("sender_name")?,
                    signature_html: r.try_get("signature_html")?,
                    reply_to: r.try_get("reply_to")?,
                    aliases: r.try_get("aliases")?,
                    default_new_signature: r.try_get("default_new_signature")?,
                    default_reply_signature: r.try_get("default_reply_signature")?,
                })
            })
            .collect::<Result<Vec<_>, sqlx::Error>>()
            .map_err(DbError::from)
    }

    /// Only due mailbox intents, not a new global configuration event.
    /// The query is bounded and the partial index only contains pending requests.
    pub async fn list_due_sync_requests(
        &self,
        excluded: &[Uuid],
    ) -> Result<Vec<StoredGmailAccount>, DbError> {
        let rows = sqlx::query("SELECT * FROM facai.gmail_due_sync_requests($1)")
            .bind(excluded)
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter()
            .map(|r| {
                Ok(StoredGmailAccount {
                    account_id: r.try_get("account_id")?,
                    grant_id: r.try_get("grant_id")?,
                    email: r.try_get("email")?,
                    auth_status: r.try_get("auth_status")?,
                    reauth_reason: r.try_get("reauth_reason")?,
                    sender_name: r.try_get("sender_name")?,
                    signature_html: r.try_get("signature_html")?,
                    reply_to: r.try_get("reply_to")?,
                    aliases: r.try_get("aliases")?,
                    default_new_signature: r.try_get("default_new_signature")?,
                    default_reply_signature: r.try_get("default_reply_signature")?,
                })
            })
            .collect::<Result<Vec<_>, sqlx::Error>>()
            .map_err(DbError::from)
    }

    pub async fn request_targeted_sync(
        &self,
        ws: Uuid,
        acct: Uuid,
        generation: i32,
        full_scan: bool,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_request_targeted_sync($1,$2,$3,$4)")
                .bind(ws)
                .bind(acct)
                .bind(generation)
                .bind(full_scan)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// A late run cannot erase a newer click or a reauthorized account's intent.
    pub async fn finish_targeted_sync(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        requested_at: DateTime<Utc>,
        success: bool,
    ) -> Result<(), DbError> {
        sqlx::query("UPDATE facai.gmail_mailbox_sync SET
              sync_requested_at=CASE WHEN $5 THEN NULL ELSE clock_timestamp() + interval '30 seconds' END
              WHERE workspace_id=$1 AND account_id=$2 AND sync_lease_token=$3
              AND sync_lease_until > clock_timestamp() AND sync_requested_at=$4")
            .bind(ws).bind(acct).bind(lease).bind(requested_at).bind(success)
            .execute(&self.pool).await?;
        Ok(())
    }

    pub async fn resolve_account_identity(
        &self,
        grant_id: &str,
    ) -> Result<Option<(Uuid, Uuid, String, String, Option<String>, i32)>, DbError> {
        let row = sqlx::query(
            "SELECT workspace_id, account_id, email, auth_status, google_sub, auth_generation
             FROM facai.gmail_resolve_account_identity($1)",
        )
        .bind(grant_id)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(r) => Ok(Some((
                r.try_get("workspace_id")?,
                r.try_get("account_id")?,
                r.try_get("email")?,
                r.try_get("auth_status")?,
                r.try_get("google_sub")?,
                r.try_get("auth_generation")?,
            ))),
            None => Ok(None),
        }
    }

    pub async fn resolve_sent_mail_local_refs(
        &self,
        app_id: &str,
        region: &str,
        grant_ref: &str,
        provider_msg_id: &str,
    ) -> Result<Option<(Uuid, Uuid)>, DbError> {
        let row = sqlx::query(
            "SELECT local_message_id, local_thread_id
             FROM facai.resolve_sent_mail_local_refs($1, $2, $3, $4)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_ref)
        .bind(provider_msg_id)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(r) => Ok(Some((
                r.try_get("local_message_id")?,
                r.try_get("local_thread_id")?,
            ))),
            None => Ok(None),
        }
    }

    pub async fn get_draft_mapping(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        local_draft_id: Uuid,
    ) -> Result<Option<(String, String, String)>, DbError> {
        let row = sqlx::query(
            "SELECT provider_draft_id, content_digest, last_revision
             FROM facai.gmail_get_draft_mapping($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(local_draft_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| {
            (
                r.get("provider_draft_id"),
                r.get("content_digest"),
                r.get("last_revision"),
            )
        }))
    }

    pub async fn upsert_draft_mapping(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        local_draft_id: Uuid,
        provider_draft_id: &str,
        content_digest: &str,
        last_revision: &str,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.gmail_upsert_draft_mapping($1, $2, $3, $4, $5, $6)")
            .bind(workspace_id)
            .bind(account_id)
            .bind(local_draft_id)
            .bind(provider_draft_id)
            .bind(content_digest)
            .bind(last_revision)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn delete_draft_mapping(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        local_draft_id: Uuid,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.gmail_delete_draft_mapping($1, $2, $3)")
            .bind(workspace_id)
            .bind(account_id)
            .bind(local_draft_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn resolve_account_scope(
        &self,
        grant_id: &str,
    ) -> Result<Option<(Uuid, Uuid, String, String)>, DbError> {
        let row = sqlx::query(
            "SELECT workspace_id, account_id, email, auth_status
             FROM facai.gmail_resolve_account_scope($1)",
        )
        .bind(grant_id)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(r) => Ok(Some((
                r.try_get("workspace_id")?,
                r.try_get("account_id")?,
                r.try_get("email")?,
                r.try_get("auth_status")?,
            ))),
            None => Ok(None),
        }
    }

    pub async fn resolve_account_by_email(
        &self,
        email: &str,
    ) -> Result<Option<(Uuid, Uuid, String, String)>, DbError> {
        let row = sqlx::query(
            "SELECT workspace_id, account_id, grant_id, auth_status
             FROM facai.gmail_resolve_account_by_email($1)",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(r) => Ok(Some((
                r.try_get("workspace_id")?,
                r.try_get("account_id")?,
                r.try_get("grant_id")?,
                r.try_get("auth_status")?,
            ))),
            None => Ok(None),
        }
    }

    pub async fn read_credentials(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
    ) -> Result<Option<StoredGmailCredentials>, DbError> {
        let row = sqlx::query(
            "SELECT google_sub, verified_email, encrypted_tokens, token_version, auth_state, last_error,
                    oauth_client_id, auth_generation
             FROM facai.gmail_oauth_credentials
             WHERE workspace_id = $1 AND account_id = $2",
        )
        .bind(workspace_id)
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(r) = row else {
            return Ok(None);
        };
        let sealed: String = r.try_get("encrypted_tokens")?;
        let tokens = self.decrypt_tokens(workspace_id, account_id, &sealed)?;
        Ok(Some(StoredGmailCredentials {
            workspace_id,
            account_id,
            google_sub: r.try_get("google_sub")?,
            verified_email: r.try_get("verified_email")?,
            tokens,
            token_version: r.try_get("token_version")?,
            auth_state: r.try_get("auth_state")?,
            last_error: r.try_get("last_error")?,
            oauth_client_id: r.try_get("oauth_client_id")?,
            auth_generation: r.try_get("auth_generation").unwrap_or(1),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_oauth_intent(
        &self,
        state: &str,
        origin: &str,
        session_binding: &str,
        client_id: &str,
        expected_email: Option<&str>,
        code_verifier: &str,
        return_to: Option<&str>,
        ttl_seconds: i32,
    ) -> Result<(), DbError> {
        let state_id = gmail_oauth_intent_context_id(state);
        let context = EncryptionContext {
            purpose: "gmail-oauth-intent-pkce",
            workspace_id: "studio",
            record_id: &state_id,
        };
        let sealed_verifier = self
            .crypto
            .encrypt(code_verifier, &context)
            .map_err(|_| DbError::InvalidSecret)?;
        sqlx::query("SELECT facai.gmail_create_oauth_intent($1, $2, $3, $4, $5, $6, $7, $8)")
            .bind(state)
            .bind(origin)
            .bind(session_binding)
            .bind(client_id)
            .bind(expected_email)
            .bind(sealed_verifier)
            .bind(return_to)
            .bind(ttl_seconds)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn consume_oauth_intent(
        &self,
        state: &str,
        origin: &str,
        session_binding: &str,
    ) -> Result<Option<StoredOAuthPendingState>, DbError> {
        let row = sqlx::query(
            "SELECT client_id, expected_email, code_verifier, return_to, issued_at, expires_at
             FROM facai.gmail_consume_oauth_intent($1, $2, $3)",
        )
        .bind(state)
        .bind(origin)
        .bind(session_binding)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else { return Ok(None) };
        let sealed_verifier: String = row.try_get("code_verifier")?;
        // An unfinished pre-upgrade authorization can be restarted. Never
        // accept plaintext or create a long-lived legacy decryption path.
        if !sealed_verifier.starts_with("v1.") {
            return Ok(None);
        }
        let state_id = gmail_oauth_intent_context_id(state);
        let context = EncryptionContext {
            purpose: "gmail-oauth-intent-pkce",
            workspace_id: "studio",
            record_id: &state_id,
        };
        let code_verifier = self
            .crypto
            .decrypt(&sealed_verifier, &context)
            .map_err(|_| DbError::InvalidSecret)?;
        Ok(Some(StoredOAuthPendingState {
            client_id: row.try_get("client_id")?,
            expected_email: row.try_get("expected_email")?,
            code_verifier,
            return_to: row.try_get("return_to")?,
            issued_at: row.try_get("issued_at")?,
            expires_at: row.try_get("expires_at")?,
        }))
    }

    /// Atomically updates tokens only if `expected_version`, `expected_auth_generation`,
    /// and `expected_client_id` match, preventing stale refresh races across rebinds.
    pub async fn compare_and_swap_tokens_guarded(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        expected_version: i64,
        expected_auth_generation: i32,
        expected_client_id: Option<&str>,
        new_tokens: &GmailOAuthTokens,
    ) -> Result<bool, DbError> {
        let sealed = self.encrypt_tokens(workspace_id, account_id, new_tokens)?;
        let res = sqlx::query(
            "UPDATE facai.gmail_oauth_credentials
             SET encrypted_tokens = $3,
                 token_version = token_version + 1,
                 auth_state = 'active',
                 last_error = NULL,
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1
               AND account_id = $2
               AND token_version = $4
               AND auth_generation = $5
               AND oauth_client_id IS NOT DISTINCT FROM $6
               AND auth_state = 'active'",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(sealed)
        .bind(expected_version)
        .bind(expected_auth_generation)
        .bind(expected_client_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn mark_auth_revoked_guarded(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        expected_version: i64,
        expected_auth_generation: i32,
        expected_client_id: Option<&str>,
        state: &str,
        reason: &str,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar(
                "SELECT facai.gmail_mark_auth_revoked_guarded($1,$2,$3,$4,$5,$6,$7)",
            )
            .bind(workspace_id)
            .bind(account_id)
            .bind(expected_version)
            .bind(expected_auth_generation)
            .bind(expected_client_id)
            .bind(state)
            .bind(reason)
            .fetch_one(&self.pool)
            .await?,
        )
    }

    pub async fn disconnect_account_guarded(
        &self,
        grant_id: &str,
        workspace_id: Uuid,
        account_id: Uuid,
        expected_auth_generation: i32,
        expected_token_version: Option<i64>,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_disconnect_account_guarded($1,$2,$3,$4,$5)")
                .bind(grant_id)
                .bind(workspace_id)
                .bind(account_id)
                .bind(expected_auth_generation)
                .bind(expected_token_version)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn disconnect_account(&self, grant_id: &str) -> Result<bool, DbError> {
        let Some((ws, acct, _, _, _, generation)) = self.resolve_account_identity(grant_id).await?
        else {
            return Ok(false);
        };
        let version = self
            .read_credentials(ws, acct)
            .await?
            .map(|creds| creds.token_version);
        self.disconnect_account_guarded(grant_id, ws, acct, generation, version)
            .await
    }

    pub async fn set_sender_name(&self, grant_id: &str, name: &str) -> Result<String, DbError> {
        let updated: String = sqlx::query_scalar("SELECT facai.gmail_set_sender_name($1, $2)")
            .bind(grant_id)
            .bind(name)
            .fetch_one(&self.pool)
            .await?;
        Ok(updated)
    }

    pub async fn set_signature(&self, grant_id: &str, markup: &str) -> Result<String, DbError> {
        let updated: String = sqlx::query_scalar("SELECT facai.gmail_set_signature($1, $2)")
            .bind(grant_id)
            .bind(markup)
            .fetch_one(&self.pool)
            .await?;
        Ok(updated)
    }

    pub async fn set_sender_defaults(
        &self,
        grant_id: &str,
        reply_to: &str,
        aliases: &[String],
        default_new_signature: bool,
        default_reply_signature: bool,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT * FROM facai.gmail_set_sender_defaults($1, $2, $3, $4, $5)")
            .bind(grant_id)
            .bind(reply_to)
            .bind(aliases)
            .bind(default_new_signature)
            .bind(default_reply_signature)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn get_sync_state(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
    ) -> Result<Option<GmailMailboxSyncState>, DbError> {
        let row = sqlx::query(
            "SELECT s.history_id::text AS history_id_text,
                    s.observed_latest_history_id::text AS observed_text,
                    s.last_observed_at,
                    s.watch_expiration, s.watch_topic, s.watch_client_id, s.watch_generation,
                    s.watch_renewed_at, s.watch_last_error, s.watch_retry_at, s.watch_retry_key, s.watch_retry_generation,
                    s.last_history_sync_at,
                    s.last_full_sync_at, s.sync_status, s.last_error, s.cooldown_until,
                    s.bootstrap_page_token, s.provider_messages_total, s.provider_total_checked_at, s.baseline_history_id::text AS baseline_text,
                    s.scan_generation, s.scan_started_at, s.bootstrap_list_complete, s.history_page_token,
                    s.history_target_id::text AS history_target_text,
                    s.bootstrap_live_history_id::text AS bootstrap_live_text,
                    s.bootstrap_live_page_token, s.manual_resync_requested, s.sync_requested_at,
                    s.history_work_digest,s.history_work_after_id,
                    s.bootstrap_work_digest,s.bootstrap_work_after_id,s.bootstrap_page_trail,s.history_page_trail,s.bootstrap_live_page_trail,
                    s.bootstrap_absence_after_id,s.bootstrap_absence_complete,
                    s.sync_lease_token, s.sync_lease_until,
                    (SELECT count(*) FROM facai.gmail_bad_messages b
                     WHERE b.workspace_id = s.workspace_id
                       AND b.account_id = s.account_id
                       AND b.resolved_at IS NULL) AS unresolved_bad
             FROM facai.gmail_mailbox_sync s
             WHERE s.workspace_id = $1 AND s.account_id = $2",
        )
        .bind(workspace_id)
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(r) = row else {
            return Ok(None);
        };
        let hid_str: Option<String> = r.try_get("history_id_text")?;
        let obs_str: Option<String> = r.try_get("observed_text")?;
        let base_str: Option<String> = r.try_get("baseline_text")?;
        let target_str: Option<String> = r.try_get("history_target_text")?;
        let live_str: Option<String> = r.try_get("bootstrap_live_text")?;
        Ok(Some(GmailMailboxSyncState {
            workspace_id,
            account_id,
            history_id: hid_str.and_then(|s| s.parse::<u64>().ok()),
            observed_latest_history_id: obs_str.and_then(|s| s.parse::<u64>().ok()),
            last_observed_at: r.try_get("last_observed_at")?,
            watch_expiration: r.try_get("watch_expiration")?,
            watch_renewed_at: r.try_get("watch_renewed_at")?,
            watch_last_error: r.try_get("watch_last_error")?,
            watch_retry_at: r.try_get("watch_retry_at")?,
            watch_retry_key: r.try_get("watch_retry_key")?,
            watch_retry_generation: r.try_get("watch_retry_generation")?,
            watch_topic: r.try_get("watch_topic")?,
            watch_client_id: r.try_get("watch_client_id")?,
            watch_generation: r.try_get("watch_generation").unwrap_or(1),
            last_history_sync_at: r.try_get("last_history_sync_at")?,
            last_full_sync_at: r.try_get("last_full_sync_at")?,
            sync_status: r.try_get("sync_status")?,
            last_error: r.try_get("last_error")?,
            cooldown_until: r.try_get("cooldown_until")?,
            bootstrap_page_token: r.try_get("bootstrap_page_token")?,
            provider_messages_total: r.try_get("provider_messages_total")?,
            provider_total_checked_at: r.try_get("provider_total_checked_at")?,
            baseline_history_id: base_str.and_then(|s| s.parse::<u64>().ok()),
            scan_generation: r.try_get("scan_generation").unwrap_or(0),
            scan_started_at: r.try_get("scan_started_at")?,
            bootstrap_list_complete: r.try_get("bootstrap_list_complete")?,
            history_page_token: r.try_get("history_page_token")?,
            history_target_id: target_str.and_then(|s| s.parse::<u64>().ok()),
            bootstrap_live_history_id: live_str.and_then(|s| s.parse::<u64>().ok()),
            bootstrap_live_page_token: r.try_get("bootstrap_live_page_token")?,
            bootstrap_work_digest: r.try_get("bootstrap_work_digest")?,
            bootstrap_work_after_id: r.try_get("bootstrap_work_after_id")?,
            bootstrap_page_trail: r.try_get("bootstrap_page_trail")?,
            history_page_trail: r.try_get("history_page_trail")?,
            bootstrap_live_page_trail: r.try_get("bootstrap_live_page_trail")?,
            history_work_digest: r.try_get("history_work_digest")?,
            history_work_after_id: r.try_get("history_work_after_id")?,
            bootstrap_absence_after_id: r.try_get("bootstrap_absence_after_id")?,
            bootstrap_absence_complete: r.try_get("bootstrap_absence_complete")?,
            manual_resync_requested: r.try_get("manual_resync_requested")?,
            sync_requested_at: r.try_get("sync_requested_at")?,
            sync_lease_token: r.try_get("sync_lease_token")?,
            sync_lease_until: r.try_get("sync_lease_until")?,
            unresolved_bad_messages: r.try_get("unresolved_bad")?,
        }))
    }

    pub async fn try_acquire_sync_lease(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        lease_secs: i64,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET sync_lease_token = $3,
                 sync_lease_until = clock_timestamp() + ($4::bigint * interval '1 second'),
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1
               AND account_id = $2
               AND (sync_lease_until IS NULL OR sync_lease_until <= clock_timestamp() OR sync_lease_token = $3)",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(lease_secs.max(10))
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    pub async fn renew_sync_lease(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        lease_secs: i64,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET sync_lease_until = clock_timestamp() + ($4::bigint * interval '1 second'),
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND account_id = $2
               AND sync_lease_token = $3 AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(lease_secs.max(10))
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    pub async fn release_sync_lease(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
    ) -> Result<(), DbError> {
        sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET sync_lease_token = NULL,
                 sync_lease_until = NULL,
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND account_id = $2 AND sync_lease_token = $3",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records the upstream target history ID without ever advancing processed `history_id`.
    pub async fn record_observed_history_id(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        observed_history_id: u64,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.gmail_record_observed_history_id($1, $2, $3::numeric(20, 0))")
            .bind(workspace_id)
            .bind(account_id)
            .bind(observed_history_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Advances `history_id` (processedHistoryId) only if the caller holds the active lease.
    /// Sets status to `repair_needed` if unresolved bad messages remain, otherwise `idle`.
    pub async fn advance_processed_history_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        history_id: u64,
        full_sync: bool,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET history_id = GREATEST(COALESCE(s.history_id, 0), $4::numeric(20, 0)),
                 observed_latest_history_id = GREATEST(COALESCE(s.observed_latest_history_id, 0), $4::numeric(20, 0)),
                 last_history_sync_at = clock_timestamp(),
                 last_full_sync_at = CASE WHEN $5 THEN clock_timestamp() ELSE s.last_full_sync_at END,
                 sync_status = CASE
                   WHEN EXISTS (
                     SELECT 1 FROM facai.gmail_bad_messages b
                     WHERE b.workspace_id = s.workspace_id
                       AND b.account_id = s.account_id
                       AND b.resolved_at IS NULL
                   ) THEN 'repair_needed'
                   ELSE 'idle'
                 END,
                 last_error = NULL,
                 bootstrap_page_token = NULL,
                 history_page_token = NULL,
                 history_target_id = NULL, history_work_digest=NULL, history_work_after_id=NULL,
                 updated_at = clock_timestamp()
             WHERE s.workspace_id = $1
               AND s.account_id = $2
               AND s.sync_lease_token = $3
               AND s.sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(history_id.to_string())
        .bind(full_sync)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Converge the status after repairing the final durable obligation in
    /// the same sync cycle. No write for already-idle, superseded, or still
    /// unresolved mailboxes, and no cursor or successful-sync timestamp change.
    pub async fn finish_repair_status_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET sync_status = 'idle', last_error = NULL, updated_at = clock_timestamp()
             WHERE s.workspace_id = $1 AND s.account_id = $2
               AND s.sync_lease_token = $3 AND s.sync_lease_until > clock_timestamp()
               AND s.sync_status = 'repair_needed'
               AND NOT EXISTS (
                 SELECT 1 FROM facai.gmail_bad_messages b
                 WHERE b.workspace_id = s.workspace_id
                   AND b.account_id = s.account_id
                   AND b.resolved_at IS NULL
               )",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    pub async fn save_history_page_token_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        page_token: Option<&str>,
        target_id: Option<u64>,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET history_page_token = $4,
                 history_target_id = $5::numeric(20, 0), history_work_digest=NULL, history_work_after_id=NULL,
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1
               AND account_id = $2
               AND sync_lease_token = $3
               AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(page_token)
        .bind(target_id.map(|v| v.to_string()))
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Live history proof is scoped to the active scan generation; it never
    /// advances history_id, last_history_sync_at, or marks push targets covered.
    #[allow(clippy::too_many_arguments)]
    pub async fn save_bootstrap_live_history_cas(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan_generation: i64,
        start_history_id: u64,
        next_page_token: Option<&str>,
        completed_history_id: Option<u64>,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET bootstrap_live_page_token = $6, history_work_digest=NULL, history_work_after_id=NULL,
                 bootstrap_live_history_id = coalesce($7::numeric(20,0), s.bootstrap_live_history_id),
                 updated_at = clock_timestamp()
             WHERE s.workspace_id=$1 AND s.account_id=$2
               AND s.sync_lease_token=$3 AND s.sync_lease_until > clock_timestamp()
               AND s.scan_generation=$4 AND s.baseline_history_id IS NOT NULL
               AND coalesce(s.bootstrap_live_history_id,s.baseline_history_id)=$5::numeric(20,0)
               AND ($7::numeric(20,0) IS NULL OR ($6::text IS NULL AND $7::numeric(20,0)>=$5::numeric(20,0)))",
        )
        .bind(ws).bind(acct).bind(lease).bind(scan_generation)
        .bind(start_history_id.to_string()).bind(next_page_token)
        .bind(completed_history_id.map(|id| id.to_string()))
        .execute(&self.pool).await?.rows_affected() == 1)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn save_history_work_cas(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        bootstrap_gen: Option<i64>,
        start_history_id: u64,
        page_token: Option<&str>,
        digest: &str,
        after_id: &str,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET history_work_digest=$7, history_work_after_id=$8,updated_at=clock_timestamp()
             WHERE s.workspace_id=$1 AND s.account_id=$2 AND s.sync_lease_token=$3
               AND s.sync_lease_until>clock_timestamp()
               AND (($4::bigint IS NULL AND s.baseline_history_id IS NULL
                     AND s.history_id=$5::numeric AND s.history_page_token IS NOT DISTINCT FROM $6::text)
                 OR ($4::bigint IS NOT NULL AND s.scan_generation=$4 AND s.baseline_history_id IS NOT NULL
                     AND coalesce(s.bootstrap_live_history_id,s.baseline_history_id)=$5::numeric
                     AND s.bootstrap_live_page_token IS NOT DISTINCT FROM $6::text))"
        ).bind(ws).bind(acct).bind(lease).bind(bootstrap_gen).bind(start_history_id.to_string())
        .bind(page_token).bind(digest).bind(after_id).execute(&self.pool).await?.rows_affected()==1)
    }

    pub async fn save_absence_progress_cas(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan_generation: i64,
        after_id: Option<&str>,
        complete: bool,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET bootstrap_absence_after_id=$5,bootstrap_absence_complete=$6,updated_at=clock_timestamp()
             WHERE s.workspace_id=$1 AND s.account_id=$2 AND s.sync_lease_token=$3
               AND s.sync_lease_until>clock_timestamp() AND s.scan_generation=$4
               AND s.baseline_history_id IS NOT NULL AND s.bootstrap_list_complete
               AND (NOT s.bootstrap_absence_complete OR $6)
               AND (s.bootstrap_absence_after_id IS NULL OR $5::text >= s.bootstrap_absence_after_id)"
        ).bind(ws).bind(acct).bind(lease).bind(scan_generation).bind(after_id).bind(complete)
        .execute(&self.pool).await?.rows_affected()==1)
    }

    pub async fn request_manual_resync(
        &self,
        ws: Uuid,
        acct: Uuid,
        expected_generation: i32,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_request_manual_resync($1,$2,$3)")
                .bind(ws)
                .bind(acct)
                .bind(expected_generation)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn save_scan_baseline_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        baseline_history_id: Option<u64>,
        bump_generation: bool,
        messages_total: Option<u64>,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET baseline_history_id = $4::numeric(20, 0),
                 provider_messages_total = $6,
                 provider_total_checked_at = CASE WHEN $5 THEN clock_timestamp() ELSE NULL END,
                 scan_generation = CASE WHEN $5 THEN scan_generation + 1 ELSE scan_generation END,
                 scan_started_at = CASE WHEN $5 THEN clock_timestamp() ELSE NULL END,
                 bootstrap_page_token = NULL,
                 bootstrap_list_complete = false,
                 history_page_token = NULL,
                 history_target_id = NULL,
                 bootstrap_live_history_id = NULL,
                 bootstrap_live_page_token = NULL, history_work_digest=NULL, history_work_after_id=NULL,
                 bootstrap_absence_after_id=NULL, bootstrap_absence_complete=false,
                 manual_resync_requested = CASE WHEN $5 THEN false ELSE true END,
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1
               AND account_id = $2
               AND sync_lease_token = $3
               AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(baseline_history_id.map(|v| v.to_string()))
        .bind(bump_generation)
        .bind(messages_total.and_then(|n| i64::try_from(n).ok()))
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// A profile count is informational only; never advances a History cursor.
    pub async fn record_profile_total_cas(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan_generation: i64,
        messages_total: Option<u64>,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET provider_messages_total=COALESCE($5,provider_messages_total),
                 provider_total_checked_at=clock_timestamp()
             WHERE workspace_id=$1 AND account_id=$2 AND sync_lease_token=$3
               AND sync_lease_until>clock_timestamp() AND scan_generation=$4",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(scan_generation)
        .bind(messages_total.and_then(|n| i64::try_from(n).ok()))
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1)
    }

    // All worker observations are fenced by the current sync lease.  The
    // public ingress uses its own immutable binding transaction instead.
    pub async fn record_observed_history_id_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        observed_history_id: u64,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync SET
              observed_latest_history_id = GREATEST(observed_latest_history_id, $4::numeric(20,0)),
              last_observed_at = clock_timestamp()
             WHERE workspace_id=$1 AND account_id=$2 AND sync_lease_token=$3
               AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(observed_history_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_watch_state_with_client_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        expiration: DateTime<Utc>,
        topic: &str,
        client_id: &str,
        observed_history_id: u64,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET watch_expiration = $4, watch_topic = $5, watch_client_id = $6,
                 watch_renewed_at = clock_timestamp(), watch_last_error = NULL,
                 watch_retry_at = NULL, watch_retry_key = NULL, watch_retry_generation = NULL,
                 observed_latest_history_id = GREATEST(observed_latest_history_id, $7::numeric(20,0)),
                 last_observed_at = clock_timestamp(), updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND account_id = $2
               AND sync_lease_token = $3 AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id).bind(account_id).bind(lease_token)
        .bind(expiration).bind(topic).bind(client_id).bind(observed_history_id.to_string())
        .execute(&self.pool).await?;
        Ok(res.rows_affected() == 1)
    }

    /// Derive an opaque, keyed fingerprint of the attempted configuration.
    /// Raw configuration fields or provider credentials never enter retry rows.
    pub fn watch_retry_key(&self, configuration: &str) -> String {
        self.crypto
            .stable_id("gmail-watch-retry-v1", &[configuration])
    }

    pub fn pubsub_verification_key(&self, configuration: &str) -> String {
        self.crypto
            .stable_id("gmail-pubsub-verification-v1", &[configuration])
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn set_watch_error_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        error: &str,
        retry_key: Option<&str>,
        retry_at: Option<DateTime<Utc>>,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync SET watch_last_error=$4, watch_retry_key=$5,
                watch_retry_at=$6,
                watch_retry_generation=CASE WHEN $5 IS NOT NULL THEN watch_generation ELSE NULL END,
                updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND account_id=$2 AND sync_lease_token=$3
               AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(error)
        .bind(retry_key)
        .bind(retry_at)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    pub async fn set_sync_status_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        status: &str,
        error: Option<&str>,
        cooldown_until: Option<DateTime<Utc>>,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET sync_status = $4,
                 last_error = $5,
                 cooldown_until = COALESCE($6, cooldown_until),
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1
               AND account_id = $2
               AND sync_lease_token = $3 AND sync_lease_until > clock_timestamp()",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(status)
        .bind(error)
        .bind(cooldown_until)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Persists a Pub/Sub push notification before ACKing HTTP 200/204 to Google.
    /// Deduplicates by `(email_address, message_id)`.
    pub async fn enqueue_pubsub_notification(
        &self,
        email_address: &str,
        history_id: u64,
        message_id: &str,
        publish_time: Option<DateTime<Utc>>,
    ) -> Result<bool, DbError> {
        let inserted = sqlx::query_scalar::<_, bool>(
            "SELECT facai.gmail_enqueue_pubsub_notification($1, $2::numeric(20, 0), $3, $4)",
        )
        .bind(email_address.trim().to_ascii_lowercase())
        .bind(history_id.to_string())
        .bind(message_id)
        .bind(publish_time)
        .fetch_one(&self.pool)
        .await?;
        Ok(inserted)
    }

    pub async fn enqueue_pubsub_notification_scoped(
        &self,
        email_address: &str,
        history_id: u64,
        message_id: &str,
        publish_time: Option<DateTime<Utc>>,
        client_id: &str,
    ) -> Result<String, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_enqueue_pubsub_notification_scoped($1, $2::numeric(20,0), $3, $4, $5)",
        )
        .bind(email_address)
        .bind(history_id.to_string())
        .bind(message_id)
        .bind(publish_time)
        .bind(client_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Only authenticated webhook ingress can write verification evidence.
    /// Queue insertion and evidence are committed in the same SQL transaction.
    pub async fn enqueue_pubsub_notification_verified(
        &self,
        email_address: &str,
        history_id: u64,
        message_id: &str,
        publish_time: DateTime<Utc>,
        client_id: &str,
        config_fingerprint: &str,
    ) -> Result<String, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_enqueue_pubsub_notification_verified($1, $2::numeric(20,0), $3, $4, $5, $6)",
        )
        .bind(email_address)
        .bind(history_id.to_string())
        .bind(message_id)
        .bind(publish_time)
        .bind(client_id)
        .bind(config_fingerprint)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn has_verified_pubsub_delivery(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        config_fingerprint: &str,
        not_before: DateTime<Utc>,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_has_verified_pubsub_delivery($1,$2,$3,$4)")
                .bind(workspace_id)
                .bind(account_id)
                .bind(config_fingerprint)
                .bind(not_before)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// Atomically claim one bounded batch for one immutable mailbox partition.
    /// A worker occupies only one supervisor slot regardless of push volume.
    pub async fn claim_pubsub_batch(
        &self,
        lease_token: Uuid,
        in_flight: &[Uuid],
        limit: i64,
    ) -> Result<Vec<ClaimedPubSubNotification>, DbError> {
        let rows = sqlx::query(
            "WITH first AS (
               SELECT workspace_id, account_id, auth_generation
               FROM facai.gmail_pubsub_notifications
               WHERE status IN ('pending','processing') AND account_id IS NOT NULL
                 AND NOT (account_id = ANY($2))
                 AND available_at <= clock_timestamp()
                 AND (lease_until IS NULL OR lease_until <= clock_timestamp())
               ORDER BY available_at, received_at, id
               LIMIT 1
               FOR UPDATE SKIP LOCKED
             ), selected AS (
               SELECT n.id
               FROM facai.gmail_pubsub_notifications n JOIN first f
                 USING(workspace_id,account_id,auth_generation)
               WHERE n.status IN ('pending','processing')
                 AND n.available_at <= clock_timestamp()
                 AND (n.lease_until IS NULL OR n.lease_until <= clock_timestamp())
               ORDER BY n.available_at,n.received_at,n.id
               LIMIT $3 FOR UPDATE OF n SKIP LOCKED
             )
             UPDATE facai.gmail_pubsub_notifications n
             SET status = 'processing', lease_token = $1,
                 lease_until = clock_timestamp() + interval '2 minutes', attempts = n.attempts + 1
             FROM selected s WHERE n.id=s.id
             RETURNING n.id,n.workspace_id,n.account_id,n.auth_generation,
               n.email_address,n.history_id::text AS history_id_text,n.message_id,n.attempts",
        )
        .bind(lease_token)
        .bind(in_flight)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|r| {
                let hid: String = r.try_get("history_id_text")?;
                Ok(ClaimedPubSubNotification {
                    id: r.try_get("id")?,
                    workspace_id: r.try_get("workspace_id")?,
                    account_id: r.try_get("account_id")?,
                    auth_generation: r.try_get("auth_generation")?,
                    history_id: hid.parse().map_err(|_| {
                        DbError::InvalidInput("Invalid history_id in notification".into())
                    })?,
                    email_address: r.try_get("email_address")?,
                    message_id: r.try_get("message_id")?,
                    attempts: r.try_get("attempts")?,
                })
            })
            .collect()
    }

    /// Keep the bounded claim alive while its mailbox worker yields to I/O.
    pub async fn renew_pubsub_batch_lease(&self, lease_token: Uuid) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_pubsub_notifications
             SET lease_until = clock_timestamp() + interval '2 minutes'
             WHERE lease_token = $1 AND status = 'processing'
               AND lease_until > clock_timestamp()",
        )
        .bind(lease_token)
        .execute(&self.pool)
        .await?
        .rows_affected()
            > 0)
    }

    /// Finish all rows in a claimed batch in one update. A completed provider
    /// request proves only notifications covered by the durable cursor.
    pub async fn finish_pubsub_batch(
        &self,
        lease_token: Uuid,
        status: &str,
        covered_history_id: Option<u64>,
        retry_at: Option<DateTime<Utc>>,
        last_error: Option<&str>,
    ) -> Result<(), DbError> {
        sqlx::query(
            "WITH outcomes AS (
               SELECT id, CASE
                 WHEN $2 = 'covered' AND history_id <= $3::numeric(20,0) THEN 'done'
                 WHEN $2 = 'retry' AND attempts >= 8 THEN 'failed'
                 WHEN $2 IN ('covered','retry') THEN 'pending'
                 ELSE $2 END AS next_status
               FROM facai.gmail_pubsub_notifications WHERE lease_token=$1
             )
             UPDATE facai.gmail_pubsub_notifications n
             SET status=o.next_status, lease_token=NULL, lease_until=NULL,
                 available_at=COALESCE($4,n.available_at),
                 attempts=CASE WHEN $2='covered' AND o.next_status='pending' THEN 0
                   WHEN $2='pending' AND $5 IN ('rate_limited_cooldown','sync_lease_busy') THEN greatest(0,n.attempts-1)
                   ELSE n.attempts END,
                 processed_at=CASE WHEN o.next_status IN ('done','ignored','failed')
                   THEN clock_timestamp() ELSE NULL END,
                 last_error=CASE WHEN o.next_status='done' THEN NULL ELSE $5 END
             FROM outcomes o WHERE n.id=o.id AND n.lease_token=$1",
        )
        .bind(lease_token)
        .bind(status)
        .bind(covered_history_id.map(|v| v.to_string()))
        .bind(retry_at)
        .bind(last_error)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn save_bootstrap_page_token_cas(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        scan_generation: i64,
        page_token: Option<&str>,
    ) -> Result<bool, DbError> {
        let res = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync
             SET bootstrap_page_token = $5, bootstrap_list_complete = ($5::text IS NULL),
                 updated_at = clock_timestamp()
             WHERE workspace_id = $1 AND account_id = $2 AND sync_lease_token = $3
               AND sync_lease_until > clock_timestamp() AND scan_generation = $4
               AND scan_started_at IS NOT NULL AND NOT bootstrap_list_complete",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(scan_generation)
        .bind(page_token)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Persist a completed intra-page prefix without claiming complete listing coverage.
    #[allow(clippy::too_many_arguments)]
    pub async fn save_bootstrap_work_cas(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan_generation: i64,
        page_token: Option<&str>,
        digest: &str,
        after_id: &str,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query(
            "UPDATE facai.gmail_mailbox_sync s
             SET bootstrap_work_digest=$6, bootstrap_work_after_id=$7,updated_at=clock_timestamp()
             WHERE s.workspace_id=$1 AND s.account_id=$2 AND s.sync_lease_token=$3
               AND s.sync_lease_until>clock_timestamp() AND s.scan_generation=$4
               AND s.scan_started_at IS NOT NULL AND NOT s.bootstrap_list_complete
               AND s.bootstrap_page_token IS NOT DISTINCT FROM $5::text",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(scan_generation)
        .bind(page_token)
        .bind(digest)
        .bind(after_id)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1)
    }

    /// Multiple different transiently failing messages imply a mailbox/provider outage,
    /// not merely one malformed or slow message. Repair evidence remains durable.
    pub async fn recent_transient_message_failures(
        &self,
        ws: Uuid,
        acct: Uuid,
        since: DateTime<Utc>,
    ) -> Result<i64, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT count(*) FROM facai.gmail_bad_messages
             WHERE workspace_id=$1 AND account_id=$2 AND resolved_at IS NULL
             AND first_failed_at >= $3
             AND error_code IN ('provider_unavailable','provider_timeout','gmail_message_fetch_timeout')"
        ).bind(ws).bind(acct).bind(since).fetch_one(&self.pool).await?)
    }

    /// A separate ID-only absence proof. It is never a bootstrap cursor or
    /// a processed History checkpoint.
    pub async fn absence_repair_progress(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
    ) -> Result<Option<(Option<serde_json::Value>, bool)>, DbError> {
        Ok(sqlx::query_as(
            "SELECT s.repair_absence_scan,
                    coalesce(s.repair_absence_next_at<=clock_timestamp(),true)
                    AND EXISTS (SELECT 1 FROM facai.gmail_bad_messages b
                      WHERE (b.workspace_id,b.account_id)=(s.workspace_id,s.account_id)
                        AND b.resolved_at IS NULL AND b.error_code='provider_not_found'
                        AND b.required_history_id IS NOT NULL AND b.attempts>=8
                        AND b.first_failed_at<=clock_timestamp()-interval '10 minutes'
                        AND (b.last_absence_checked_at IS NULL OR b.last_absence_checked_at<=clock_timestamp()-interval '6 hours'))
             FROM facai.gmail_mailbox_sync s
             WHERE s.workspace_id=$1 AND s.account_id=$2 AND s.sync_lease_token=$3
               AND s.sync_lease_until>clock_timestamp()",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub async fn save_absence_repair_progress(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan: Option<&serde_json::Value>,
    ) -> Result<bool, DbError> {
        let updated = sqlx::query(
            "UPDATE facai.gmail_mailbox_sync SET repair_absence_scan=$4,
             repair_absence_next_at=CASE WHEN $4::jsonb IS NULL
               THEN clock_timestamp()+interval '30 minutes' ELSE repair_absence_next_at END
             WHERE workspace_id=$1 AND account_id=$2 AND sync_lease_token=$3
               AND sync_lease_until>clock_timestamp()",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(scan)
        .execute(&self.pool)
        .await?;
        Ok(updated.rows_affected() == 1)
    }

    pub async fn absence_repair_candidates(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
    ) -> Result<Vec<String>, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_absence_repair_candidates($1,$2,$3)")
                .bind(ws)
                .bind(acct)
                .bind(lease)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn finish_absence_repair(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        generation: i32,
        baseline: u64,
        checked: &[String],
        confirmed: &[String],
    ) -> Result<i32, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_finish_absence_repair($1,$2,$3,$4,$5::numeric,$6,$7)",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(generation)
        .bind(baseline.to_string())
        .bind(checked)
        .bind(confirmed)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn list_unresolved_bad_messages(
        &self,
        ws: Uuid,
        acct: Uuid,
        limit: i64,
    ) -> Result<Vec<(String, bool, Option<u64>)>, DbError> {
        Ok(self
            .list_unresolved_bad_messages_with_notice(ws, acct, limit)
            .await?
            .into_iter()
            .map(|(id, notify, required, _)| (id, notify, required))
            .collect())
    }

    pub async fn list_unresolved_bad_messages_with_notice(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        limit: i64,
    ) -> Result<Vec<(String, bool, Option<u64>, Option<DateTime<Utc>>)>, DbError> {
        type NoticeRepairRow = (String, bool, Option<String>, Option<DateTime<Utc>>);
        let rows: Vec<NoticeRepairRow> = sqlx::query_as(
            "SELECT external_message_id,notify_on_repair,required_history_id::text,coalesce(notification_not_before,CASE WHEN notify_on_repair THEN first_failed_at-interval '30 minutes' END)
             FROM facai.gmail_bad_messages
             WHERE workspace_id = $1 AND account_id = $2 AND resolved_at IS NULL
               AND (
                 attempts < 8
                 OR last_failed_at <= clock_timestamp() - make_interval(
                   secs => LEAST(3600, 30 * (1 << LEAST(attempts - 7, 7)))
                 )
               )
             ORDER BY notify_on_repair DESC,last_failed_at ASC
             LIMIT $3",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|(id, notify, required, cutoff)| {
                let required = required
                    .map(|value| {
                        value
                            .parse::<u64>()
                            .map_err(|_| DbError::InvalidInput("Invalid repair history ID".into()))
                    })
                    .transpose()?;
                Ok((id, notify, required, cutoff))
            })
            .collect()
    }

    pub async fn pending_message_repair(
        &self,
        ws: Uuid,
        acct: Uuid,
        ext_id: &str,
    ) -> Result<Option<(bool, Option<u64>, Option<DateTime<Utc>>)>, DbError> {
        let row:Option<(bool,Option<String>,Option<DateTime<Utc>>)>=sqlx::query_as(
            "SELECT notify_on_repair,required_history_id::text,coalesce(notification_not_before,CASE WHEN notify_on_repair THEN first_failed_at-interval '30 minutes' END) FROM facai.gmail_bad_messages
             WHERE workspace_id=$1 AND account_id=$2 AND external_message_id=$3 AND resolved_at IS NULL"
        ).bind(ws).bind(acct).bind(ext_id).fetch_optional(&self.pool).await?;
        row.map(|(notify, required, cutoff)| {
            let required = required
                .map(|v| {
                    v.parse::<u64>()
                        .map_err(|_| DbError::InvalidInput("Invalid repair history ID".into()))
                })
                .transpose()?;
            Ok((notify, required, cutoff))
        })
        .transpose()
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_bad_message(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        external_message_id: &str,
        error_code: &str,
        error_detail: Option<&str>,
        request_started: DateTime<Utc>,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_record_bad_message_guarded($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(external_message_id)
        .bind(error_code)
        .bind(error_detail)
        .bind(request_started)
        .fetch_one(&self.pool)
        .await?)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_bad_message_with_notification(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        ext_id: &str,
        code: &str,
        detail: Option<&str>,
        request_started: DateTime<Utc>,
        notify_on_repair: bool,
        required_history_id: Option<u64>,
        notice_not_before: Option<DateTime<Utc>>,
    ) -> Result<bool, DbError> {
        let mut tx = self.pool.begin().await?;
        let applied: bool = sqlx::query_scalar(
            "SELECT facai.gmail_record_bad_message_with_requirement_guarded($1,$2,$3,$4,$5,$6,$7,$8::numeric)",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(ext_id)
        .bind(code)
        .bind(detail.map(|value| value.chars().map(|c| if c=='\0' {'\u{fffd}'} else {c}).take(512).collect::<String>()))
        .bind(request_started)
        .bind(required_history_id.map(|id|id.to_string()))
        .fetch_one(&mut *tx)
        .await?;
        if !applied {
            return Ok(false);
        }
        if notify_on_repair {
            let marked: bool = sqlx::query_scalar(
                "SELECT facai.gmail_mark_repair_notification_eligible($1,$2,$3,$4)",
            )
            .bind(ws)
            .bind(acct)
            .bind(lease)
            .bind(ext_id)
            .fetch_one(&mut *tx)
            .await?;
            if !marked {
                return Ok(false);
            }
            if let Some(cutoff) = notice_not_before {
                // Failure handler already locked the active mailbox lease.
                sqlx::query("UPDATE facai.gmail_bad_messages SET notification_not_before=least(notification_not_before,$4)
                    WHERE workspace_id=$1 AND account_id=$2 AND external_message_id=$3 AND resolved_at IS NULL")
                    .bind(ws).bind(acct).bind(ext_id).bind(cutoff).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(true)
    }

    pub fn mail_notification_key(
        &self,
        workspace: Uuid,
        account: Uuid,
        msg: &str,
        recipient: &str,
    ) -> String {
        self.crypto.stable_id(
            "gmail-new-mail-v1",
            &[&workspace.to_string(), &account.to_string(), msg, recipient],
        )[..32]
            .to_owned()
    }

    pub fn mail_notification_account_id(&self, grant: &str) -> String {
        self.crypto.stable_id("mail-account", &["gmail", grant])
    }

    /// Archive the message and enqueue the first new-mail event atomically.
    /// Existing, replayed or tombstoned messages do not create another event.
    pub async fn upsert_archived_message_and_notify(
        &self,
        ws: Uuid,
        acct: Uuid,
        message_json: &serde_json::Value,
        observed: DateTime<Utc>,
        event: NewNotificationEvent,
    ) -> Result<bool, DbError> {
        Ok(self
            .upsert_archived_message_and_notify_with_change(ws, acct, message_json, observed, event)
            .await?
            .0)
    }

    pub async fn upsert_archived_message_and_notify_with_change(
        &self,
        ws: Uuid,
        acct: Uuid,
        message_json: &serde_json::Value,
        observed: DateTime<Utc>,
        event: NewNotificationEvent,
    ) -> Result<(bool, bool), DbError> {
        self.upsert_archived_message_and_stage_notice_with_change(
            ws,
            acct,
            message_json,
            observed,
            event,
            GmailArchiveEvent::NoticeOnly { recovery: false },
        )
        .await
    }

    pub async fn upsert_archived_message_and_stage_notice_with_change(
        &self,
        ws: Uuid,
        acct: Uuid,
        message_json: &serde_json::Value,
        observed: DateTime<Utc>,
        mut event: NewNotificationEvent,
        intent: GmailArchiveEvent,
    ) -> Result<(bool, bool), DbError> {
        let mut tx = self.pool.begin().await?;
        let before: Option<i64> = sqlx::query_scalar("SELECT facai.gmail_lock_semantic_revision($1,$2,nullif($3::jsonb->>'expected_lease_token','')::uuid)")
            .bind(ws).bind(acct).bind(message_json).fetch_one(&mut *tx).await?;
        let row: Option<(Uuid, Uuid, bool)> = sqlx::query_as(
            "SELECT local_message_id,local_thread_id,first_persisted
             FROM facai.gmail_upsert_message_notification_candidate($1,$2,$3,$4)",
        )
        .bind(ws)
        .bind(acct)
        .bind(message_json)
        .bind(observed)
        .fetch_optional(&mut *tx)
        .await?;
        // A read message can still be a new arrival. Its routine event must not
        // create a notification receipt or depend on delivery preferences.
        if let Some((message_id, thread_id, true)) = row
            && let GmailArchiveEvent::Arrival { received_at, .. } = intent
        {
            crate::routines::stage_mail(
                &mut tx,
                &event,
                ws,
                acct,
                message_id,
                thread_id,
                received_at,
            )
            .await?;
        }
        let mut created = false;
        if let Some((_, thread_id, _)) = row
            && !matches!(intent, GmailArchiveEvent::Arrival { unread: false, .. })
        {
            let recovery = matches!(intent, GmailArchiveEvent::NoticeOnly { recovery: true });
            let external_id = message_json
                .get("id")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| DbError::InvalidInput("Missing archived message identity".into()))?;
            let inserted=sqlx::query_scalar::<_,bool>(
                "INSERT INTO facai.gmail_notice_receipts(workspace_id,account_id,external_message_id,recipient_subject,
                   event_key,workspace_scope,source_account_id,local_thread_id,sender_label,title_label,preview_snippet,sender_email,queued_at)
                 SELECT $1,$2,$3,$4,$5,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $6 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $7 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $8 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $9 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $10 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $11 END,
                   CASE WHEN $12 AND NOT EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN $13::text END,
                   CASE WHEN NOT $12 OR EXISTS(SELECT 1 FROM facai.notification_events WHERE event_key=$5) THEN clock_timestamp() END
                 ON CONFLICT DO NOTHING RETURNING true"
            ).bind(ws).bind(acct).bind(external_id).bind(&event.recipient_subject)
                .bind(&event.event_key).bind(&event.workspace_scope).bind(&event.source_account_id).bind(thread_id)
                .bind(&event.sender_label).bind(&event.title_label).bind(&event.preview_snippet).bind(recovery)
                .bind(event.target_payload.get("senderEmail").and_then(|v| v.as_str()))
                .fetch_optional(&mut *tx).await?.unwrap_or(false);
            if inserted && !recovery {
                let mut target = serde_json::json!({"threadId": thread_id});
                if let Some(email) = event
                    .target_payload
                    .get("senderEmail")
                    .and_then(|v| v.as_str())
                {
                    target["senderEmail"] = serde_json::json!(email);
                }
                event.target_payload = target;
                created = UnifiedNotificationStore::enqueue_event_within_tx(&mut tx, &event)
                    .await?
                    .is_some();
            }
        }
        let after: i64 = sqlx::query_scalar("SELECT facai.gmail_data_revision($1,$2)")
            .bind(ws)
            .bind(acct)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok((created, before.is_some_and(|b| after > b)))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn flush_recovered_mail_notices(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        workspace_scope: &str,
        recipient: &str,
        force: bool,
    ) -> Result<usize, DbError> {
        let mut tx = self.pool.begin().await?;
        let owns = sqlx::query_scalar::<_, bool>(
            "SELECT true FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2
             AND sync_lease_token=$3 AND sync_lease_until>clock_timestamp() FOR UPDATE",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false);
        if !owns {
            return Err(DbError::InvalidInput("stale_sync_lease".into()));
        }
        let ready=force || sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM facai.gmail_notice_receipts WHERE workspace_id=$1 AND account_id=$2
               AND workspace_scope=$3 AND recipient_subject=$4 AND queued_at IS NULL
               AND created_at<=clock_timestamp()-interval '5 minutes')"
        ).bind(ws).bind(acct).bind(workspace_scope).bind(recipient).fetch_one(&mut *tx).await?;
        if !ready {
            return Ok(0);
        }
        type Pending = (
            String,
            String,
            String,
            Uuid,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let pending:Vec<Pending>=sqlx::query_as(
            "SELECT external_message_id,event_key,source_account_id,local_thread_id,sender_label,title_label,preview_snippet,sender_email
             FROM facai.gmail_notice_receipts WHERE workspace_id=$1 AND account_id=$2
               AND workspace_scope=$3 AND recipient_subject=$4 AND queued_at IS NULL
             ORDER BY created_at,external_message_id LIMIT 1000 FOR UPDATE"
        ).bind(ws).bind(acct).bind(workspace_scope).bind(recipient).fetch_all(&mut *tx).await?;
        if pending.is_empty() {
            return Ok(0);
        }
        let ids: Vec<String> = pending.iter().map(|row| row.0.clone()).collect();
        let eligible: Vec<String> =
            sqlx::query_scalar("SELECT facai.gmail_recovered_notice_eligible_ids($1,$2,$3,$4)")
                .bind(ws)
                .bind(acct)
                .bind(lease)
                .bind(&ids)
                .fetch_one(&mut *tx)
                .await?;
        let eligible: std::collections::HashSet<_> = eligible.into_iter().collect();
        let pending = pending
            .into_iter()
            .filter(|row| eligible.contains(&row.0))
            .collect::<Vec<_>>();
        if pending.len() <= 3 {
            for (_, key, source, thread, sender, title, preview, email) in &pending {
                let event = NewNotificationEvent {
                    event_key: key.clone(),
                    kind: "mail_new".into(),
                    workspace_scope: workspace_scope.into(),
                    recipient_subject: recipient.into(),
                    source_account_id: source.clone(),
                    channel: None,
                    target_type: "mail_thread".into(),
                    target_payload: serde_json::json!({"threadId":thread,"senderEmail":email}),
                    sender_label: sender.clone(),
                    title_label: title.clone(),
                    preview_snippet: preview.clone(),
                };
                UnifiedNotificationStore::enqueue_event_within_tx(&mut tx, &event).await?;
            }
        } else {
            let key = self.crypto.stable_id(
                "gmail-recovered-mail-batch-v1",
                &[&ws.to_string(), &acct.to_string(), recipient, &pending[0].1],
            )[..32]
                .to_owned();
            let event = NewNotificationEvent {
                event_key: key,
                kind: "mail_new".into(),
                workspace_scope: workspace_scope.into(),
                recipient_subject: recipient.into(),
                source_account_id: pending[0].2.clone(),
                channel: None,
                target_type: "mail_thread".into(),
                target_payload: serde_json::json!({"recoveredCount":pending.len()}),
                sender_label: None,
                title_label: None,
                preview_snippet: None,
            };
            UnifiedNotificationStore::enqueue_event_within_tx(&mut tx, &event).await?;
        }
        sqlx::query("UPDATE facai.gmail_notice_receipts SET queued_at=clock_timestamp(),sender_label=NULL,title_label=NULL,preview_snippet=NULL,sender_email=NULL,workspace_scope=NULL,source_account_id=NULL,local_thread_id=NULL
            WHERE workspace_id=$1 AND account_id=$2 AND workspace_scope=$3 AND recipient_subject=$4 AND external_message_id=ANY($5)")
            .bind(ws).bind(acct).bind(workspace_scope).bind(recipient).bind(&ids).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(ids.len())
    }

    pub async fn notify_mail_event_batch(&self) {
        let store = UnifiedNotificationStore::new(self.pool.clone());
        let _ = store.job_queue().notify_due().await;
    }

    pub async fn upsert_archived_message(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        message_json: &serde_json::Value,
        observed_at: DateTime<Utc>,
    ) -> Result<Uuid, DbError> {
        let id: Uuid = sqlx::query_scalar("SELECT facai.gmail_upsert_message($1, $2, $3, $4)")
            .bind(workspace_id)
            .bind(account_id)
            .bind(message_json)
            .bind(observed_at)
            .fetch_one(&self.pool)
            .await?;
        Ok(id)
    }

    pub async fn upsert_archived_message_with_change(
        &self,
        ws: Uuid,
        acct: Uuid,
        message_json: &serde_json::Value,
        observed: DateTime<Utc>,
    ) -> Result<(Uuid, bool), DbError> {
        Ok(sqlx::query_as(
            "SELECT message_id,changed FROM facai.gmail_upsert_message_with_change($1,$2,$3,$4)",
        )
        .bind(ws)
        .bind(acct)
        .bind(message_json)
        .bind(observed)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn record_scan_seen(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        scan_generation: i64,
        external_ids: &[String],
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_record_scan_seen_guarded($1, $2, $3, $4, $5)")
                .bind(workspace_id)
                .bind(account_id)
                .bind(lease_token)
                .bind(scan_generation)
                .bind(external_ids)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn list_scan_unseen(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        scan_generation: i64,
        after_id: Option<&str>,
    ) -> Result<Vec<String>, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT external_id FROM facai.gmail_list_scan_unseen_guarded($1, $2, $3, $4, $5, 25)",
        )
        .bind(workspace_id)
        .bind(account_id)
        .bind(lease_token)
        .bind(scan_generation)
        .bind(after_id)
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn confirm_scan_absence(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        scan_generation: i64,
        external_id: &str,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.gmail_confirm_scan_absence($1, $2, $3, $4, $5)")
                .bind(workspace_id)
                .bind(account_id)
                .bind(lease_token)
                .bind(scan_generation)
                .bind(external_id)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn confirm_scan_absence_changed(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        scan_gen: i64,
        external_id: &str,
    ) -> Result<(bool, bool), DbError> {
        Ok(sqlx::query_as("SELECT accepted,changed FROM facai.gmail_confirm_scan_absence_with_change($1,$2,$3,$4,$5)")
            .bind(ws).bind(acct).bind(lease).bind(scan_gen).bind(external_id).fetch_one(&self.pool).await?)
    }

    pub async fn finish_scan(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        lease_token: Uuid,
        scan_generation: i64,
        next_history: u64,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar(
                "SELECT facai.gmail_finish_scan($1, $2, $3, $4, $5::numeric(20, 0))",
            )
            .bind(workspace_id)
            .bind(account_id)
            .bind(lease_token)
            .bind(scan_generation)
            .bind(next_history.to_string())
            .fetch_one(&self.pool)
            .await?,
        )
    }

    /// Return the database-clock instant immediately before a provider label
    /// read for an already active archive record. The guarded label write
    /// compares this instant with PostgreSQL's provider_observed_at and
    /// clock_timestamp(), so an independent app/DB clock cannot spuriously
    /// reject an otherwise current minimal snapshot.
    pub async fn active_archived_message_observation_start(
        &self,
        ws: Uuid,
        acct: Uuid,
        external_id: &str,
    ) -> Result<Option<DateTime<Utc>>, DbError> {
        Ok(sqlx::query_scalar::<_, Option<DateTime<Utc>>>(
            "SELECT CASE WHEN message_exists AND deleted_at IS NULL THEN clock_timestamp() END
             FROM facai.gmail_message_sync_snapshot($1,$2,$3)",
        )
        .bind(ws)
        .bind(acct)
        .bind(external_id)
        .fetch_optional(&self.pool)
        .await?
        .flatten())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn apply_label_snapshot_guarded(
        &self,
        ws: Uuid,
        acct: Uuid,
        lease: Uuid,
        external_id: &str,
        history_id: u64,
        request_started: DateTime<Utc>,
        label_ids: &[String],
    ) -> Result<String, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_apply_label_snapshot_guarded($1,$2,$3,$4,$5::numeric,$6,$7)",
        )
        .bind(ws)
        .bind(acct)
        .bind(lease)
        .bind(external_id)
        .bind(history_id.to_string())
        .bind(request_started)
        .bind(label_ids)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn mark_archived_message_deleted_with_lease(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
        external_id: &str,
        observed: DateTime<Utc>,
        expected_lease: Uuid,
        history_id: u64,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.gmail_mark_message_deleted_with_lease($1, $2, $3, $4, $5, true, $6::numeric(20, 0))")
            .bind(workspace_id)
            .bind(account_id)
            .bind(external_id)
            .bind(observed)
            .bind(expected_lease)
            .bind(history_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn mark_archived_message_deleted_with_lease_changed(
        &self,
        ws: Uuid,
        acct: Uuid,
        ext_id: &str,
        observed: DateTime<Utc>,
        lease: Uuid,
        history_id: u64,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.gmail_mark_message_deleted_with_change($1,$2,$3,$4,$5,$6::numeric)",
        )
        .bind(ws)
        .bind(acct)
        .bind(ext_id)
        .bind(observed)
        .bind(lease)
        .bind(history_id.to_string())
        .fetch_one(&self.pool)
        .await?)
    }
}
