use sqlx::PgPool;

#[derive(Clone)]
pub struct DesktopSessionStore(PgPool);

impl DesktopSessionStore {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn register(&self, digest: &str, email: &str) -> Result<(), sqlx::Error> {
        let mut tx = self.0.begin().await?;
        sqlx::query("DELETE FROM facai.desktop_device_sessions WHERE expires_at <= now()")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO facai.desktop_device_sessions (token_digest, email) VALUES ($1, $2)",
        )
        .bind(digest)
        .bind(email)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn renew(&self, digest: &str) -> Result<Option<String>, sqlx::Error> {
        sqlx::query_scalar(
            "UPDATE facai.desktop_device_sessions
             SET expires_at = LEAST(now() + interval '30 days', absolute_expires_at)
             WHERE token_digest = $1 AND expires_at > now()
             RETURNING email",
        )
        .bind(digest)
        .fetch_optional(&self.0)
        .await
    }

    pub async fn revoke(&self, digest: &str) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM facai.desktop_device_sessions WHERE token_digest = $1")
            .bind(digest)
            .execute(&self.0)
            .await?;
        Ok(())
    }
}
