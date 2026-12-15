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
    pub message_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub sender: Option<String>,
    pub subject: Option<String>,
    pub snippet: Option<String>,
    pub encrypted_subscription: String,
    pub quiet_now: bool,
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
        // Resolve the IANA time zone where the data already lives. A saved time zone
        // that can no longer be resolved suppresses delivery when quiet hours are on.
        let rows = sqlx::query(
            "SELECT c.*, CASE
                 WHEN NOT c.quiet OR c.quiet_start = c.quiet_end THEN false
                 WHEN z.name IS NULL THEN true
                 WHEN c.quiet_start < c.quiet_end THEN t.local_time >= c.quiet_start
                                                       AND t.local_time < c.quiet_end
                 ELSE t.local_time >= c.quiet_start OR t.local_time < c.quiet_end
             END AS quiet_now
             FROM facai.claim_local_mail_push_v2($1,$2,$3,$4,$5,$6) c
             LEFT JOIN LATERAL (
                 SELECT name FROM pg_catalog.pg_timezone_names
                 WHERE lower(name) = lower(c.time_zone) LIMIT 1
             ) z ON c.quiet AND c.quiet_start <> c.quiet_end
             CROSS JOIN LATERAL (
                 SELECT to_char(now() AT TIME ZONE z.name,'HH24:MI') AS local_time
             ) t",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(local_account_id)
        .bind(folder)
        .bind(lease_id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|r| {
                Ok(ClaimedPushDelivery {
                    device: r.try_get("device")?,
                    ws: r.try_get("ws")?,
                    message_id: r.try_get("message_id")?,
                    thread_id: r.try_get("thread_id")?,
                    sender: r.try_get("sender")?,
                    subject: r.try_get("subject")?,
                    snippet: r.try_get("snippet")?,
                    encrypted_subscription: r.try_get("encrypted_subscription")?,
                    quiet_now: r.try_get("quiet_now")?,
                    preview: r.try_get("preview")?,
                })
            })
            .collect()
    }

    pub async fn finish_delivery(
        &self,
        device: Uuid,
        ws: Uuid,
        message_id: Uuid,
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
