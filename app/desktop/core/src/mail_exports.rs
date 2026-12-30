//! Explicit user copies. Only the managed original can supply bytes, never the renderer or a thumbnail.
use crate::{DesktopPaths, LocalDatabase, available_disk_space, paths::safe_managed_cache_subpath};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailExport {
    pub mailbox: String,
    pub thread: String,
    pub subject: String,
    pub date: String,
    pub message_id: String,
    pub asset_id: String,
    pub source_revision: String,
    pub auth_generation: i64,
    pub filename: String,
}

use crate::attachment_quota::{self, SAVED as ROOT};
const INVALID: &str = "附件信息无效，请重新打开邮件。";
const STORAGE: &str = "无法保存附件，请检查数据目录权限和剩余空间。";
const UNSAFE: &str = "附件目录或文件名不安全，已停止保存。";
const TOO_LONG: &str = "数据目录路径过长，请使用普通下载。";

fn key(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    hex::encode(hash.finalize())
}

fn clean(value: &str) -> String {
    let name = value.replace(|c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c)
        || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}'), "_");
    let name = name.trim_matches([' ', '.']);
    let device = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        device.as_str(),
        "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
    ) || device
        .strip_prefix("COM")
        .or_else(|| device.strip_prefix("LPT"))
        .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
    {
        format!("_{name}")
    } else if name.is_empty() {
        "附件".into()
    } else {
        name.into()
    }
}

// Count UTF-16 units for Explorer, and bound UTF-8 component length on other hosts.
fn shorten(value: &str, units: usize) -> &str {
    let mut used = 0;
    for (i, c) in value.char_indices() {
        used += c.len_utf16();
        if used > units || i + c.len_utf8() > 180 {
            return &value[..i];
        }
    }
    value
}

fn budget(parent: &Path) -> usize {
    258usize.saturating_sub(parent.to_string_lossy().encode_utf16().count())
}

fn candidate(dir: &Path, name: &str, index: usize) -> Result<String, String> {
    let (stem, ext) = name.rfind('.').map_or((name, ""), |i| name.split_at(i));
    let suffix = if index == 1 {
        String::new()
    } else {
        format!(" ({index})")
    };
    let avail = budget(dir)
        .min(180)
        .saturating_sub(suffix.len() + ext.encode_utf16().count());
    let stem = shorten(stem, avail).trim_end_matches([' ', '.']);
    let file = format!("{stem}{suffix}{ext}");
    if stem.is_empty() || clean(&file) != file || file.len() > 255 {
        return Err(TOO_LONG.into());
    }
    // Do not let an attachment change Explorer's folder behaviour or install a shell shortcut.
    if matches!(
        file.to_ascii_lowercase().as_str(),
        "desktop.ini" | "autorun.inf"
    ) || matches!(
        ext.to_ascii_lowercase().as_str(),
        ".lnk" | ".url" | ".scf" | ".library-ms" | ".search-ms" | ".website"
    ) {
        return Err(UNSAFE.into());
    }
    Ok(file)
}

fn child(root: &Path, name: &str) -> Result<PathBuf, String> {
    if clean(name) != name || name.encode_utf16().count() > budget(root) {
        return Err(UNSAFE.into());
    }
    safe_managed_cache_subpath(root, name).map_err(|_| UNSAFE.into())
}

fn unchanged(path: &Path, size: u64, digest: &str) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(STORAGE.into()),
    };
    if !metadata.is_file() || metadata.len() != size || size > 32 * 1024 * 1024 {
        return Ok(false);
    }
    let file = fs::File::open(path).map_err(|_| STORAGE)?;
    let mut hash = Sha256::new();
    io::copy(&mut io::Read::take(file, size + 1), &mut hash).map_err(|_| STORAGE)?;
    Ok(hex::encode(hash.finalize()) == digest)
}

fn stage(temp: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile, String> {
    if available_disk_space(temp).is_some_and(|n| n < bytes.len() as u64) {
        return Err(STORAGE.into());
    }
    fs::create_dir_all(temp).map_err(|_| STORAGE)?;
    let mut tmp = tempfile::Builder::new()
        .prefix("export.part.")
        .tempfile_in(temp)
        .map_err(|_| STORAGE)?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| STORAGE)?;
    #[cfg(windows)]
    {
        // Keep the Internet zone on NTFS, including when the source was already cached.
        let mut stream = tmp.path().as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        match fs::File::create_new(stream) {
            Ok(mut zone) => zone
                .write_all(b"[ZoneTransfer]\r\nZoneId=3\r\n")
                .map_err(|_| STORAGE)?,
            // FAT/exFAT have no alternate streams.
            Err(e) if matches!(e.raw_os_error(), Some(50 | 123)) => (),
            Err(_) => return Err(STORAGE.into()),
        }
    }
    Ok(tmp)
}

fn publish(
    paths: &DesktopPaths,
    scope: &str,
    limit: u64,
    dir: &Path,
    name: &str,
    bytes: &[u8],
    digest: &str,
) -> Result<String, String> {
    let mut staged = None;
    for i in 1..=1000 {
        let filename = candidate(dir, name, i)?;
        let path = child(dir, &filename)?;
        if path.try_exists().map_err(|_| STORAGE)? {
            if unchanged(&path, bytes.len() as u64, digest)? {
                return Ok(filename);
            }
            continue;
        }
        let tmp = if let Some(tmp) = staged.take() {
            tmp
        } else {
            let room = attachment_quota::reserve(
                paths,
                limit,
                bytes.len() as u64,
                chrono::Utc::now().timestamp(),
            )
            .map_err(|_| STORAGE)?;
            if !room.fits {
                return Err(attachment_quota::LIMIT_MESSAGE.into());
            }
            let temp = paths.temp_attachments_dir(scope);
            crate::paths::verify_managed_root_boundary(&temp).map_err(|_| UNSAFE)?;
            stage(&temp, bytes)?
        };
        fs::create_dir_all(dir).map_err(|_| STORAGE)?;
        crate::paths::verify_managed_root_boundary(dir).map_err(|_| UNSAFE)?;
        match tmp.persist_noclobber(&path) {
            Ok(_) => return Ok(filename),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                staged = Some(e.file);
                if unchanged(&child(dir, &filename)?, bytes.len() as u64, digest)? {
                    return Ok(filename);
                }
            }
            Err(_) => return Err(STORAGE.into()),
        }
    }
    Err("同名附件过多，请整理附件目录。".into())
}

// Recover a published directory even after a crash before indexing or a SQLite rebuild.
// Never identify a thread by subject. Ambiguous matches require manual resolution.
fn recover_folder(root: &Path, suffix: &str) -> Result<Option<String>, String> {
    let mut matched = None;
    if !root.try_exists().map_err(|_| STORAGE)? {
        return Ok(None);
    }
    for entry in fs::read_dir(root).map_err(|_| STORAGE)? {
        let entry = entry.map_err(|_| STORAGE)?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !name.ends_with(suffix) {
            continue;
        }
        let Some((date, _)) = name.split_once('_') else {
            continue;
        };
        if date != "日期未知" && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
            continue;
        }
        if matched.is_some() || !child(root, &name)?.is_dir() {
            return Err(UNSAFE.into());
        }
        matched = Some(name);
    }
    Ok(matched)
}

impl MailExport {
    fn folder(
        &self,
        paths: &DesktopPaths,
        db: &LocalDatabase,
        scope: &str,
        opening: bool,
    ) -> Result<(String, PathBuf), String> {
        if [
            scope,
            &self.mailbox,
            &self.thread,
            &self.asset_id,
            &self.source_revision,
            &self.message_id,
        ]
        .iter()
        .any(|s| s.is_empty() || s.len() > 1024)
            || self.auth_generation <= 0
        {
            return Err(INVALID.into());
        }
        let known = db
            .mailbox_auth_generation(&self.mailbox)
            .map_err(|_| INVALID)?;
        if known.is_some_and(|v| v > self.auth_generation)
            || db
                .attachment_message_deleted(&self.mailbox, &self.message_id)
                .map_err(|_| INVALID)?
        {
            return Err(INVALID.into());
        }
        // When the offline projection is available, require its exact membership.
        // Online-only messages outside the sync range still require the scoped original below.
        let snapshot = db.conn().query_row(
            "SELECT metadata_json FROM mail_messages_cache WHERE account_id=?1 AND message_handle=?2",
            params![self.mailbox, self.message_id], |r| r.get::<_, String>(0)
        ).optional().map_err(|_| INVALID)?;
        if let Some(snapshot) = snapshot {
            let message: crate::DesktopMailSyncItemPayload =
                serde_json::from_str(&snapshot).map_err(|_| INVALID)?;
            if message
                .conversation_id
                .as_ref()
                .unwrap_or(&message.thread_id)
                != &self.thread
                || (message.attachments.iter().any(|a| a.asset_ref.is_some())
                    && !message.attachments.iter().any(|a| {
                        a.asset_ref.as_ref() == Some(&self.asset_id)
                            && a.source_revision.as_ref() == Some(&self.source_revision)
                            && a.filename == self.filename
                    }))
            {
                return Err(INVALID.into());
            }
        }
        let thread_key = key(&[scope, &self.mailbox, &self.thread]);
        let root = child(paths.data_root(), ROOT)?;
        let suffix = format!("_{}", &thread_key[..16]);
        let existing = db
            .conn()
            .query_row(
                "SELECT folder FROM saved_mail_attachments WHERE thread_key=?1 LIMIT 1",
                [&thread_key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| STORAGE)?;
        let existing = match existing {
            Some(dir) => Some(dir),
            None => recover_folder(&root, &suffix)?,
        };
        let folder = if let Some(folder) = existing {
            if !folder.ends_with(&suffix) {
                return Err(UNSAFE.into());
            }
            folder
        } else if opening {
            return Err("请先保存此会话的附件。".into());
        } else {
            let date = if self.date.is_empty() {
                "日期未知".to_owned()
            } else {
                chrono::NaiveDate::parse_from_str(&self.date, "%Y-%m-%d")
                    .map_err(|_| INVALID)?
                    .to_string()
            };
            let subject = clean(&self.subject);
            let limit = budget(&root).saturating_sub(11 + suffix.len() + 42).min(64);
            if limit < 2 {
                return Err(TOO_LONG.into());
            }
            format!("{date}_{}{suffix}", shorten(&subject, limit))
        };
        Ok((thread_key, child(&root, &folder)?))
    }

    pub fn open_folder(
        &self,
        paths: &DesktopPaths,
        db: &LocalDatabase,
        scope: &str,
    ) -> Result<PathBuf, String> {
        let (_, dir) = self.folder(paths, db, scope, true)?;
        if db
            .mailbox_auth_generation(&self.mailbox)
            .map_err(|_| INVALID)?
            != Some(self.auth_generation)
            || !dir.is_dir()
        {
            return Err("尚未找到此会话的附件文件夹，请先保存附件。".into());
        }
        Ok(dir)
    }

    /// Called under the desktop account's sync commit lock. A miss allows one explicit online fetch.
    pub fn save(
        &self,
        paths: &DesktopPaths,
        db: &mut LocalDatabase,
        scope: &str,
        limit: u64,
    ) -> Result<bool, String> {
        let _quota = attachment_quota::lock(paths).map_err(|_| STORAGE)?;
        let (thread_key, dir) = self.folder(paths, db, scope, false)?;
        let name = clean(&self.filename);
        candidate(&dir, &name, 1)?;
        let asset_key = key(&[&self.message_id, &self.asset_id, &self.source_revision]);
        if db
            .mailbox_auth_generation(&self.mailbox)
            .map_err(|_| INVALID)?
            != Some(self.auth_generation)
        {
            return Ok(false);
        }
        let saved = db
            .conn()
            .query_row(
                "SELECT filename, digest, byte_size FROM saved_mail_attachments
             WHERE thread_key=?1 AND attachment_key=?2",
                params![thread_key, asset_key],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, u64>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| STORAGE)?;
        if let Some((filename, digest, size)) = saved
            && unchanged(&child(&dir, &filename)?, size, &digest)?
        {
            return Ok(true);
        }
        let original: bool = db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM attachment_cache_entries WHERE scope=?1 AND mailbox=?2
              AND asset_id=?3 AND source_revision=?4 AND variant='original' AND part_kind='att'
              AND message_id=?5 AND auth_generation=?6 AND pending_delete=0 AND relative_path=?7)",
                params![
                    scope,
                    self.mailbox,
                    self.asset_id,
                    self.source_revision,
                    self.message_id,
                    self.auth_generation,
                    LocalDatabase::build_managed_cache_rel_path(
                        "att",
                        &self.mailbox,
                        &self.asset_id,
                        &self.source_revision,
                        "original"
                    )
                    .map_err(|_| INVALID)?
                ],
                |r| r.get(0),
            )
            .map_err(|_| STORAGE)?;
        if !original {
            return Ok(false);
        }
        let Some(bytes) = db
            .get_attachment_cache_entry(
                paths,
                scope,
                &self.mailbox,
                &self.asset_id,
                &self.source_revision,
                "original",
                self.auth_generation,
                chrono::Utc::now().timestamp(),
            )
            .map_err(|_| STORAGE)?
        else {
            return Ok(false);
        };
        let digest = hex::encode(Sha256::digest(&bytes));
        let filename = publish(paths, scope, limit, &dir, &name, &bytes, &digest)?;
        // Crash between publication and SQLite commit is safe. A retry verifies the existing bytes.
        let folder = dir.file_name().and_then(|s| s.to_str()).ok_or(UNSAFE)?;
        db.conn().execute(
            "INSERT OR REPLACE INTO saved_mail_attachments
             (thread_key,attachment_key,folder,filename,digest,byte_size) VALUES (?1,?2,?3,?4,?5,?6)",
            params![thread_key, asset_key, folder, filename, digest, bytes.len()]
        ).map_err(|_| STORAGE)?;
        Ok(true)
    }
}
