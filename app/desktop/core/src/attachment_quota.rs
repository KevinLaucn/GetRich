//! One disk budget for all accounts sharing a DataRoot. Only verified cache rows are evictable.
use crate::paths::{
    DesktopPaths, is_link_or_reparse, safe_managed_cache_subpath, verify_managed_root_boundary,
};
use crate::storage::{LocalDatabase, StorageError};
use rusqlite::{Connection, OpenFlags, params};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub const LIMIT_MESSAGE: &str =
    "附件空间不足。请在客户端设置中提高附件上限，或将已保存的文件移出 Mail Attachments。";
pub(crate) const SAVED: &str = "Mail Attachments";

#[derive(Default)]
pub(crate) struct Usage {
    pub cache: u64,
    pub saved: u64,
    pub data: u64,
    scopes: Vec<String>,
}

fn entries(dir: &Path) -> io::Result<Option<fs::ReadDir>> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() && !is_link_or_reparse(&meta) => fs::read_dir(dir).map(Some),
        Ok(_) => Err(io::Error::other("附件目录不安全")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

// Do not use manifest sizes for admission. Explorer edits, orphan files and incomplete
// writes must count, and a failed scan must not turn into a smaller successful total.
fn size(dir: &Path) -> io::Result<u64> {
    let mut sum = 0u64;
    let mut todo = vec![dir.to_owned()];
    while let Some(path) = todo.pop() {
        for entry in entries(&path)?.into_iter().flatten() {
            let entry = entry?;
            let meta = entry.metadata()?;
            if is_link_or_reparse(&meta) {
                continue;
            }
            if meta.is_file() {
                sum = sum.saturating_add(meta.len());
            } else if meta.is_dir() {
                todo.push(entry.path());
            }
        }
    }
    Ok(sum)
}

pub(crate) fn usage(paths: &DesktopPaths, include_data: bool) -> Result<Usage, StorageError> {
    verify_managed_root_boundary(&paths.accounts_dir())?;
    verify_managed_root_boundary(&paths.temp_dir())?;
    let mut usage = Usage::default();
    for account in entries(&paths.accounts_dir())?.into_iter().flatten() {
        let account = account?;
        let meta = account.metadata()?;
        if is_link_or_reparse(&meta) || !meta.is_dir() {
            continue;
        }
        for folder in ["attachments", "thumbnails"] {
            usage.cache = usage
                .cache
                .saturating_add(size(&account.path().join(folder))?);
        }
        if let Ok(scope) = account.file_name().into_string() {
            usage.scopes.push(scope);
        }
    }
    if include_data {
        // Count the rest of data/ without walking the attachment trees again.
        usage.data = usage.cache;
        for entry in entries(&paths.data_dir())?.into_iter().flatten() {
            let entry = entry?;
            if entry.file_name() == "accounts" {
                for account in entries(&entry.path())?.into_iter().flatten() {
                    let account = account?;
                    if is_link_or_reparse(&account.metadata()?) {
                        continue;
                    }
                    if !account.file_type()?.is_dir() {
                        usage.data = usage.data.saturating_add(account.metadata()?.len());
                        continue;
                    }
                    for other in fs::read_dir(account.path())? {
                        let other = other?;
                        if other.file_name() != "attachments" && other.file_name() != "thumbnails" {
                            usage.data = usage.data.saturating_add(entry_size(other)?);
                        }
                    }
                }
            } else {
                usage.data = usage.data.saturating_add(entry_size(entry)?);
            }
        }
    }
    usage.cache = usage
        .cache
        .saturating_add(size(&paths.temp_dir().join("attachments"))?);
    usage.saved = size(&paths.data_root().join(SAVED))?;
    Ok(usage)
}

fn entry_size(entry: fs::DirEntry) -> io::Result<u64> {
    let meta = entry.metadata()?;
    if is_link_or_reparse(&meta) {
        return Ok(0);
    }
    if meta.is_dir() {
        return size(&entry.path());
    }
    Ok(meta.len())
}

// Held from the capacity check through temp write, publication and index update.
// An OS lock also covers a second process and is released after a crash.
pub(crate) fn lock(paths: &DesktopPaths) -> Result<fs::File, StorageError> {
    let path = safe_managed_cache_subpath(&paths.metadata_dir(), "attachment-quota.lock")?;
    fs::create_dir_all(paths.metadata_dir())?;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    file.lock()?;
    Ok(file)
}

struct Candidate {
    valid: bool,
    accessed: i64,
    scope: String,
    relative: String,
    path: PathBuf,
}

fn collect(
    paths: &DesktopPaths,
    scope: &str,
    now: i64,
    all: &mut Vec<Candidate>,
) -> Result<(), StorageError> {
    let path = safe_managed_cache_subpath(&paths.account_dir(scope), "cache.db")?;
    if !path.is_file() {
        return Ok(());
    }
    // Inactive accounts can have older schemas. Never migrate/rebuild another account here.
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment_cache_entries')",
        [], |r| r.get::<_,bool>(0))? { return Ok(()); }
    let mut stmt = conn.prepare("SELECT mailbox,asset_id,source_revision,part_kind,variant,relative_path,
        pending_delete=0 AND expires_at>?2,last_accessed_at FROM attachment_cache_entries WHERE scope=?1")?;
    let mut rows = stmt.query(params![scope, now])?;
    while let Some(row) = rows.next()? {
        let relative: String = row.get(5)?;
        let expected = LocalDatabase::build_managed_cache_rel_path(
            row.get_ref(3)?.as_str().unwrap_or_default(),
            row.get_ref(0)?.as_str().unwrap_or_default(),
            row.get_ref(1)?.as_str().unwrap_or_default(),
            row.get_ref(2)?.as_str().unwrap_or_default(),
            row.get_ref(4)?.as_str().unwrap_or_default(),
        );
        if expected.as_ref().ok() != Some(&relative) {
            continue;
        }
        let path = paths.account_dir(scope).join(&relative);
        all.push(Candidate {
            valid: row.get(6)?,
            accessed: row.get(7)?,
            scope: scope.to_owned(),
            relative,
            path,
        });
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Reclamation {
    pub fits: bool,
    pub freed: u64,
    pub locked: bool,
}

// Caller owns the DataRoot lock. Do not reclaim any user file even if it is unindexed.
pub(crate) fn reserve(
    paths: &DesktopPaths,
    limit: u64,
    extra: u64,
    now: i64,
) -> Result<Reclamation, StorageError> {
    let measured = usage(paths, false)?;
    let mut result = Reclamation::default();
    if limit == 0 || extra > limit {
        return Ok(result);
    }
    let target = limit - extra;
    let mut used = measured.saved.saturating_add(measured.cache);
    if used > target {
        let mut all = Vec::new();
        for scope in &measured.scopes {
            if collect(paths, scope, now, &mut all).is_err() {
                result.locked = true;
            }
        }
        all.sort_by_key(|row| (row.valid, row.accessed));
        let mut connections = std::collections::HashMap::new();
        for row in all {
            if used <= target {
                break;
            }
            let root = paths.account_dir(&row.scope);
            if safe_managed_cache_subpath(&root, &row.relative).is_err() {
                continue;
            }
            let conn = connections.entry(row.scope.clone()).or_insert_with(|| {
                let path = safe_managed_cache_subpath(&root, "cache.db").ok()?;
                Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE).ok()
            });
            let Some(conn) = conn else {
                result.locked = true;
                continue;
            };
            let Ok(meta) = fs::symlink_metadata(&row.path) else {
                continue;
            };
            if !meta.is_file() || is_link_or_reparse(&meta) {
                continue;
            }
            if fs::remove_file(&row.path).is_err() {
                result.locked = true;
                conn.execute("UPDATE attachment_cache_entries SET pending_delete=1 WHERE scope=?1 AND relative_path=?2",
                    params![row.scope,row.relative])?;
                continue;
            }
            conn.execute(
                "DELETE FROM attachment_cache_entries WHERE scope=?1 AND relative_path=?2",
                params![row.scope, row.relative],
            )?;
            result.freed = result.freed.saturating_add(meta.len());
            used = used.saturating_sub(meta.len());
        }
    }
    result.fits = used <= target;
    Ok(result)
}

pub fn enforce_limit(paths: &DesktopPaths, limit: u64) -> Result<(), StorageError> {
    let _guard = lock(paths)?;
    reserve(paths, limit, 0, chrono::Utc::now().timestamp())?;
    Ok(())
}
