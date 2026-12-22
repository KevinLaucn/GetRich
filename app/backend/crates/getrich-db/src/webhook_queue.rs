use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pool::DbError;

#[derive(Debug, Clone)]
pub struct ClaimedWebhookJob {
    pub id: Uuid,
    pub grant_ref: String,
    pub email: Option<String>,
    pub received_at: DateTime<Utc>,
    pub message_ref: Option<String>,
    pub event_kind: String,
    pub attempts: i32,
}

#[derive(Clone)]
pub struct NylasWebhookQueue {
    pool: PgPool,
    application_id: String,
    region: String,
}

impl NylasWebhookQueue {
    pub fn new(pool: PgPool, application_id: impl Into<String>, region: impl Into<String>) -> Self {
        Self {
            pool,
            application_id: application_id.into(),
            region: region.into(),
        }
    }

    pub async fn enqueue(
        &self,
        grant: &str,
        digest: &str,
        message: Option<&str>,
        kind: &str,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.enqueue_nylas_webhook($1,$2,$3,$4,$5,$6)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(grant)
            .bind(digest)
            .bind(message)
            .bind(kind)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn claim(&self, token: Uuid) -> Result<Option<ClaimedWebhookJob>, DbError> {
        let row = sqlx::query("SELECT * FROM facai.claim_nylas_webhook($1,$2,$3)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(token)
            .fetch_optional(&self.pool)
            .await?;

        Ok(row.map(|r| ClaimedWebhookJob {
            id: r.get("id"),
            grant_ref: r.get("grant_ref"),
            email: r.try_get("email").ok().flatten(),
            received_at: r.get("received_at"),
            message_ref: r.try_get("message_ref").ok().flatten(),
            event_kind: r.get("kind"),
            attempts: r.try_get("attempts").unwrap_or(1),
        }))
    }

    pub async fn record_hard_bounce(
        &self,
        grant: &str,
        event_digest: &str,
        origin_id: &str,
        smtp_code: i16,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.record_nylas_hard_bounce($1,$2,$3,$4,$5,$6)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(grant)
            .bind(event_digest)
            .bind(origin_id)
            .bind(smtp_code)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn finish(
        &self,
        id: Uuid,
        token: Uuid,
        retry_at: Option<DateTime<Utc>>,
        error: Option<&str>,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.finish_nylas_webhook($1,$2,$3,$4)")
            .bind(id)
            .bind(token)
            .bind(retry_at)
            .bind(error)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn finish_rate_limited(
        &self,
        id: Uuid,
        token: Uuid,
        retry_at: Option<DateTime<Utc>>,
        cooldown_at: DateTime<Utc>,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.finish_nylas_webhook_rate_limited($1,$2,$3,$4,$5,$6)")
            .bind(&self.application_id)
            .bind(&self.region)
            .bind(id)
            .bind(token)
            .bind(retry_at)
            .bind(cooldown_at)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn prune(&self) -> Result<(), DbError> {
        sqlx::query("SELECT facai.prune_nylas_webhook_jobs($1,$2)")
            .bind(&self.application_id)
            .bind(&self.region)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
