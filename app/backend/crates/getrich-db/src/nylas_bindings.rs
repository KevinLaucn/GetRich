use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use crate::pool::{DbError, is_pg_undefined_or_permission};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredNylasAccount {
    pub id: String,
    pub email: Option<String>,
    pub provider: Option<String>,
    pub sender_name: Option<String>,
    pub signature_html: Option<String>,
    pub reply_to: Option<String>,
    pub aliases: Option<Vec<String>>,
    pub default_new_signature: Option<bool>,
    pub default_reply_signature: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct StoredSenderDefaults {
    pub sender_name: String,
    pub reply_to: String,
    pub aliases: Vec<String>,
    pub default_new_signature: bool,
    pub default_reply_signature: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedThreadRef {
    pub grant_ref: String,
    pub external_id: String,
}

#[derive(Clone)]
pub struct PostgresNylasStore {
    pool: PgPool,
    application_id: String,
    region: String,
    revision: String,
    include_signatures: bool,
}

impl PostgresNylasStore {
    pub fn new(
        pool: PgPool,
        application_id: impl Into<String>,
        region: impl Into<String>,
        api_key: &str,
        include_signatures: bool,
    ) -> Self {
        let application_id = application_id.into();
        let region = region.into();
        let credentials_json = serde_json::json!({
            "applicationId": application_id,
            "region": region,
            "apiKey": api_key,
        })
        .to_string();
        let revision = hex::encode(Sha256::digest(credentials_json.as_bytes()));
        Self {
            pool,
            application_id,
            region,
            revision,
            include_signatures,
        }
    }

    pub fn application_id(&self) -> &str {
        &self.application_id
    }

    pub fn region(&self) -> &str {
        &self.region
    }

    pub fn revision(&self) -> &str {
        &self.revision
    }

    pub async fn list_accounts(&self) -> Result<Vec<StoredNylasAccount>, DbError> {
        const BASIC_ACCOUNTS: &str = r#"SELECT id, email, provider, "senderName" AS sender_name,
               NULL::text AS signature_html, NULL::text AS reply_to, NULL::text[] AS aliases,
               NULL::boolean AS default_new_signature, NULL::boolean AS default_reply_signature
               FROM facai.list_local_nylas_mail_accounts($1,$2)"#;
        let queries = if self.include_signatures {
            vec![
                r#"SELECT id, email, provider, "senderName" AS sender_name,
                   "signatureHtml" AS signature_html, "replyTo" AS reply_to, aliases,
                   "defaultNewSignature" AS default_new_signature,
                   "defaultReplySignature" AS default_reply_signature
                   FROM facai.list_local_nylas_mailbox_settings_accounts($1,$2)"#,
                r#"SELECT id, email, provider, "senderName" AS sender_name,
                   "signatureHtml" AS signature_html, NULL::text AS reply_to, NULL::text[] AS aliases,
                   NULL::boolean AS default_new_signature, NULL::boolean AS default_reply_signature
                   FROM facai.list_local_nylas_signature_accounts($1,$2)"#,
                BASIC_ACCOUNTS,
            ]
        } else {
            vec![BASIC_ACCOUNTS]
        };

        let mut last_err = None;
        for sql in queries {
            match sqlx::query(sql)
                .bind(&self.application_id)
                .bind(&self.region)
                .fetch_all(&self.pool)
                .await
            {
                Ok(rows) => {
                    return Ok(rows
                        .into_iter()
                        .map(|row| {
                            Ok::<_, sqlx::Error>(StoredNylasAccount {
                                id: row.try_get("id")?,
                                email: row.try_get("email")?,
                                provider: row.try_get("provider")?,
                                sender_name: row.try_get("sender_name")?,
                                signature_html: row.try_get("signature_html")?,
                                reply_to: row.try_get("reply_to")?,
                                aliases: row.try_get("aliases")?,
                                default_new_signature: row.try_get("default_new_signature")?,
                                default_reply_signature: row.try_get("default_reply_signature")?,
                            })
                        })
                        .collect::<Result<Vec<_>, _>>()?);
                }
                Err(err) if is_pg_undefined_or_permission(&err) => {
                    last_err = Some(err);
                    continue;
                }
                Err(err) => return Err(DbError::Sqlx(err)),
            }
        }
        Err(DbError::Sqlx(last_err.unwrap()))
    }

    pub async fn bind_account(
        &self,
        id: &str,
        email: Option<&str>,
        provider: Option<&str>,
        expected_revision: &str,
    ) -> Result<(), DbError> {
        if expected_revision != self.revision {
            return Err(DbError::InvalidInput("Configuration changed.".to_string()));
        }
        sqlx::query("SELECT facai.upsert_local_nylas_binding($1,$2,$3,$4,$5)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(id)
            .bind(email)
            .bind(provider)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn lock_disconnect(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: &str,
        email: &str,
    ) -> Result<Option<bool>, DbError> {
        let row = sqlx::query("SELECT * FROM facai.lock_local_nylas_disconnect($1,$2,$3,$4)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(grant)
            .bind(email)
            .fetch_optional(&mut **tx)
            .await?;

        Ok(row.map(|r| r.try_get::<bool, _>("disconnected").unwrap_or(false)))
    }

    pub async fn finish_disconnect(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: &str,
        email: &str,
    ) -> Result<bool, DbError> {
        let row =
            sqlx::query("SELECT facai.finish_local_nylas_disconnect($1,$2,$3,$4) AS disconnected")
                .bind(&self.application_id)
                .bind(&self.region)
                .bind(grant)
                .bind(email)
                .fetch_one(&mut **tx)
                .await?;

        Ok(row.try_get::<bool, _>("disconnected").unwrap_or(false))
    }

    pub async fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn claim_draft_create(&self, scope: &str, local_id: Uuid) -> Result<bool, DbError> {
        let result = sqlx::query(
            "INSERT INTO facai.mail_draft_create_claims(mailbox_scope, local_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        )
        .bind(scope)
        .bind(local_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    pub async fn set_mailbox_signature(
        &self,
        grant: &str,
        signature_html: &str,
    ) -> Result<Option<String>, DbError> {
        let row = sqlx::query("SELECT facai.set_local_mailbox_signature($1,$2,$3,$4) AS signature")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(grant)
            .bind(signature_html)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|r| r.try_get("signature").ok().flatten()))
    }

    pub async fn set_sender_name(
        &self,
        grant: &str,
        sender_name: &str,
    ) -> Result<Option<String>, DbError> {
        let row = sqlx::query("SELECT facai.set_local_mail_sender_name($1,$2,$3,$4) AS name")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(grant)
            .bind(sender_name)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|r| r.try_get("name").ok().flatten()))
    }

    pub async fn patch_mailbox_sender_profile(
        &self,
        grant: &str,
        reply_to: Option<&str>,
        aliases: Option<&[String]>,
        default_new_signature: Option<bool>,
        default_reply_signature: Option<bool>,
        sender_name: Option<&str>,
    ) -> Result<Option<StoredSenderDefaults>, DbError> {
        let aliases_vec: Option<Vec<String>> = aliases.map(|a| a.to_vec());
        let row = sqlx::query(
            "SELECT * FROM facai.patch_local_mailbox_sender_profile($1,$2,$3,$4,$5,$6,$7,$8)",
        )
        .bind(&self.application_id)
        .bind(&self.region)
        .bind(grant)
        .bind(reply_to)
        .bind(aliases_vec)
        .bind(default_new_signature)
        .bind(default_reply_signature)
        .bind(sender_name)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|r| {
            Ok(StoredSenderDefaults {
                sender_name: r.try_get("senderName")?,
                reply_to: r.try_get("replyTo")?,
                aliases: r.try_get("aliases")?,
                default_new_signature: r.try_get("defaultNewSignature")?,
                default_reply_signature: r.try_get("defaultReplySignature")?,
            })
        })
        .transpose()
    }

    pub async fn index_threads(
        &self,
        grant: &str,
        provider_threads: &[String],
    ) -> Result<HashMap<String, String>, DbError> {
        if provider_threads.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = sqlx::query(
            "SELECT external_id, local_id FROM facai.index_local_nylas_threads($1,$2,$3,$4)",
        )
        .bind(&self.application_id)
        .bind(&self.region)
        .bind(grant)
        .bind(provider_threads)
        .fetch_all(&self.pool)
        .await?;

        let mut map = HashMap::with_capacity(rows.len());
        for row in rows {
            let ext: String = row.try_get("external_id")?;
            let loc: Uuid = row.try_get("local_id")?;
            map.insert(ext, loc.to_string());
        }
        Ok(map)
    }

    pub async fn resolve_thread(
        &self,
        local_id: &str,
    ) -> Result<Option<ResolvedThreadRef>, DbError> {
        let Ok(thread_uuid) = Uuid::parse_str(local_id) else {
            return Ok(None);
        };
        let row = sqlx::query(
            "SELECT grant_ref, external_id FROM facai.resolve_local_nylas_thread($1,$2,$3)",
        )
        .bind(&self.application_id)
        .bind(&self.region)
        .bind(thread_uuid)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| ResolvedThreadRef {
            grant_ref: r.get("grant_ref"),
            external_id: r.get("external_id"),
        }))
    }
}
