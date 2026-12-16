use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PathError {
    #[error("无法解析当前可执行文件路径: {0}")]
    ExecutableNotFound(#[source] std::io::Error),
    #[error("安装目录不可写 ({path}): {source}")]
    NotWritable {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("非法路径或越界访问: {0}")]
    PathTraversal(String),
    #[error("文件系统错误: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub install_root: String,
    pub data_dir: String,
    pub database_path: String,
    pub database_bytes: u64,
    pub attachments_bytes: u64,
    pub total_cache_bytes: u64,
    pub free_disk_bytes: Option<u64>,
}

/// 安装目录跟随式存储路径解析器：
/// 软件安装在哪里，所有应用管理的数据（SQLite、附件、配置、日志、更新暂存）就存储在该目录下，
/// 不使用 %LOCALAPPDATA% 作为业务数据目录，不依赖当前工作目录。
#[derive(Debug, Clone)]
pub struct DesktopPaths {
    install_root: PathBuf,
}

impl DesktopPaths {
    /// 根据可执行文件真实路径推导安装根目录。
    pub fn from_executable() -> Result<Self, PathError> {
        let exe = std::env::current_exe().map_err(PathError::ExecutableNotFound)?;
        let root = exe
            .parent()
            .ok_or_else(|| {
                PathError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "Executable has no parent directory",
                ))
            })?
            .to_path_buf();
        Ok(Self { install_root: root })
    }

    /// 开发构建下允许通过 GETRICH_DESKTOP_DEV_ROOT 将持久化数据隔离到独立开发目录；
    /// 正式发布构建（release）严格忽略任何覆盖，始终跟随可执行文件所在安装目录。
    pub fn from_executable_or_dev_override() -> Result<Self, PathError> {
        #[cfg(debug_assertions)]
        if let Ok(dev_root) = std::env::var("GETRICH_DESKTOP_DEV_ROOT") {
            let trimmed = dev_root.trim();
            if !trimmed.is_empty() {
                return Ok(Self::from_install_root(trimmed));
            }
        }
        Self::from_executable()
    }

    pub fn from_install_root(install_root: impl Into<PathBuf>) -> Self {
        Self {
            install_root: install_root.into(),
        }
    }

    pub fn install_root(&self) -> &Path {
        &self.install_root
    }

    pub fn data_dir(&self) -> PathBuf {
        self.install_root.join("data")
    }

    pub fn accounts_dir(&self) -> PathBuf {
        self.data_dir().join("accounts")
    }

    pub fn metadata_dir(&self) -> PathBuf {
        self.data_dir().join("metadata")
    }

    pub fn config_dir(&self) -> PathBuf {
        self.install_root.join("config")
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.install_root.join("logs")
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.install_root.join("updates")
    }

    pub fn temp_dir(&self) -> PathBuf {
        self.install_root.join("temp")
    }

    pub fn account_dir(&self, scope: &str) -> PathBuf {
        self.accounts_dir().join(scope)
    }

    pub fn account_db_path(&self, scope: &str) -> PathBuf {
        self.account_dir(scope).join("cache.db")
    }

    pub fn account_attachments_dir(&self, scope: &str) -> PathBuf {
        self.account_dir(scope).join("attachments")
    }

    pub fn account_thumbnails_dir(&self, scope: &str) -> PathBuf {
        self.account_dir(scope).join("thumbnails")
    }

    pub fn account_snapshots_dir(&self, scope: &str) -> PathBuf {
        self.account_dir(scope).join("snapshots")
    }

    /// 首次启动初始化安装目录下的全部必要目录，并验证写权限（不要求管理员权限）。
    pub fn ensure_initialized(&self) -> Result<(), PathError> {
        for dir in [
            self.data_dir(),
            self.accounts_dir(),
            self.metadata_dir(),
            self.config_dir(),
            self.logs_dir(),
            self.updates_dir(),
            self.temp_dir(),
        ] {
            fs::create_dir_all(&dir).map_err(|source| PathError::NotWritable {
                path: dir.clone(),
                source,
            })?;
        }
        self.verify_writable(&self.data_dir())?;
        Ok(())
    }

    pub fn ensure_account_initialized(&self, scope: &str) -> Result<(), PathError> {
        self.ensure_initialized()?;
        for dir in [
            self.account_dir(scope),
            self.account_attachments_dir(scope),
            self.account_thumbnails_dir(scope),
            self.account_snapshots_dir(scope),
        ] {
            fs::create_dir_all(&dir).map_err(|source| PathError::NotWritable {
                path: dir.clone(),
                source,
            })?;
        }
        Ok(())
    }

    pub fn verify_writable(&self, dir: &Path) -> Result<(), PathError> {
        let probe = dir.join(format!(".write-probe-{}", uuid::Uuid::new_v4()));
        let mut file = fs::File::create(&probe).map_err(|source| PathError::NotWritable {
            path: dir.to_path_buf(),
            source,
        })?;
        file.write_all(b"ok")
            .map_err(|source| PathError::NotWritable {
                path: dir.to_path_buf(),
                source,
            })?;
        let _ = fs::remove_file(&probe);
        Ok(())
    }

    pub fn storage_stats(&self, scope: Option<&str>) -> StorageStats {
        let db_path = scope
            .map(|s| self.account_db_path(s))
            .unwrap_or_else(|| self.metadata_dir().join("app.db"));
        let database_bytes = file_size_or_zero(&db_path)
            + file_size_or_zero(&PathBuf::from(format!("{}-wal", db_path.display())))
            + file_size_or_zero(&PathBuf::from(format!("{}-shm", db_path.display())));
        let attachments_bytes = scope
            .map(|s| {
                dir_size_bytes(&self.account_attachments_dir(s))
                    + dir_size_bytes(&self.account_thumbnails_dir(s))
            })
            .unwrap_or(0);
        let total_cache_bytes = dir_size_bytes(&self.data_dir());
        StorageStats {
            install_root: self.install_root.display().to_string(),
            data_dir: self.data_dir().display().to_string(),
            database_path: db_path.display().to_string(),
            database_bytes,
            attachments_bytes,
            total_cache_bytes,
            free_disk_bytes: available_disk_space(&self.install_root),
        }
    }

    pub fn clear_attachments_cache(&self, scope: &str) -> Result<u64, PathError> {
        let mut removed = 0u64;
        for dir in [
            self.account_attachments_dir(scope),
            self.account_thumbnails_dir(scope),
        ] {
            if dir.exists() {
                removed += dir_size_bytes(&dir);
                fs::remove_dir_all(&dir)?;
                fs::create_dir_all(&dir)?;
            }
        }
        Ok(removed)
    }
}

/// 基于「服务器规范化地址 + 用户标识」计算确定性账号目录作用域，彻底隔离不同服务器与账号数据。
pub fn account_scope_hash(server_origin: &str, account_email: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(server_origin.trim().to_ascii_lowercase().as_bytes());
    hasher.update(b"|");
    hasher.update(account_email.trim().to_ascii_lowercase().as_bytes());
    let hex_digest = hex::encode(hasher.finalize());
    format!("acct_{}", &hex_digest[..24])
}

/// 防止路径穿越或绝对路径逃逸：只允许相对安全路径落在 base_dir 之下。
pub fn safe_resolve_under(base_dir: &Path, relative: &str) -> Result<PathBuf, PathError> {
    let rel = Path::new(relative);
    if rel.is_absolute() {
        return Err(PathError::PathTraversal(relative.to_string()));
    }
    let mut clean = PathBuf::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PathError::PathTraversal(relative.to_string()));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(PathError::PathTraversal(relative.to_string()));
    }
    let candidate = base_dir.join(&clean);
    if let (Ok(canon_base), Ok(canon_parent)) = (
        base_dir.canonicalize(),
        candidate.parent().unwrap_or(base_dir).canonicalize(),
    ) && !canon_parent.starts_with(&canon_base)
    {
        return Err(PathError::PathTraversal(relative.to_string()));
    }
    Ok(candidate)
}

fn file_size_or_zero(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&path));
            }
        }
    }
    total
}

#[cfg(unix)]
fn available_disk_space(_path: &Path) -> Option<u64> {
    None
}

#[cfg(windows)]
fn available_disk_space(_path: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn install_root_with_spaces_and_chinese_initializes_inside_root() {
        let temp = tempdir().unwrap();
        let install_dir = temp.path().join("GetRich 安装目录 测试");
        let paths = DesktopPaths::from_install_root(&install_dir);
        let scope = account_scope_hash("https://app.example.com", "Owner@Example.com");
        paths.ensure_account_initialized(&scope).unwrap();

        assert!(paths.data_dir().starts_with(&install_dir));
        assert!(paths.account_db_path(&scope).starts_with(&install_dir));
        assert!(paths.config_dir().exists());
        assert!(paths.logs_dir().exists());
        assert!(paths.updates_dir().exists());
        assert!(paths.account_attachments_dir(&scope).exists());
    }

    #[test]
    fn scope_hash_isolates_servers_and_accounts() {
        let a = account_scope_hash("https://a.example.com", "user@example.com");
        let b = account_scope_hash("https://b.example.com", "user@example.com");
        let c = account_scope_hash("https://a.example.com", "other@example.com");
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_eq!(
            a,
            account_scope_hash("https://A.EXAMPLE.COM", "USER@EXAMPLE.COM")
        );
    }

    #[test]
    fn rejects_path_traversal_outside_base_dir() {
        let temp = tempdir().unwrap();
        let base = temp.path().join("attachments");
        fs::create_dir_all(&base).unwrap();
        assert!(safe_resolve_under(&base, "../cache.db").is_err());
        assert!(safe_resolve_under(&base, "/etc/passwd").is_err());
        let ok = safe_resolve_under(&base, "2026/12/invoice.pdf").unwrap();
        assert!(ok.starts_with(&base));
    }
}
