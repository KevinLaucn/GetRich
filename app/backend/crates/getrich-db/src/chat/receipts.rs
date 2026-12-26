use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone)]
pub struct ChatWebhookReceiptStore {
    pool: PgPool,
}

impl ChatWebhookReceiptStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// 记录跨 Provider 的 Webhook 幂等回执。
    /// 返回 `Ok(true)` 表示首次接收，`Ok(false)` 表示重复投递应安全跳过。
    pub async fn record_idempotent(
        &self,
        provider: &str,
        hook_generation: Uuid,
        event_id: &str,
        account_id: Option<&str>,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let result = Self::record_idempotent_within_tx(
            &mut tx,
            provider,
            hook_generation,
            event_id,
            account_id,
        )
        .await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn record_idempotent_within_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        provider: &str,
        hook_generation: Uuid,
        event_id: &str,
        account_id: Option<&str>,
    ) -> Result<bool, sqlx::Error> {
        let res = sqlx::query(
            "INSERT INTO facai.chat_webhook_receipts (provider, hook_generation, event_id, account_id)
             VALUES ($1, $2, $3, COALESCE($4, ''))
             ON CONFLICT (provider, hook_generation, account_id, event_id) DO NOTHING",
        )
        .bind(provider)
        .bind(hook_generation)
        .bind(event_id)
        .bind(account_id)
        .execute(&mut **tx)
        .await?;
        Ok(res.rows_affected() > 0)
    }
}
