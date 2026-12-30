use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use crate::pool::DbError;

#[derive(Clone)]
pub struct MailArchiveStore {
    pool: PgPool,
}

pub struct MailListMetadata {
    pub members: Vec<Uuid>,
    pub message_id: Option<Uuid>,
    pub opened_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MailArchiveBodyFill {
    Available,
    NotArchived,
    Protected,
}

impl MailArchiveStore {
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
            // Only ignore insufficient_privilege (42501); never swallow 42883
            // (undefined_function / signature mismatch) so SQL drift surfaces immediately.
            Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("42501") => {
                Ok(None)
            }
            Err(err) => Err(DbError::Sqlx(err)),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn desktop_sync_batch(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        since_at: Option<DateTime<Utc>>,
        updated_after: Option<DateTime<Utc>>,
        cursor_ts: Option<DateTime<Utc>>,
        cursor_id: Option<&str>,
        batch_limit: i32,
    ) -> Result<Option<Value>, DbError> {
        let parsed_cursor_id = cursor_id
            .map(|raw| {
                Uuid::parse_str(raw)
                    .map_err(|_| DbError::InvalidInput("Invalid cursor identity".to_string()))
            })
            .transpose()?;
        let q = sqlx::query(
            "SELECT facai.list_desktop_mail_sync_batch($1,$2,$3,$4,$5,$6,$7,$8) AS value",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(since_at)
        .bind(updated_after)
        .bind(cursor_ts)
        .bind(parsed_cursor_id)
        .bind(batch_limit);
        self.compatible(q).await
    }

    pub async fn inbox_conversation_total(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
    ) -> Result<Option<u64>, DbError> {
        let count: Option<i64> =
            sqlx::query_scalar("SELECT facai.local_mail_inbox_conversation_total($1,$2,$3)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .fetch_one(&self.pool)
                .await?;
        Ok(count.and_then(|value| u64::try_from(value).ok()))
    }

    pub async fn inbox_unread_count(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
    ) -> Result<Option<u64>, DbError> {
        let count: Option<i64> =
            sqlx::query_scalar("SELECT facai.local_mail_inbox_unread_count($1,$2,$3)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .fetch_one(&self.pool)
                .await?;
        Ok(count.and_then(|value| u64::try_from(value).ok()))
    }

    pub async fn sidebar_conversation_counts(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
    ) -> Result<(Option<u64>, Option<u64>, Option<u64>, Option<u64>), DbError> {
        let counts: (Option<i64>, Option<i64>, Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT all_count, important_count, junk_unread_count, trash_unread_count
             FROM facai.local_mail_sidebar_counts($1,$2,$3)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .fetch_optional(&self.pool)
        .await?
        .unwrap_or_default();
        Ok((
            counts.0.and_then(|v| u64::try_from(v).ok()),
            counts.1.and_then(|v| u64::try_from(v).ok()),
            counts.2.and_then(|v| u64::try_from(v).ok()),
            counts.3.and_then(|v| u64::try_from(v).ok()),
        ))
    }

    pub async fn status(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
    ) -> Result<Value, DbError> {
        let row = sqlx::query("SELECT facai.status_local_mail_archive($1,$2,$3) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row
            .and_then(|r| r.try_get::<Option<Value>, _>("value").ok().flatten())
            .unwrap_or_else(|| Value::Object(Map::new())))
    }

    pub async fn health_summary(&self, app_id: &str, region: &str) -> Result<Value, DbError> {
        let row = sqlx::query("SELECT facai.read_local_mail_health_summary($1,$2) AS value")
            .bind(app_id)
            .bind(region)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row
            .and_then(|r| r.try_get::<Option<Value>, _>("value").ok().flatten())
            .unwrap_or_else(|| Value::Object(Map::new())))
    }

    pub async fn has_overdue_webhooks(&self, app_id: &str, region: &str) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.has_overdue_mail_sync($1,$2)")
                .bind(app_id)
                .bind(region)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub async fn resolve_gmail_action_threads(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        target_ref: &str,
        target_is_uuid: bool,
    ) -> Result<Vec<ResolvedGmailActionMember>, DbError> {
        let rows = sqlx::query(
            "SELECT thread_id, external_thread_id, message_id, external_message_id, folder, unread, starred, label_ids
             FROM facai.resolve_gmail_action_threads($1, $2, $3, $4, $5)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(target_ref)
        .bind(target_is_uuid)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let labels_val: Option<Value> = r.try_get("label_ids").ok();
                let label_ids = labels_val
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                ResolvedGmailActionMember {
                    thread_id: r.get("thread_id"),
                    external_thread_id: r.get("external_thread_id"),
                    message_id: r.try_get("message_id").ok(),
                    external_message_id: r.try_get("external_message_id").ok(),
                    folder: r.try_get("folder").ok(),
                    unread: r.try_get("unread").unwrap_or(false),
                    starred: r.try_get("starred").unwrap_or(false),
                    label_ids,
                }
            })
            .collect())
    }

    /// Workflow state is local; provider labels remain authoritative and unchanged.
    pub async fn set_gmail_workflow_archive(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        ext_message_ids: &[String],
        archived: bool,
        auth_generation: i32,
    ) -> Result<bool, DbError> {
        Ok(
            sqlx::query_scalar("SELECT facai.set_gmail_workflow_archive($1, $2, $3, $4, $5, $6)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .bind(ext_message_ids)
                .bind(archived)
                .bind(auth_generation)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// The parent send's admission time fences later manual workflow actions.
    pub async fn set_gmail_workflow_archive_after_send(
        &self,
        app_id: &str,
        grant_id: &str,
        ext_message_ids: &[String],
        auth_generation: i32,
        send_job_id: Uuid,
    ) -> Result<bool, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT facai.set_gmail_workflow_archive($1, 'google', $2, $3, true, $4, $5)",
        )
        .bind(app_id)
        .bind(grant_id)
        .bind(ext_message_ids)
        .bind(auth_generation)
        .bind(send_job_id)
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn patch_gmail_message_labels(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        ext_message_ids: &[String],
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<(), DbError> {
        if ext_message_ids.is_empty() {
            return Ok(());
        }
        let add: Vec<String> = add_labels.iter().map(|s| (*s).to_string()).collect();
        let rem: Vec<String> = remove_labels.iter().map(|s| (*s).to_string()).collect();
        sqlx::query("SELECT facai.patch_gmail_message_labels($1, $2, $3, $4, $5, $6)")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(ext_message_ids)
            .bind(&add)
            .bind(&rem)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_gmail_delivery_failure(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        orig_rfc_message_id: &str,
        dsn_gmail_message_id: &str,
        event_digest: &str,
        smtp_code: i16,
        failure_kind: &str,
        action: Option<&str>,
        dsn_status: Option<&str>,
        final_recipient: Option<&str>,
        reported_at: chrono::DateTime<chrono::Utc>,
    ) -> Result<bool, DbError> {
        let recorded: bool = sqlx::query_scalar(
            "SELECT facai.record_gmail_delivery_failure($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(orig_rfc_message_id)
        .bind(dsn_gmail_message_id)
        .bind(event_digest)
        .bind(smtp_code)
        .bind(failure_kind)
        .bind(action)
        .bind(dsn_status)
        .bind(final_recipient)
        .bind(reported_at)
        .fetch_one(&self.pool)
        .await?;
        Ok(recorded)
    }

    pub async fn resolve_message_id(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        thread_id: &str,
        message_id: Uuid,
    ) -> Result<Option<String>, DbError> {
        let provider_id =
            sqlx::query_scalar("SELECT facai.resolve_local_mail_message($1,$2,$3,$4,$5)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .bind(thread_id)
                .bind(message_id)
                .fetch_one(&self.pool)
                .await?;
        Ok(provider_id)
    }

    pub async fn read_message(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        thread_id: &str,
        msg_id: &str,
    ) -> Result<Option<Value>, DbError> {
        let row = sqlx::query("SELECT facai.read_local_mail_archive($1,$2,$3,$4,$5) AS value")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(thread_id)
            .bind(msg_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|r| r.try_get::<Option<Value>, _>("value").ok().flatten()))
    }

    /// 仅补齐已存在且未删除邮件的正文，不覆盖 folders、unread、starred 或 deleted_at。
    pub async fn write_message_body_only(
        &self,
        scope: (Uuid, Uuid, i32, &str, &str),
        thread_id: &str,
        msg_id: &str,
        observed: DateTime<Utc>,
        history_id: Option<u64>,
        body_html: &str,
    ) -> Result<MailArchiveBodyFill, DbError> {
        let outcome: String =
            sqlx::query_scalar("SELECT facai.gmail_fill_message_body_guarded($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric,$10)")
                .bind(scope.0)
                .bind(scope.1)
                .bind(scope.2)
                .bind(scope.3)
                .bind(scope.4)
                .bind(thread_id)
                .bind(msg_id)
                .bind(observed)
                .bind(history_id.map(|id| id.to_string()))
                .bind(body_html.replace('\0', ""))
                .fetch_one(&self.pool)
                .await?;
        match outcome.as_str() {
            "available" => Ok(MailArchiveBodyFill::Available),
            "not_archived" => Ok(MailArchiveBodyFill::NotArchived),
            "protected" => Ok(MailArchiveBodyFill::Protected),
            _ => Err(DbError::InvalidInput(
                "Unknown mail body fill outcome".into(),
            )),
        }
    }

    // Tracking & Pixel methods
    pub async fn prepare_receipt(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        digest: &str,
    ) -> Result<bool, DbError> {
        let row = sqlx::query("SELECT facai.prepare_local_mail_receipt($1,$2,$3,$4) AS ready")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(digest)
            .fetch_one(&self.pool)
            .await?;
        Ok(row.try_get::<bool, _>("ready").unwrap_or(false))
    }

    pub async fn confirm_receipt(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        digest: &str,
        msg_id: &str,
        thread_id: Option<&str>,
    ) -> Result<(), DbError> {
        sqlx::query("SELECT facai.confirm_local_mail_receipt($1,$2,$3,$4,$5,$6)")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(digest)
            .bind(msg_id)
            .bind(thread_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn list_receipts(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        refs: &[String],
        by_thread: bool,
    ) -> Result<HashMap<String, bool>, DbError> {
        if refs.is_empty() {
            return Ok(HashMap::new());
        }
        let rows =
            sqlx::query("SELECT ref, opened FROM facai.list_local_mail_receipts($1,$2,$3,$4,$5)")
                .bind(app_id)
                .bind(region)
                .bind(grant_id)
                .bind(refs)
                .bind(by_thread)
                .fetch_all(&self.pool)
                .await?;
        let mut out = HashMap::with_capacity(rows.len());
        for r in rows {
            let key: String = r.get("ref");
            let opened: bool = r.get("opened");
            out.insert(key, opened);
        }
        Ok(out)
    }

    pub async fn list_metadata(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        refs: &[String],
    ) -> Result<HashMap<String, MailListMetadata>, DbError> {
        let rows = sqlx::query("SELECT * FROM facai.mail_list_metadata($1,$2,$3,$4)")
            .bind(app_id)
            .bind(region)
            .bind(grant_id)
            .bind(refs)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                (
                    row.get("provider_ref"),
                    MailListMetadata {
                        members: row.get("members"),
                        message_id: row.get("message_id"),
                        opened_at: row.get("opened_at"),
                    },
                )
            })
            .collect())
    }

    pub async fn visible_receipts(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        ids: &[Uuid],
    ) -> Result<Vec<(Uuid, Option<DateTime<Utc>>)>, DbError> {
        Ok(sqlx::query_as(
            "SELECT message_id, opened_at FROM facai.visible_mail_receipts($1,$2,$3,$4)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(ids)
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn list_receipt_details(
        &self,
        app_id: &str,
        region: &str,
        grant_id: &str,
        refs: &[String],
        by_thread: bool,
    ) -> Result<HashMap<String, (bool, Option<DateTime<Utc>>)>, DbError> {
        if refs.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = match sqlx::query(
            "SELECT ref, opened, last_opened_at FROM facai.list_local_mail_receipt_details($1,$2,$3,$4,$5)",
        )
        .bind(app_id)
        .bind(region)
        .bind(grant_id)
        .bind(refs)
        .bind(by_thread)
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => rows,
            Err(err)
                if err
                    .as_database_error()
                    .is_some_and(|db_err| matches!(db_err.code().as_deref(), Some("42883" | "42703"))) =>
            {
                let fallback = self
                    .list_receipts(app_id, region, grant_id, refs, by_thread)
                    .await?;
                return Ok(fallback
                    .into_iter()
                    .map(|(key, opened)| (key, (opened, None)))
                    .collect());
            }
            Err(err) => return Err(err.into()),
        };
        let mut out = HashMap::with_capacity(rows.len());
        for r in rows {
            let key: String = r.get("ref");
            let opened: bool = r.get("opened");
            let last_opened_at: Option<DateTime<Utc>> = r.get("last_opened_at");
            out.insert(key, (opened, last_opened_at));
        }
        Ok(out)
    }

    pub async fn record_pixel(&self, digest: &str) -> Result<(), DbError> {
        sqlx::query("SELECT facai.record_mail_pixel($1)")
            .bind(digest)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

fn is_valid_id(val: Option<&str>) -> bool {
    matches!(val, Some(s) if !s.is_empty() && s.len() <= 1024 && !s.contains('\0'))
}

fn clean_text(val: Option<&Value>) -> Option<String> {
    val.and_then(|v| v.as_str()).map(|s| s.replace('\0', ""))
}

pub fn sanitize_archive_message_row(
    row: &Value,
    account_email: Option<&str>,
) -> Result<Value, DbError> {
    let msg_id = row.get("id").and_then(|v| v.as_str());
    let thread_id = row.get("thread_id").and_then(|v| v.as_str());
    if !is_valid_id(msg_id) || !is_valid_id(thread_id) {
        return Err(DbError::InvalidInput(
            "Invalid archived mail identity".to_string(),
        ));
    }

    let mut out = Map::new();
    let mut from_emails: Vec<String> = Vec::new();

    for role in ["from", "to", "cc", "bcc", "reply_to"] {
        if let Some(arr) = row.get(role).and_then(|v| v.as_array()) {
            let mapped: Vec<Value> = arr
                .iter()
                .map(|entry| {
                    let name = clean_text(entry.get("name"));
                    let email = clean_text(entry.get("email"));
                    if role == "from"
                        && let Some(ref e) = email
                    {
                        from_emails.push(e.to_lowercase());
                    }
                    let mut m = Map::new();
                    if let Some(n) = name {
                        m.insert("name".to_string(), Value::String(n));
                    }
                    if let Some(e) = email {
                        m.insert("email".to_string(), Value::String(e));
                    }
                    Value::Object(m)
                })
                .collect();
            out.insert(role.to_string(), Value::Array(mapped));
        }
    }

    if let Some(attachments) = row.get("attachments").and_then(|v| v.as_array()) {
        let mapped: Vec<Value> = attachments
            .iter()
            .filter(|entry| is_valid_id(entry.get("id").and_then(|v| v.as_str())))
            .map(|entry| {
                let mut m = Map::new();
                m.insert(
                    "id".to_string(),
                    Value::String(entry.get("id").unwrap().as_str().unwrap().to_string()),
                );
                if let Some(f) = clean_text(entry.get("filename")) {
                    m.insert("filename".to_string(), Value::String(f));
                }
                if let Some(ct) = clean_text(entry.get("content_type")) {
                    m.insert("content_type".to_string(), Value::String(ct));
                }
                if let Some(sz) = entry.get("size").and_then(|v| v.as_i64())
                    && sz >= 0
                {
                    m.insert("size".to_string(), Value::Number(sz.into()));
                }
                let disp = clean_text(entry.get("content_disposition"));
                let cid = clean_text(entry.get("content_id"));
                let cid = cid
                    .as_deref()
                    .map(|s| s.trim().trim_start_matches('<').trim_end_matches('>'));
                let ct = clean_text(entry.get("content_type"));
                let is_inline = getrich_core::validation::is_inline_only_mail_part_with_mime(
                    disp.as_deref(),
                    entry.get("is_inline").and_then(Value::as_bool),
                    cid,
                    ct.as_deref(),
                );
                m.insert("is_inline".to_string(), Value::Bool(is_inline));
                if let Some(cid) = cid {
                    m.insert("content_id".to_string(), Value::String(cid.to_string()));
                }
                if let Some(d) = disp {
                    m.insert("content_disposition".to_string(), Value::String(d));
                }
                Value::Object(m)
            })
            .collect();
        out.insert("attachments".to_string(), Value::Array(mapped));
    }

    out.insert("id".to_string(), Value::String(msg_id.unwrap().to_string()));
    out.insert(
        "thread_id".to_string(),
        Value::String(thread_id.unwrap().to_string()),
    );
    if let Some(s) = clean_text(row.get("subject")) {
        out.insert("subject".to_string(), Value::String(s));
    }
    if let Some(s) = clean_text(row.get("snippet")) {
        out.insert("snippet".to_string(), Value::String(s));
    }
    if let Some(s) = clean_text(row.get("body")) {
        out.insert("body".to_string(), Value::String(s));
    }
    if let Some(d) = row.get("date").and_then(|v| v.as_i64())
        && d > 0
        && d < 253_402_300_800
    {
        out.insert("date".to_string(), Value::Number(d.into()));
    }
    if let Some(u) = row.get("unread").and_then(|v| v.as_bool()) {
        out.insert("unread".to_string(), Value::Bool(u));
    }
    if let Some(s) = row.get("starred").and_then(|v| v.as_bool()) {
        out.insert("starred".to_string(), Value::Bool(s));
    }
    if let Some(folders) = row.get("folders").and_then(|v| v.as_array()) {
        let f: Vec<Value> = folders
            .iter()
            .filter_map(|v| {
                v.as_str()
                    .filter(|s| is_valid_id(Some(s)))
                    .map(|s| Value::String(s.to_string()))
            })
            .collect();
        out.insert("folders".to_string(), Value::Array(f));
    }
    if !from_emails.is_empty() {
        let acc_lower = account_email.map(|e| e.to_lowercase());
        let outbound = acc_lower
            .as_deref()
            .map(|e| from_emails.iter().any(|fe| fe == e))
            .unwrap_or(false);
        out.insert(
            "direction".to_string(),
            Value::String(if outbound { "outbound" } else { "inbound" }.to_string()),
        );
    }

    Ok(Value::Object(out))
}

#[derive(Debug, Clone)]
pub struct ResolvedGmailActionMember {
    pub thread_id: Uuid,
    pub external_thread_id: String,
    pub message_id: Option<Uuid>,
    pub external_message_id: Option<String>,
    pub folder: Option<String>,
    pub unread: bool,
    pub starred: bool,
    pub label_ids: Vec<String>,
}
