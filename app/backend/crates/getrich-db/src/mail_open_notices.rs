use crate::notifications::{NewNotificationEvent, UnifiedNotificationStore};
use crate::pool::DbError;
use uuid::Uuid;

pub struct MailOpen {
    pub job_id: Uuid,
    pub grant: String,
    pub thread: Option<Uuid>,
    pub subject: Option<String>,
    pub count: i32,
    pub recipient: Option<String>,
}

impl UnifiedNotificationStore {
    pub async fn enqueue_recent_mail_opens(
        &self,
        owner: &str,
        app: &str,
        build: impl Fn(MailOpen) -> NewNotificationEvent,
    ) -> Result<usize, DbError> {
        let mut tx = self.pool.begin().await?;
        type Row = (
            Uuid,
            String,
            Option<Uuid>,
            Option<String>,
            i32,
            Option<String>,
            chrono::DateTime<chrono::Utc>,
        );
        let rows: Vec<Row> = sqlx::query_as("SELECT * FROM facai.recent_mail_opens($1,$2)")
            .bind(owner)
            .bind(app)
            .fetch_all(&mut *tx)
            .await?;
        let mut queued = 0;
        for (job_id, grant, thread, subject, count, recipient, first_opened_at) in rows {
            let event = build(MailOpen {
                job_id,
                grant,
                thread,
                subject,
                count,
                recipient,
            });
            queued += usize::from(
                // Queueing delay must not restart the first-open freshness window.
                Self::enqueue_at(&mut tx, &event, Some(first_opened_at))
                    .await?
                    .is_some(),
            );
        }
        tx.commit().await?;
        Ok(queued)
    }
}
