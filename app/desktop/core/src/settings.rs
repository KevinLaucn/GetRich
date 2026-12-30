use crate::paths::{DesktopPaths, PathError};
use crate::sync::SyncHistoryRange;
use crate::sync::SyncMode;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub launch_at_startup: bool,
    pub minimize_to_tray_on_close: bool,
    pub restore_window_on_startup: bool,
    pub default_landing_route: String,
    pub sync_mode: SyncMode,
    pub sync_history_range: SyncHistoryRange,
    pub auto_download_attachments: bool,
    pub attachment_cache_limit_mb: u32,
    pub update_channel: String,
    pub auto_check_updates: bool,
    pub auto_download_updates: bool,
    pub install_updates_on_quit: bool,
    pub ignored_update_version: Option<String>,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            launch_at_startup: false,
            minimize_to_tray_on_close: true,
            restore_window_on_startup: true,
            default_landing_route: "/app".to_string(),
            sync_mode: SyncMode::Smart,
            sync_history_range: SyncHistoryRange::Days90,
            auto_download_attachments: false,
            attachment_cache_limit_mb: 1024,
            update_channel: "stable".to_string(),
            auto_check_updates: true,
            auto_download_updates: true,
            install_updates_on_quit: false,
            ignored_update_version: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 1360,
            height: 860,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

/// 所有桌面设置与窗口状态统一存储在 `<data_root>/config/` 下，与程序安装目录分离。
pub struct DesktopSettingsStore {
    settings_path: PathBuf,
    window_path: PathBuf,
}

impl DesktopSettingsStore {
    pub fn new(paths: &DesktopPaths) -> Self {
        Self {
            settings_path: paths.config_dir().join("desktop-settings.json"),
            window_path: paths.config_dir().join("window-state.json"),
        }
    }

    pub fn load_settings(&self) -> DesktopSettings {
        let Ok(raw) = fs::read_to_string(&self.settings_path) else {
            return DesktopSettings::default();
        };
        let mut settings: DesktopSettings = serde_json::from_str(&raw).unwrap_or_default();
        if settings.attachment_cache_limit_mb == 0 {
            settings.attachment_cache_limit_mb =
                DesktopSettings::default().attachment_cache_limit_mb;
        }
        settings
    }

    pub fn save_settings(&self, settings: &DesktopSettings) -> Result<(), PathError> {
        if settings.attachment_cache_limit_mb == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "附件上限必须大于 0 MiB",
            )
            .into());
        }
        if let Some(parent) = self.settings_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_string_pretty(settings)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let parent = self.settings_path.parent().ok_or(PathError::EmptyPath)?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut temp, body.as_bytes())?;
        temp.as_file().sync_all()?;
        temp.persist(&self.settings_path)
            .map_err(|error| error.error)?;
        Ok(())
    }

    pub fn load_window_state(&self) -> WindowState {
        let Ok(raw) = fs::read_to_string(&self.window_path) else {
            return WindowState::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save_window_state(&self, state: &WindowState) -> Result<(), PathError> {
        if let Some(parent) = self.window_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = serde_json::to_string_pretty(state)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        fs::write(&self.window_path, body)?;
        Ok(())
    }
}
