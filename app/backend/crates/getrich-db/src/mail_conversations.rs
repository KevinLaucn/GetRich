use chrono::DateTime;
use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pool::DbError;

#[derive(Clone)]
pub struct MailConversationStore {
    pool: PgPool,
}

#[derive(Debug, Clone)]
pub struct ResolvedConversationTarget {
    pub conversation_id: Option<Uuid>,
    pub thread_id: Option<Uuid>,
    pub provider_thread_id: Option<String>,
}

impl MailConversationStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    async fn compatible(
        &self,
        query: sqlx::query::Query<'_, sqlx::Postgres, sqlx::postgres::PgArguments>,
    ) -> Result<Option<Value>, DbError> {
        match query.fetch_optional(&self.pool).await {
            Ok(Some(row)) => Ok(row.try_get::<Option<Value>, _>("value").ok().flatten()),
            Ok(None) => Ok(None),
            Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("42501") => {
                Ok(None)
            }
            Err(err) => Err(DbError::Sqlx(err)),
        }
    }

    pub async fn resolve_target(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        target_ref: &str,
    ) -> Result<Option<ResolvedConversationTarget>, DbError> {
        let row = sqlx::query(
            "SELECT conversation_id, thread_id, provider_thread_id
             FROM facai.resolve_local_mail_conversation_target($1, $2, $3, $4)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(target_ref)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| ResolvedConversationTarget {
            conversation_id: r.try_get("conversation_id").ok().flatten(),
            thread_id: r.try_get("thread_id").ok().flatten(),
            provider_thread_id: r.try_get("provider_thread_id").ok().flatten(),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_conversations(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        view: &str,
        search_text: Option<&str>,
        before_sort_at: Option<i64>,
        before_local_id: Option<&str>,
    ) -> Result<Option<Value>, DbError> {
        let before_at = before_sort_at
            .map(|ms| {
                DateTime::from_timestamp_millis(ms)
                    .ok_or_else(|| DbError::InvalidInput("Invalid cursor timestamp".to_string()))
            })
            .transpose()?;
        let before_id = before_local_id
            .map(|raw| {
                Uuid::parse_str(raw)
                    .map_err(|_| DbError::InvalidInput("Invalid cursor identity".to_string()))
            })
            .transpose()?;
        if view == "inbox" && search_text.is_none_or(|text| text.trim_matches(' ').is_empty()) {
            let q = sqlx::query("SELECT facai.list_local_mail_inbox($1,$2,$3,$4,$5) AS value")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .bind(before_at)
                .bind(before_id);
            return self.compatible(q).await;
        }
        let q = sqlx::query(
            "SELECT facai.list_local_mail_conversations($1,$2,$3,$4,$5,$6,$7) AS value",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(view)
        .bind(search_text)
        .bind(before_at)
        .bind(before_id);
        self.compatible(q).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn read_conversation_page(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        target_ref: &str,
        before_sort_at: Option<i64>,
        before_local_id: Option<&str>,
        scope_mode: &str,
    ) -> Result<Option<Value>, DbError> {
        let before_at = before_sort_at
            .map(|ms| {
                DateTime::from_timestamp_millis(ms)
                    .ok_or_else(|| DbError::InvalidInput("Invalid cursor timestamp".to_string()))
            })
            .transpose()?;
        let before_id = before_local_id
            .map(|raw| {
                Uuid::parse_str(raw)
                    .map_err(|_| DbError::InvalidInput("Invalid cursor identity".to_string()))
            })
            .transpose()?;
        let q = sqlx::query(
            "SELECT facai.read_local_mail_conversation_page($1,$2,$3,$4,$5,$6,$7) AS value",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(target_ref)
        .bind(before_at)
        .bind(before_id)
        .bind(scope_mode);
        self.compatible(q).await
    }

    pub async fn get_meta(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        target_ref: &str,
    ) -> Result<Option<Value>, DbError> {
        let q = sqlx::query("SELECT facai.get_local_mail_conversation_meta($1,$2,$3,$4) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(target_ref);
        self.compatible(q).await
    }

    pub async fn merge(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        targets: &[String],
        actor_user_id: Option<Uuid>,
        preferred_conversation_id: Option<Uuid>,
    ) -> Result<Option<Value>, DbError> {
        let q =
            sqlx::query("SELECT facai.merge_local_mail_conversations($1,$2,$3,$4,$5,$6) AS value")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .bind(targets)
                .bind(actor_user_id)
                .bind(preferred_conversation_id);
        self.compatible(q).await
    }

    pub async fn unlink_thread(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        conversation_id: Uuid,
        thread_id: Uuid,
        actor_user_id: Option<Uuid>,
    ) -> Result<Option<Value>, DbError> {
        let q = sqlx::query("SELECT facai.unlink_local_mail_thread($1,$2,$3,$4,$5,$6) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(conversation_id)
            .bind(thread_id)
            .bind(actor_user_id);
        self.compatible(q).await
    }

    pub async fn split_conversation(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        conversation_id: Uuid,
        actor_user_id: Option<Uuid>,
    ) -> Result<Option<Value>, DbError> {
        let q = sqlx::query("SELECT facai.split_local_mail_conversation($1,$2,$3,$4,$5) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(conversation_id)
            .bind(actor_user_id);
        self.compatible(q).await
    }

    pub async fn rename_conversation(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        conversation_id: Uuid,
        custom_subject: Option<&str>,
    ) -> Result<Option<Value>, DbError> {
        let q = sqlx::query("SELECT facai.rename_local_mail_conversation($1,$2,$3,$4,$5) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(conversation_id)
            .bind(custom_subject);
        self.compatible(q).await
    }

    pub async fn search_for_merge(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        query_text: Option<&str>,
        exclude_ref: Option<&str>,
        limit: i32,
    ) -> Result<Option<Value>, DbError> {
        let q = sqlx::query(
            "SELECT facai.search_local_mail_threads_for_merge($1,$2,$3,$4,$5,$6) AS value",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(query_text)
        .bind(exclude_ref)
        .bind(limit);
        self.compatible(q).await
    }

    pub async fn record_send_intent(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        request_key: &str,
        source_thread_ref: &str,
        source_message_ref: Option<&str>,
    ) -> Result<Option<Uuid>, DbError> {
        let row = sqlx::query_scalar::<_, Option<Uuid>>(
            "SELECT facai.record_mail_send_intent($1,$2,$3,$4,$5,$6)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(request_key)
        .bind(source_thread_ref)
        .bind(source_message_ref)
        .fetch_optional(&self.pool)
        .await;
        match row {
            Ok(val) => Ok(val.flatten()),
            Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("42501") => {
                Ok(None)
            }
            Err(err) => Err(DbError::Sqlx(err)),
        }
    }

    pub async fn cancel_send_intent(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        request_key: &str,
    ) -> Result<(), DbError> {
        let _ = sqlx::query("SELECT facai.cancel_mail_send_intent($1,$2,$3,$4)")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(request_key)
            .execute(&self.pool)
            .await;
        Ok(())
    }

    pub async fn complete_send_link(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        request_key: &str,
        sent_provider_message_id: &str,
        sent_provider_thread_id: Option<&str>,
    ) -> Result<Option<Uuid>, DbError> {
        let row = sqlx::query_scalar::<_, Option<Uuid>>(
            "SELECT facai.complete_mail_send_link($1,$2,$3,$4,$5,$6)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(request_key)
        .bind(sent_provider_message_id)
        .bind(sent_provider_thread_id)
        .fetch_optional(&self.pool)
        .await;
        match row {
            Ok(val) => Ok(val.flatten()),
            Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("42501") => {
                Ok(None)
            }
            Err(err) => Err(DbError::Sqlx(err)),
        }
    }

    pub async fn reconcile_pending_links(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
    ) -> Result<i32, DbError> {
        let row =
            sqlx::query_scalar::<_, i32>("SELECT facai.reconcile_pending_mail_links($1,$2,$3)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .fetch_optional(&self.pool)
                .await;
        match row {
            Ok(Some(cnt)) => Ok(cnt),
            Ok(None) => Ok(0),
            Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("42501") => {
                Ok(0)
            }
            Err(err) => Err(DbError::Sqlx(err)),
        }
    }
}
