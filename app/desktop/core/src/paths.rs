use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

pub const WINDOWS_REGISTRY_SUBKEY: &str = "Software\\GetRich";
pub const REG_INSTALL_LOCATION: &str = "InstallLocation";
pub const REG_DATA_LOCATION: &str = "DataLocation";
pub const MIN_INSTALL_DISK_BYTES: u64 = 128 * 1024 * 1024;
pub const MIN_DATA_DISK_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum PathError {
    #[error("无法解析当前可执行文件路径: {0}")]
    ExecutableNotFound(#[source] std::io::Error),
    #[error("目录路径不能为空")]
    EmptyPath,
    #[error("目录路径必须为绝对路径: {0}")]
    RelativePath(PathBuf),
    #[error("不允许使用系统保护目录、根目录或非法路径: {0}")]
    ProtectedOrUnsafePath(PathBuf),
    #[error("安装目录与数据目录不能相同或互相包含: install={install_root}, data={data_root}")]
    OverlappingPaths {
        install_root: PathBuf,
        data_root: PathBuf,
    },
    #[error("目录写入权限不足，请选择其他位置 ({path}): {source}")]
    NotWritable {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error(
        "目录可用磁盘空间不足 ({path}): 需要 {required_bytes} 字节，当前可用 {available_bytes} 字节"
    )]
    InsufficientDiskSpace {
        path: PathBuf,
        required_bytes: u64,
        available_bytes: u64,
    },
    #[error("旧版数据迁移失败 ({from} -> {to}): {reason}")]
    MigrationFailed {
        from: PathBuf,
        to: PathBuf,
        reason: String,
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
    pub data_root: String,
    pub data_dir: String,
    pub database_path: String,
    pub database_bytes: u64,
    pub attachments_bytes: u64,
    pub total_cache_bytes: u64,
    pub free_disk_bytes: Option<u64>,
}

/// 双目录存储路径解析器：
/// - `install_root` 仅存放程序可执行文件与安装资源（`GetRich.exe`、`uninstall.exe`、`resources/`）
/// - `data_root` 存放所有应用管理的数据与运行文件（`data/`、`config/`、`logs/`、`updates/`、`temp/`）
#[derive(Debug, Clone)]
pub struct DesktopPaths {
    install_root: PathBuf,
    data_root: PathBuf,
}

impl DesktopPaths {
    /// 根据可执行文件真实路径推导安装根目录。
    pub fn executable_install_root() -> Result<PathBuf, PathError> {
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
        Ok(root)
    }

    /// 正式入口：
    /// - 开发构建下允许通过 `GETRICH_DESKTOP_DEV_ROOT` 隔离到独立开发目录；
    /// - Windows 正式构建：`install_root` 跟随当前可执行文件，`data_root` 从 `HKCU\Software\GetRich\DataLocation`
    ///   读取（缺失时默认 `%LOCALAPPDATA%\GetRichData` 并安全迁移旧版安装目录内数据）；
    /// - 非 Windows 平台默认与 `install_root` 对齐。
    pub fn from_executable_or_dev_override() -> Result<Self, PathError> {
        #[cfg(debug_assertions)]
        if let Ok(dev_root) = std::env::var("GETRICH_DESKTOP_DEV_ROOT") {
            let trimmed = dev_root.trim();
            if !trimmed.is_empty() {
                return Ok(Self::from_roots(trimmed, trimmed));
            }
        }

        let install_root = Self::executable_install_root()?;
        #[cfg(windows)]
        {
            let data_root = match read_persisted_data_location() {
                Some(path) => path,
                None => {
                    let default_data = default_windows_data_root(&install_root);
                    migrate_legacy_data_if_needed(&install_root, &default_data)?;
                    let _ = persist_windows_locations(&install_root, &default_data);
                    default_data
                }
            };
            // 若用户通过覆盖安装保留了旧数据目录，或安装后首次从旧版目录迁移，也执行一次幂等检查
            migrate_legacy_data_if_needed(&install_root, &data_root)?;
            Ok(Self::from_roots(install_root, data_root))
        }

        #[cfg(not(windows))]
        {
            Ok(Self::from_roots(install_root.clone(), install_root))
        }
    }

    pub fn from_executable() -> Result<Self, PathError> {
        let install_root = Self::executable_install_root()?;
        #[cfg(windows)]
        let data_root = read_persisted_data_location()
            .unwrap_or_else(|| default_windows_data_root(&install_root));
        #[cfg(not(windows))]
        let data_root = install_root.clone();
        Ok(Self::from_roots(install_root, data_root))
    }

    /// 便捷构造方法（测试或开发模式单目录隔离使用）。
    pub fn from_install_root(install_root: impl Into<PathBuf>) -> Self {
        let root = install_root.into();
        Self {
            install_root: root.clone(),
            data_root: root,
        }
    }

    /// 显式双目录构造方法（程序目录与数据目录分离）。
    pub fn from_roots(install_root: impl Into<PathBuf>, data_root: impl Into<PathBuf>) -> Self {
        Self {
            install_root: install_root.into(),
            data_root: data_root.into(),
        }
    }

    pub fn install_root(&self) -> &Path {
        &self.install_root
    }

    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn data_dir(&self) -> PathBuf {
        self.data_root.join("data")
    }

    pub fn accounts_dir(&self) -> PathBuf {
        self.data_dir().join("accounts")
    }

    pub fn metadata_dir(&self) -> PathBuf {
        self.data_dir().join("metadata")
    }

    pub fn config_dir(&self) -> PathBuf {
        self.data_root.join("config")
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.data_root.join("logs")
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.data_root.join("updates")
    }

    pub fn temp_dir(&self) -> PathBuf {
        self.data_root.join("temp")
    }

    pub fn temp_attachments_dir(&self, scope: &str) -> PathBuf {
        self.temp_dir().join("attachments").join(scope)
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

    /// 首次启动初始化数据目录下的全部必要目录，并验证写、读、重命名及删除权限。
    pub fn ensure_initialized(&self) -> Result<(), PathError> {
        for dir in [
            self.data_root(),
            &self.data_dir(),
            &self.accounts_dir(),
            &self.metadata_dir(),
            &self.config_dir(),
            &self.logs_dir(),
            &self.updates_dir(),
            &self.temp_dir(),
        ] {
            fs::create_dir_all(dir).map_err(|source| PathError::NotWritable {
                path: dir.to_path_buf(),
                source,
            })?;
        }
        self.verify_writable(&self.data_dir())?;
        self.verify_writable(&self.config_dir())?;
        self.verify_writable(&self.logs_dir())?;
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
        self.verify_writable(&self.account_dir(scope))?;
        Ok(())
    }

    /// 真实写入、读取、重命名并删除探针文件，验证目录具备完整读写权限。
    pub fn verify_writable(&self, dir: &Path) -> Result<(), PathError> {
        verify_directory_rw_rename_delete(dir)
    }

    pub fn storage_stats(&self, scope: Option<&str>) -> StorageStats {
        let db_path = scope
            .map(|s| self.account_db_path(s))
            .unwrap_or_else(|| self.metadata_dir().join("app.db"));
        let database_bytes = file_size_or_zero(&db_path)
            + file_size_or_zero(&PathBuf::from(format!("{}-wal", db_path.display())))
            + file_size_or_zero(&PathBuf::from(format!("{}-shm", db_path.display())));
        let attachment_dirs = scope.map(|s| {
            [
                self.account_attachments_dir(s),
                self.account_thumbnails_dir(s),
            ]
        });
        let (total_cache_bytes, attachments_bytes) =
            dir_size_bytes(&self.data_dir(), attachment_dirs.as_ref(), false);
        StorageStats {
            install_root: self.install_root.display().to_string(),
            data_root: self.data_root.display().to_string(),
            data_dir: self.data_dir().display().to_string(),
            database_path: db_path.display().to_string(),
            database_bytes,
            attachments_bytes,
            total_cache_bytes,
            free_disk_bytes: available_disk_space(&self.data_root),
        }
    }
}

pub fn sanitize_cache_id(raw: &str) -> Result<String, PathError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(PathError::PathTraversal(raw.to_string()));
    }
    Ok(trimmed.to_string())
}

fn is_link_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Resolve a managed relative path inside `root`, rejecting absolute paths, `..`, prefixes,
/// and symlinks/junctions anywhere along the traversed path.
/// Verify `root` and every existing ancestor up to filesystem root contains no symlink/reparse point.
pub fn verify_managed_root_boundary(root: &Path) -> Result<Option<PathBuf>, PathError> {
    if root.as_os_str().is_empty() {
        return Err(PathError::EmptyPath);
    }
    for ancestor in root.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        #[cfg(target_os = "macos")]
        if matches!(ancestor.to_str(), Some("/var" | "/tmp")) {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if is_link_or_reparse(&meta) => {
                return Err(PathError::PathTraversal(root.display().to_string()));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(fs::canonicalize(root).ok())
}

/// Resolve a managed relative path inside `root`, rejecting absolute paths, `..`, prefixes,
/// and symlinks/junctions anywhere along `root` ancestors or the traversed subpath.
pub fn safe_managed_cache_subpath(root: &Path, relative_path: &str) -> Result<PathBuf, PathError> {
    let rel = Path::new(relative_path);
    if rel.is_absolute() || relative_path.trim().is_empty() {
        return Err(PathError::PathTraversal(relative_path.to_string()));
    }
    let canon_root = verify_managed_root_boundary(root)?;
    let mut current = root.to_path_buf();
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                current.push(seg);
                match fs::symlink_metadata(&current) {
                    Ok(meta) if is_link_or_reparse(&meta) => {
                        return Err(PathError::PathTraversal(relative_path.to_string()));
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PathError::PathTraversal(relative_path.to_string()));
            }
        }
    }
    if let (Some(canon_root), Ok(canon_target)) = (canon_root, fs::canonicalize(&current))
        && !canon_target.starts_with(&canon_root)
    {
        return Err(PathError::PathTraversal(relative_path.to_string()));
    }
    Ok(current)
}

pub fn default_windows_install_root() -> PathBuf {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

        let drive = [68_u16, 58, 92, 0]; // NUL-terminated D:\
        // SAFETY: drive lives for the call and contains a terminated UTF-16 path.
        let fixed = unsafe { GetDriveTypeW(drive.as_ptr()) } == 3;
        let preferred = PathBuf::from(r"D:\Program Files (x86)\GetRich");
        if fixed
            && !is_protected_or_root_path(&preferred)
            && let Some(parent) = preferred.ancestors().find(|p| p.is_dir())
            && verify_directory_rw_rename_delete(parent).is_ok()
        {
            return preferred;
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("GetRich");
        }
    }
    PathBuf::from("GetRich")
}

pub fn default_windows_data_root(fallback_anchor: &Path) -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("GetRichData");
        }
    }
    fallback_anchor
        .parent()
        .unwrap_or(fallback_anchor)
        .join("GetRichData")
}

#[cfg(windows)]
pub fn read_persisted_data_location() -> Option<PathBuf> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(WINDOWS_REGISTRY_SUBKEY).ok()?;
    let val: String = key.get_value(REG_DATA_LOCATION).ok()?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

#[cfg(windows)]
pub fn persist_windows_locations(install_root: &Path, data_root: &Path) -> Result<(), PathError> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu.create_subkey(WINDOWS_REGISTRY_SUBKEY)?;
    key.set_value(REG_INSTALL_LOCATION, &install_root.display().to_string())?;
    key.set_value(REG_DATA_LOCATION, &data_root.display().to_string())?;
    Ok(())
}

/// 校验证明：验证双目录路径合法性、非系统保护路径、非重叠嵌套、真实读写重命名删除与磁盘空间。
pub fn validate_install_and_data_paths(
    install_root: &Path,
    data_root: &Path,
    min_install_bytes: u64,
    min_data_bytes: u64,
) -> Result<(), PathError> {
    let norm_install = validate_candidate_path(install_root)?;
    let norm_data = validate_candidate_path(data_root)?;

    if paths_overlap(&norm_install, &norm_data) {
        return Err(PathError::OverlappingPaths {
            install_root: install_root.to_path_buf(),
            data_root: data_root.to_path_buf(),
        });
    }

    validate_directory_writable_and_space(install_root, min_install_bytes)?;
    validate_directory_writable_and_space(data_root, min_data_bytes)?;
    Ok(())
}

pub fn validate_candidate_path(path: &Path) -> Result<PathBuf, PathError> {
    if path.as_os_str().is_empty() {
        return Err(PathError::EmptyPath);
    }
    if !path.is_absolute() {
        return Err(PathError::RelativePath(path.to_path_buf()));
    }
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(PathError::ProtectedOrUnsafePath(path.to_path_buf()));
        }
    }

    let normalized = normalize_for_comparison(path);
    if is_protected_or_root_path(&normalized) {
        return Err(PathError::ProtectedOrUnsafePath(path.to_path_buf()));
    }
    Ok(normalized)
}

fn validate_directory_writable_and_space(dir: &Path, min_bytes: u64) -> Result<(), PathError> {
    if let Some(free) = available_disk_space(dir)
        && free < min_bytes
    {
        return Err(PathError::InsufficientDiskSpace {
            path: dir.to_path_buf(),
            required_bytes: min_bytes,
            available_bytes: free,
        });
    }

    if dir.exists() {
        verify_directory_rw_rename_delete(dir)?;
        for sub in ["data", "config", "logs", "updates", "temp"] {
            let sub_path = dir.join(sub);
            if sub_path.exists() {
                verify_directory_rw_rename_delete(&sub_path)?;
            }
        }
    } else {
        fs::create_dir_all(dir).map_err(|source| PathError::NotWritable {
            path: dir.to_path_buf(),
            source,
        })?;
        verify_directory_rw_rename_delete(dir)?;
    }
    Ok(())
}

pub fn verify_directory_rw_rename_delete(dir: &Path) -> Result<(), PathError> {
    let id = uuid::Uuid::new_v4();
    let probe_a = dir.join(format!(".getrich-rw-probe-{id}.tmp"));
    let probe_b = dir.join(format!(".getrich-rw-probe-{id}.renamed"));

    {
        let mut file = fs::File::create(&probe_a).map_err(|source| PathError::NotWritable {
            path: dir.to_path_buf(),
            source,
        })?;
        file.write_all(b"getrich-probe")
            .map_err(|source| PathError::NotWritable {
                path: dir.to_path_buf(),
                source,
            })?;
    }

    let mut content = String::new();
    fs::File::open(&probe_a)
        .and_then(|mut f| f.read_to_string(&mut content))
        .map_err(|source| PathError::NotWritable {
            path: dir.to_path_buf(),
            source,
        })?;
    if content != "getrich-probe" {
        let _ = fs::remove_file(&probe_a);
        return Err(PathError::NotWritable {
            path: dir.to_path_buf(),
            source: std::io::Error::other("probe readback mismatch"),
        });
    }

    fs::rename(&probe_a, &probe_b).map_err(|source| {
        let _ = fs::remove_file(&probe_a);
        PathError::NotWritable {
            path: dir.to_path_buf(),
            source,
        }
    })?;

    fs::remove_file(&probe_b).map_err(|source| PathError::NotWritable {
        path: dir.to_path_buf(),
        source,
    })?;
    Ok(())
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let a = PathBuf::from(a.to_string_lossy().to_lowercase());
        let b = PathBuf::from(b.to_string_lossy().to_lowercase());
        a == b || a.starts_with(&b) || b.starts_with(&a)
    }
    #[cfg(not(windows))]
    {
        a == b || a.starts_with(b) || b.starts_with(a)
    }
}

fn normalize_for_comparison(path: &Path) -> PathBuf {
    if let Ok(canon) = path.canonicalize() {
        return strip_windows_verbatim_prefix(canon);
    }
    let mut existing = path.to_path_buf();
    let mut suffix = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|n| n.to_os_string()) else {
            break;
        };
        suffix.push(name);
        let Some(parent) = existing.parent() else {
            break;
        };
        existing = parent.to_path_buf();
    }
    let mut base = existing
        .canonicalize()
        .map(strip_windows_verbatim_prefix)
        .unwrap_or(existing);
    for part in suffix.into_iter().rev() {
        base.push(part);
    }
    base
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix("\\\\?\\") {
        PathBuf::from(stripped)
    } else {
        path
    }
}

fn is_protected_or_root_path(path: &Path) -> bool {
    if path.parent().is_none() {
        return true;
    }
    let lower = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if lower.len() <= 3 && lower.ends_with(":\\") {
        return true;
    }
    // A secondary D: volume can have a regular writable Program Files tree.
    // Keep actual Windows Program Files directories and their children protected.
    #[cfg(windows)]
    if lower.starts_with(r"d:\program files (x86)\") {
        let system_tree = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
            .iter()
            .filter_map(|key| std::env::var(key).ok())
            .any(|root| {
                root.trim_end_matches('\\')
                    .eq_ignore_ascii_case(r"D:\Program Files (x86)")
            });
        return system_tree;
    }
    let protected_prefixes = [
        "\\windows",
        "\\program files",
        "\\program files (x86)",
        "\\programdata",
        "/system",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
    ];
    for prefix in protected_prefixes {
        if lower == prefix
            || lower.starts_with(&format!("{prefix}\\"))
            || lower.starts_with(&format!("{prefix}/"))
            || (lower.len() > 2
                && lower.as_bytes()[1] == b':'
                && (lower[2..] == *prefix || lower[2..].starts_with(&format!("{prefix}\\"))))
        {
            return true;
        }
    }
    false
}

/// 从旧版「安装目录跟随式存储」一次性安全迁移至独立 `data_root`：
/// 1. 仅当 `install_root != data_root`，旧版存在 `data/` 或 `config/`，且新 `data_root` 尚未存在业务数据时触发；
/// 2. 先完整复制并校验每个SHA-256 内容一致，确认无误后再将旧目录重命名为 `*.migrated-backup`，不在验证前删除原数据。
pub fn migrate_legacy_data_if_needed(
    install_root: &Path,
    data_root: &Path,
) -> Result<bool, PathError> {
    let norm_install = normalize_for_comparison(install_root);
    let norm_data = normalize_for_comparison(data_root);
    if norm_install == norm_data {
        return Ok(false);
    }
    if paths_overlap(&norm_install, &norm_data) {
        return Err(PathError::OverlappingPaths {
            install_root: install_root.to_path_buf(),
            data_root: data_root.to_path_buf(),
        });
    }

    let legacy_data = install_root.join("data");
    let legacy_config = install_root.join("config");
    let legacy_logs = install_root.join("logs");

    let has_legacy = legacy_data.exists() || legacy_config.exists();
    // An installer-created empty directory is not migrated business data.
    // A marker makes interrupted copies resumable without replacing files that
    // already exist with different content.
    verify_managed_root_boundary(install_root)?;
    verify_managed_root_boundary(data_root)?;
    fs::create_dir_all(data_root)?;
    let marker = data_root.join(".getrich-legacy-migration-in-progress");
    let marker_source = norm_install.to_string_lossy();
    let in_progress = match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() && !is_link_or_reparse(&meta) => {
            if fs::read_to_string(&marker)? != marker_source {
                return Err(PathError::MigrationFailed {
                    from: install_root.to_path_buf(),
                    to: data_root.to_path_buf(),
                    reason: "既有迁移记录属于其他安装目录，未覆盖任何文件".into(),
                });
            }
            true
        }
        Ok(_) => return Err(PathError::PathTraversal(marker.display().to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    if !has_legacy {
        if in_progress {
            fs::remove_file(&marker)?;
        }
        return Ok(false);
    }
    if !in_progress {
        let target_has_data = contains_regular_files(&data_root.join("data"))?
            || contains_regular_files(&data_root.join("config"))?;
        if target_has_data {
            return Ok(false);
        }
        let mut marker_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&marker)?;
        marker_file.write_all(marker_source.as_bytes())?;
        marker_file.sync_all()?;
    }

    for (src, name) in [
        (&legacy_data, "data"),
        (&legacy_config, "config"),
        (&legacy_logs, "logs"),
    ] {
        if src.exists() {
            let dst = data_root.join(name);
            copy_dir_verified(src, &dst).map_err(|reason| PathError::MigrationFailed {
                from: src.clone(),
                to: dst,
                reason,
            })?;
        }
    }

    for (src, name) in [
        (&legacy_data, "data.migrated-backup"),
        (&legacy_config, "config.migrated-backup"),
        (&legacy_logs, "logs.migrated-backup"),
    ] {
        if src.exists() {
            let backup = install_root.join(name);
            if !backup.exists() {
                let _ = fs::rename(src, backup);
            }
        }
    }

    fs::remove_file(marker)?;
    Ok(true)
}

fn contains_regular_files(root: &Path) -> Result<bool, PathError> {
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    if is_link_or_reparse(&meta) {
        return Err(PathError::PathTraversal(root.display().to_string()));
    }
    if meta.is_file() {
        return Ok(true);
    }
    if !meta.is_dir() {
        return Err(PathError::PathTraversal(root.display().to_string()));
    }
    for entry in fs::read_dir(root)? {
        if contains_regular_files(&entry?.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn digest_file(path: &Path) -> Result<Vec<u8>, String> {
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    Ok(digest.finalize().to_vec())
}

fn publish_migration_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // MoveFileW on the same volume fails when destination exists, and also
        // works on filesystems without hard links, e.g. exFAT.
        if unsafe { MoveFileW(source.as_ptr(), destination.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        fs::hard_link(source, destination)
    }
}

fn copy_dir_verified(src: &Path, dst: &Path) -> Result<(), String> {
    verify_managed_root_boundary(src).map_err(|e| e.to_string())?;
    verify_managed_root_boundary(dst).map_err(|e| e.to_string())?;
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let meta = fs::symlink_metadata(&src_path).map_err(|e| e.to_string())?;
        if is_link_or_reparse(&meta) {
            return Err("legacy migration refuses symbolic links or reparse points".into());
        }
        if meta.is_dir() {
            copy_dir_verified(&src_path, &dst_path)?;
        } else if meta.is_file() {
            match fs::symlink_metadata(&dst_path) {
                Ok(existing) => {
                    if is_link_or_reparse(&existing)
                        || !existing.is_file()
                        || existing.len() != meta.len()
                        || digest_file(&src_path)? != digest_file(&dst_path)?
                    {
                        return Err(format!(
                            "existing destination conflicts with legacy source: {}",
                            dst_path.display()
                        ));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let tmp =
                        dst_path.with_extension(format!("migration-part-{}", uuid::Uuid::new_v4()));
                    let result = (|| -> Result<(), String> {
                        // A new exclusive file avoids copying source ACL/read-only state.
                        let mut input = fs::File::open(&src_path).map_err(|e| e.to_string())?;
                        let mut output = fs::OpenOptions::new()
                            .write(true)
                            .create_new(true)
                            .open(&tmp)
                            .map_err(|e| e.to_string())?;
                        std::io::copy(&mut input, &mut output).map_err(|e| e.to_string())?;
                        output.sync_all().map_err(|e| e.to_string())?;
                        drop(output);
                        if digest_file(&src_path)? != digest_file(&tmp)? {
                            return Err("legacy copy checksum mismatch".into());
                        }
                        publish_migration_file(&tmp, &dst_path).map_err(|e| e.to_string())?;
                        Ok(())
                    })();
                    let _ = fs::remove_file(&tmp);
                    result?;
                }
                Err(e) => return Err(e.to_string()),
            }
        } else {
            return Err("unsupported legacy filesystem entry".into());
        }
    }
    Ok(())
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

// Count account-specific attachment bytes during the total traversal, rather
// than scanning the largest directories twice. Directory reparse points and
// symlinks are not part of the managed cache and must not be traversed.
fn dir_size_bytes(
    dir: &Path,
    attachment_dirs: Option<&[PathBuf; 2]>,
    in_attachments: bool,
) -> (u64, u64) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return (0, 0);
    };
    if is_link_or_reparse(&meta) || !meta.is_dir() {
        return (0, 0);
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut total = 0u64;
    let mut attachments = 0u64;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if is_link_or_reparse(&meta) {
                continue;
            }
            if meta.is_file() {
                total = total.saturating_add(meta.len());
                if in_attachments {
                    attachments = attachments.saturating_add(meta.len());
                }
            } else if meta.is_dir() {
                let path = entry.path();
                let selected =
                    in_attachments || attachment_dirs.is_some_and(|dirs| dirs.contains(&path));
                let (sub_total, sub_attachments) = dir_size_bytes(&path, attachment_dirs, selected);
                total = total.saturating_add(sub_total);
                attachments = attachments.saturating_add(sub_attachments);
            }
        }
    }
    (total, attachments)
}

fn nearest_existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path.to_path_buf();
    while !cur.exists() {
        cur = cur.parent()?.to_path_buf();
    }
    Some(cur)
}

#[cfg(unix)]
pub fn available_disk_space(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let target = nearest_existing_ancestor(path)?;
    let c_path = CString::new(target.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc == 0 {
        #[allow(clippy::unnecessary_cast)]
        Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
    } else {
        None
    }
}

#[cfg(windows)]
pub fn available_disk_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let target = nearest_existing_ancestor(path)?;
    let mut wide: Vec<u16> = target.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_bytes_available: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_bytes_available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Some(free_bytes_available)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dual_roots_with_spaces_and_chinese_keep_program_and_data_separated() {
        let temp = tempdir().unwrap();
        let install_dir = temp.path().join("GetRich 安装目录");
        let data_dir = temp.path().join("GetRich 数据目录 测试");
        fs::create_dir_all(&install_dir).unwrap();
        fs::create_dir_all(&data_dir).unwrap();

        validate_install_and_data_paths(&install_dir, &data_dir, 1024, 1024).unwrap();

        let paths = DesktopPaths::from_roots(&install_dir, &data_dir);
        let scope = account_scope_hash("https://app.example.com", "Owner@Example.com");
        paths.ensure_account_initialized(&scope).unwrap();

        assert_eq!(paths.install_root(), install_dir.as_path());
        assert_eq!(paths.data_root(), data_dir.as_path());
        assert!(paths.data_dir().starts_with(&data_dir));
        assert!(paths.account_db_path(&scope).starts_with(&data_dir));
        assert!(!paths.data_dir().starts_with(&install_dir));
        assert!(paths.config_dir().exists());
        assert!(paths.logs_dir().exists());
        assert!(paths.updates_dir().exists());
        assert!(paths.account_attachments_dir(&scope).exists());
    }

    #[test]
    fn storage_stats_count_active_attachment_bytes_once_and_exclude_other_accounts() {
        let temp = tempdir().unwrap();
        let paths = DesktopPaths::from_roots(temp.path().join("install"), temp.path().join("data"));
        paths.ensure_account_initialized("active").unwrap();
        paths.ensure_account_initialized("other").unwrap();
        fs::write(paths.account_db_path("active"), [0u8; 20]).unwrap();
        fs::write(paths.account_attachments_dir("active").join("a"), [0u8; 30]).unwrap();
        fs::write(paths.account_thumbnails_dir("active").join("b"), [0u8; 10]).unwrap();
        fs::write(paths.account_attachments_dir("other").join("c"), [0u8; 80]).unwrap();
        let stats = paths.storage_stats(Some("active"));
        assert_eq!(stats.database_bytes, 20);
        assert_eq!(stats.attachments_bytes, 40);
        assert_eq!(stats.total_cache_bytes, 140);
        assert_eq!(paths.storage_stats(None).attachments_bytes, 0);

        #[cfg(unix)]
        {
            let external = temp.path().join("external");
            fs::create_dir(&external).unwrap();
            fs::write(external.join("not-a-cache-file"), [0u8; 100]).unwrap();
            std::os::unix::fs::symlink(
                external,
                paths.account_attachments_dir("active").join("link"),
            )
            .unwrap();
            let stats = paths.storage_stats(Some("active"));
            assert_eq!(stats.attachments_bytes, 40);
            assert_eq!(stats.total_cache_bytes, 140);
        }
    }

    #[test]
    #[ignore = "many-file I/O benchmark; run explicitly"]
    fn storage_stats_many_files_benchmark() {
        fn old_scan(dir: &Path) -> u64 {
            let Ok(entries) = fs::read_dir(dir) else {
                return 0;
            };
            let mut total = 0u64;
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        total = total.saturating_add(meta.len());
                    } else if meta.is_dir() {
                        total = total.saturating_add(old_scan(&entry.path()));
                    }
                }
            }
            total
        }

        let temp = tempdir().unwrap();
        let paths = DesktopPaths::from_roots(temp.path().join("install"), temp.path().join("data"));
        paths.ensure_account_initialized("active").unwrap();
        paths.ensure_account_initialized("other").unwrap();
        for (root, count) in [
            (paths.account_attachments_dir("active"), 12_000),
            (paths.account_thumbnails_dir("active"), 3000),
            (paths.account_attachments_dir("other"), 5000),
        ] {
            for n in 0..count {
                let dir = root.join((n / 100).to_string());
                if n % 100 == 0 {
                    fs::create_dir(&dir).unwrap();
                }
                fs::write(dir.join(n.to_string()), [0u8; 16]).unwrap();
            }
        }
        let mut old_times = Vec::new();
        let mut new_times = Vec::new();
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let expected_attachments = old_scan(&paths.account_attachments_dir("active"))
                + old_scan(&paths.account_thumbnails_dir("active"));
            let expected_total = old_scan(&paths.data_dir());
            old_times.push(start.elapsed());
            let start = std::time::Instant::now();
            let stats = paths.storage_stats(Some("active"));
            new_times.push(start.elapsed());
            assert_eq!(stats.attachments_bytes, expected_attachments);
            assert_eq!(stats.total_cache_bytes, expected_total);
        }
        old_times.sort();
        new_times.sort();
        println!(
            "20,000-file fixture; baseline median {:?}; single-pass median {:?}",
            old_times[2], new_times[2]
        );
    }

    #[test]
    fn rejects_overlapping_or_protected_paths() {
        let temp = tempdir().unwrap();
        let base = temp.path().join("GetRich");
        let nested = base.join("Data");
        fs::create_dir_all(&base).unwrap();

        assert!(matches!(
            validate_install_and_data_paths(&base, &base, 1024, 1024),
            Err(PathError::OverlappingPaths { .. })
        ));
        assert!(matches!(
            validate_install_and_data_paths(&base, &nested, 1024, 1024),
            Err(PathError::OverlappingPaths { .. })
        ));
        #[cfg(windows)]
        let root_path = Path::new("C:\\");
        #[cfg(not(windows))]
        let root_path = Path::new("/");
        assert!(matches!(
            validate_candidate_path(root_path),
            Err(PathError::ProtectedOrUnsafePath(_))
        ));
        assert!(matches!(
            validate_candidate_path(Path::new("relative/dir")),
            Err(PathError::RelativePath(_))
        ));
    }

    #[test]
    fn rejects_insufficient_disk_space() {
        let temp = tempdir().unwrap();
        let install_dir = temp.path().join("App");
        let data_dir = temp.path().join("Data");
        fs::create_dir_all(&install_dir).unwrap();
        fs::create_dir_all(&data_dir).unwrap();

        let result = validate_install_and_data_paths(&install_dir, &data_dir, u64::MAX, 1024);
        assert!(matches!(
            result,
            Err(PathError::InsufficientDiskSpace { .. })
        ));
    }

    #[test]
    fn legacy_migration_refuses_nested_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("install");
        fs::create_dir_all(root.join("data/accounts")).unwrap();
        assert!(matches!(
            migrate_legacy_data_if_needed(&root, &root.join("data/destination")),
            Err(PathError::OverlappingPaths { .. })
        ));
    }

    #[test]
    fn interrupted_legacy_migration_resumes_without_overwriting_conflicts() {
        let t = tempfile::tempdir().unwrap();
        let install = t.path().join("install");
        let target = t.path().join("target");
        fs::create_dir_all(install.join("data/accounts")).unwrap();
        fs::create_dir_all(target.join("data/accounts")).unwrap();
        fs::write(install.join("data/accounts/known.sqlite"), b"known").unwrap();
        fs::write(install.join("data/accounts/new.sqlite"), b"new").unwrap();
        fs::write(
            target.join(".getrich-legacy-migration-in-progress"),
            normalize_for_comparison(&install)
                .to_string_lossy()
                .as_bytes(),
        )
        .unwrap();
        fs::write(target.join("data/accounts/known.sqlite"), b"different").unwrap();
        assert!(migrate_legacy_data_if_needed(&install, &target).is_err());
        assert_eq!(
            fs::read(target.join("data/accounts/known.sqlite")).unwrap(),
            b"different"
        );
        assert!(install.join("data/accounts/known.sqlite").exists());
        fs::write(target.join("data/accounts/known.sqlite"), b"known").unwrap();
        assert!(migrate_legacy_data_if_needed(&install, &target).unwrap());
        assert_eq!(
            fs::read(target.join("data/accounts/new.sqlite")).unwrap(),
            b"new"
        );
        assert!(
            install
                .join("data.migrated-backup/accounts/known.sqlite")
                .exists()
        );
        assert!(
            !target
                .join(".getrich-legacy-migration-in-progress")
                .exists()
        );
    }

    #[test]
    fn migrates_legacy_install_dir_data_safely() {
        let temp = tempdir().unwrap();
        let install_dir = temp.path().join("OldInstall");
        let data_dir = temp.path().join("NewDataRoot");
        let scope = account_scope_hash("https://app.example.com", "owner@example.com");

        let old_paths = DesktopPaths::from_install_root(&install_dir);
        old_paths.ensure_account_initialized(&scope).unwrap();
        fs::write(
            old_paths.config_dir().join("servers.json"),
            b"{\"ok\":true}",
        )
        .unwrap();
        fs::write(old_paths.account_db_path(&scope), b"sqlite-bytes").unwrap();

        fs::create_dir_all(data_dir.join("data/accounts")).unwrap();
        let migrated = migrate_legacy_data_if_needed(&install_dir, &data_dir).unwrap();
        assert!(migrated);
        assert_eq!(
            fs::read(data_dir.join("config").join("servers.json")).unwrap(),
            b"{\"ok\":true}"
        );
        assert_eq!(
            fs::read(
                data_dir
                    .join("data")
                    .join("accounts")
                    .join(&scope)
                    .join("cache.db")
            )
            .unwrap(),
            b"sqlite-bytes"
        );
        assert!(install_dir.join("data.migrated-backup").exists());
        assert!(install_dir.join("config.migrated-backup").exists());

        // Second run is idempotent
        assert!(!migrate_legacy_data_if_needed(&install_dir, &data_dir).unwrap());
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
