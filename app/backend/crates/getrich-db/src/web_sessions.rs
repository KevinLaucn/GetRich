use chrono::{DateTime, Utc};
use sqlx::PgPool;

pub struct WebSessionStore {
    pool: PgPool,
    scope: String,
}

impl WebSessionStore {
    pub fn new(pool: PgPool, scope: String) -> Self {
        Self { pool, scope }
    }

    pub fn scope(&self) -> &str {
        &self.scope
    }

    pub async fn replace(
        &self,
        old_digest: Option<&str>,
        digest: &str,
        email: &str,
        expires_at: DateTime<Utc>,
        limit: i64,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        // Logins in one scope rotate and trim sessions atomically, even across App processes.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7389))")
            .bind(&self.scope)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "DELETE FROM facai.web_account_sessions WHERE session_scope = $1
             AND (expires_at <= now() OR token_digest = $2)",
        )
        .bind(&self.scope)
        .bind(old_digest)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO facai.web_account_sessions (session_scope, token_digest, email, expires_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&self.scope)
        .bind(digest)
        .bind(email)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM facai.web_account_sessions WHERE session_scope = $1 AND token_digest IN (
               SELECT token_digest FROM facai.web_account_sessions WHERE session_scope = $1
               ORDER BY issued_at DESC, token_digest DESC OFFSET $2
             )",
        )
        .bind(&self.scope)
        .bind(limit)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn read(&self, digest: &str) -> Result<Option<(String, DateTime<Utc>)>, sqlx::Error> {
        sqlx::query_as(
            "SELECT email, expires_at FROM facai.web_account_sessions
             WHERE session_scope = $1 AND token_digest = $2 AND expires_at > now()",
        )
        .bind(&self.scope)
        .bind(digest)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn revoke(&self, digest: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "DELETE FROM facai.web_account_sessions WHERE session_scope = $1 AND token_digest = $2",
        )
        .bind(&self.scope)
        .bind(digest)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
