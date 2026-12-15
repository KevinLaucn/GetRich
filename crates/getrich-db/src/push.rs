use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pool::DbError;

#[derive(Debug, Clone)]
pub struct StoredPushDevice {
    pub id: Uuid,
    pub encrypted_subscription: String,
    pub time_zone: String,
}

#[derive(Debug, Clone)]
pub struct ClaimedPushDelivery {
    pub device: Uuid,
    pub ws: Uuid,
    pub message_id: String,
    pub thread_id: Option<String>,
    pub sender: Option<String>,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub encrypted_subscription: String,
    pub time_zone: String,
    pub quiet: bool,
    pub quiet_start: String,
    pub quiet_end: String,
    pub preview: bool,
}

#[derive(Clone)]
pub struct MailPushStore {
    pool: PgPool,
}

impl MailPushStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn put_device(
        &self,
        subject: &str,
        device_id: Uuid,
        endpoint_digest: &str,
        encrypted_subscription: &str,
        time_zone: &str,
    ) -> Result<bool, DbError> {
        let row = sqlx::query("SELECT facai.put_local_mail_push($1,$2,$3,$4,$5) AS saved")
            .bind(subject)
            .bind(device_id)
            .bind(endpoint_digest)
            .bind(encrypted_subscription)
            .bind(time_zone)
            .fetch_one(&self.pool)
            .await?;
        Ok(row.try_get::<Option<bool>, _>("saved").ok().flatten() == Some(true))
    }

    pub async fn remove_device(&self, subject: &str, device_id: Uuid) -> Result<(), DbError> {
        sqlx::query("SELECT facai.remove_local_mail_push($1,$2)")
            .bind(subject)
            .bind(device_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn read_device(
        &self,
        subject: &str,
        device_id: Uuid,
    ) -> Result<Option<StoredPushDevice>, DbError> {
        let row = sqlx::query("SELECT * FROM facai.read_my_local_mail_push($1,$2)")
            .bind(subject)
            .bind(device_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| StoredPushDevice {
            id: r.get("id"),
            encrypted_subscription: r.get("encrypted_subscription"),
            time_zone: r.get("time_zone"),
        }))
    }

    pub async fn list_scopes(&self) -> Result<Vec<String>, DbError> {
        let rows = sqlx::query("SELECT * FROM facai.local_mail_push_scopes()")
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .filter_map(|r| r.try_get::<String, _>("scope").ok())
            .collect())
    }

    pub async fn prune(&self) -> Result<(), DbError> {
        sqlx::query("SELECT facai.prune_local_mail_push()")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn claim_deliveries(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        local_account_id: &str,
        folder: &str,
        lease_id: Uuid,
    ) -> Result<Vec<ClaimedPushDelivery>, DbError> {
        let rows = sqlx::query("SELECT * FROM facai.claim_local_mail_push_v2($1,$2,$3,$4,$5,$6)")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(local_account_id)
            .bind(folder)
            .bind(lease_id)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows
            .into_iter()
            .map(|r| ClaimedPushDelivery {
                device: r.get("device"),
                ws: r.get("ws"),
                message_id: r.get("message_id"),
                thread_id: r.try_get("thread_id").ok().flatten(),
                sender: r.try_get("sender").ok().flatten(),
                subject: r.try_get("subject").ok().flatten(),
                snippet: r.try_get("snippet").ok().flatten(),
                encrypted_subscription: r.get("encrypted_subscription"),
                time_zone: r.get("time_zone"),
                quiet: r
                    .try_get::<Option<bool>, _>("quiet")
                    .ok()
                    .flatten()
                    .unwrap_or(false),
                quiet_start: r
                    .try_get::<Option<String>, _>("quiet_start")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "22:00".to_string()),
                quiet_end: r
                    .try_get::<Option<String>, _>("quiet_end")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "08:00".to_string()),
                preview: r
                    .try_get::<Option<bool>, _>("preview")
                    .ok()
                    .flatten()
                    .unwrap_or(false),
            })
            .collect())
    }

    pub async fn finish_delivery(
        &self,
        device: Uuid,
        ws: Uuid,
        message_id: &str,
        lease: Uuid,
        result: &str,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.finish_local_mail_push($1,$2,$3,$4,$5)")
            .bind(device)
            .bind(ws)
            .bind(message_id)
            .bind(lease)
            .bind(result)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
