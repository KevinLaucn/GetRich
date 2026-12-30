use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension, backup::Backup, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use thiserror::Error;
#[cfg(test)]
use uuid::Uuid;

use crate::paths::{
    DesktopPaths, PathError, safe_managed_cache_subpath, sanitize_cache_id,
    verify_managed_root_boundary,
};

pub const CURRENT_SCHEMA_VERSION: i64 = 10;
const ATTACHMENT_CACHE_TTL_SECS: i64 = 30 * 24 * 3600;
const TEMP_ATTACHMENT_TTL_SECS: i64 = 7 * 24 * 3600;
const STALE_PART_FILE_TTL_SECS: i64 = 24 * 3600;
pub const ATTACHMENT_EVICTION_INTERVAL_SECS: i64 = 24 * 3600;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AttachmentEvictionReport {
    pub executed: bool,
    pub freed_bytes: u64,
    pub had_locked_failures: bool,
}

enum AttachmentEviction {
    Manual,
    Scheduled { force: bool },
}

static EVICTION_SCOPE_LOCKS: OnceLock<StdMutex<HashMap<String, Arc<StdMutex<()>>>>> =
    OnceLock::new();

fn eviction_lock_for_scope(scope: &str) -> Arc<StdMutex<()>> {
    let map = EVICTION_SCOPE_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    guard
        .entry(scope.to_string())
        .or_insert_with(|| Arc::new(StdMutex::new(())))
        .clone()
}
const NATIVE_THREAD_PAGE_SIZE: usize = 15;
const NATIVE_THREAD_PAGE_BYTES: usize = 384 * 1024;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("SQLite 错误: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("文件系统错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("数据库完整性检查失败: {0}")]
    IntegrityFailed(String),
    #[error("服务器未提供有效的邮件同步标识，请更新服务器后重新同步")]
    MissingMailCacheIdentity,
    #[error("不能通过通用缓存修改受管附件内部状态")]
    ReservedCacheKey,
    #[error("缓存路径校验失败: {0}")]
    Path(#[from] PathError),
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
    #[serde(default)]
    pub asset_ref: Option<String>,
    #[serde(default)]
    pub source_revision: Option<String>,
    #[serde(default)]
    pub auth_generation: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInlineAssetRef {
    pub cid: String,
    pub asset_ref: String,
    pub source_revision: String,
    #[serde(default)]
    pub auth_generation: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMailSyncItemPayload {
    #[serde(default)]
    pub cache_message_id: Option<String>,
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
    #[serde(default)]
    pub inline_asset_refs: Option<Vec<DesktopInlineAssetRef>>,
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
    #[serde(default)]
    pub scan_started_at: Option<String>,
    pub last_synced_at: Option<String>,
}

impl MailSyncCheckpoint {
    /// Pin the first server change watermark across all pages and resumes.
    /// The value orders committed changes; it is not the local sync time.
    pub fn record_scan_page(&mut self, server_time: &str, finished: bool) {
        let started = self.scan_started_at.get_or_insert_with(|| {
            // Checkpoints from older builds may have a cursor but no start time.
            if self.inc_cursor_id.is_some() {
                return self
                    .incremental_watermark
                    .clone()
                    .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned());
            }
            if self.cursor_id.is_some() {
                return "1970-01-01T00:00:00Z".to_owned();
            }
            server_time.to_owned()
        });
        if finished {
            self.incremental_watermark = Some(started.clone());
            self.last_synced_at = Some(Utc::now().to_rfc3339());
            self.scan_started_at = None;
        }
    }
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

/// The desktop sync commit fence owns this state. Every page still commits
/// its checkpoint; only the expensive display totals may be coalesced.
#[derive(Default)]
pub struct MailSyncProgress {
    account: Option<String>,
    pending: bool,
    next_refresh: Option<Instant>,
}

impl MailSyncProgress {
    pub fn begin(&mut self, account: Option<&str>, reset: bool) {
        // A replacement job may inherit unpublished committed pages.
        self.pending |= reset || self.account.as_deref() != account;
        self.account = account.map(str::to_owned);
        self.next_refresh = None;
    }

    pub fn commit_page(
        &mut self,
        db: &mut LocalDatabase,
        mail_account_id: &str,
        items: &[DesktopMailSyncItemPayload],
        cursor_resource_key: &str,
        checkpoint: &MailSyncCheckpoint,
        new_item_since: Option<u64>,
    ) -> Result<Option<MailSyncStats>, StorageError> {
        self.pending |= db.store_mail_sync_page(
            mail_account_id,
            items,
            cursor_resource_key,
            Some(checkpoint),
            new_item_since,
        )?;
        if self.pending && self.next_refresh.is_none_or(|next| Instant::now() >= next) {
            return self.refresh(db).map(Some);
        }
        Ok(None)
    }

    /// Also flush on failure or pause, since earlier pages remain durable.
    pub fn finish(&mut self, db_path: &Path) -> Result<Option<MailSyncStats>, StorageError> {
        if !self.pending {
            return Ok(None);
        }
        self.refresh(&LocalDatabase::open(db_path)?).map(Some)
    }

    fn refresh(&mut self, db: &LocalDatabase) -> Result<MailSyncStats, StorageError> {
        let stats = db.read_mail_sync_stats(self.account.as_deref())?;
        self.pending = false;
        // DesktopSettings polls progress every two seconds.
        self.next_refresh = Some(Instant::now() + Duration::from_secs(2));
        Ok(stats)
    }
}

/// An All Mail row represents only non-Trash, non-Spam, non-tombstoned messages
/// of a conversation.
fn included_in_all_mail(message: &DesktopMailSyncItemPayload) -> bool {
    message.deleted_at.is_none()
        && !message
            .folders
            .iter()
            .map(|folder| canonical_mail_folder(folder))
            .any(|folder| matches!(folder.as_str(), "trash" | "junk"))
}

fn canonical_mail_folder(folder: &str) -> String {
    match folder.trim().to_ascii_lowercase().as_str() {
        "spam" => "junk".to_owned(),
        "trash" => "trash".to_owned(),
        "junk" => "junk".to_owned(),
        "inbox" => "inbox".to_owned(),
        "sent" => "sent".to_owned(),
        "draft" | "drafts" => "draft".to_owned(),
        "archive" => "archive".to_owned(),
        "important" => "important".to_owned(),
        "starred" => "starred".to_owned(),
        "unread" => "unread".to_owned(),
        "all" => "all".to_owned(),
        other => other.to_owned(),
    }
}

fn read_projected_mail_messages(
    conn: &Connection,
    account_id: &str,
    logical_id: &str,
    stored_metadata: bool,
) -> Result<Vec<DesktopMailSyncItemPayload>, StorageError> {
    // v6/v7 upgrade projections run before v8 creates the metadata column.
    let projection = if stored_metadata {
        "metadata_json"
    } else {
        "CASE WHEN json_valid(payload_json) THEN json_remove(payload_json, '$.body') ELSE payload_json END"
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT {projection} FROM mail_messages_cache
            WHERE account_id = ?1 AND conversation_id = ?2
         UNION ALL
         SELECT {projection} FROM mail_messages_cache
            WHERE account_id = ?1 AND thread_id = ?2 AND conversation_id IS NULL"
    ))?;
    let rows = stmt.query_map(params![account_id, logical_id], |r| r.get::<_, String>(0))?;
    let mut messages = Vec::new();
    for row in rows {
        let raw = row?;
        if let Ok(message) = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw) {
            messages.push(message);
        }
    }
    messages.sort_by(|lhs, rhs| {
        lhs.timestamp
            .cmp(&rhs.timestamp)
            .then_with(|| lhs.cache_message_id.cmp(&rhs.cache_message_id))
    });
    Ok(messages)
}

struct MailThreadProjection<'a> {
    subject: String,
    snippet: &'a str,
    sender_label: String,
    unread: bool,
    message_sort_ts: i64,
    thread_sort_ts: i64,
    json: String,
}

fn is_visible_sent(message: &DesktopMailSyncItemPayload) -> bool {
    included_in_all_mail(message)
        && message
            .folders
            .iter()
            .any(|folder| canonical_mail_folder(folder) == "sent")
}

fn project_mail_thread<'a>(
    thread_id: &str,
    msgs: &[&'a DesktopMailSyncItemPayload],
    sent_view: bool,
) -> Option<MailThreadProjection<'a>> {
    let latest = if sent_view {
        msgs.iter().rev().find(|m| is_visible_sent(m))?
    } else {
        msgs.last()?
    };
    let thread_unread = msgs.iter().any(|m| m.unread);
    let thread_starred = msgs.iter().any(|m| m.starred);
    let has_attachments = msgs.iter().any(|m| !m.attachments.is_empty());
    let raw_threads: std::collections::BTreeSet<&str> =
        msgs.iter().map(|m| m.thread_id.as_str()).collect();
    // The SQLite mirror knows Sent membership, not whether a pixel was
    // requested. Supply a candidate handle only, never infer an open.
    let sent_candidate = msgs
        .iter()
        .rev()
        .find(|m| m.thread_id == latest.thread_id && is_visible_sent(m));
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
    let json = json!({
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
        "originalThreadIds": raw_threads,
        "trackingMessageId": sent_candidate.map(|m| &m.message_id),
        "customSubject": custom_subject,
    })
    .to_string();
    Some(MailThreadProjection {
        subject,
        snippet: &latest.snippet,
        sender_label,
        unread: thread_unread,
        message_sort_ts: latest.timestamp.unwrap_or(0) as i64,
        thread_sort_ts: latest
            .thread_last_activity_at
            .or(latest.timestamp)
            .unwrap_or(0) as i64,
        json,
    })
}

fn write_mail_thread_view(
    conn: &Connection,
    account_id: &str,
    folder: &str,
    thread_id: &str,
    projection: &MailThreadProjection<'_>,
    now: &str,
) -> Result<(), StorageError> {
    conn.execute(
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
            account_id,
            folder,
            thread_id,
            projection.subject,
            projection.snippet,
            projection.sender_label,
            projection.unread,
            if folder == "all" { projection.message_sort_ts } else { projection.thread_sort_ts },
            projection.json,
            now
        ],
    )?;
    Ok(())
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
        conn.pragma_update(None, "cache_size", -8192i64)?;
        conn.pragma_update(None, "journal_size_limit", 8_388_608i64)?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "wal_autocheckpoint", 1000i64)?;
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

        if current < 4 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 4)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                // The old cache stored transient action handles. There is no
                // reliable way to infer stable identities from those rows.
                tx.execute_batch(
                    "DROP TABLE mail_messages_cache;
                     CREATE TABLE mail_messages_cache (
                         account_id TEXT NOT NULL,
                         cache_message_id TEXT NOT NULL,
                         thread_id TEXT NOT NULL,
                         message_handle TEXT NOT NULL,
                         conversation_id TEXT,
                         payload_json TEXT NOT NULL,
                         updated_at TEXT NOT NULL,
                         PRIMARY KEY (account_id, cache_message_id)
                     );
                     CREATE INDEX idx_mail_messages_thread
                         ON mail_messages_cache(account_id, thread_id, message_handle);
                     CREATE INDEX idx_mail_messages_conv
                         ON mail_messages_cache(account_id, conversation_id);
                     DELETE FROM mail_threads_cache;
                     DELETE FROM attachments_index WHERE resource_kind = 'mail_message';
                     DELETE FROM fts_items WHERE kind = 'mail';
                     DELETE FROM kv_cache WHERE namespace IN ('mail-inbox', 'mail-thread', 'mail-message');
                     DELETE FROM sync_cursors WHERE scope_kind IN ('mail_sync', 'mail_projection');",
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (4, ?1)",
                    [Utc::now().to_rfc3339()],
                )?;
            }
            tx.commit()?;
        }

        if current < 5 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 5)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                // Both old observation-date checkpoints and old transient mail
                // references are incompatible with the durable feed contract.
                tx.execute_batch(
                    "DELETE FROM mail_messages_cache;
                     DELETE FROM mail_threads_cache;
                     DELETE FROM attachments_index WHERE resource_kind = 'mail_message';
                     DELETE FROM fts_items WHERE kind = 'mail';
                     DELETE FROM kv_cache WHERE namespace IN ('mail-inbox', 'mail-thread', 'mail-message');
                     DELETE FROM sync_cursors WHERE scope_kind IN ('mail_sync', 'mail_projection');",
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (5, ?1)",
                    [Utc::now().to_rfc3339()],
                )?;
            }
            tx.commit()?;
        }

        if current < 6 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 6)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                // Reproject only the affected list without clearing downloaded
                // content, pending operations, or committed sync watermarks.
                let threads = {
                    let mut stmt = tx.prepare(
                        "SELECT account_id, thread_id FROM mail_threads_cache WHERE folder = 'all'",
                    )?;
                    stmt.query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                };
                tx.execute("DELETE FROM mail_threads_cache WHERE folder = 'all'", [])?;
                let now = Utc::now().to_rfc3339();
                for (account, id) in threads {
                    let msgs = read_projected_mail_messages(&tx, &account, &id, false)?;
                    let all: Vec<_> = msgs.iter().filter(|m| included_in_all_mail(m)).collect();
                    if let Some(projection) = project_mail_thread(&id, &all, false) {
                        write_mail_thread_view(&tx, &account, "all", &id, &projection, &now)?;
                    }
                }
                tx.execute(
                    "DELETE FROM kv_cache WHERE namespace = 'mail-inbox'
                     AND (cache_key GLOB 'mail:inbox:*:all:*' OR cache_key GLOB 'mail:inbox:*:all-v2:*')",
                    [],
                )?;
                tx.execute(
                    "UPDATE sync_cursors SET updated_at = ?1 WHERE scope_kind = 'mail_projection'",
                    [&now],
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (6, ?1)",
                    [&now],
                )?;
            }
            tx.commit()?;
        }

        if current < 7 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 7)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                let threads = {
                    let mut stmt = tx.prepare(
                        "SELECT account_id, thread_id FROM mail_threads_cache WHERE folder = 'all'",
                    )?;
                    stmt.query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                };
                tx.execute("DELETE FROM mail_threads_cache WHERE folder = 'all'", [])?;
                let now = Utc::now().to_rfc3339();
                for (account, id) in threads {
                    let msgs = read_projected_mail_messages(&tx, &account, &id, false)?;
                    let all: Vec<_> = msgs.iter().filter(|m| included_in_all_mail(m)).collect();
                    if let Some(projection) = project_mail_thread(&id, &all, false) {
                        write_mail_thread_view(&tx, &account, "all", &id, &projection, &now)?;
                    }
                }
                tx.execute(
                    "DELETE FROM kv_cache WHERE namespace = 'mail-inbox'
                     AND (cache_key GLOB 'mail:inbox:*:all:*' OR cache_key GLOB 'mail:inbox:*:all-v2:*')",
                    [],
                )?;
                tx.execute(
                    "UPDATE sync_cursors SET updated_at = ?1 WHERE scope_kind = 'mail_projection'",
                    [&now],
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (7, ?1)",
                    [&now],
                )?;
            }
            tx.commit()?;
        }

        if current < 8 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 8)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                tx.execute_batch(
                    "ALTER TABLE mail_messages_cache ADD COLUMN sort_ts INTEGER NOT NULL DEFAULT 0;
                     ALTER TABLE mail_messages_cache ADD COLUMN body_present INTEGER NOT NULL DEFAULT 0;
                     ALTER TABLE mail_messages_cache ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
                     UPDATE mail_messages_cache SET
                       sort_ts = coalesce(json_extract(payload_json, '$.timestamp'), 0),
                       body_present = coalesce(json_extract(payload_json, '$.bodyMissing') = 0, 0),
                       metadata_json = json_remove(payload_json, '$.body')
                     WHERE json_valid(payload_json);
                     CREATE INDEX IF NOT EXISTS idx_mail_thread_page
                       ON mail_messages_cache(account_id, thread_id, sort_ts DESC, cache_message_id DESC);
                     CREATE INDEX IF NOT EXISTS idx_mail_conversation_page
                       ON mail_messages_cache(account_id, conversation_id, sort_ts DESC, cache_message_id DESC);
                     CREATE INDEX IF NOT EXISTS idx_mail_cached_body_count
                       ON mail_messages_cache(account_id) WHERE body_present = 1;
                     CREATE VIRTUAL TABLE IF NOT EXISTS mail_message_fts USING fts5(
                        title, body, participants, tokenize = 'unicode61'
                     );
                     DELETE FROM mail_message_fts;
                     INSERT INTO mail_message_fts(rowid, title, body, participants)
                     SELECT rowid, coalesce(json_extract(payload_json, '$.subject'), ''),
                            coalesce(nullif(json_extract(payload_json, '$.body'), ''),
                                     json_extract(payload_json, '$.snippet'), ''), trim(
                        coalesce(json_extract(payload_json, '$.from'), '') || ' ' ||
                        coalesce(json_extract(payload_json, '$.to'), '') || ' ' ||
                        coalesce(json_extract(payload_json, '$.cc'), ''))
                     FROM mail_messages_cache WHERE json_valid(payload_json);
                     DELETE FROM fts_items WHERE kind = 'mail';",
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (8, ?1)",
                    [Utc::now().to_rfc3339()],
                )?;
            }
            tx.commit()?;
        }

        if current < 9 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 9)",
                [],
                |row| row.get(0),
            )?;
            if !migrated {
                tx.execute_batch(
                    "CREATE TABLE IF NOT EXISTS attachment_cache_entries (
                        scope TEXT NOT NULL,
                        mailbox TEXT NOT NULL,
                        asset_id TEXT NOT NULL,
                        source_revision TEXT NOT NULL,
                        variant TEXT NOT NULL CHECK (variant IN ('original', 'thumb')),
                        part_kind TEXT NOT NULL CHECK (part_kind IN ('att', 'cid', 'chat_att')),
                        message_id TEXT NOT NULL,
                        auth_generation INTEGER NOT NULL,
                        relative_path TEXT NOT NULL UNIQUE,
                        byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
                        digest TEXT NOT NULL,
                        mime_type TEXT NOT NULL,
                        cached_at INTEGER NOT NULL,
                        expires_at INTEGER NOT NULL,
                        last_accessed_at INTEGER NOT NULL,
                        pending_delete INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY (scope, mailbox, asset_id, source_revision, variant)
                    );
                    CREATE INDEX IF NOT EXISTS idx_att_cache_expires
                      ON attachment_cache_entries(expires_at);
                    CREATE INDEX IF NOT EXISTS idx_att_cache_lru
                      ON attachment_cache_entries(scope, last_accessed_at ASC);
                    CREATE INDEX IF NOT EXISTS idx_att_cache_msg
                      ON attachment_cache_entries(scope, mailbox, message_id);",
                )?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (9, ?1)",
                    [Utc::now().to_rfc3339()],
                )?;
            }
            tx.commit()?;
        }

        if current < 10 {
            let tx = self
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS saved_mail_attachments (
                    thread_key TEXT NOT NULL,
                    attachment_key TEXT NOT NULL,
                    folder TEXT NOT NULL,
                    filename TEXT NOT NULL,
                    digest TEXT NOT NULL,
                    byte_size INTEGER NOT NULL,
                    PRIMARY KEY (thread_key, attachment_key)
                );",
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (10, ?1)",
                [Utc::now().to_rfc3339()],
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
        Self::backup_connection(&self.conn, dest_path)
    }

    /// Open an existing source read-only; do not run migrations or create a
    /// missing source. The online Backup API supplies a consistent snapshot.
    pub fn backup_file(source_path: &Path, dest_path: &Path) -> Result<(), StorageError> {
        let source = Connection::open_with_flags(source_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        source.busy_timeout(Duration::from_millis(5000))?;
        Self::backup_connection(&source, dest_path)
    }

    fn backup_connection(source: &Connection, dest_path: &Path) -> Result<(), StorageError> {
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut dest = Connection::open(dest_path)?;
        let backup = Backup::new(source, &mut dest)?;
        backup.run_to_completion(64, Duration::from_millis(10), None)?;
        Ok(())
    }

    pub fn put_kv(
        &self,
        namespace: &str,
        cache_key: &str,
        payload_json: &str,
    ) -> Result<(), StorageError> {
        if namespace == "attachment-cache-meta" || cache_key.starts_with("attachment_cache:") {
            return Err(StorageError::ReservedCacheKey);
        }
        const MAX_KV_PAYLOAD_BYTES: usize = 512 * 1024;
        if payload_json.len() > MAX_KV_PAYLOAD_BYTES {
            return Ok(());
        }
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO kv_cache (cache_key, namespace, payload_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cache_key) DO UPDATE SET
               namespace = excluded.namespace,
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at
             WHERE kv_cache.namespace <> 'attachment-cache-meta'",
        )?;
        stmt.execute(params![
            cache_key,
            namespace,
            payload_json,
            Utc::now().to_rfc3339()
        ])?;
        Ok(())
    }

    pub fn get_kv(&self, cache_key: &str) -> Result<Option<String>, StorageError> {
        if cache_key.starts_with("attachment_cache:") {
            return Err(StorageError::ReservedCacheKey);
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT payload_json FROM kv_cache WHERE cache_key = ?1 AND namespace <> 'attachment-cache-meta'")?;
        let row = stmt
            .query_row(params![cache_key], |row| row.get(0))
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

    /// A new history range has its own backfill cursor, but retained cache
    /// rows still need changes since the previous range's committed watermark.
    pub fn load_mail_sync_checkpoint(
        &self,
        account: &str,
        range: &str,
    ) -> Result<MailSyncCheckpoint, StorageError> {
        if let Some(existing) = self.get_sync_cursor("mail_sync", &format!("{account}:{range}"))?
            && let Ok(checkpoint) = serde_json::from_str::<MailSyncCheckpoint>(&existing.cursor)
        {
            return Ok(checkpoint);
        }

        let retained: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM mail_messages_cache WHERE account_id = ?1)",
            [account],
            |row| row.get(0),
        )?;
        let mut result = MailSyncCheckpoint::default();
        if retained {
            // Replay from the oldest known committed watermark when switching
            // ranges. A missing/corrupt checkpoint cannot prove coverage.
            let mut oldest = None::<DateTime<Utc>>;
            for other in ["days30", "days90", "days180", "all"] {
                if let Some(row) =
                    self.get_sync_cursor("mail_sync", &format!("{account}:{other}"))?
                    && let Ok(cp) = serde_json::from_str::<MailSyncCheckpoint>(&row.cursor)
                    && let Some(value) = cp.incremental_watermark.or(cp.scan_started_at)
                    && let Ok(value) = DateTime::parse_from_rfc3339(&value)
                {
                    let value = value.with_timezone(&Utc);
                    oldest = Some(oldest.map_or(value, |previous| previous.min(value)));
                }
            }
            result.scan_started_at = Some(oldest.map_or_else(
                || "1970-01-01T00:00:00Z".to_owned(),
                |date| date.to_rfc3339(),
            ));
        }
        Ok(result)
    }

    pub fn delete_kv(&self, cache_key: &str) -> Result<(), StorageError> {
        if cache_key.starts_with("attachment_cache:") {
            return Err(StorageError::ReservedCacheKey);
        }
        self.conn.execute(
            "DELETE FROM kv_cache WHERE cache_key = ?1 AND namespace <> 'attachment-cache-meta'",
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

    /// 清理可重建缓存；邮件缓存与其同步进度一同重置，保留待执行队列与权威代次元数据。
    pub fn clear_rebuildable_cache(&mut self) -> Result<(), StorageError> {
        let tx = self.conn.transaction()?;
        tx.execute_batch(
            "DELETE FROM kv_cache WHERE namespace <> 'attachment-cache-meta';
             UPDATE attachment_cache_entries SET pending_delete = 1;
             DELETE FROM mail_threads_cache;
             DELETE FROM mail_message_fts;
             DELETE FROM mail_messages_cache;
             DELETE FROM attachments_index WHERE resource_kind = 'mail_message';
             DELETE FROM sync_cursors WHERE scope_kind = 'mail_sync';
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
            fts_entries: count("fts_items")? + count("mail_message_fts")?,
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
        self.apply_mail_sync_batch_with_range(
            mail_account_id,
            items,
            cursor_resource_key,
            checkpoint,
            None,
        )
    }

    /// Incremental scans include older changes to refresh retained rows and
    /// delete tombstones. The current history range gates NEW cache entries
    /// only; it must never suppress a change to a previously retained entry.
    pub fn apply_mail_sync_batch_with_range(
        &mut self,
        mail_account_id: &str,
        items: &[DesktopMailSyncItemPayload],
        cursor_resource_key: &str,
        checkpoint: Option<&MailSyncCheckpoint>,
        new_item_since: Option<u64>,
    ) -> Result<MailSyncStats, StorageError> {
        self.store_mail_sync_page(
            mail_account_id,
            items,
            cursor_resource_key,
            checkpoint,
            new_item_since,
        )?;
        self.read_mail_sync_stats(Some(mail_account_id))
    }

    fn store_mail_sync_page(
        &mut self,
        mail_account_id: &str,
        items: &[DesktopMailSyncItemPayload],
        cursor_resource_key: &str,
        checkpoint: Option<&MailSyncCheckpoint>,
        new_item_since: Option<u64>,
    ) -> Result<bool, StorageError> {
        let now = Utc::now().to_rfc3339();
        let tx = self.conn.transaction()?;
        let mut touched_logical_ids: BTreeSet<String> = BTreeSet::new();
        let mut cleanup_row_ids: BTreeSet<String> = BTreeSet::new();
        let mut invalidated_threads: BTreeSet<String> = BTreeSet::new();
        let mut invalidate_list_snapshots = false;
        let mut invalidate_all_snapshots = false;
        let mut invalidate_workflow_snapshots = false;

        for item in items {
            let stable_id = item
                .cache_message_id
                .as_deref()
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or(StorageError::MissingMailCacheIdentity)?
                .to_string();
            let attachment_resource_id = format!("{mail_account_id}:{stable_id}");
            let prev: Option<(String, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT thread_id, conversation_id, payload_json
                     FROM mail_messages_cache WHERE account_id = ?1 AND cache_message_id = ?2",
                    params![mail_account_id, stable_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if prev.is_none()
                && item.deleted_at.is_none()
                && new_item_since
                    .zip(item.timestamp)
                    .is_some_and(|(since, timestamp)| timestamp < since)
            {
                // Old remote metadata updates must not populate previously
                // uncached bodies or reintroduce pruned history.
                continue;
            }
            if let Some((old_thread, old_conv, prev_payload)) = &prev {
                cleanup_row_ids.insert(old_thread.clone());
                let old_logical = old_conv.as_ref().unwrap_or(old_thread).clone();
                touched_logical_ids.insert(old_logical.clone());
                cleanup_row_ids.insert(old_logical);
                let previous = prev_payload
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<DesktopMailSyncItemPayload>(raw).ok());
                let was_included = previous.as_ref().is_some_and(included_in_all_mail);
                invalidate_all_snapshots |= was_included != included_in_all_mail(item);
                // Workflow changes are conveyed as effective folder roles. Old
                // HTTP snapshots must not revive a moved or restored row.
                invalidate_workflow_snapshots |= previous.as_ref().is_none_or(|old| {
                    old.folders != item.folders
                        && old
                            .folders
                            .iter()
                            .chain(&item.folders)
                            .any(|folder| canonical_mail_folder(folder) == "archive")
                });
            } else if item
                .folders
                .iter()
                .any(|folder| canonical_mail_folder(folder) == "inbox")
            {
                // A new inbound can reopen an existing archived conversation.
                invalidate_workflow_snapshots = true;
            }
            cleanup_row_ids.insert(item.thread_id.clone());
            let logical_id = item
                .conversation_id
                .clone()
                .unwrap_or_else(|| item.thread_id.clone());
            touched_logical_ids.insert(logical_id.clone());
            cleanup_row_ids.insert(logical_id);

            tx.execute(
                "DELETE FROM attachments_index WHERE resource_kind = 'mail_message' AND resource_id = ?1",
                [&attachment_resource_id],
            )?;
            if item.deleted_at.is_some() {
                // A local deletion update also invalidates older HTTP
                // snapshots; otherwise offline fallback resurrects the row.
                if let Some((old_thread, old_conversation, _)) = &prev {
                    invalidated_threads.insert(old_thread.clone());
                    if let Some(conversation) = old_conversation {
                        invalidated_threads.insert(conversation.clone());
                    }
                }
                invalidated_threads.insert(item.thread_id.clone());
                if let Some(conversation) = &item.conversation_id {
                    invalidated_threads.insert(conversation.clone());
                }
                invalidate_list_snapshots = true;
                let previous_handle = prev
                    .as_ref()
                    .and_then(|(_, _, payload)| {
                        payload.as_deref().and_then(|json| {
                            serde_json::from_str::<DesktopMailSyncItemPayload>(json).ok()
                        })
                    })
                    .map(|previous| previous.message_id);
                for handle in
                    std::iter::once(item.message_id.as_str()).chain(previous_handle.as_deref())
                {
                    tx.execute(
                        "INSERT INTO kv_cache (cache_key, namespace, payload_json, updated_at)
                         VALUES (?1, 'attachment-cache-meta', 'true', ?2)
                         ON CONFLICT(cache_key) DO UPDATE SET payload_json='true', updated_at=excluded.updated_at",
                        params![format!("attachment_cache:deleted_message:{mail_account_id}:{handle}"), now],
                    )?;
                    tx.execute(
                        "UPDATE attachment_cache_entries SET pending_delete = 1
                         WHERE mailbox = ?1 AND message_id = ?2",
                        params![mail_account_id, handle],
                    )?;
                }
                tx.execute(
                    "DELETE FROM mail_message_fts WHERE rowid IN (
                        SELECT rowid FROM mail_messages_cache WHERE account_id = ?1 AND cache_message_id = ?2
                     )",
                    params![mail_account_id, stable_id],
                )?;
                tx.execute(
                    "DELETE FROM mail_messages_cache
                     WHERE account_id = ?1 AND cache_message_id = ?2",
                    params![mail_account_id, stable_id],
                )?;
                continue;
            }

            tx.execute(
                "DELETE FROM kv_cache WHERE cache_key=?1 AND namespace='attachment-cache-meta'",
                [format!(
                    "attachment_cache:deleted_message:{mail_account_id}:{}",
                    item.message_id
                )],
            )?;
            let observed_generation = item
                .attachments
                .iter()
                .filter_map(|a| a.auth_generation)
                .chain(
                    item.inline_asset_refs
                        .iter()
                        .flatten()
                        .filter_map(|a| a.auth_generation),
                )
                .filter(|generation| *generation > 0)
                .max();
            if let Some(generation) = observed_generation {
                tx.execute(
                    "INSERT INTO kv_cache(cache_key, namespace, payload_json, updated_at)
                     VALUES (?1,'attachment-cache-meta',?2,?3)
                     ON CONFLICT(cache_key) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at
                     WHERE CAST(kv_cache.payload_json AS INTEGER)<CAST(excluded.payload_json AS INTEGER)",
                    params![format!("attachment_cache:mailbox_auth_gen:{mail_account_id}"), generation.to_string(), now],
                )?;
                tx.execute(
                    "UPDATE attachment_cache_entries SET pending_delete=1 WHERE mailbox=?1 AND auth_generation<?2",
                    params![mail_account_id,generation],
                )?;
            }
            let payload_json = serde_json::to_string(item).unwrap_or_else(|_| "{}".to_string());
            let row_id: i64 = tx.query_row(
                "INSERT INTO mail_messages_cache (account_id, cache_message_id, thread_id, message_handle, conversation_id, payload_json, updated_at, sort_ts, body_present, metadata_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, json_remove(?6, '$.body'))
                 ON CONFLICT(account_id, cache_message_id) DO UPDATE SET
                   thread_id = excluded.thread_id,
                   message_handle = excluded.message_handle,
                   conversation_id = excluded.conversation_id,
                   payload_json = excluded.payload_json,
                   updated_at = excluded.updated_at,
                   sort_ts = excluded.sort_ts,
                   body_present = excluded.body_present,
                   metadata_json = excluded.metadata_json
                 RETURNING rowid",
                params![
                    mail_account_id,
                    stable_id,
                    item.thread_id,
                    item.message_id,
                    item.conversation_id,
                    payload_json,
                    now,
                    item.timestamp.and_then(|ts| i64::try_from(ts).ok()).unwrap_or(0),
                    !item.body_missing,
                ],
                |row| row.get(0),
            )?;
            let participants = format!(
                "{} {} {}",
                serde_json::to_string(&item.from).unwrap_or_default(),
                serde_json::to_string(&item.to).unwrap_or_default(),
                serde_json::to_string(&item.cc).unwrap_or_default(),
            );
            let body = item
                .body
                .as_deref()
                .filter(|body| !body.is_empty())
                .unwrap_or(&item.snippet);
            // Label/read-only changes must not re-tokenize an unchanged body.
            let indexed: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mail_message_fts
                   WHERE rowid = ?1 AND title = ?2 AND body = ?3 AND participants = ?4)",
                params![row_id, item.subject, body, participants],
                |row| row.get(0),
            )?;
            if !indexed {
                tx.execute("DELETE FROM mail_message_fts WHERE rowid = ?1", [row_id])?;
                tx.execute(
                    "INSERT INTO mail_message_fts(rowid, title, body, participants) VALUES (?1, ?2, ?3, ?4)",
                    params![row_id, item.subject, body, participants],
                )?;
            }

            for att in &item.attachments {
                let att_key = format!("{attachment_resource_id}:{}", att.id);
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
                        attachment_resource_id,
                        att.byte_size.unwrap_or(0) as i64,
                        att.content_type,
                        now
                    ],
                )?;
            }
        }

        for thread_id in invalidated_threads {
            for key in [
                format!("mail:thread:{mail_account_id}:{thread_id}:"),
                format!("mail:message:{mail_account_id}:{thread_id}:"),
            ] {
                tx.execute(
                    "DELETE FROM kv_cache
                     WHERE substr(cache_key, 1, length(?1)) = ?1
                       AND CASE WHEN json_valid(payload_json)
                         THEN json_extract(payload_json, '$.desktopCacheAbsent') IS NULL
                         ELSE true END",
                    [key],
                )?;
            }
        }
        if invalidate_list_snapshots {
            tx.execute(
                "DELETE FROM kv_cache WHERE namespace = 'mail-inbox'
                   AND substr(cache_key, 1, length(?1)) = ?1",
                [format!("mail:inbox:{mail_account_id}:")],
            )?;
        } else if invalidate_all_snapshots {
            // A cached continuation page has no native cursor or timestamp to
            // discover a Trash move. Drop only this mailbox's All Mail pages.
            tx.execute(
                "DELETE FROM kv_cache WHERE namespace = 'mail-inbox'
                   AND (substr(cache_key, 1, length(?1)) = ?1
                     OR substr(cache_key, 1, length(?2)) = ?2)",
                params![
                    format!("mail:inbox:{mail_account_id}:all:"),
                    format!("mail:inbox:{mail_account_id}:all-v2:")
                ],
            )?;
        }

        if invalidate_workflow_snapshots && !invalidate_list_snapshots {
            for view in ["inbox", "unread", "important", "other", "archive"] {
                tx.execute(
                    "DELETE FROM kv_cache WHERE namespace = 'mail-inbox'
                     AND substr(cache_key, 1, length(?1)) = ?1",
                    [format!("mail:inbox:{mail_account_id}:{view}:")],
                )?;
            }
        }

        for stale_id in &cleanup_row_ids {
            tx.execute(
                "DELETE FROM mail_threads_cache WHERE account_id = ?1 AND thread_id = ?2",
                params![mail_account_id, stale_id],
            )?;
        }

        let projection_changed = !touched_logical_ids.is_empty();
        for thread_id in touched_logical_ids {
            let msgs = read_projected_mail_messages(&tx, mail_account_id, &thread_id, true)?;
            if msgs.is_empty() {
                continue;
            }
            let mut views: HashSet<String> = HashSet::new();
            if msgs.iter().any(|m| m.starred) {
                views.insert("starred".to_owned());
            }
            for m in &msgs {
                for folder in &m.folders {
                    let folder = canonical_mail_folder(folder);
                    if !folder.is_empty() && folder != "all" {
                        views.insert(folder.clone());
                    }
                    if folder == "inbox" && m.unread {
                        views.insert("unread".to_owned());
                    }
                }
            }
            let members: Vec<_> = msgs.iter().collect();
            let Some(full) = project_mail_thread(&thread_id, &members, false) else {
                continue;
            };
            let all: Vec<_> = members
                .iter()
                .copied()
                .filter(|m| included_in_all_mail(m))
                .collect();
            if all.len() == members.len() {
                write_mail_thread_view(&tx, mail_account_id, "all", &thread_id, &full, &now)?;
            } else if let Some(projection) = project_mail_thread(&thread_id, &all, false) {
                write_mail_thread_view(&tx, mail_account_id, "all", &thread_id, &projection, &now)?;
            }
            // The server's archive view excludes a conversation with any
            // active inbox member. A new inbound message reopens the logical
            // conversation, even if its older messages remain locally archived.
            if msgs.iter().any(|m| {
                included_in_all_mail(m)
                    && m.folders
                        .iter()
                        .any(|folder| canonical_mail_folder(folder) == "inbox")
            }) {
                views.remove("archive");
            }
            for folder in views {
                if folder == "sent" {
                    if let Some(sent) = project_mail_thread(&thread_id, &members, true) {
                        write_mail_thread_view(
                            &tx,
                            mail_account_id,
                            &folder,
                            &thread_id,
                            &sent,
                            &now,
                        )?;
                    }
                } else {
                    write_mail_thread_view(&tx, mail_account_id, &folder, &thread_id, &full, &now)?;
                }
            }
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
        if !items.is_empty() {
            tx.execute(
                "INSERT INTO sync_cursors (scope_kind, resource_key, cursor, updated_at)
                 VALUES ('mail_projection', ?1, '', ?2)
                 ON CONFLICT(scope_kind, resource_key) DO UPDATE SET
                 updated_at = excluded.updated_at",
                params![mail_account_id, now],
            )?;
        }

        tx.commit()?;
        Ok(projection_changed)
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
                    "SELECT COALESCE(SUM(threads), 0), MIN(first_ts), MAX(last_ts)
                     FROM (
                         SELECT COUNT(DISTINCT thread_id) AS threads,
                                MIN(CASE WHEN sort_ts > 0 THEN sort_ts END) AS first_ts,
                                MAX(CASE WHEN sort_ts > 0 THEN sort_ts END) AS last_ts
                         FROM mail_threads_cache GROUP BY account_id
                     )",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?
            };

        let synced_bodies: i64 = if let Some(acc) = mail_account_id {
            self.conn.query_row(
                "SELECT COUNT(*) FROM mail_messages_cache
                 WHERE account_id = ?1 AND body_present = 1",
                params![acc],
                |r| r.get(0),
            )?
        } else {
            self.conn.query_row(
                "SELECT COUNT(*) FROM mail_messages_cache
                 WHERE body_present = 1",
                [],
                |r| r.get(0),
            )?
        };

        let last_synced_at: Option<String> = self
            .conn
            .query_row(
                "SELECT MAX(CASE WHEN json_valid(cursor) THEN json_extract(cursor, '$.lastSyncedAt') END)
                 FROM sync_cursors WHERE scope_kind = 'mail_sync'
                   AND (?1 IS NULL OR substr(resource_key, 1, length(?1) + 1) = ?1 || ':')",
                params![mail_account_id],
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
        range_key: &str,
        before_sort_ts: Option<i64>,
        before_thread_id: Option<&str>,
        limit: usize,
    ) -> Result<Option<Value>, StorageError> {
        let cap = limit.clamp(1, 50) as i64;
        let native_updated_at = self
            .get_sync_cursor("mail_projection", mail_account_id)?
            .map(|entry| entry.updated_at);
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
            // A partial cursor (especially another mailbox's) does not prove
            // absence. Show an empty folder only after this mailbox backfilled.
            let completed: bool = self.conn.query_row(
                "SELECT EXISTS (
                    SELECT 1 FROM sync_cursors WHERE scope_kind = 'mail_sync'
                      AND resource_key = ?1
                      AND CASE WHEN json_valid(cursor) THEN json_extract(cursor, '$.backfillDone') END = 1
                 )",
                params![format!("{mail_account_id}:{range_key}")],
                |r| r.get(0),
            )?;
            if !completed {
                return Ok(None);
            }
            return Ok(Some(json!({
                "threads": [],
                "nextCursor": Value::Null,
                "nativeUpdatedAt": native_updated_at,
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

        let mut threads = Vec::with_capacity(page_rows.len());
        for (_, id, raw) in page_rows {
            let Ok(mut row) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            // Pre-identity SQLite rows can remain untouched by incremental sync.
            // Backfill just this page from metadata, without reading bodies or
            // rewriting the user's cache and sync checkpoint.
            if row.is_object()
                && row.get("originalThreadIds").is_none()
                && (folder == "sent" || row["conversationId"].is_string())
            {
                let messages = read_projected_mail_messages(&self.conn, mail_account_id, id, true)?;
                let ids: std::collections::BTreeSet<_> =
                    messages.iter().map(|m| &m.thread_id).collect();
                row["originalThreadIds"] = json!(ids);
                if folder == "sent"
                    && let Some(sent) = messages.iter().rev().find(|m| is_visible_sent(m))
                {
                    row["trackingMessageId"] = json!(sent.message_id);
                }
            }
            threads.push(row);
        }

        Ok(Some(json!({
            "threads": threads,
            "nextCursor": next_cursor,
            "nativeUpdatedAt": native_updated_at,
            "source": "sqlite"
        })))
    }

    pub fn read_mail_thread_local(
        &self,
        mail_account_id: &str,
        thread_id: &str,
    ) -> Result<Option<Value>, StorageError> {
        self.read_mail_thread_page_local(mail_account_id, thread_id, None, false)
    }

    pub fn read_mail_thread_page_local(
        &self,
        mail_account_id: &str,
        thread_id: &str,
        cursor: Option<&str>,
        original_only: bool,
    ) -> Result<Option<Value>, StorageError> {
        let (before_ts, before_id) = match cursor {
            None => (i64::MAX, ""),
            Some(cursor) => {
                let parsed = cursor
                    .strip_prefix("sqlite-thread:")
                    .and_then(|tail| tail.split_once(':'))
                    .and_then(|(ts, id)| Some((ts.parse::<i64>().ok()?, id)))
                    .filter(|(_, id)| uuid::Uuid::parse_str(id).is_ok());
                let Some(key) = parsed else { return Ok(None) };
                key
            }
        };
        let mut stmt = self.conn.prepare_cached(
            "WITH raw AS (
                SELECT metadata_json, updated_at, sort_ts, cache_message_id
                FROM mail_messages_cache
                WHERE account_id = ?1 AND thread_id = ?2
                    AND (sort_ts, cache_message_id) < (?3, ?4)
                ORDER BY sort_ts DESC, cache_message_id DESC LIMIT ?5
             ), merged AS (
                SELECT metadata_json, updated_at, sort_ts, cache_message_id
                FROM mail_messages_cache
                WHERE NOT ?6 AND account_id = ?1 AND conversation_id = ?2 AND thread_id <> ?2
                    AND (sort_ts, cache_message_id) < (?3, ?4)
                ORDER BY sort_ts DESC, cache_message_id DESC LIMIT ?5
             )
             SELECT * FROM raw UNION ALL SELECT * FROM merged
             ORDER BY sort_ts DESC, cache_message_id DESC LIMIT ?5",
        )?;
        let rows = stmt
            .query_map(
                params![
                    mail_account_id,
                    thread_id,
                    before_ts,
                    before_id,
                    NATIVE_THREAD_PAGE_SIZE + 1,
                    original_only
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.is_empty() && cursor.is_none() {
            return Ok(None);
        }
        let mut projected = Vec::new();
        let mut byte_count = 1024; // response/cursor overhead
        let mut consumed = 0;
        for (raw, _, _, _) in rows.iter().take(NATIVE_THREAD_PAGE_SIZE) {
            let Ok(m) = serde_json::from_str::<DesktopMailSyncItemPayload>(raw) else {
                consumed += 1;
                continue;
            };
            let mut row = json!({
                    "id": m.message_id,
                    "from": m.from,
                    "to": m.to,
                    "cc": m.cc,
                    "replyTo": m.reply_to,
                    "subject": m.subject,
                    "timestamp": m.timestamp,
                    "snippet": m.snippet,
                    "body": "",
                    "bodyMissing": true,
                    "unread": m.unread,
                    "sent": m.folders.iter().any(|folder| canonical_mail_folder(folder) == "sent"),
                    "truncated": m.truncated,
                    "inlineIds": m.inline_ids,
                    "inlineAssetRefs": m.inline_asset_refs,
                    "attachments": m.attachments,
                    "files": m.files,
                    "originalThreadId": m.thread_id,
                    "conversationId": m.conversation_id,
            });
            let mut size = row.to_string().len() + 1;
            if size > NATIVE_THREAD_PAGE_BYTES - 1024 {
                // Keep the entry navigable when its contact/attachment header
                // alone is enormous. The single-message request keeps the
                // original attachment and recipient metadata.
                for field in ["to", "cc", "replyTo", "inlineIds", "attachments", "files"] {
                    row[field] = json!([]);
                }
                row["attachmentsDeferred"] = json!(true);
                if let Some(from) = row["from"].as_array_mut() {
                    from.truncate(1);
                }
                size = row.to_string().len() + 1;
            }
            if byte_count + size > NATIVE_THREAD_PAGE_BYTES {
                break;
            }
            byte_count += size;
            projected.push(row);
            consumed += 1;
        }
        let next_cursor = if rows.len() > consumed && consumed > 0 {
            let (_, _, ts, id) = &rows[consumed - 1];
            Some(format!("sqlite-thread:{ts}:{id}"))
        } else {
            None
        };
        let native_updated_at = rows[..consumed]
            .iter()
            .map(|(_, updated_at, _, _)| updated_at)
            .max();
        projected.reverse();
        Ok(Some(json!({
            "messages": projected,
            "nextCursor": next_cursor,
            "nativeUpdatedAt": native_updated_at,
            "source": "sqlite"
        })))
    }

    pub fn read_mail_message_local(
        &self,
        mail_account_id: &str,
        thread_id: &str,
        message_id: &str,
    ) -> Result<Option<Value>, StorageError> {
        let row: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT payload_json, updated_at FROM mail_messages_cache
                 WHERE account_id = ?1 AND thread_id = ?2 AND message_handle = ?3",
                params![mail_account_id, thread_id, message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((raw, native_updated_at)) = row else {
            return Ok(None);
        };
        let Ok(m) = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw) else {
            return Ok(None);
        };
        Ok(Some(json!({
            "nativeUpdatedAt": native_updated_at,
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
                "unread": m.unread,
                "sent": m.folders.iter().any(|folder| canonical_mail_folder(folder) == "sent"),
                "truncated": m.truncated,
                "inlineIds": m.inline_ids,
                "inlineAssetRefs": m.inline_asset_refs,
                "attachments": m.attachments,
                "files": m.files,
            }
        })))
    }

    pub fn build_managed_cache_rel_path(
        part_kind: &str,
        mailbox: &str,
        asset_id: &str,
        source_revision: &str,
        variant: &str,
    ) -> Result<String, StorageError> {
        let acct = sanitize_cache_id(mailbox)?;
        let asset = sanitize_cache_id(asset_id)?;
        let rev = sanitize_cache_id(source_revision)?;
        let rel = match (part_kind, variant) {
            ("att", "original") => format!("attachments/mail/att/{acct}/{asset}/{rev}.bin"),
            ("cid", "original") => format!("attachments/mail/cid/{acct}/{asset}/{rev}.bin"),
            ("chat_att", "original") => format!("attachments/chat/att/{acct}/{asset}/{rev}.bin"),
            ("att" | "cid", "thumb") => {
                format!("thumbnails/mail/th/{acct}/{asset}/{rev}/s320-v1.webp")
            }
            _ => {
                return Err(StorageError::Path(PathError::PathTraversal(format!(
                    "{part_kind}:{variant}"
                ))));
            }
        };
        Ok(rel)
    }

    pub(crate) fn attachment_message_deleted(
        &self,
        mailbox: &str,
        message_id: &str,
    ) -> Result<bool, StorageError> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM kv_cache WHERE cache_key=?3 AND namespace='attachment-cache-meta')
             OR EXISTS(
                SELECT 1 FROM mail_messages_cache
                WHERE account_id = ?1 AND message_handle = ?2
                  AND json_extract(payload_json, '$.deletedAt') IS NOT NULL
            )",
            params![mailbox, message_id, format!("attachment_cache:deleted_message:{mailbox}:{message_id}")],
            |r| r.get(0),
        )?)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn put_attachment_cache_entry(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
        mailbox: &str,
        asset_id: &str,
        source_revision: &str,
        variant: &str,
        part_kind: &str,
        message_id: &str,
        auth_generation: i64,
        mime_type: &str,
        bytes: &[u8],
        limit_bytes: u64,
        now_secs: i64,
    ) -> Result<bool, StorageError> {
        let byte_size = bytes.len() as u64;
        if limit_bytes == 0 || byte_size > limit_bytes || byte_size > 32 * 1024 * 1024 {
            return Ok(false);
        }
        // Refuse writing for deleted messages or stale auth generations.
        if self.attachment_message_deleted(mailbox, message_id)? {
            return Ok(false);
        }
        if let Some(known_gen) = self.mailbox_auth_generation(mailbox)?
            && auth_generation < known_gen
        {
            return Ok(false);
        }
        let rel = Self::build_managed_cache_rel_path(
            part_kind,
            mailbox,
            asset_id,
            source_revision,
            variant,
        )?;
        let account_root = paths.account_dir(scope);
        let dest = safe_managed_cache_subpath(&account_root, &rel)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let digest = hex::encode(Sha256::digest(bytes));
        let _quota = crate::attachment_quota::lock(paths)?;
        if !crate::attachment_quota::reserve(paths, limit_bytes, byte_size, now_secs)?.fits
            || crate::available_disk_space(&account_root).is_some_and(|n| n < byte_size)
        {
            return Ok(false);
        }
        let mut temp = tempfile::Builder::new()
            .prefix("cache.part.")
            .tempfile_in(dest.parent().unwrap())?;
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        let expires_at = now_secs + ATTACHMENT_CACHE_TTL_SECS;
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO attachment_cache_entries (
                scope, mailbox, asset_id, source_revision, variant, part_kind,
                message_id, auth_generation, relative_path, byte_size, digest,
                mime_type, cached_at, expires_at, last_accessed_at, pending_delete
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?13, 0)
            ON CONFLICT (scope, mailbox, asset_id, source_revision, variant) DO UPDATE SET
                message_id = excluded.message_id,
                part_kind = excluded.part_kind,
                auth_generation = excluded.auth_generation,
                relative_path = excluded.relative_path,
                byte_size = excluded.byte_size,
                digest = excluded.digest,
                mime_type = excluded.mime_type,
                cached_at = excluded.cached_at,
                expires_at = excluded.expires_at,
                last_accessed_at = excluded.last_accessed_at,
                pending_delete = 0",
            params![
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
                part_kind,
                message_id,
                auth_generation,
                rel,
                byte_size as i64,
                digest,
                mime_type,
                now_secs,
                expires_at,
            ],
        )?;
        temp.persist(&dest).map_err(|err| err.error)?;
        if let Err(error) = tx.commit() {
            let _ = fs::remove_file(&dest);
            return Err(error.into());
        }
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_attachment_cache_entry(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
        mailbox: &str,
        asset_id: &str,
        source_revision: &str,
        variant: &str,
        auth_generation: i64,
        now_secs: i64,
    ) -> Result<Option<Vec<u8>>, StorageError> {
        let row: Option<(String, i64, String, i64, i64, i64, String)> = self
            .conn
            .query_row(
                "SELECT relative_path, byte_size, digest, auth_generation, expires_at, pending_delete, part_kind
                 FROM attachment_cache_entries
                 WHERE scope = ?1 AND mailbox = ?2 AND asset_id = ?3 AND source_revision = ?4 AND variant = ?5",
                params![scope, mailbox, asset_id, source_revision, variant],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?;
        let Some((rel, expected_size, expected_digest, row_gen, expires_at, pending_delete, kind)) =
            row
        else {
            return Ok(None);
        };
        if pending_delete != 0
            || row_gen != auth_generation
            || expires_at <= now_secs
            || Self::build_managed_cache_rel_path(
                &kind,
                mailbox,
                asset_id,
                source_revision,
                variant,
            )
            .as_ref()
            .ok()
                != Some(&rel)
        {
            let _ = self.mark_attachment_cache_pending_delete(
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
            );
            return Ok(None);
        }
        let account_root = paths.account_dir(scope);
        let full_path = match safe_managed_cache_subpath(&account_root, &rel) {
            Ok(p) => p,
            Err(_) => {
                let _ = self.delete_attachment_cache_row(
                    scope,
                    mailbox,
                    asset_id,
                    source_revision,
                    variant,
                );
                return Ok(None);
            }
        };
        let Ok(file_meta) = fs::metadata(&full_path) else {
            let _ = self.delete_attachment_cache_row(
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
            );
            return Ok(None);
        };
        if file_meta.len() > 32 * 1024 * 1024 || file_meta.len() as i64 != expected_size {
            let _ = fs::remove_file(&full_path);
            let _ = self.delete_attachment_cache_row(
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
            );
            return Ok(None);
        }
        let Ok(bytes) = fs::read(&full_path) else {
            let _ = self.delete_attachment_cache_row(
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
            );
            return Ok(None);
        };
        if bytes.len() as i64 != expected_size
            || hex::encode(Sha256::digest(&bytes)) != expected_digest
        {
            let _ = fs::remove_file(&full_path);
            let _ = self.delete_attachment_cache_row(
                scope,
                mailbox,
                asset_id,
                source_revision,
                variant,
            );
            return Ok(None);
        }
        // Only update LRU access time; never refresh cached_at or expires_at.
        let _ = self.conn.execute(
            "UPDATE attachment_cache_entries SET last_accessed_at = ?6
             WHERE scope = ?1 AND mailbox = ?2 AND asset_id = ?3 AND source_revision = ?4 AND variant = ?5",
            params![scope, mailbox, asset_id, source_revision, variant, now_secs],
        );
        Ok(Some(bytes))
    }

    fn mark_attachment_cache_pending_delete(
        &self,
        scope: &str,
        mailbox: &str,
        asset_id: &str,
        source_revision: &str,
        variant: &str,
    ) -> Result<(), StorageError> {
        self.conn.execute(
            "UPDATE attachment_cache_entries SET pending_delete = 1
             WHERE scope = ?1 AND mailbox = ?2 AND asset_id = ?3 AND source_revision = ?4 AND variant = ?5",
            params![scope, mailbox, asset_id, source_revision, variant],
        )?;
        Ok(())
    }

    fn delete_attachment_cache_row(
        &self,
        scope: &str,
        mailbox: &str,
        asset_id: &str,
        source_revision: &str,
        variant: &str,
    ) -> Result<(), StorageError> {
        self.conn.execute(
            "DELETE FROM attachment_cache_entries
             WHERE scope = ?1 AND mailbox = ?2 AND asset_id = ?3 AND source_revision = ?4 AND variant = ?5",
            params![scope, mailbox, asset_id, source_revision, variant],
        )?;
        Ok(())
    }

    pub fn invalidate_attachment_cache_for_message(
        &self,
        scope: &str,
        mailbox: &str,
        message_id: &str,
    ) -> Result<usize, StorageError> {
        let count = self.conn.execute(
            "UPDATE attachment_cache_entries SET pending_delete = 1
             WHERE scope = ?1 AND mailbox = ?2 AND message_id = ?3",
            params![scope, mailbox, message_id],
        )?;
        Ok(count)
    }

    pub fn invalidate_attachment_cache_for_auth(
        &self,
        scope: &str,
        mailbox: &str,
        max_invalid_generation: i64,
    ) -> Result<usize, StorageError> {
        let count = self.conn.execute(
            "UPDATE attachment_cache_entries SET pending_delete = 1
             WHERE scope = ?1 AND mailbox = ?2 AND auth_generation <= ?3",
            params![scope, mailbox, max_invalid_generation],
        )?;
        Ok(count)
    }

    pub fn mailbox_auth_generation(&self, mailbox: &str) -> Result<Option<i64>, StorageError> {
        let key = format!("attachment_cache:mailbox_auth_gen:{mailbox}");
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT payload_json FROM kv_cache WHERE cache_key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|s| s.trim().parse::<i64>().ok()))
    }

    /// Observe an authoritative `auth_generation` for `mailbox` using an atomic monotonic CAS.
    /// Returns `Ok(true)` if `auth_generation` matches or advances the known generation (invalidating older entries);
    /// returns `Ok(false)` if `auth_generation` is stale (`<` known) or invalid (`<= 0`).
    pub fn observe_mailbox_auth_generation(
        &mut self,
        scope: &str,
        mailbox: &str,
        auth_generation: i64,
    ) -> Result<bool, StorageError> {
        if auth_generation <= 0 {
            return Ok(false);
        }
        let key = format!("attachment_cache:mailbox_auth_gen:{mailbox}");
        let now = Utc::now().timestamp();
        let changed = self.conn.execute(
            "INSERT INTO kv_cache (cache_key, namespace, payload_json, updated_at)
             VALUES (?1, 'attachment-cache-meta', ?2, ?3)
             ON CONFLICT (cache_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at
             WHERE CAST(kv_cache.payload_json AS INTEGER) < CAST(excluded.payload_json AS INTEGER)",
            params![key, auth_generation.to_string(), now],
        )?;
        let current = self.mailbox_auth_generation(mailbox)?;
        if let Some(known) = current {
            if auth_generation < known {
                return Ok(false);
            }
            if changed > 0 && auth_generation > 1 {
                let _ =
                    self.invalidate_attachment_cache_for_auth(scope, mailbox, auth_generation - 1)?;
            }
            return Ok(true);
        }
        Ok(false)
    }

    pub fn last_attachment_eviction_at(&self, scope: &str) -> Result<Option<i64>, StorageError> {
        let key = format!("attachment_cache:last_eviction_at:{scope}");
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT payload_json FROM kv_cache WHERE cache_key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|s| s.trim().parse::<i64>().ok()))
    }

    pub fn record_attachment_eviction_at(
        &self,
        scope: &str,
        now_secs: i64,
    ) -> Result<(), StorageError> {
        let key = format!("attachment_cache:last_eviction_at:{scope}");
        self.conn.execute(
            "INSERT INTO kv_cache (cache_key, namespace, payload_json, updated_at)
             VALUES (?1, 'attachment-cache-meta', ?2, ?3)
             ON CONFLICT (cache_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at",
            params![key, now_secs.to_string(), now_secs],
        )?;
        Ok(())
    }

    /// Run attachment cache eviction only when `force` is true or >= 24h elapsed since last success.
    /// Uses per-scope concurrency exclusion so overlapping triggers never run duplicate scans.
    pub fn run_attachment_cache_eviction_if_due(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
        limit_bytes: u64,
        now_secs: i64,
        force: bool,
    ) -> Result<AttachmentEvictionReport, StorageError> {
        self.run_attachment_cache_eviction_inner(
            paths,
            scope,
            limit_bytes,
            now_secs,
            AttachmentEviction::Scheduled { force },
        )
    }

    pub fn run_attachment_cache_eviction(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
        limit_bytes: u64,
        now_secs: i64,
    ) -> Result<u64, StorageError> {
        let report = self.run_attachment_cache_eviction_inner(
            paths,
            scope,
            limit_bytes,
            now_secs,
            AttachmentEviction::Manual,
        )?;
        Ok(report.freed_bytes)
    }

    fn run_attachment_cache_eviction_inner(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
        limit_bytes: u64,
        now_secs: i64,
        eviction: AttachmentEviction,
    ) -> Result<AttachmentEvictionReport, StorageError> {
        let lock = eviction_lock_for_scope(scope);
        let Ok(_guard) = lock.try_lock() else {
            return Ok(AttachmentEvictionReport::default());
        };
        if matches!(eviction, AttachmentEviction::Scheduled { force: false })
            && let Some(last) = self.last_attachment_eviction_at(scope)?
            && now_secs.saturating_sub(last) < ATTACHMENT_EVICTION_INTERVAL_SECS
        {
            return Ok(AttachmentEvictionReport::default());
        }
        let _quota = crate::attachment_quota::lock(paths)?;
        let (mut freed, mut had_locked_failures) =
            self.remove_managed_files(paths, scope, Some(now_secs))?;

        // 2. Clean stale temp/attachments files (>7d) and orphaned .part files (>24h).
        {
            freed += cleanup_stale_files_in_dir(
                &paths.temp_attachments_dir(scope),
                now_secs,
                TEMP_ATTACHMENT_TTL_SECS,
            );
            for dir in [
                paths.account_attachments_dir(scope),
                paths.account_thumbnails_dir(scope),
                paths.temp_attachments_dir(scope),
            ] {
                freed += cleanup_stale_part_files_in_dir(&dir, now_secs, STALE_PART_FILE_TTL_SECS);
            }
        }

        let reclaimed = crate::attachment_quota::reserve(paths, limit_bytes, 0, now_secs)?;
        freed += reclaimed.freed;
        had_locked_failures |= reclaimed.locked;
        if matches!(eviction, AttachmentEviction::Scheduled { .. }) && !had_locked_failures {
            self.record_attachment_eviction_at(scope, now_secs)?;
        }
        Ok(AttachmentEvictionReport {
            executed: true,
            freed_bytes: freed,
            had_locked_failures,
        })
    }

    pub fn clear_managed_attachment_cache(
        &mut self,
        paths: &DesktopPaths,
        scope: &str,
    ) -> Result<u64, StorageError> {
        let lock = eviction_lock_for_scope(scope);
        let _guard = lock.lock().unwrap();
        let _quota = crate::attachment_quota::lock(paths)?;
        Ok(self.remove_managed_files(paths, scope, None)?.0)
    }

    fn remove_managed_files(
        &self,
        paths: &DesktopPaths,
        scope: &str,
        expired_at: Option<i64>,
    ) -> Result<(u64, bool), StorageError> {
        let account_root = paths.account_dir(scope);
        let mut stmt = self.conn.prepare(
            "SELECT mailbox, asset_id, source_revision, variant, relative_path, part_kind
             FROM attachment_cache_entries WHERE scope = ?1 AND
             (?2 IS NULL OR pending_delete <> 0 OR expires_at <= ?2)",
        )?;
        let entries = stmt
            .query_map(params![scope, expired_at], |r| {
                Ok([
                    r.get::<_, String>(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ])
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        let mut removed = 0;
        let mut locked = false;
        for [mailbox, asset, rev, variant, rel, kind] in entries {
            if Self::build_managed_cache_rel_path(&kind, &mailbox, &asset, &rev, &variant)
                .ok()
                .as_ref()
                == Some(&rel)
                && let Ok(path) = safe_managed_cache_subpath(&account_root, &rel)
            {
                let len = fs::symlink_metadata(&path)
                    .map(|meta| meta.len())
                    .unwrap_or(0);
                match fs::remove_file(path) {
                    Ok(()) => removed += len,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
                    Err(_) => {
                        locked = true;
                        self.mark_attachment_cache_pending_delete(
                            scope, &mailbox, &asset, &rev, &variant,
                        )?;
                        continue;
                    }
                }
            }
            self.delete_attachment_cache_row(scope, &mailbox, &asset, &rev, &variant)?;
        }
        Ok((removed, locked))
    }
}

fn cleanup_stale_files_in_dir(dir: &Path, now_secs: i64, max_age_secs: i64) -> u64 {
    let Ok(Some(canon_root)) = verify_managed_root_boundary(dir) else {
        return 0;
    };
    cleanup_stale_files_in_dir_inner(dir, &canon_root, now_secs, max_age_secs)
}

fn cleanup_stale_files_in_dir_inner(
    dir: &Path,
    canon_root: &Path,
    now_secs: i64,
    max_age_secs: i64,
) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut freed = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if crate::paths::is_link_or_reparse(&meta) {
                continue;
            }
            if let Ok(canon_path) = fs::canonicalize(&path)
                && !canon_path.starts_with(canon_root)
            {
                continue;
            }
            if meta.is_dir() {
                freed +=
                    cleanup_stale_files_in_dir_inner(&path, canon_root, now_secs, max_age_secs);
            } else if meta.is_file()
                && let Ok(modified) = meta.modified()
                && let Ok(elapsed) = modified.duration_since(std::time::UNIX_EPOCH)
                && (now_secs - elapsed.as_secs() as i64) >= max_age_secs
                && fs::remove_file(&path).is_ok()
            {
                freed += meta.len();
            }
        }
    }
    freed
}

fn cleanup_stale_part_files_in_dir(dir: &Path, now_secs: i64, max_age_secs: i64) -> u64 {
    let Ok(Some(canon_root)) = verify_managed_root_boundary(dir) else {
        return 0;
    };
    cleanup_stale_part_files_in_dir_inner(dir, &canon_root, now_secs, max_age_secs)
}

fn cleanup_stale_part_files_in_dir_inner(
    dir: &Path,
    canon_root: &Path,
    now_secs: i64,
    max_age_secs: i64,
) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut freed = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if crate::paths::is_link_or_reparse(&meta) {
                continue;
            }
            if let Ok(canon_path) = fs::canonicalize(&path)
                && !canon_path.starts_with(canon_root)
            {
                continue;
            }
            if meta.is_dir() {
                freed += cleanup_stale_part_files_in_dir_inner(
                    &path,
                    canon_root,
                    now_secs,
                    max_age_secs,
                );
            } else if meta.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.contains(".part."))
                && let Ok(modified) = meta.modified()
                && let Ok(elapsed) = modified.duration_since(std::time::UNIX_EPOCH)
                && (now_secs - elapsed.as_secs() as i64) >= max_age_secs
                && fs::remove_file(&path).is_ok()
            {
                freed += meta.len();
            }
        }
    }
    freed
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
    fn read_only_online_backup_preserves_committed_wal_data_without_creating_source() {
        let temp = tempdir().unwrap();
        let source = temp.path().join("source.db");
        let target = temp.path().join("snapshots/backup.db");
        let mut db = LocalDatabase::open(&source).unwrap();
        db.conn()
            .pragma_update(None, "wal_autocheckpoint", 0)
            .unwrap();
        db.put_kv("mail", "before", "{\"ok\":true}").unwrap();
        assert!(
            fs::metadata(temp.path().join("source.db-wal"))
                .unwrap()
                .len()
                > 0
        );
        // A separate source connection must include committed WAL contents
        // but not a currently uncommitted writer transaction.
        let tx = db.conn_mut().transaction().unwrap();
        tx.execute(
            "UPDATE kv_cache SET payload_json = 'null' WHERE cache_key = 'before'",
            [],
        )
        .unwrap();
        LocalDatabase::backup_file(&source, &target).unwrap();
        let copied = LocalDatabase::open(&target).unwrap();
        assert_eq!(
            copied.get_kv("before").unwrap().as_deref(),
            Some("{\"ok\":true}")
        );
        tx.commit().unwrap();
        assert_eq!(db.get_kv("before").unwrap().as_deref(), Some("null"));
        let missing = temp.path().join("missing.db");
        assert!(LocalDatabase::backup_file(&missing, &temp.path().join("bad.db")).is_err());
        assert!(!missing.exists());
    }

    #[test]
    fn v8_upgrade_creates_attachment_cache_without_resetting_local_state() {
        let temp = tempdir().unwrap();
        let path = temp.path().join("v8.db");
        let db = LocalDatabase::open(&path).unwrap();
        db.put_kv("chat", "keep-chat", "{}").unwrap();
        db.set_sync_cursor("mail_sync", "acc:days90", "keep-checkpoint")
            .unwrap();
        db.enqueue_pending_operation("draft-1", "mail_send", "req-1", "{}")
            .unwrap();
        db.conn
            .execute_batch(
                "DROP TABLE attachment_cache_entries;
             DROP TABLE saved_mail_attachments;
             DELETE FROM schema_migrations WHERE version >= 9;",
            )
            .unwrap();
        assert_eq!(db.schema_version().unwrap(), 8);
        drop(db);

        let mut db = LocalDatabase::open(&path).unwrap();
        assert_eq!(db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
        let count: i64 = db
            .conn
            .query_row("SELECT COUNT(*) FROM attachment_cache_entries", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
        assert_eq!(db.get_kv("keep-chat").unwrap().as_deref(), Some("{}"));
        assert_eq!(
            db.get_sync_cursor("mail_sync", "acc:days90")
                .unwrap()
                .unwrap()
                .cursor,
            "keep-checkpoint"
        );
        assert_eq!(db.list_pending_operations().unwrap().len(), 1);
        db.migrate().unwrap();
        db.integrity_check().unwrap();
    }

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
        db.set_sync_cursor("mail_sync", "acc-1", "cur-99").unwrap();

        let backup_path = temp.path().join("snapshots/backup.db");
        db.backup_to(&backup_path).unwrap();
        let backup_db = LocalDatabase::open(&backup_path).unwrap();
        assert_eq!(
            backup_db.get_kv("inbox:1").unwrap().as_deref(),
            Some("{\"ok\":true}")
        );

        db.clear_rebuildable_cache().unwrap();
        assert!(db.get_kv("inbox:1").unwrap().is_none());
        assert!(db.get_sync_cursor("mail_sync", "acc-1").unwrap().is_none());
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
    fn mail_sync_replays_from_the_first_page_after_resume() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("watermark.db");
        let key = "acc-1:days90";
        let reload = |db: &LocalDatabase| -> MailSyncCheckpoint {
            let row = db.get_sync_cursor("mail_sync", key).unwrap().unwrap();
            serde_json::from_str(&row.cursor).unwrap()
        };

        let mut db = LocalDatabase::open(&db_path).unwrap();
        let mut cp = MailSyncCheckpoint::default();
        let backfill_start = "2026-12-19T00:01:00Z";
        cp.record_scan_page(backfill_start, false);
        cp.cursor_id = Some("backfill-cursor".into());
        db.apply_mail_sync_batch("acc-1", &[], key, Some(&cp))
            .unwrap();
        drop(db);

        let mut db = LocalDatabase::open(&db_path).unwrap();
        let mut cp = reload(&db);
        let backfill_end = "2026-12-19T00:02:00Z";
        cp.record_scan_page(backfill_end, true);
        cp.backfill_done = true;
        cp.cursor_id = None;
        assert_eq!(cp.incremental_watermark.as_deref(), Some(backfill_start));
        assert!(cp.last_synced_at.is_some());
        assert_ne!(cp.last_synced_at.as_deref(), Some(backfill_end));
        assert!(cp.scan_started_at.is_none());

        let delta_start = "2026-12-19T00:03:00Z";
        cp.record_scan_page(delta_start, false);
        cp.inc_cursor_id = Some("delta-cursor".into());
        db.apply_mail_sync_batch("acc-1", &[], key, Some(&cp))
            .unwrap();
        drop(db);

        let db = LocalDatabase::open(&db_path).unwrap();
        let mut cp = reload(&db);
        assert_eq!(cp.incremental_watermark.as_deref(), Some(backfill_start));
        assert_eq!(cp.scan_started_at.as_deref(), Some(delta_start));
        let delta_end = "2026-12-19T00:04:00Z";
        cp.record_scan_page(delta_end, true);
        assert_eq!(cp.incremental_watermark.as_deref(), Some(delta_start));
        assert!(cp.last_synced_at.is_some());
        assert_ne!(cp.last_synced_at.as_deref(), Some(delta_end));
        assert!(cp.scan_started_at.is_none());
    }

    #[test]
    fn v3_upgrade_rebuilds_only_mail_cache_and_its_checkpoint() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("upgrade.db");
        let db = LocalDatabase::open(&db_path).unwrap();
        db.conn
            .execute_batch(
                "DELETE FROM schema_migrations WHERE version >= 4;
             DROP TABLE mail_messages_cache;
             CREATE TABLE mail_messages_cache (
               account_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
               conversation_id TEXT, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL,
               PRIMARY KEY (account_id, thread_id, message_id)
             );
             INSERT INTO mail_messages_cache VALUES
                ('acc-1', 'thread-1', 'old-handle', NULL, '{}', ''),
                ('acc-1', 'thread-1', 'new-handle', NULL, '{}', '');",
            )
            .unwrap();
        db.put_kv("mail-thread", "old-thread", "{}").unwrap();
        db.put_kv("chat", "keep-chat", "{}").unwrap();
        db.set_sync_cursor("mail_sync", "acc-1:days90", "old-checkpoint")
            .unwrap();
        db.set_sync_cursor("chat_sync", "channel-1", "keep-checkpoint")
            .unwrap();
        db.enqueue_pending_operation("op-1", "mail_send", "req-1", "{}")
            .unwrap();
        drop(db);

        let db = LocalDatabase::open(&db_path).unwrap();
        assert_eq!(db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
        assert!(
            db.read_mail_thread_local("acc-1", "thread-1")
                .unwrap()
                .is_none()
        );
        assert!(
            db.read_mail_inbox_local("acc-1", "inbox", "days90", None, None, 15)
                .unwrap()
                .is_none()
        );
        assert!(db.get_kv("old-thread").unwrap().is_none());
        assert!(
            db.get_sync_cursor("mail_sync", "acc-1:days90")
                .unwrap()
                .is_none()
        );
        assert!(db.get_kv("keep-chat").unwrap().is_some());
        assert!(
            db.get_sync_cursor("chat_sync", "channel-1")
                .unwrap()
                .is_some()
        );
        assert_eq!(db.list_pending_operations().unwrap().len(), 1);
    }

    #[test]
    fn mail_sync_batch_dedup_folder_move_delete_and_local_reads() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("mail.db");
        let mut db = LocalDatabase::open(&db_path).unwrap();

        let msg1 = DesktopMailSyncItemPayload {
            cache_message_id: Some(uuid::Uuid::from_u128(1).to_string()),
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
            inline_asset_refs: None,
            attachments: vec![DesktopMailSyncAttachment {
                id: "att-1".into(),
                filename: "invoice.pdf".into(),
                content_type: "application/pdf".into(),
                byte_size: Some(1024),
                asset_ref: None,
                source_revision: None,
                auth_generation: None,
            }],
            files: vec!["invoice.pdf".into()],
        };

        let cp1 = MailSyncCheckpoint {
            backfill_done: true,
            last_synced_at: Some("2026-10-01T00:00:00Z".into()),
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
        assert!(
            db.read_mail_inbox_local("acc-2", "inbox", "days90", None, None, 15)
                .unwrap()
                .is_none()
        );
        assert!(
            db.read_mail_inbox_local("acc-1", "archive", "days180", None, None, 15)
                .unwrap()
                .is_none()
        );
        assert!(
            db.read_mail_sync_stats(Some("acc-2"))
                .unwrap()
                .last_synced_at
                .is_none()
        );

        // Read inbox & unread & local message
        let inbox = db
            .read_mail_inbox_local("acc-1", "inbox", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox["threads"].as_array().unwrap().len(), 1);
        let unread = db
            .read_mail_inbox_local("acc-1", "unread", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(unread["threads"].as_array().unwrap().len(), 1);
        let local_msg = db
            .read_mail_message_local("acc-1", "thr-1", "msg-1")
            .unwrap()
            .unwrap();
        assert_eq!(local_msg["message"]["body"], "<p>Full body 1</p>");

        // A server restart changes the action handles, never the archive ID.
        let mut msg1 = msg1;
        msg1.message_id = "handle-after-server-restart".into();
        msg1.attachments[0].id = "attachment-after-server-restart".into();
        let mut legacy = msg1.clone();
        legacy.cache_message_id = None;
        assert!(matches!(
            db.apply_mail_sync_batch("acc-1", &[msg1.clone(), legacy], "acc-1:days90", None),
            Err(StorageError::MissingMailCacheIdentity)
        ));
        assert!(
            db.read_mail_message_local("acc-1", "thr-1", "msg-1")
                .unwrap()
                .is_some()
        );
        let stats = db
            .apply_mail_sync_batch("acc-1", std::slice::from_ref(&msg1), "acc-1:days90", None)
            .unwrap();
        assert_eq!(stats.synced_bodies, 1);
        let detail = db
            .read_mail_thread_local("acc-1", "thr-1")
            .unwrap()
            .unwrap();
        assert_eq!(detail["messages"].as_array().unwrap().len(), 1);
        assert_eq!(detail["messages"][0]["id"], msg1.message_id);
        let attachment_count: i64 = db
            .conn
            .query_row("SELECT count(*) FROM attachments_index", [], |r| r.get(0))
            .unwrap();
        assert_eq!(attachment_count, 1);

        // Move to trash & mark read -> should disappear from inbox/unread and appear in trash
        let mut msg1_moved = msg1.clone();
        msg1_moved.unread = false;
        msg1_moved.folders = vec!["trash".into()];
        db.apply_mail_sync_batch("acc-1", &[msg1_moved], "acc-1:days90", None)
            .unwrap();

        let inbox_after = db
            .read_mail_inbox_local("acc-1", "inbox", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox_after["threads"].as_array().unwrap().len(), 0);
        let trash_after = db
            .read_mail_inbox_local("acc-1", "trash", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(trash_after["threads"].as_array().unwrap().len(), 1);

        // Delete message -> thread removed cleanly
        db.put_kv(
            "mail-thread",
            "mail:thread:acc-1:thr-1:conversation:first",
            "{}",
        )
        .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:acc-1:inbox:first", "{}")
            .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:acc-2:inbox:first", "{}")
            .unwrap();
        db.put_kv(
            "mail-message",
            "mail:message:acc-1:thr-1:msg-1",
            "{\"desktopCacheAbsent\":1}",
        )
        .unwrap();
        let cache_paths =
            DesktopPaths::from_roots(temp.path().join("install"), temp.path().join("data"));
        let cache_scope = "test-scope";
        cache_paths.ensure_account_initialized(cache_scope).unwrap();
        assert!(
            db.put_attachment_cache_entry(
                &cache_paths,
                cache_scope,
                "acc-1",
                "asset-test",
                "rev-1",
                "original",
                "att",
                &msg1.message_id,
                1,
                "application/pdf",
                b"%PDF-test",
                1024,
                1_700_000_100
            )
            .unwrap()
        );
        let mut msg1_deleted = msg1;
        msg1_deleted.message_id = "handle-after-another-restart".into();
        msg1_deleted.deleted_at = Some("2026-12-16T00:00:00Z".into());
        let stats_after_del = db
            .apply_mail_sync_batch("acc-1", &[msg1_deleted], "acc-1:days90", None)
            .unwrap();
        assert_eq!(stats_after_del.synced_threads, 0);
        assert_eq!(stats_after_del.synced_bodies, 0);
        assert!(
            db.get_attachment_cache_entry(
                &cache_paths,
                cache_scope,
                "acc-1",
                "asset-test",
                "rev-1",
                "original",
                1,
                1_700_000_101
            )
            .unwrap()
            .is_none()
        );
        for stale_handle in [
            "handle-after-server-restart",
            "handle-after-another-restart",
        ] {
            assert!(
                !db.put_attachment_cache_entry(
                    &cache_paths,
                    cache_scope,
                    "acc-1",
                    "asset-test",
                    "rev-1",
                    "original",
                    "att",
                    stale_handle,
                    1,
                    "application/pdf",
                    b"%PDF-test",
                    1024,
                    1_700_000_102
                )
                .unwrap(),
                "late cache completion must not resurrect a deleted mail"
            );
        }

        assert!(
            db.get_kv("mail:thread:acc-1:thr-1:conversation:first")
                .unwrap()
                .is_none()
        );
        assert!(db.get_kv("mail:inbox:acc-1:inbox:first").unwrap().is_none());
        assert!(db.get_kv("mail:inbox:acc-2:inbox:first").unwrap().is_some());
        assert!(
            db.get_kv("mail:message:acc-1:thr-1:msg-1")
                .unwrap()
                .is_some()
        );
        assert!(
            db.read_mail_thread_local("acc-1", "thr-1")
                .unwrap()
                .is_none()
        );
    }

    fn base_msg(
        id: u128,
        msg_id: &str,
        thr_id: &str,
        conv_id: Option<&str>,
        ts: u64,
        subj: &str,
    ) -> DesktopMailSyncItemPayload {
        DesktopMailSyncItemPayload {
            cache_message_id: Some(uuid::Uuid::from_u128(id).to_string()),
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
            inline_asset_refs: None,
            attachments: vec![],
            files: vec![],
        }
    }

    #[test]
    fn exports_check_the_synced_message_attachment_and_conversation() {
        let tmp = tempdir().unwrap();
        let paths =
            DesktopPaths::from_roots(tmp.path().join("program"), tmp.path().join("storage"));
        paths.ensure_account_initialized("scope").unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path("scope")).unwrap();
        let mut mail = base_msg(1, "msg", "original", Some("conversation"), 1234, "Test");
        mail.attachments.push(DesktopMailSyncAttachment {
            id: "id".into(),
            filename: "test.pdf".into(),
            content_type: "application/pdf".into(),
            byte_size: Some(4),
            asset_ref: Some("asset".into()),
            source_revision: Some("rev".into()),
            auth_generation: Some(1),
        });
        db.apply_mail_sync_batch("mailbox", &[mail.clone()], "mailbox:all", None)
            .unwrap();
        let mut target = crate::mail_exports::MailExport {
            mailbox: "mailbox".into(),
            thread: "conversation".into(),
            date: String::new(),
            subject: "Test".into(),
            message_id: "msg".into(),
            asset_id: "asset".into(),
            source_revision: "rev".into(),
            auth_generation: 1,
            filename: "test.pdf".into(),
        };
        db.put_attachment_cache_entry(
            &paths,
            "scope",
            "mailbox",
            "asset",
            "rev",
            "original",
            "att",
            "msg",
            1,
            "application/pdf",
            b"test",
            32,
            Utc::now().timestamp(),
        )
        .unwrap();
        assert!(target.save(&paths, &mut db, "scope", 32).unwrap());
        target.asset_id = "other".into();
        assert!(target.open_folder(&paths, &db, "scope").is_err());
        target.asset_id = "asset".into();
        target.filename = "renamed.exe".into();
        assert!(target.save(&paths, &mut db, "scope", 32).is_err());
        target.filename = "test.pdf".into();
        mail.conversation_id = None;
        db.apply_mail_sync_batch("mailbox", &[mail], "mailbox:all", None)
            .unwrap();
        assert!(target.save(&paths, &mut db, "scope", 32).is_err());
        target.thread = "original".into();
        assert!(target.save(&paths, &mut db, "scope", 32).unwrap());
        assert_eq!(
            paths.storage_stats(None).unwrap().saved_attachments_bytes,
            8
        );
    }

    #[test]
    fn mail_progress_commits_each_cursor_but_only_samples_changed_totals() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("progress.db");
        let mut db = LocalDatabase::open(&path).unwrap();
        let mut progress = MailSyncProgress::default();
        let mut cp = MailSyncCheckpoint::default();
        let key = "acc:all";
        progress.begin(None, false);
        cp.record_scan_page("2026-01-01T00:00:00Z", true);
        assert!(
            progress
                .commit_page(&mut db, "acc", &[], key, &cp, None)
                .unwrap()
                .is_none()
        );
        assert!(progress.finish(&path).unwrap().is_none());
        let first = base_msg(1, "m1", "t1", None, 100, "first");
        let second = base_msg(2, "m2", "t2", None, 200, "second");
        let old = base_msg(3, "m3", "t3", None, 1, "outside range");
        assert!(
            progress
                .commit_page(&mut db, "acc", &[old], key, &cp, Some(10))
                .unwrap()
                .is_none()
        );
        let initial = progress
            .commit_page(&mut db, "acc", &[first], key, &cp, None)
            .unwrap()
            .unwrap();
        assert_eq!((initial.synced_threads, initial.synced_bodies), (1, 1));
        // The first page can also be the only page, followed by an empty delta.
        assert!(
            progress
                .commit_page(&mut db, "acc", &[], key, &cp, None)
                .unwrap()
                .is_none()
        );
        assert!(progress.finish(&path).unwrap().is_none());

        progress.next_refresh = Some(Instant::now() + Duration::from_secs(60));
        cp.cursor_id = Some("page-2".into());
        assert!(
            progress
                .commit_page(
                    &mut db,
                    "acc",
                    std::slice::from_ref(&second),
                    key,
                    &cp,
                    None
                )
                .unwrap()
                .is_none()
        );
        let reopened = LocalDatabase::open(&path).unwrap();
        assert_eq!(
            reopened
                .load_mail_sync_checkpoint("acc", "all")
                .unwrap()
                .cursor_id,
            cp.cursor_id
        );
        assert_eq!(
            reopened.read_mail_sync_stats(None).unwrap().synced_threads,
            2
        );
        let mut invalid = second.clone();
        invalid.cache_message_id = None;
        cp.cursor_id = Some("failed-page".into());
        assert!(
            progress
                .commit_page(&mut db, "acc", &[invalid], key, &cp, None)
                .is_err()
        );
        assert_eq!(
            reopened
                .load_mail_sync_checkpoint("acc", "all")
                .unwrap()
                .cursor_id
                .as_deref(),
            Some("page-2")
        );
        let final_stats = progress.finish(&path).unwrap().unwrap();
        assert_eq!(
            (final_stats.synced_threads, final_stats.synced_bodies),
            (2, 2)
        );
        assert!(progress.finish(&path).unwrap().is_none());

        progress.next_refresh = Some(Instant::now());
        let mut deleted = second;
        deleted.deleted_at = Some("2026-01-02T00:00:00Z".into());
        let after_delete = progress
            .commit_page(&mut db, "acc", &[deleted], key, &cp, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            (after_delete.synced_threads, after_delete.synced_bodies),
            (1, 1)
        );
    }

    #[test]
    fn mail_progress_replacement_preserves_pending_totals_and_separates_mailboxes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("scope.db");
        let mut db = LocalDatabase::open(&path).unwrap();
        let mut progress = MailSyncProgress::default();
        let cp = MailSyncCheckpoint::default();
        let first = base_msg(1, "m1", "same-thread", None, 100, "first");
        let second = base_msg(2, "m2", "other-thread", None, 200, "second");
        progress.begin(Some("a"), false);
        progress
            .commit_page(
                &mut db,
                "a",
                std::slice::from_ref(&first),
                "a:all",
                &cp,
                None,
            )
            .unwrap();
        progress.next_refresh = Some(Instant::now() + Duration::from_secs(60));
        assert!(
            progress
                .commit_page(&mut db, "a", &[second], "a:all", &cp, None)
                .unwrap()
                .is_none()
        );
        progress.begin(Some("a"), false);
        assert_eq!(progress.finish(&path).unwrap().unwrap().synced_threads, 2);
        progress.begin(Some("b"), false);
        let b = progress
            .commit_page(&mut db, "b", &[first], "b:all", &cp, None)
            .unwrap()
            .unwrap();
        assert_eq!((b.synced_threads, b.synced_bodies), (1, 1));
        progress.begin(None, false);
        let all = progress.finish(&path).unwrap().unwrap();
        assert_eq!((all.synced_threads, all.synced_bodies), (3, 3));
    }

    #[test]
    #[ignore = "local comparison of eager and sampled desktop page statistics"]
    fn benchmark_mail_page_progress() {
        let dir = tempdir().unwrap();
        let seed = LocalDatabase::open(&dir.path().join("seed.db")).unwrap();
        seed.conn().execute_batch(
            "CREATE TEMP TABLE fixture AS
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
             SELECT i, 'seed-' || i AS id FROM n;
             INSERT INTO mail_threads_cache
             SELECT 'acc', v.folder, id, '', '', '', 0, i, '{}', ''
             FROM fixture CROSS JOIN (SELECT 'all' AS folder UNION ALL SELECT 'inbox') v;
             INSERT INTO mail_messages_cache
                 (account_id,cache_message_id,thread_id,message_handle,payload_json,updated_at,body_present)
             SELECT 'acc',id,id,id,'{}','',1 FROM fixture;"
        ).unwrap();
        let items: Vec<_> = (1..=250)
            .map(|i| {
                base_msg(
                    i,
                    &format!("m{i}"),
                    &format!("t{i}"),
                    None,
                    i as u64,
                    "subject",
                )
            })
            .collect();
        let mut timings = [Vec::new(), Vec::new()];
        for round in 0..6 {
            for side in [round % 2, 1 - round % 2] {
                let path = dir.path().join(format!("{round}-{side}.db"));
                seed.backup_to(&path).unwrap();
                let account_db = LocalDatabase::open(&path).unwrap();
                let mut progress = MailSyncProgress::default();
                progress.begin(Some("acc"), false);
                let mut totals = None;
                let mut count = 0;
                let start = Instant::now();
                for (i, page) in items.chunks(25).enumerate() {
                    let cp = MailSyncCheckpoint {
                        cursor_id: Some(i.to_string()),
                        ..Default::default()
                    };
                    let mut db = LocalDatabase::open(&path).unwrap();
                    let stats = if side == 0 {
                        Some(
                            db.apply_mail_sync_batch("acc", page, "acc:all", Some(&cp))
                                .unwrap(),
                        )
                    } else {
                        progress
                            .commit_page(&mut db, "acc", page, "acc:all", &cp, None)
                            .unwrap()
                    };
                    if stats.is_some() {
                        totals = stats;
                        count += 1;
                    }
                }
                if side == 1
                    && let Some(last) = progress.finish(&path).unwrap()
                {
                    totals = Some(last);
                    count += 1;
                }
                let elapsed = start.elapsed();
                let totals = totals.unwrap();
                assert_eq!(
                    (totals.synced_threads, totals.synced_bodies),
                    (100_250, 100_250)
                );
                assert_eq!(
                    account_db
                        .load_mail_sync_checkpoint("acc", "all")
                        .unwrap()
                        .cursor_id
                        .as_deref(),
                    Some("9")
                );
                if round > 0 {
                    timings[side].push((elapsed, count));
                }
            }
        }
        eprintln!("100k + 10 x 25 messages (time, totals reads), eager then sampled: {timings:?}");
    }

    #[test]
    fn internal_archive_delta_reopens_on_new_inbox_message() {
        let temp = tempdir().unwrap();
        let mut db = LocalDatabase::open(&temp.path().join("workflow.db")).unwrap();
        let mut old = base_msg(91, "old", "workflow-thread", None, 100, "old");
        let cp = MailSyncCheckpoint {
            backfill_done: true,
            ..Default::default()
        };
        let count = |db: &LocalDatabase, folder: &str| {
            db.read_mail_inbox_local("acc", folder, "all", None, None, 15)
                .unwrap()
                .unwrap()["threads"]
                .as_array()
                .unwrap()
                .len()
        };
        db.apply_mail_sync_batch("acc", &[old.clone()], "acc:all", Some(&cp))
            .unwrap();
        assert_eq!(count(&db, "inbox"), 1);
        old.folders = vec!["archive".into()];
        db.apply_mail_sync_batch("acc", &[old.clone()], "acc:all", Some(&cp))
            .unwrap();
        assert_eq!(count(&db, "inbox"), 0);
        assert_eq!(count(&db, "archive"), 1);
        let latest = base_msg(92, "new", "workflow-thread", None, 200, "new");
        db.apply_mail_sync_batch("acc", &[latest], "acc:all", Some(&cp))
            .unwrap();
        assert_eq!(count(&db, "inbox"), 1);
        assert_eq!(count(&db, "archive"), 0);
        assert_eq!(count(&db, "all"), 1);
    }

    #[test]
    fn desktop_range_delta_preserves_retained_rows_and_skips_uncached_old_history() {
        let temp = tempdir().unwrap();
        let path = temp.path().join("range_delta.db");
        let mut db = LocalDatabase::open(&path).unwrap();
        let mut old = base_msg(10, "old-msg", "old-thread", None, 1_700_000_000, "Retained");
        let other = base_msg(
            11,
            "other-msg",
            "other-thread",
            None,
            1_700_000_000,
            "Other account",
        );
        let uncached = base_msg(
            12,
            "uncached",
            "uncached-thread",
            None,
            1_700_000_001,
            "Uncached history",
        );
        let new = base_msg(13, "new-msg", "new-thread", None, 1_800_000_000, "New mail");
        let prior = MailSyncCheckpoint {
            backfill_done: true,
            incremental_watermark: Some("2026-12-01T00:00:00Z".into()),
            ..Default::default()
        };
        db.apply_mail_sync_batch(
            "account-a",
            &[old.clone()],
            "account-a:days180",
            Some(&prior),
        )
        .unwrap();
        db.apply_mail_sync_batch("account-b", &[other], "account-b:all", Some(&prior))
            .unwrap();
        drop(db);

        // New 90-day range must start catchup from old retained cache's watermark.
        let mut db = LocalDatabase::open(&path).unwrap();
        let mut cp = db.load_mail_sync_checkpoint("account-a", "days90").unwrap();
        assert!(!cp.backfill_done);
        assert_eq!(
            cp.scan_started_at.as_deref(),
            Some("2026-12-01T00:00:00+00:00")
        );
        cp.record_scan_page("2026-12-24T00:00:00Z", true);
        cp.backfill_done = true;
        old.folders = vec!["trash".into()];
        old.unread = true;
        let cutoff = Some(1_750_000_000);
        db.apply_mail_sync_batch_with_range(
            "account-a",
            &[old.clone(), uncached, new],
            "account-a:days90",
            Some(&cp),
            cutoff,
        )
        .unwrap();
        assert!(
            db.read_mail_thread_local("account-a", "old-thread")
                .unwrap()
                .is_some()
        );
        assert!(
            db.read_mail_thread_local("account-a", "uncached-thread")
                .unwrap()
                .is_none()
        );
        assert!(
            db.read_mail_thread_local("account-a", "new-thread")
                .unwrap()
                .is_some()
        );
        let raw: String = db.conn.query_row(
            "SELECT payload_json FROM mail_messages_cache WHERE account_id=?1 AND cache_message_id=?2",
            params!["account-a", old.cache_message_id],
            |r| r.get(0),
        ).unwrap();
        let retained = serde_json::from_str::<DesktopMailSyncItemPayload>(&raw).unwrap();
        assert_eq!(retained.folders, vec!["trash"]);
        assert!(retained.unread);
        assert_eq!(retained.body, old.body);
        drop(db);

        let mut db = LocalDatabase::open(&path).unwrap();
        assert_eq!(
            db.load_mail_sync_checkpoint("account-a", "days90")
                .unwrap()
                .incremental_watermark,
            cp.incremental_watermark
        );
        old.deleted_at = Some("2026-12-24T01:00:00Z".into());
        db.apply_mail_sync_batch_with_range(
            "account-a",
            &[old],
            "account-a:days90",
            Some(&cp),
            cutoff,
        )
        .unwrap();
        assert!(
            db.read_mail_thread_local("account-a", "old-thread")
                .unwrap()
                .is_none()
        );
        assert!(
            db.read_mail_thread_local("account-b", "other-thread")
                .unwrap()
                .is_some()
        );
        assert!(
            db.read_mail_thread_local("account-a", "new-thread")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn all_mail_normalizes_provider_folder_names() {
        let temp = tempdir().unwrap();
        let mut db = LocalDatabase::open(&temp.path().join("folder_names.db")).unwrap();
        let cp = MailSyncCheckpoint {
            backfill_done: true,
            ..Default::default()
        };
        let mut inbox = base_msg(1, "inbox", "inbox-thread", None, 300, "Inbox");
        inbox.folders = vec!["INBOX".into()];
        let mut spam = base_msg(2, "spam", "spam-thread", None, 200, "Spam");
        spam.folders = vec!["SPAM".into()];
        let mut trash = base_msg(3, "trash", "trash-thread", None, 100, "Trash");
        trash.folders = vec!["TRASH".into()];

        db.apply_mail_sync_batch("acc", &[inbox, spam, trash], "acc:days90", Some(&cp))
            .unwrap();

        let all = db
            .read_mail_inbox_local("acc", "all", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(all["threads"].as_array().unwrap().len(), 1);
        assert_eq!(all["threads"][0]["id"], "inbox-thread");

        let junk = db
            .read_mail_inbox_local("acc", "junk", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(junk["threads"].as_array().unwrap().len(), 1);
        assert_eq!(junk["threads"][0]["id"], "spam-thread");

        let trash = db
            .read_mail_inbox_local("acc", "trash", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(trash["threads"].as_array().unwrap().len(), 1);
        assert_eq!(trash["threads"][0]["id"], "trash-thread");
    }

    #[test]
    fn all_mail_filters_trash_before_representative_and_pagination() {
        let temp = tempdir().unwrap();
        let mut db = LocalDatabase::open(&temp.path().join("all_mail.db")).unwrap();
        let cp = MailSyncCheckpoint {
            backfill_done: true,
            ..Default::default()
        };
        let old = base_msg(1, "kept", "old-thread", Some("mixed"), 100, "Kept");
        let mut trash = base_msg(
            2,
            "deleted",
            "trash-thread",
            Some("mixed"),
            300,
            "Newer in Trash",
        );
        trash.folders = vec!["inbox".into(), "trash".into()];
        trash.unread = true;
        trash.starred = true;
        let mut spam = base_msg(3, "spam", "spam-only", None, 200, "Spam still visible");
        spam.folders = vec!["junk".into()];
        let mut trash_only = base_msg(4, "trashed", "trash-only", None, 400, "Trash only");
        trash_only.folders = vec!["trash".into()];
        let mut archived = base_msg(
            5,
            "archived",
            "archive-only",
            None,
            50,
            "Archive still visible",
        );
        archived.folders = vec![];
        db.apply_mail_sync_batch(
            "acc",
            &[old.clone(), trash.clone(), spam, trash_only, archived],
            "acc:days90",
            Some(&cp),
        )
        .unwrap();
        let first = db
            .read_mail_inbox_local("acc", "all", "days90", None, None, 1)
            .unwrap()
            .unwrap();
        assert_eq!(first["threads"][0]["id"], "mixed");
        assert_eq!(first["nextCursor"], "sqlite:100:mixed");
        let rest = db
            .read_mail_inbox_local("acc", "all", "days90", Some(100), Some("mixed"), 15)
            .unwrap()
            .unwrap();
        let rows = rest["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "archive-only");
        assert_eq!(
            db.read_mail_inbox_local("acc", "junk", "days90", None, None, 15)
                .unwrap()
                .unwrap()["threads"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            db.read_mail_inbox_local("acc", "trash", "days90", None, None, 15)
                .unwrap()
                .unwrap()["threads"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        db.put_kv("mail-inbox", "mail:inbox:acc:all-v2:opaque-next", "{}")
            .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:other:all-v2:opaque-next", "{}")
            .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:acc:sent:first", "{}")
            .unwrap();
        trash.folders = vec!["archive".into()];
        db.apply_mail_sync_batch("acc", &[trash.clone()], "acc:days90", None)
            .unwrap();
        let restored = db
            .read_mail_inbox_local("acc", "all", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(restored["threads"][0]["id"], "mixed");
        assert_eq!(restored["threads"][0]["count"], 2);
        assert!(
            db.get_kv("mail:inbox:acc:all-v2:opaque-next")
                .unwrap()
                .is_none()
        );
        assert!(
            db.get_kv("mail:inbox:other:all-v2:opaque-next")
                .unwrap()
                .is_some()
        );
        assert!(db.get_kv("mail:inbox:acc:sent:first").unwrap().is_some());

        trash.deleted_at = Some("2026-12-21T00:00:00Z".into());
        db.apply_mail_sync_batch("acc", &[trash], "acc:days90", None)
            .unwrap();
        let after_delete = db
            .read_mail_inbox_local("acc", "all", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(after_delete["threads"][0]["id"], "mixed");
        assert_eq!(after_delete["threads"][0]["count"], 1);

        // Moving a message out of junk back to inbox must invalidate cached All Mail pages.
        db.put_kv("mail-inbox", "mail:inbox:acc:all:restore-page", "{}")
            .unwrap();
        let mut restored_spam = base_msg(3, "spam", "spam-only", None, 200, "Restored from Spam");
        restored_spam.folders = vec!["inbox".into()];
        db.apply_mail_sync_batch("acc", &[restored_spam], "acc:days90", None)
            .unwrap();
        assert!(
            db.get_kv("mail:inbox:acc:all:restore-page")
                .unwrap()
                .is_none()
        );
        let after_restore = db
            .read_mail_inbox_local("acc", "all", "days90", Some(250), Some("top"), 15)
            .unwrap()
            .unwrap();
        assert_eq!(after_restore["threads"][0]["id"], "spam-only");
    }

    #[test]
    fn v5_upgrade_reprojects_all_without_resync_or_draft_loss() {
        let temp = tempdir().unwrap();
        let path = temp.path().join("v5_mail.db");
        let mut db = LocalDatabase::open(&path).unwrap();
        let normal = base_msg(
            10,
            "normal",
            "thread-normal",
            Some("keep"),
            100,
            "Not deleted",
        );
        let mut deleted = base_msg(
            11,
            "delete",
            "thread-delete",
            Some("keep"),
            200,
            "Trashed subject",
        );
        deleted.folders = vec!["trash".into()];
        let mut pure_trash = base_msg(12, "trash", "gone", None, 300, "Only Trash");
        pure_trash.folders = vec!["trash".into()];
        let cp = MailSyncCheckpoint {
            backfill_done: true,
            incremental_watermark: Some("2026-12-20T00:00:00Z".into()),
            ..Default::default()
        };
        db.apply_mail_sync_batch(
            "acc",
            &[normal, deleted, pure_trash],
            "acc:days90",
            Some(&cp),
        )
        .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:acc:all:opaque-v5", "{}")
            .unwrap();
        db.put_kv("mail-inbox", "mail:inbox:acc:trash:first", "{}")
            .unwrap();
        db.enqueue_pending_operation("draft-1", "mail_send", "req-1", "{}")
            .unwrap();
        db.conn.execute_batch(
            "DELETE FROM schema_migrations WHERE version >= 6;
             DROP INDEX idx_mail_thread_page;
             DROP INDEX idx_mail_conversation_page;
             DROP INDEX idx_mail_cached_body_count;
             ALTER TABLE mail_messages_cache DROP COLUMN sort_ts;
             ALTER TABLE mail_messages_cache DROP COLUMN body_present;
             ALTER TABLE mail_messages_cache DROP COLUMN metadata_json;
             DROP TABLE mail_message_fts;
             INSERT OR REPLACE INTO mail_threads_cache
               SELECT account_id, 'all', thread_id, subject, snippet, sender_label, unread,
                      sort_ts, payload_json, updated_at FROM mail_threads_cache WHERE folder = 'trash';"
        ).unwrap();
        drop(db);

        let db = LocalDatabase::open(&path).unwrap();
        assert_eq!(db.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
        let all = db
            .read_mail_inbox_local("acc", "all", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        let rows = all["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "keep");
        assert_eq!(rows[0]["snippet"], "Not deleted");
        assert_eq!(rows[0]["count"], 1);
        assert!(db.get_kv("mail:inbox:acc:all:opaque-v5").unwrap().is_none());
        assert!(db.get_kv("mail:inbox:acc:trash:first").unwrap().is_some());
        let checkpoint = db
            .get_sync_cursor("mail_sync", "acc:days90")
            .unwrap()
            .unwrap();
        let checkpoint: MailSyncCheckpoint = serde_json::from_str(&checkpoint.cursor).unwrap();
        assert!(checkpoint.backfill_done);
        assert_eq!(checkpoint.incremental_watermark, cp.incremental_watermark);
        assert_eq!(db.list_pending_operations().unwrap().len(), 1);
        let normal = db
            .read_mail_message_local("acc", "thread-normal", "normal")
            .unwrap()
            .unwrap();
        assert_eq!(normal["message"]["body"], "<p>Body</p>");
    }

    #[test]
    fn oversized_attachment_metadata_defers_to_the_single_message_reader() {
        let temp = tempdir().unwrap();
        let mut db = LocalDatabase::open(&temp.path().join("large-metadata.db")).unwrap();
        let mut item = base_msg(1, "msg", "thread", None, 100, "Fixture subject");
        item.body = None;
        item.body_missing = true;
        item.attachments = (0..1600)
            .map(|i| DesktopMailSyncAttachment {
                id: format!("attachment-{i}"),
                filename: "f".repeat(255),
                content_type: "application/pdf".into(),
                byte_size: Some(100),
                asset_ref: None,
                source_revision: None,
                auth_generation: None,
            })
            .collect();
        db.apply_mail_sync_batch("acc", &[item], "acc:all", None)
            .unwrap();
        let thread = db.read_mail_thread_local("acc", "thread").unwrap().unwrap();
        assert!(thread.to_string().len() < NATIVE_THREAD_PAGE_BYTES);
        assert_eq!(thread["messages"][0]["attachments"], json!([]));
        assert_eq!(thread["messages"][0]["attachmentsDeferred"], true);
        let detail = db
            .read_mail_message_local("acc", "thread", "msg")
            .unwrap()
            .unwrap();
        assert_eq!(detail["message"]["bodyMissing"], true);
        assert_eq!(
            detail["message"]["attachments"].as_array().unwrap().len(),
            1600
        );
    }

    #[test]
    fn giant_thread_pages_are_bodyless_stable_and_search_recent_bodies_per_message() {
        let temp = tempdir().unwrap();
        let path = temp.path().join("long-thread.db");
        let mut db = LocalDatabase::open(&path).unwrap();
        let mut entries = (1..=31)
            .map(|n| {
                let mut message = base_msg(
                    n,
                    &format!("msg-{n}"),
                    if n % 2 == 0 { "thread-a" } else { "thread-b" },
                    Some("conversation"),
                    100,
                    "Fixture subject",
                );
                let term = if n >= 30 {
                    "latestneedle"
                } else {
                    "earlierneedle"
                };
                message.body = Some(format!("{term} {}", "body ".repeat(10_000)));
                message
            })
            .collect::<Vec<_>>();
        for chunk in entries.chunks(25) {
            db.apply_mail_sync_batch("acc", chunk, "acc:all", None)
                .unwrap();
        }
        assert_eq!(db.summary().unwrap().fts_entries, 31);
        let mut cursor = None::<String>;
        let mut seen = HashSet::new();
        for (index, size) in [15, 15, 1].into_iter().enumerate() {
            if index == 1 {
                drop(db);
                db = LocalDatabase::open(&path).unwrap();
            }
            let page = db
                .read_mail_thread_page_local("acc", "conversation", cursor.as_deref(), false)
                .unwrap()
                .unwrap();
            assert!(page.to_string().len() < 32_000);
            let messages = page["messages"].as_array().unwrap();
            assert_eq!(messages.len(), size);
            for row in messages {
                assert_eq!(row["body"], "");
                assert_eq!(row["bodyMissing"], true);
                assert!(seen.insert(row["id"].as_str().unwrap().to_owned()));
            }
            cursor = page["nextCursor"].as_str().map(str::to_owned);
        }
        assert!(cursor.is_none());
        assert_eq!(seen.len(), 31);
        assert!(
            db.read_mail_thread_page_local("acc", "conversation", Some("server-cursor"), false)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            db.read_mail_thread_page_local("acc", "thread-a", None, true)
                .unwrap()
                .unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            15,
        );
        let message = db
            .read_mail_message_local("acc", "thread-b", "msg-31")
            .unwrap()
            .unwrap();
        assert!(
            message["message"]["body"]
                .as_str()
                .unwrap()
                .starts_with("latestneedle")
        );
        let hits = crate::search::search_local(&db, "latestneedle", Some("mail"), 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item_id, "conversation");

        for message in &mut entries[29..] {
            message.deleted_at = Some("2026-12-22T00:00:00Z".into());
        }
        db.apply_mail_sync_batch("acc", &entries[29..], "acc:all", None)
            .unwrap();
        assert_eq!(db.summary().unwrap().fts_entries, 29);
        assert!(
            crate::search::search_local(&db, "latestneedle", Some("mail"), 20)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn mail_sync_merges_and_splits_logical_conversations_in_sqlite() {
        let temp = tempdir().unwrap();
        let db_path = temp.path().join("conv_mail.db");
        let mut db = LocalDatabase::open(&db_path).unwrap();

        let mut m1 = base_msg(1, "m1", "thr-a", Some("conv-1"), 1_700_000_100, "Order #1");
        let m2 = base_msg(
            2,
            "m2",
            "thr-b",
            Some("conv-1"),
            1_700_000_200,
            "Updated Artwork",
        );
        m1.folders.push("sent".into());
        db.apply_mail_sync_batch("acc-1", &[m1.clone(), m2.clone()], "acc-1:days90", None)
            .unwrap();

        let inbox = db
            .read_mail_inbox_local("acc-1", "inbox", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        let threads = inbox["threads"].as_array().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["id"], "conv-1");
        assert_eq!(threads[0]["subject"], "Internal Topic");
        assert_eq!(threads[0]["isMerged"], true);
        assert_eq!(threads[0]["providerThreadCount"], 2);
        assert_eq!(threads[0]["originalThreadIds"], json!(["thr-a", "thr-b"]));
        assert!(threads[0]["trackingMessageId"].is_null());
        let sent = db
            .read_mail_inbox_local("acc-1", "sent", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(sent["threads"][0]["trackingMessageId"], "m1");
        db.conn.execute("UPDATE mail_threads_cache SET payload_json = json_remove(payload_json,'$.originalThreadIds','$.trackingMessageId') WHERE folder='sent'", []).unwrap();
        let old = db
            .read_mail_inbox_local("acc-1", "sent", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(
            old["threads"][0]["originalThreadIds"],
            json!(["thr-a", "thr-b"])
        );
        assert_eq!(old["threads"][0]["trackingMessageId"], "m1");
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
        let m1_unlinked = base_msg(1, "m1-fresh", "thr-a", None, 1_700_000_100, "Order #1");
        let m2_unlinked = base_msg(
            2,
            "m2-fresh",
            "thr-b",
            None,
            1_700_000_200,
            "Updated Artwork",
        );
        db.apply_mail_sync_batch("acc-1", &[m1_unlinked, m2_unlinked], "acc-1:days90", None)
            .unwrap();

        let inbox_split = db
            .read_mail_inbox_local("acc-1", "inbox", "days90", None, None, 15)
            .unwrap()
            .unwrap();
        assert_eq!(inbox_split["threads"].as_array().unwrap().len(), 2);
        for row in inbox_split["threads"].as_array().unwrap() {
            assert_eq!(row["originalThreadIds"], json!([row["id"]]));
        }
    }

    #[test]
    fn managed_attachment_cache_enforces_ttl_lru_and_path_safety() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope = "ws1_user1";
        paths.ensure_account_initialized(scope).unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();

        let t0 = 1_700_000_000i64;
        let payload_a = b"hello-attachment-a";
        let payload_b = b"hello-attachment-b-larger";
        assert!(
            db.put_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-a",
                "rev-1",
                "original",
                "att",
                "msg-1",
                1,
                "application/pdf",
                payload_a,
                1024,
                t0,
            )
            .unwrap()
        );
        assert!(
            db.put_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-b",
                "rev-1",
                "original",
                "cid",
                "msg-2",
                1,
                "image/png",
                payload_b,
                1024,
                t0 + 10,
            )
            .unwrap()
        );

        // Reading updates last_accessed_at without extending cached_at or expires_at.
        let hit = db
            .get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-a",
                "rev-1",
                "original",
                1,
                t0 + 500,
            )
            .unwrap();
        assert_eq!(hit.as_deref(), Some(payload_a.as_slice()));
        let (cached_at, last_accessed_at): (i64, i64) = db
            .conn
            .query_row(
                "SELECT cached_at, last_accessed_at FROM attachment_cache_entries WHERE asset_id = 'asset-a'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(cached_at, t0);
        assert_eq!(last_accessed_at, t0 + 500);

        // LRU eviction with cap 30 bytes evicts asset-b (least recently accessed) and keeps asset-a.
        let _ = db
            .run_attachment_cache_eviction(&paths, scope, 30, t0 + 600)
            .unwrap();
        assert!(
            db.get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-a",
                "rev-1",
                "original",
                1,
                t0 + 601
            )
            .unwrap()
            .is_some()
        );
        assert!(
            db.get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-b",
                "rev-1",
                "original",
                1,
                t0 + 601
            )
            .unwrap()
            .is_none()
        );

        // 30-day logical expiry rejects asset-a at t0 + 30d.
        let expired_read = db
            .get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-a",
                "rev-1",
                "original",
                1,
                t0 + ATTACHMENT_CACHE_TTL_SECS,
            )
            .unwrap();
        assert!(expired_read.is_none());

        // Path traversal is rejected.
        assert!(
            LocalDatabase::build_managed_cache_rel_path("att", "../escape", "a", "r", "original")
                .is_err()
        );
        assert!(safe_managed_cache_subpath(&paths.account_dir(scope), "../outside.bin").is_err());

        // User-saved file outside managed cache is untouched by clear_managed_attachment_cache.
        let user_download = dir.path().join("user-save.pdf");
        fs::write(&user_download, b"user-copy").unwrap();
        let _ = db.clear_managed_attachment_cache(&paths, scope).unwrap();
        assert!(user_download.exists());
        // Clearing only the manifest must not defer the next directory sweep.
        assert_eq!(db.last_attachment_eviction_at(scope).unwrap(), None);
        let next = db
            .run_attachment_cache_eviction_if_due(&paths, scope, 30, Utc::now().timestamp(), false)
            .unwrap();
        assert!(next.executed);
    }

    #[test]
    fn attachment_writes_enforce_capacity_without_sweeping_orphan_files() {
        let dir = tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope = "write_eviction";
        paths.ensure_account_initialized(scope).unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();
        let orphans = [
            paths.temp_attachments_dir(scope).join("old.tmp"),
            paths.account_attachments_dir(scope).join("img.part.old"),
            paths.account_thumbnails_dir(scope).join("thumb.part.old"),
        ];
        for path in &orphans {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"old").unwrap();
        }
        let now = Utc::now().timestamp() + TEMP_ATTACHMENT_TTL_SECS + 60;
        db.record_attachment_eviction_at(scope, now).unwrap();
        for (i, asset) in ["a", "b"].into_iter().enumerate() {
            assert!(
                db.put_attachment_cache_entry(
                    &paths,
                    scope,
                    "acc",
                    asset,
                    "rev",
                    "original",
                    "cid",
                    "msg",
                    1,
                    "image/png",
                    b"image",
                    14, // 9 bytes of unindexed files plus one 5-byte cache entry
                    now + i as i64,
                )
                .unwrap()
            );
        }
        let kept: String = db
            .conn()
            .query_row(
                "SELECT group_concat(asset_id) FROM attachment_cache_entries",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, "b");
        assert!(orphans.iter().all(|p| p.exists()));
        let report = db
            .run_attachment_cache_eviction_if_due(&paths, scope, 5, now + 2, true)
            .unwrap();
        assert!(report.executed);
        assert_eq!(report.freed_bytes, 9);
        assert!(orphans.iter().all(|p| !p.exists()));
    }

    #[test]
    #[ignore = "local filesystem benchmark with 5,000 cached images"]
    fn benchmark_attachment_write_with_populated_directory() {
        let dir = tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope = "bench_write";
        paths.ensure_account_initialized(scope).unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();
        for i in 0..5000 {
            let rel = LocalDatabase::build_managed_cache_rel_path(
                "cid",
                "acc",
                &format!("image-{i}"),
                "rev",
                "original",
            )
            .unwrap();
            let file = paths.account_dir(scope).join(rel);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, [0; 128]).unwrap();
        }
        let now = Utc::now().timestamp();
        db.record_attachment_eviction_at(scope, now).unwrap();
        let mut timings = Vec::new();
        for i in 0..6 {
            let asset = format!("new-{i}");
            let start = std::time::Instant::now();
            assert!(
                db.put_attachment_cache_entry(
                    &paths,
                    scope,
                    "acc",
                    &asset,
                    "rev",
                    "original",
                    "cid",
                    "msg",
                    1,
                    "image/png",
                    &[1; 128],
                    1024 * 1024 * 1024,
                    now + i,
                )
                .unwrap()
            );
            if i != 0 {
                timings.push(start.elapsed());
            }
            assert_eq!(
                db.get_attachment_cache_entry(
                    &paths,
                    scope,
                    "acc",
                    &asset,
                    "rev",
                    "original",
                    1,
                    now + i,
                )
                .unwrap(),
                Some(vec![1; 128])
            );
        }
        eprintln!("single CID cache write, 5000 existing files: {timings:?}");
    }

    #[test]
    fn background_eviction_skips_frequent_restarts_handles_24h_wake_and_account_switch() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope_a = "ws1_user_a";
        let scope_b = "ws1_user_b";
        paths.ensure_account_initialized(scope_a).unwrap();
        paths.ensure_account_initialized(scope_b).unwrap();

        let t0 = 1_700_000_000i64;
        let mut db_a = LocalDatabase::open(&paths.account_db_path(scope_a)).unwrap();
        db_a.put_attachment_cache_entry(
            &paths,
            scope_a,
            "acct-1",
            "asset-a",
            "rev-1",
            "original",
            "att",
            "msg-1",
            1,
            "application/pdf",
            b"data-a",
            1024,
            t0,
        )
        .unwrap();

        // First scheduled eviction runs and persists last_eviction_at = t0 + 100.
        let r1 = db_a
            .run_attachment_cache_eviction_if_due(&paths, scope_a, 1024, t0 + 100, false)
            .unwrap();
        assert!(r1.executed);
        assert_eq!(
            db_a.last_attachment_eviction_at(scope_a).unwrap(),
            Some(t0 + 100)
        );
        drop(db_a);

        // Frequent restarts (re-opening DB within 24h without new attachments) skip scanning.
        let mut db_a_restarted = LocalDatabase::open(&paths.account_db_path(scope_a)).unwrap();
        let r2 = db_a_restarted
            .run_attachment_cache_eviction_if_due(&paths, scope_a, 1024, t0 + 3600, false)
            .unwrap();
        assert!(!r2.executed);

        // Long tray run or sleep wake after >= 24h (here +30d) executes and clears expired files.
        let r3 = db_a_restarted
            .run_attachment_cache_eviction_if_due(
                &paths,
                scope_a,
                1024,
                t0 + ATTACHMENT_CACHE_TTL_SECS + 1,
                false,
            )
            .unwrap();
        assert!(r3.executed);
        assert!(r3.freed_bytes >= 6);

        // Switching to account B has independent eviction state.
        let mut db_b = LocalDatabase::open(&paths.account_db_path(scope_b)).unwrap();
        assert_eq!(db_b.last_attachment_eviction_at(scope_b).unwrap(), None);
        let rb = db_b
            .run_attachment_cache_eviction_if_due(&paths, scope_b, 1024, t0 + 3600, false)
            .unwrap();
        assert!(rb.executed);

        // Concurrency exclusion: holding scope lock prevents overlapping run.
        let lock = eviction_lock_for_scope(scope_a);
        let _held = lock.lock().unwrap();
        let r_concurrent = db_a_restarted
            .run_attachment_cache_eviction_if_due(&paths, scope_a, 1024, t0 + 999_999_999, true)
            .unwrap();
        assert!(!r_concurrent.executed);
    }

    #[test]
    fn benchmark_100_mails_50_images_and_binary_ipc_vs_json() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope = "bench_scope";
        paths.ensure_account_initialized(scope).unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();

        // 1. Sync & switch 100 mails.
        let t_sync = std::time::Instant::now();
        let items: Vec<DesktopMailSyncItemPayload> = (0..100)
            .map(|i| DesktopMailSyncItemPayload {
                cache_message_id: Some(Uuid::new_v4().to_string()),
                message_id: format!("msg-{i}"),
                thread_id: format!("thr-{i}"),
                conversation_id: None,
                custom_subject: None,
                thread_subject: format!("Subject {i}"),
                thread_last_activity_at: Some(1_700_000_000 + i),
                timestamp: Some(1_700_000_000 + i),
                subject: format!("Subject {i}"),
                snippet: "Snippet preview".into(),
                from: vec![DesktopMailSyncContact {
                    name: Some("Sender".into()),
                    email: "sender@example.test".into(),
                }],
                to: vec![],
                cc: vec![],
                bcc: vec![],
                reply_to: vec![],
                unread: i % 2 == 0,
                starred: false,
                deleted_at: None,
                body: Some("<p>Body</p>".into()),
                body_missing: false,
                truncated: false,
                folders: vec!["inbox".into()],
                inline_ids: vec![],
                inline_asset_refs: None,
                attachments: vec![],
                files: vec![],
            })
            .collect();
        db.apply_mail_sync_batch("acct-bench", &items, "acct-bench:days90", None)
            .unwrap();
        for i in 0..100 {
            let page = db
                .read_mail_thread_local("acct-bench", &format!("thr-{i}"))
                .unwrap();
            assert!(page.is_some());
        }
        let sync_read_100_ms = t_sync.elapsed().as_millis();

        // 2. Write & read 50 images (64 KiB each) with 2 MiB LRU cap.
        let t_img = std::time::Instant::now();
        let img = vec![0xABu8; 64 * 1024];
        let t0 = 1_700_000_000i64;
        for i in 0..50 {
            db.put_attachment_cache_entry(
                &paths,
                scope,
                "acct-bench",
                &format!("asset-{i}"),
                "rev-1",
                "original",
                "cid",
                &format!("msg-{i}"),
                1,
                "image/png",
                &img,
                2 * 1024 * 1024,
                t0 + i as i64,
            )
            .unwrap();
        }
        let img_50_ms = t_img.elapsed().as_millis();

        // 3. Compare 1 MiB binary payload: raw IPC bytes vs JSON Vec<u8> serialization.
        let payload = vec![137u8; 1024 * 1024];
        let t_json = std::time::Instant::now();
        let json_bytes = serde_json::to_vec(&payload).unwrap();
        let json_ms = t_json.elapsed().as_micros();
        assert!(json_bytes.len() > payload.len() * 3);
        eprintln!(
            "BENCHMARK(macOS): 100_mails_sync_read={}ms, 50_images_lru={}ms, 1MiB_json_bytes={} vs raw_bytes={} (json_encode={}us)",
            sync_read_100_ms,
            img_50_ms,
            json_bytes.len(),
            payload.len(),
            json_ms
        );
    }

    #[test]
    fn renderer_kv_cannot_reset_attachment_authority() {
        let temp = tempfile::tempdir().unwrap();
        let mut db = LocalDatabase::open(&temp.path().join("cache.sqlite")).unwrap();
        assert!(
            db.observe_mailbox_auth_generation("scope", "mailbox", 5)
                .unwrap()
        );
        let key = "attachment_cache:mailbox_auth_gen:mailbox";
        assert!(matches!(
            db.put_kv("mail", key, "1"),
            Err(StorageError::ReservedCacheKey)
        ));
        assert!(matches!(
            db.put_kv("attachment-cache-meta", "ordinary", "1"),
            Err(StorageError::ReservedCacheKey)
        ));
        assert!(matches!(
            db.delete_kv(key),
            Err(StorageError::ReservedCacheKey)
        ));
        assert!(matches!(
            db.get_kv(key),
            Err(StorageError::ReservedCacheKey)
        ));
        assert_eq!(db.mailbox_auth_generation("mailbox").unwrap(), Some(5));
    }

    #[test]
    fn desktop_auth_generation_upgrade_invalidates_old_entries_and_blocks_stale_reads() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DesktopPaths::from_roots(dir.path().join("install"), dir.path().join("data"));
        let scope = "ws1_auth";
        paths.ensure_account_initialized(scope).unwrap();
        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();
        let t0 = 1_700_000_000i64;

        assert!(
            db.observe_mailbox_auth_generation(scope, "acct-1", 1)
                .unwrap()
        );
        assert!(
            db.put_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-1",
                "r_abc_4",
                "original",
                "cid",
                "msg-1",
                1,
                "image/png",
                b"gen1",
                1024,
                t0,
            )
            .unwrap()
        );
        assert_eq!(
            db.get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-1",
                "r_abc_4",
                "original",
                1,
                t0 + 5
            )
            .unwrap()
            .as_deref(),
            Some(b"gen1".as_slice())
        );

        // Generation advances 1 -> 2: gen1 entry is marked pending_delete and stale gen1 calls are rejected.
        assert!(
            db.observe_mailbox_auth_generation(scope, "acct-1", 2)
                .unwrap()
        );
        assert!(
            !db.observe_mailbox_auth_generation(scope, "acct-1", 1)
                .unwrap()
        );
        assert!(
            !db.observe_mailbox_auth_generation(scope, "acct-1", 0)
                .unwrap()
        );
        assert!(
            db.get_attachment_cache_entry(
                &paths,
                scope,
                "acct-1",
                "asset-1",
                "r_abc_4",
                "original",
                1,
                t0 + 6
            )
            .unwrap()
            .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn eviction_rejects_ancestor_and_child_symlinks_leaving_outside_user_files_intact() {
        let dir = tempfile::tempdir().unwrap();
        let outside_dir = dir.path().join("user_downloads");
        fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("important.pdf");
        fs::write(&outside_file, b"keep-me").unwrap();

        let data_root = dir.path().join("data_root");
        let paths = DesktopPaths::from_roots(dir.path().join("install"), &data_root);
        let scope = "ws_sym";
        paths.ensure_account_initialized(scope).unwrap();

        let temp_scope = paths.temp_attachments_dir(scope);
        fs::create_dir_all(&temp_scope).unwrap();
        let escape_link = temp_scope.join("escape");
        std::os::unix::fs::symlink(&outside_dir, &escape_link).unwrap();

        let sym_parent = dir.path().join("sym_parent");
        std::os::unix::fs::symlink(&outside_dir, &sym_parent).unwrap();
        assert!(verify_managed_root_boundary(&sym_parent.join("nested")).is_err());
        assert!(safe_managed_cache_subpath(&sym_parent.join("nested"), "a.bin").is_err());

        let mut db = LocalDatabase::open(&paths.account_db_path(scope)).unwrap();
        let _ = db
            .run_attachment_cache_eviction(&paths, scope, 1024, 2_000_000_000)
            .unwrap();
        assert!(
            outside_file.exists(),
            "user file outside managed root must never be deleted"
        );
    }
}
