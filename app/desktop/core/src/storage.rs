use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, backup::Backup, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::Path;
use std::time::Duration;
use thiserror::Error;

pub const CURRENT_SCHEMA_VERSION: i64 = 3;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("SQLite 错误: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("文件系统错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("数据库完整性检查失败: {0}")]
    IntegrityFailed(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCursor {
    pub scope_kind: String,
    pub resource_key: String,
    pub cursor: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingOperation {
    pub id: String,
    pub kind: String,
    pub request_key: String,
    pub payload_json: String,
    pub state: String,
    pub attempts: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSummary {
    pub schema_version: i64,
    pub kv_entries: i64,
    pub mail_threads: i64,
    pub chat_conversations: i64,
    pub fts_entries: i64,
    pub pending_operations: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMailSyncContact {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMailSyncAttachment {
    pub id: String,
    pub filename: String,
    pub content_type: String,
    pub byte_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMailSyncItemPayload {
    pub message_id: String,
    pub thread_id: String,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub custom_subject: Option<String>,
    pub thread_subject: String,
    pub thread_last_activity_at: Option<u64>,
    pub timestamp: Option<u64>,
    pub subject: String,
    pub snippet: String,
    pub from: Vec<DesktopMailSyncContact>,
    pub to: Vec<DesktopMailSyncContact>,
    pub cc: Vec<DesktopMailSyncContact>,
    pub bcc: Vec<DesktopMailSyncContact>,
    pub reply_to: Vec<DesktopMailSyncContact>,
    pub unread: bool,
    pub starred: bool,
    pub deleted_at: Option<String>,
    pub body: Option<String>,
    pub body_missing: bool,
    pub truncated: bool,
    pub folders: Vec<String>,
    pub inline_ids: Vec<String>,
    pub attachments: Vec<DesktopMailSyncAttachment>,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MailSyncCheckpoint {
    pub backfill_done: bool,
    pub cursor_ts: Option<String>,
    pub cursor_id: Option<String>,
    pub incremental_watermark: Option<String>,
    pub inc_cursor_ts: Option<String>,
    pub inc_cursor_id: Option<String>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MailSyncStats {
    pub synced_threads: u64,
    pub synced_bodies: u64,
    pub coverage_from: Option<String>,
    pub coverage_to: Option<String>,
    pub last_synced_at: Option<String>,
}

pub struct LocalDatabase {
    conn: Connection,
}

impl LocalDatabase {
    pub fn open(db_path: &Path) -> Result<Self, StorageError> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.busy_timeout(Duration::from_millis(5000))?;

        let mut db = Self { conn };
        db.migrate()?;
        Ok(db)
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn migrate(&mut self) -> Result<(), StorageError> {
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );",
        )?;

        let current: i64 = self.conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;

        if current < 1 {
            let tx = self.conn.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS kv_cache (
                    cache_key TEXT PRIMARY KEY,
                    namespace TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    expires_at TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_kv_cache_namespace ON kv_cache(namespace);

                CREATE TABLE IF NOT EXISTS mail_threads_cache (
                    account_id TEXT NOT NULL,
                    folder TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    snippet TEXT NOT NULL,
                    sender_label TEXT NOT NULL,
                    unread INTEGER NOT NULL DEFAULT 0,
                    sort_ts INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (account_id, folder, thread_id)
                );
                CREATE INDEX IF NOT EXISTS idx_mail_threads_sort
                    ON mail_threads_cache(account_id, folder, sort_ts DESC);

                CREATE TABLE IF NOT EXISTS mail_messages_cache (
                    account_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (account_id, thread_id, message_id)
                );

                CREATE TABLE IF NOT EXISTS chat_conversations_cache (
                    channel TEXT NOT NULL,
                    conversation_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    snippet TEXT NOT NULL,
                    unread INTEGER NOT NULL DEFAULT 0,
                    sort_ts INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (channel, conversation_id)
                );
                CREATE INDEX IF NOT EXISTS idx_chat_conv_sort
                    ON chat_conversations_cache(channel, sort_ts DESC);

                CREATE TABLE IF NOT EXISTS attachments_index (
                    attachment_id TEXT PRIMARY KEY,
                    resource_kind TEXT NOT NULL,
                    resource_id TEXT NOT NULL,
                    relative_path TEXT NOT NULL,
                    byte_size INTEGER NOT NULL DEFAULT 0,
                    content_type TEXT NOT NULL,
                    last_accessed_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sync_cursors (
                    scope_kind TEXT NOT NULL,
                    resource_key TEXT NOT NULL,
                    cursor TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (scope_kind, resource_key)
                );

                CREATE TABLE IF NOT EXISTS pending_operations (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    request_key TEXT NOT NULL UNIQUE,
                    payload_json TEXT NOT NULL,
                    state TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE VIRTUAL TABLE IF NOT EXISTS fts_items USING fts5(
                    item_id UNINDEXED,
                    kind UNINDEXED,
                    account_id UNINDEXED,
                    title,
                    body,
                    participants,
                    tokenize = 'unicode61'
                );",
            )?;
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                params![1i64, Utc::now().to_rfc3339()],
            )?;
            tx.commit()?;
        }

        if current < 2 {
            let tx = self.conn.transaction()?;
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_mail_threads_account_thread
                    ON mail_threads_cache(account_id, thread_id);
                 CREATE INDEX IF NOT EXISTS idx_mail_messages_account_msg
                    ON mail_messages_cache(account_id, message_id);",
            )?;
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                params![2i64, Utc::now().to_rfc3339()],
            )?;
            tx.commit()?;
        }

        if current < 3 {
            let tx = self.conn.transaction()?;
            tx.execute_batch(
                "ALTER TABLE mail_messages_cache ADD COLUMN conversation_id TEXT;
                 CREATE INDEX IF NOT EXISTS idx_mail_messages_conv
                    ON mail_messages_cache(account_id, conversation_id);",
            )?;
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                params![3i64, Utc::now().to_rfc3339()],
            )?;
            tx.commit()?;
        }

        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64, StorageError> {
        let v = self.conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;
        Ok(v)
    }

    pub fn integrity_check(&self) -> Result<(), StorageError> {
        let status: String = self
            .conn
            .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
        if status.eq_ignore_ascii_case("ok") {
            Ok(())
        } else {
            Err(StorageError::IntegrityFailed(status))
        }
    }

    /// 使用 SQLite Backup API 进行一致性热备份。
    pub fn backup_to(&self, dest_path: &Path) -> Result<(), StorageError> {
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut dest = Connection::open(dest_path)?;
        let backup = Backup::new(&self.conn, &mut dest)?;
        backup.run_to_completion(64, Duration::from_millis(10), None)?;
        Ok(())
    }

    pub fn put_kv(
        &self,
        namespace: &str,
        cache_key: &str,
        payload_json: &str,
    ) -> Result<(), StorageError> {
        self.conn.execute(
            "INSERT INTO kv_cache (cache_key, namespace, payload_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cache_key) DO UPDATE SET
               namespace = excluded.namespace,
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at",
            params![cache_key, namespace, payload_json, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn get_kv(&self, cache_key: &str) -> Result<Option<String>, StorageError> {
        let row = self
            .conn
            .query_row(
                "SELECT payload_json FROM kv_cache WHERE cache_key = ?1",
                params![cache_key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(row)
    }

    pub fn set_sync_cursor(
        &self,
        scope_kind: &str,
        resource_key: &str,
        cursor: &str,
    ) -> Result<(), StorageError> {
        self.conn.execute(
            "INSERT INTO sync_cursors (scope_kind, resource_key, cursor, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(scope_kind, resource_key) DO UPDATE SET
               cursor = excluded.cursor,
               updated_at = excluded.updated_at",
            params![scope_kind, resource_key, cursor, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn get_sync_cursor(
        &self,
        scope_kind: &str,
        resource_key: &str,
    ) -> Result<Option<SyncCursor>, StorageError> {
        let row = self
            .conn
            .query_row(
                "SELECT scope_kind, resource_key, cursor, updated_at
                 FROM sync_cursors WHERE scope_kind = ?1 AND resource_key = ?2",
                params![scope_kind, resource_key],
                |r| {
                    Ok(SyncCursor {
                        scope_kind: r.get(0)?,
                        resource_key: r.get(1)?,
                        cursor: r.get(2)?,
                        updated_at: r.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_kv(&self, cache_key: &str) -> Result<(), StorageError> {
        self.conn.execute(
            "DELETE FROM kv_cache WHERE cache_key = ?1",
            params![cache_key],
        )?;
        Ok(())
    }

    pub fn enqueue_pending_operation(
        &self,
        id: &str,
        kind: &str,
        request_key: &str,
        payload_json: &str,
    ) -> Result<(), StorageError> {
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO pending_operations (id, kind, request_key, payload_json, state, attempts, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'pending', 0, ?5, ?5)
             ON CONFLICT(request_key) DO NOTHING",
            params![id, kind, request_key, payload_json, now],
        )?;
        Ok(())
    }

    pub fn list_pending_operations(&self) -> Result<Vec<PendingOperation>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, request_key, payload_json, state, attempts, created_at, updated_at
             FROM pending_operations ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PendingOperation {
                id: r.get(0)?,
                kind: r.get(1)?,
                request_key: r.get(2)?,
                payload_json: r.get(3)?,
                state: r.get(4)?,
                attempts: r.get(5)?,
                created_at: r.get(6)?,
                updated_at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 清理可重建缓存（KV、邮件线程、聊天会话与 FTS 索引），严格保留 pending_operations 和同步游标之外的不可重建队列。
    pub fn clear_rebuildable_cache(&mut self) -> Result<(), StorageError> {
        let tx = self.conn.transaction()?;
        tx.execute_batch(
            "DELETE FROM kv_cache;
             DELETE FROM mail_threads_cache;
             DELETE FROM mail_messages_cache;
             DELETE FROM chat_conversations_cache;
             DELETE FROM fts_items;",
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn summary(&self) -> Result<CacheSummary, StorageError> {
        let count = |table: &str| -> Result<i64, StorageError> {
            let sql = format!("SELECT COUNT(*) FROM {table}");
            Ok(self.conn.query_row(&sql, [], |r| r.get(0))?)
        };
        Ok(CacheSummary {
            schema_version: self.schema_version()?,
            kv_entries: count("kv_cache")?,
            mail_threads: count("mail_threads_cache")?,
            chat_conversations: count("chat_conversations_cache")?,
            fts_entries: count("fts_items")?,
            pending_operations: count("pending_operations")?,
        })
    }

    pub fn apply_mail_sync_batch(
        &mut self,
        mail_account_id: &str,
        items: &[DesktopMailSyncItemPayload],
        cursor_resource_key: &str,
        checkpoint: Option<&MailSyncCheckpoint>,
    ) -> Result<MailSyncStats, StorageError> {
        let now = Utc::now().to_rfc3339();
        let tx = self.conn.transaction()?;
        let mut touched_logical_ids: BTreeSet<String> = BTreeSet::new();
        let mut cleanup_row_ids: BTreeSet<String> = BTreeSet::new();

        for item in items {
            let prev_conv: Option<String> = tx
                .query_row(
                    "SELECT conversation_id FROM mail_messages_cache
                     WHERE account_id = ?1 AND thread_id = ?2 LIMIT 1",
                    params![mail_account_id, item.thread_id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            if let Some(old_conv) = prev_conv
                && item.conversation_id.as_deref() != Some(old_conv.as_str())
            {
                touched_logical_ids.insert(old_conv.clone());
                cleanup_row_ids.insert(old_conv);
            }
            cleanup_row_ids.insert(item.thread_id.clone());
            let logical_id = item
                .conversation_id
                .clone()
                .unwrap_or_else(|| item.thread_id.clone());
            touched_logical_ids.insert(logical_id.clone());
            cleanup_row_ids.insert(logical_id);

            if item.deleted_at.is_some() {
                tx.execute(
                    "DELETE FROM mail_messages_cache
                     WHERE account_id = ?1 AND thread_id = ?2 AND message_id = ?3",
                    params![mail_account_id, item.thread_id, item.message_id],
                )?;
                tx.execute(
                    "DELETE FROM attachments_index
                     WHERE resource_kind = 'mail_message' AND resource_id = ?1",
                    params![item.message_id],
                )?;
                continue;
            }

            let payload_json = serde_json::to_string(item).unwrap_or_else(|_| "{}".to_string());
            tx.execute(
                "INSERT INTO mail_messages_cache (account_id, thread_id, message_id, conversation_id, payload_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(account_id, thread_id, message_id) DO UPDATE SET
                   conversation_id = excluded.conversation_id,
                   payload_json = excluded.payload_json,
                   updated_at = excluded.updated_at",
                params![
                    mail_account_id,
                    item.thread_id,
                    item.message_id,
                    item.conversation_id,
                    payload_json,
                    now
                ],
            )?;

            tx.execute(
                "DELETE FROM attachments_index WHERE resource_kind = 'mail_message' AND resource_id = ?1",
                params![item.message_id],
            )?;
            for att in &item.attachments {
                let att_key = format!("{}:{}", item.message_id, att.id);
                tx.execute(
                    "INSERT INTO attachments_index
                     (attachment_id, resource_kind, resource_id, relative_path, byte_size, content_type, last_accessed_at)
                     VALUES (?1, 'mail_message', ?2, '', ?3, ?4, ?5)
                     ON CONFLICT(attachment_id) DO UPDATE SET
                       byte_size = excluded.byte_size,
                       content_type = excluded.content_type,
                       last_accessed_at = excluded.last_accessed_at",
                    params![
                        att_key,
                        item.message_id,
                        att.byte_size.unwrap_or(0) as i64,
                        att.content_type,
                        now
                    ],
                )?;
            }
        }

        for stale_id in &cleanup_row_ids {
            tx.execute(
                "DELETE FROM mail_threads_cache WHERE account_id = ?1 AND thread_id = ?2",
                params![mail_account_id, stale_id],
            )?;
            tx.execute(
                "DELETE FROM fts_items WHERE item_id = ?1 AND kind = 'mail' AND account_id = ?2",
                params![stale_id, mail_account_id],
            )?;
        }

        for thread_id in touched_logical_ids {
            let mut stmt = tx.prepare(
                "SELECT payload_json FROM mail_messages_cache
                 WHERE account_id = ?1
                   AND (conversation_id = ?2 OR (conversation_id IS NULL AND thread_id = ?2))",
            )?;
            let rows = stmt.query_map(params![mail_account_id, thread_id], |r| {
                r.get::<_, String>(0)
            })?;
            let mut msgs: Vec<DesktopMailSyncItemPayload> = Vec::new();
            for row in rows {
                if let Ok(raw) = row
                    && let Ok(parsed) = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw)
                {
                    msgs.push(parsed);
                }
            }
            drop(stmt);

            if msgs.is_empty() {
                continue;
            }

            msgs.sort_by_key(|m| m.timestamp.unwrap_or(0));
            let latest = msgs.last().unwrap();
            let thread_unread = msgs.iter().any(|m| m.unread);
            let thread_starred = msgs.iter().any(|m| m.starred);
            let has_attachments = msgs.iter().any(|m| !m.attachments.is_empty());
            let sort_ts = latest
                .thread_last_activity_at
                .or(latest.timestamp)
                .unwrap_or(0) as i64;
            let raw_threads: HashSet<&str> = msgs.iter().map(|m| m.thread_id.as_str()).collect();
            let provider_thread_count = raw_threads.len() as u32;
            let conv_id = msgs.iter().find_map(|m| m.conversation_id.clone());
            let custom_subject = msgs.iter().find_map(|m| m.custom_subject.clone());
            let is_merged = conv_id.is_some() && provider_thread_count > 1;
            let subject = if let Some(ref custom) = custom_subject
                && !custom.is_empty()
            {
                custom.clone()
            } else if !latest.subject.is_empty() {
                latest.subject.clone()
            } else {
                latest.thread_subject.clone()
            };

            let mut participants: Vec<DesktopMailSyncContact> = Vec::new();
            let mut seen_emails: HashSet<String> = HashSet::new();
            for c in latest
                .from
                .iter()
                .chain(latest.to.iter())
                .chain(latest.cc.iter())
            {
                let key = c.email.trim().to_lowercase();
                if key.is_empty() || !seen_emails.insert(key) {
                    continue;
                }
                participants.push(c.clone());
                if participants.len() >= 8 {
                    break;
                }
            }

            let sender_label = participants
                .iter()
                .map(|c| {
                    c.name
                        .as_deref()
                        .filter(|n| !n.trim().is_empty())
                        .unwrap_or(c.email.as_str())
                        .to_string()
                })
                .collect::<Vec<_>>()
                .join(", ");

            let row_contacts = |contacts: &[DesktopMailSyncContact]| {
                contacts
                    .iter()
                    .take(8)
                    .map(|contact| {
                        json!({
                            "name": contact.name.as_deref().unwrap_or_default(),
                            "email": contact.email,
                        })
                    })
                    .collect::<Vec<_>>()
            };
            let thread_json = json!({
                "id": thread_id,
                "subject": subject,
                "unread": thread_unread,
                "starred": thread_starred,
                "snippet": latest.snippet,
                "participants": row_contacts(&participants),
                "representativeFrom": row_contacts(&latest.from),
                "representativeTo": row_contacts(&latest.to),
                "hasAttachments": has_attachments,
                "timestamp": latest.timestamp,
                "count": msgs.len() as u64,
                "conversationId": conv_id,
                "isMerged": is_merged,
                "providerThreadCount": provider_thread_count,
                "customSubject": custom_subject,
            })
            .to_string();

            let mut views: HashSet<String> = HashSet::new();
            views.insert("all".to_string());
            if thread_starred {
                views.insert("starred".to_string());
            }
            for m in &msgs {
                for f in &m.folders {
                    let trimmed = f.trim();
                    if !trimmed.is_empty() {
                        views.insert(trimmed.to_string());
                    }
                    if trimmed == "inbox" && m.unread {
                        views.insert("unread".to_string());
                    }
                }
            }

            for folder in views {
                tx.execute(
                    "INSERT INTO mail_threads_cache
                     (account_id, folder, thread_id, subject, snippet, sender_label, unread, sort_ts, payload_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(account_id, folder, thread_id) DO UPDATE SET
                       subject = excluded.subject,
                       snippet = excluded.snippet,
                       sender_label = excluded.sender_label,
                       unread = excluded.unread,
                       sort_ts = excluded.sort_ts,
                       payload_json = excluded.payload_json,
                       updated_at = excluded.updated_at",
                    params![
                        mail_account_id,
                        folder,
                        thread_id,
                        subject,
                        latest.snippet,
                        sender_label,
                        if thread_unread { 1i64 } else { 0i64 },
                        sort_ts,
                        thread_json,
                        now
                    ],
                )?;
            }

            let combined_body = msgs
                .iter()
                .filter_map(|m| m.body.as_deref())
                .collect::<Vec<_>>()
                .join("\n");
            let search_body = if combined_body.is_empty() {
                latest.snippet.clone()
            } else {
                combined_body.chars().take(16_000).collect()
            };
            tx.execute(
                "INSERT INTO fts_items (item_id, kind, account_id, title, body, participants)
                 VALUES (?1, 'mail', ?2, ?3, ?4, ?5)",
                params![
                    thread_id,
                    mail_account_id,
                    subject,
                    search_body,
                    sender_label
                ],
            )?;
        }

        if let Some(cp) = checkpoint {
            let cp_json = serde_json::to_string(cp).unwrap_or_else(|_| "{}".to_string());
            tx.execute(
                "INSERT INTO sync_cursors (scope_kind, resource_key, cursor, updated_at)
                 VALUES ('mail_sync', ?1, ?2, ?3)
                 ON CONFLICT(scope_kind, resource_key) DO UPDATE SET
                   cursor = excluded.cursor,
                   updated_at = excluded.updated_at",
                params![cursor_resource_key, cp_json, now],
            )?;
        }

        tx.commit()?;
        self.read_mail_sync_stats(Some(mail_account_id))
    }

    pub fn read_mail_sync_stats(
        &self,
        mail_account_id: Option<&str>,
    ) -> Result<MailSyncStats, StorageError> {
        let (synced_threads, min_ts, max_ts): (i64, Option<i64>, Option<i64>) =
            if let Some(acc) = mail_account_id {
                self.conn.query_row(
                    "SELECT COUNT(DISTINCT thread_id),
                            MIN(CASE WHEN sort_ts > 0 THEN sort_ts END),
                            MAX(CASE WHEN sort_ts > 0 THEN sort_ts END)
                     FROM mail_threads_cache WHERE account_id = ?1",
                    params![acc],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?
            } else {
                self.conn.query_row(
                    "SELECT COUNT(DISTINCT thread_id),
                            MIN(CASE WHEN sort_ts > 0 THEN sort_ts END),
                            MAX(CASE WHEN sort_ts > 0 THEN sort_ts END)
                     FROM mail_threads_cache",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?
            };

        let synced_bodies: i64 = if let Some(acc) = mail_account_id {
            self.conn.query_row(
                "SELECT COUNT(*) FROM mail_messages_cache
                 WHERE account_id = ?1 AND json_extract(payload_json, '$.bodyMissing') = 0",
                params![acc],
                |r| r.get(0),
            )?
        } else {
            self.conn.query_row(
                "SELECT COUNT(*) FROM mail_messages_cache
                 WHERE json_extract(payload_json, '$.bodyMissing') = 0",
                [],
                |r| r.get(0),
            )?
        };

        let last_synced_at: Option<String> = self
            .conn
            .query_row(
                "SELECT MAX(updated_at) FROM sync_cursors WHERE scope_kind = 'mail_sync'",
                [],
                |r| r.get(0),
            )
            .optional()?
            .flatten();

        let format_date = |ts_opt: Option<i64>| -> Option<String> {
            let ts = ts_opt?;
            DateTime::<Utc>::from_timestamp(ts, 0).map(|dt| dt.format("%Y-%m-%d").to_string())
        };

        Ok(MailSyncStats {
            synced_threads: synced_threads.max(0) as u64,
            synced_bodies: synced_bodies.max(0) as u64,
            coverage_from: format_date(min_ts),
            coverage_to: format_date(max_ts),
            last_synced_at,
        })
    }

    pub fn read_mail_inbox_local(
        &self,
        mail_account_id: &str,
        folder: &str,
        before_sort_ts: Option<i64>,
        before_thread_id: Option<&str>,
        limit: usize,
    ) -> Result<Option<Value>, StorageError> {
        let cap = limit.clamp(1, 50) as i64;
        let rows: Vec<(i64, String, String)> =
            if let (Some(bts), Some(btid)) = (before_sort_ts, before_thread_id) {
                let mut stmt = self.conn.prepare(
                    "SELECT sort_ts, thread_id, payload_json
                 FROM mail_threads_cache
                 WHERE account_id = ?1 AND folder = ?2
                   AND (sort_ts < ?3 OR (sort_ts = ?3 AND thread_id < ?4))
                 ORDER BY sort_ts DESC, thread_id DESC
                 LIMIT ?5",
                )?;
                let mapped = stmt
                    .query_map(params![mail_account_id, folder, bts, btid, cap + 1], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })?;
                mapped.collect::<Result<Vec<_>, _>>()?
            } else {
                let mut stmt = self.conn.prepare(
                    "SELECT sort_ts, thread_id, payload_json
                 FROM mail_threads_cache
                 WHERE account_id = ?1 AND folder = ?2
                 ORDER BY sort_ts DESC, thread_id DESC
                 LIMIT ?3",
                )?;
                let mapped = stmt.query_map(params![mail_account_id, folder, cap + 1], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?;
                mapped.collect::<Result<Vec<_>, _>>()?
            };

        if rows.is_empty() && before_sort_ts.is_none() {
            // Check whether this account has any synced data at all; if yes, empty folder is legitimately empty!
            let has_any_sync: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM sync_cursors WHERE scope_kind = 'mail_sync'",
                [],
                |r| r.get(0),
            )?;
            if has_any_sync == 0 {
                return Ok(None);
            }
            return Ok(Some(json!({
                "threads": [],
                "nextCursor": Value::Null,
                "source": "sqlite"
            })));
        }

        let has_more = rows.len() > cap as usize;
        let page_rows = &rows[..rows.len().min(cap as usize)];
        let next_cursor = if has_more {
            page_rows
                .last()
                .map(|(ts, tid, _)| format!("sqlite:{ts}:{tid}"))
        } else {
            None
        };

        let threads: Vec<Value> = page_rows
            .iter()
            .filter_map(|(_, _, raw)| serde_json::from_str::<Value>(raw).ok())
            .collect();

        Ok(Some(json!({
            "threads": threads,
            "nextCursor": next_cursor,
            "source": "sqlite"
        })))
    }

    pub fn read_mail_thread_local(
        &self,
        mail_account_id: &str,
        thread_id: &str,
    ) -> Result<Option<Value>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT payload_json FROM mail_messages_cache
             WHERE account_id = ?1 AND (thread_id = ?2 OR conversation_id = ?2)",
        )?;
        let rows = stmt.query_map(params![mail_account_id, thread_id], |r| {
            r.get::<_, String>(0)
        })?;
        let mut msgs: Vec<DesktopMailSyncItemPayload> = Vec::new();
        for row in rows {
            if let Ok(raw) = row
                && let Ok(parsed) = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw)
            {
                msgs.push(parsed);
            }
        }
        if msgs.is_empty() {
            return Ok(None);
        }
        msgs.sort_by_key(|m| m.timestamp.unwrap_or(0));
        let projected: Vec<Value> = msgs
            .into_iter()
            .map(|m| {
                json!({
                    "id": m.message_id,
                    "from": m.from,
                    "to": m.to,
                    "cc": m.cc,
                    "replyTo": m.reply_to,
                    "subject": m.subject,
                    "timestamp": m.timestamp,
                    "snippet": m.snippet,
                    "body": m.body.unwrap_or_default(),
                    "bodyMissing": m.body_missing,
                    "sent": m.folders.iter().any(|folder| folder == "sent"),
                    "truncated": m.truncated,
                    "inlineIds": m.inline_ids,
                    "attachments": m.attachments,
                    "files": m.files,
                    "originalThreadId": m.thread_id,
                    "conversationId": m.conversation_id,
                })
            })
            .collect();
        Ok(Some(json!({
            "messages": projected,
            "nextCursor": Value::Null,
            "source": "sqlite"
        })))
    }

    pub fn read_mail_message_local(
        &self,
        mail_account_id: &str,
        thread_id: &str,
        message_id: &str,
    ) -> Result<Option<Value>, StorageError> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT payload_json FROM mail_messages_cache
                 WHERE account_id = ?1 AND thread_id = ?2 AND message_id = ?3",
                params![mail_account_id, thread_id, message_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let Ok(m) = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw) else {
            return Ok(None);
        };
        if m.body_missing {
            return Ok(None);
        }
        Ok(Some(json!({
            "message": {
                "id": m.message_id,
                "from": m.from,
                "to": m.to,
                "cc": m.cc,
                "replyTo": m.reply_to,
                "subject": m.subject,
                "timestamp": m.timestamp,
                "snippet": m.snippet,
                "body": m.body.unwrap_or_default(),
                "bodyMissing": m.body_missing,
                "sent": m.folders.iter().any(|folder| folder == "sent"),
                "truncated": m.truncated,
                "inlineIds": m.inline_ids,
                "attachments": m.attachments,
                "files": m.files,
            }
        })))
    }
}

/// 打开数据库并在损坏时保留副本后重建干净缓存库。
pub fn rebuild_database_if_corrupt(db_path: &Path) -> Result<(LocalDatabase, bool), StorageError> {
    if let Ok(db) = LocalDatabase::open(db_path)
        && db.integrity_check().is_ok()
    {
        return Ok((db, false));
    }

    if db_path.exists() {
        let corrupt_backup =
            db_path.with_extension(format!("corrupt.{}.bak", Utc::now().timestamp()));
        let _ = fs::rename(db_path, &corrupt_backup);
    }
    let _ = fs::remove_file(format!("{}-wal", db_path.display()));
    let _ = fs::remove_file(format!("{}-shm", db_path.display()));

    let db = LocalDatabase::open(db_path)?;
    db.integrity_check()?;
    Ok((db, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn sqlite_wal_migration_backup_and_cache_clear_preserve_pending_ops() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("cache.db");
        let mut db = LocalDatabase::open(&db_path).unwrap();
        db.integrity_check().unwrap();
        assert_eq!(db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);

        db.put_kv("mail", "inbox:1", "{\"ok\":true}").unwrap();
        db.enqueue_pending_operation("op-1", "mail_send", "req-123", "{\"subject\":\"hi\"}")
            .unwrap();
        db.set_sync_cursor("mail", "acc-1", "cur-99").unwrap();

        let backup_path = temp.path().join("snapshots/backup.db");
        db.backup_to(&backup_path).unwrap();
        let backup_db = LocalDatabase::open(&backup_path).unwrap();
        assert_eq!(
            backup_db.get_kv("inbox:1").unwrap().as_deref(),
            Some("{\"ok\":true}")
        );

        db.clear_rebuildable_cache().unwrap();
        assert!(db.get_kv("inbox:1").unwrap().is_none());
        assert_eq!(db.list_pending_operations().unwrap().len(), 1);
    }

    #[test]
    fn rebuilds_corrupt_sqlite_database_automatically() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("cache.db");
        fs::write(&db_path, b"not-a-valid-sqlite-file").unwrap();
        let (db, rebuilt) = rebuild_database_if_corrupt(&db_path).unwrap();
        assert!(rebuilt);
        db.integrity_check().unwrap();
    }

    #[test]
    fn mail_sync_batch_dedup_folder_move_delete_and_local_reads() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("mail.db");
        let mut db = LocalDatabase::open(&db_path).unwrap();

        let msg1 = DesktopMailSyncItemPayload {
            message_id: "msg-1".into(),
            thread_id: "thr-1".into(),
            conversation_id: None,
            custom_subject: None,
            thread_subject: "Hello 90d".into(),
            thread_last_activity_at: Some(1_700_000_100),
            timestamp: Some(1_700_000_100),
            subject: "Hello 90d".into(),
            snippet: "Body snippet".into(),
            from: vec![DesktopMailSyncContact {
                name: Some("Alice".into()),
                email: "alice@example.com".into(),
            }],
            to: vec![],
            cc: vec![],
            bcc: vec![],
            reply_to: vec![],
            unread: true,
            starred: false,
            deleted_at: None,
            body: Some("<p>Full body 1</p>".into()),
            body_missing: false,
            truncated: false,
            folders: vec!["inbox".into()],
            inline_ids: vec![],
            attachments: vec![DesktopMailSyncAttachment {
                id: "att-1".into(),
                filename: "invoice.pdf".into(),
                content_type: "application/pdf".into(),
                byte_size: Some(1024),
            }],
            files: vec!["invoice.pdf".into()],
        };

        let cp1 = MailSyncCheckpoint {
            backfill_done: false,
            cursor_ts: Some("2026-10-01T00:00:00Z".into()),
            cursor_id: Some("thr-1".into()),
            ..Default::default()
        };

        let stats = db
            .apply_mail_sync_batch(
                "acc-1",
                std::slice::from_ref(&msg1),
                "acc-1:days90",
                Some(&cp1),
            )
            .unwrap();
        assert_eq!(stats.synced_threads, 1);
        assert_eq!(stats.synced_bodies, 1);

        // Read inbox & unread & local message
        let inbox = db
            .read_mail_inbox_local("acc-1", "inbox", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox["threads"].as_array().unwrap().len(), 1);
        let unread = db
            .read_mail_inbox_local("acc-1", "unread", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(unread["threads"].as_array().unwrap().len(), 1);
        let local_msg = db
            .read_mail_message_local("acc-1", "thr-1", "msg-1")
            .unwrap()
            .unwrap();
        assert_eq!(local_msg["message"]["body"], "<p>Full body 1</p>");

        // Move to trash & mark read -> should disappear from inbox/unread and appear in trash
        let mut msg1_moved = msg1.clone();
        msg1_moved.unread = false;
        msg1_moved.folders = vec!["trash".into()];
        db.apply_mail_sync_batch("acc-1", &[msg1_moved], "acc-1:days90", None)
            .unwrap();

        let inbox_after = db
            .read_mail_inbox_local("acc-1", "inbox", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox_after["threads"].as_array().unwrap().len(), 0);
        let trash_after = db
            .read_mail_inbox_local("acc-1", "trash", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(trash_after["threads"].as_array().unwrap().len(), 1);

        // Delete message -> thread removed cleanly
        let mut msg1_deleted = msg1;
        msg1_deleted.deleted_at = Some("2026-12-16T00:00:00Z".into());
        let stats_after_del = db
            .apply_mail_sync_batch("acc-1", &[msg1_deleted], "acc-1:days90", None)
            .unwrap();
        assert_eq!(stats_after_del.synced_threads, 0);
        assert_eq!(stats_after_del.synced_bodies, 0);
        assert!(
            db.read_mail_thread_local("acc-1", "thr-1")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn mail_sync_merges_and_splits_logical_conversations_in_sqlite() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("conv_mail.db");
        let mut db = LocalDatabase::open(&db_path).unwrap();

        let base_msg = |msg_id: &str, thr_id: &str, conv_id: Option<&str>, ts: u64, subj: &str| {
            DesktopMailSyncItemPayload {
                message_id: msg_id.into(),
                thread_id: thr_id.into(),
                conversation_id: conv_id.map(ToString::to_string),
                custom_subject: conv_id.map(|_| "Internal Topic".to_string()),
                thread_subject: subj.into(),
                thread_last_activity_at: Some(ts),
                timestamp: Some(ts),
                subject: subj.into(),
                snippet: subj.into(),
                from: vec![DesktopMailSyncContact {
                    name: Some("Alice".into()),
                    email: "alice@example.com".into(),
                }],
                to: vec![],
                cc: vec![],
                bcc: vec![],
                reply_to: vec![],
                unread: false,
                starred: false,
                deleted_at: None,
                body: Some("<p>Body</p>".into()),
                body_missing: false,
                truncated: false,
                folders: vec!["inbox".into()],
                inline_ids: vec![],
                attachments: vec![],
                files: vec![],
            }
        };

        let m1 = base_msg("m1", "thr-a", Some("conv-1"), 1_700_000_100, "Order #1");
        let m2 = base_msg(
            "m2",
            "thr-b",
            Some("conv-1"),
            1_700_000_200,
            "Updated Artwork",
        );
        db.apply_mail_sync_batch("acc-1", &[m1.clone(), m2.clone()], "acc-1:days90", None)
            .unwrap();

        let inbox = db
            .read_mail_inbox_local("acc-1", "inbox", None, None, 15)
            .unwrap()
            .unwrap();
        let threads = inbox["threads"].as_array().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["id"], "conv-1");
        assert_eq!(threads[0]["subject"], "Internal Topic");
        assert_eq!(threads[0]["isMerged"], true);
        assert_eq!(threads[0]["providerThreadCount"], 2);
        assert_eq!(threads[0]["count"], 2);

        let detail = db
            .read_mail_thread_local("acc-1", "conv-1")
            .unwrap()
            .unwrap();
        let msgs = detail["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["originalThreadId"], "thr-a");
        assert_eq!(msgs[1]["originalThreadId"], "thr-b");

        // Unlink / split: both threads now arrive with conversation_id = None
        let m1_unlinked = base_msg("m1", "thr-a", None, 1_700_000_100, "Order #1");
        let m2_unlinked = base_msg("m2", "thr-b", None, 1_700_000_200, "Updated Artwork");
        db.apply_mail_sync_batch("acc-1", &[m1_unlinked, m2_unlinked], "acc-1:days90", None)
            .unwrap();

        let inbox_split = db
            .read_mail_inbox_local("acc-1", "inbox", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox_split["threads"].as_array().unwrap().len(), 2);
    }
}
