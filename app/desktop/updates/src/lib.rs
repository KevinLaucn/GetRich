use chrono::Utc;
use semver::Version;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

#[derive(Debug, Error)]
pub enum UpdateError {
    #[error("无效的更新源地址: {0}")]
    InvalidSource(String),
    #[error("更新源必须使用 HTTPS")]
    HttpsRequired,
    #[error("不允许的更新源域名: {0}")]
    UntrustedHost(String),
    #[error("版本号格式无效: {0}")]
    InvalidVersion(String),
    #[error("拒绝降级或同版本覆盖安装: current={current}, candidate={candidate}")]
    DowngradeRejected { current: String, candidate: String },
    #[error("当前平台或架构不匹配: {0}")]
    TargetMismatch(String),
    #[error("当前更新状态不允许此操作")]
    InvalidTransition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateChannel {
    Stable,
    Beta,
}

impl UpdateChannel {
    pub fn from_str_lossy(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("beta") {
            Self::Beta
        } else {
            Self::Stable
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateState {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    ReadyToInstall,
    Installing,
    Restarting,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSourceConfig {
    pub id: String,
    pub label: String,
    pub manifest_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub channel: UpdateChannel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatusSnapshot {
    pub state: UpdateState,
    pub channel: UpdateChannel,
    pub current_version: String,
    pub available: Option<UpdateInfo>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub last_checked_at: Option<String>,
    pub error: Option<String>,
}

const DEFAULT_ALLOWED_HOSTS: &[&str] = &[
    "pub-93a1cc28ec9e4a4c8cef05f81e410395.r2.dev",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "releases.getrich.cn",
];

pub fn validate_update_source_url(
    raw: &str,
    extra_trusted_hosts: &[String],
) -> Result<Url, UpdateError> {
    let parsed = Url::parse(raw.trim()).map_err(|e| UpdateError::InvalidSource(e.to_string()))?;
    if parsed.scheme() != "https" {
        return Err(UpdateError::HttpsRequired);
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| UpdateError::InvalidSource("missing host".into()))?;
    let host_lower = host.to_ascii_lowercase();
    let trusted = DEFAULT_ALLOWED_HOSTS
        .iter()
        .any(|allowed| host_lower == *allowed)
        || extra_trusted_hosts
            .iter()
            .any(|allowed| host_lower == allowed.trim().to_ascii_lowercase());
    if !trusted {
        return Err(UpdateError::UntrustedHost(host_lower));
    }
    Ok(parsed)
}

pub fn validate_candidate_upgrade(
    current_version: &str,
    candidate_version: &str,
    channel: UpdateChannel,
    target_os_arch: &str,
) -> Result<Version, UpdateError> {
    if target_os_arch != "windows-x86_64" {
        return Err(UpdateError::TargetMismatch(target_os_arch.to_string()));
    }
    let current = Version::parse(current_version.trim_start_matches('v'))
        .map_err(|_| UpdateError::InvalidVersion(current_version.to_string()))?;
    let candidate = Version::parse(candidate_version.trim_start_matches('v'))
        .map_err(|_| UpdateError::InvalidVersion(candidate_version.to_string()))?;
    if channel == UpdateChannel::Stable && !candidate.pre.is_empty() {
        return Err(UpdateError::InvalidVersion(
            "stable channel does not accept pre-release versions".into(),
        ));
    }
    if candidate <= current {
        return Err(UpdateError::DowngradeRejected {
            current: current.to_string(),
            candidate: candidate.to_string(),
        });
    }
    Ok(candidate)
}

pub struct UpdateCoordinator {
    snapshot: UpdateStatusSnapshot,
}

impl UpdateCoordinator {
    pub fn new(current_version: impl Into<String>, channel: UpdateChannel) -> Self {
        Self {
            snapshot: UpdateStatusSnapshot {
                state: UpdateState::Idle,
                channel,
                current_version: current_version.into(),
                available: None,
                downloaded_bytes: 0,
                total_bytes: None,
                last_checked_at: None,
                error: None,
            },
        }
    }

    pub fn snapshot(&self) -> UpdateStatusSnapshot {
        self.snapshot.clone()
    }

    pub fn set_channel(&mut self, channel: UpdateChannel) {
        self.snapshot.channel = channel;
    }

    pub fn begin_check(&mut self) -> Result<(), UpdateError> {
        if matches!(
            self.snapshot.state,
            UpdateState::Checking
                | UpdateState::Downloading
                | UpdateState::Verifying
                | UpdateState::ReadyToInstall
                | UpdateState::Installing
                | UpdateState::Restarting
        ) {
            return Err(UpdateError::InvalidTransition);
        }
        self.snapshot.state = UpdateState::Checking;
        self.snapshot.error = None;
        Ok(())
    }

    pub fn mark_up_to_date(&mut self) {
        self.snapshot.state = UpdateState::UpToDate;
        self.snapshot.available = None;
        self.snapshot.last_checked_at = Some(Utc::now().to_rfc3339());
        self.snapshot.error = None;
    }

    pub fn mark_available(&mut self, info: UpdateInfo) -> Result<(), UpdateError> {
        validate_candidate_upgrade(
            &self.snapshot.current_version,
            &info.version,
            self.snapshot.channel,
            "windows-x86_64",
        )?;
        self.snapshot.state = UpdateState::Available;
        self.snapshot.available = Some(info);
        self.snapshot.last_checked_at = Some(Utc::now().to_rfc3339());
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        Ok(())
    }

    pub fn begin_download(&mut self) -> Result<(), UpdateError> {
        if !matches!(
            self.snapshot.state,
            UpdateState::Available | UpdateState::Failed
        ) || self.snapshot.available.is_none()
        {
            return Err(UpdateError::InvalidTransition);
        }
        self.snapshot.state = UpdateState::Downloading;
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        Ok(())
    }

    pub fn record_download_progress(&mut self, downloaded: u64, total: Option<u64>) {
        if self.snapshot.state == UpdateState::Downloading {
            self.snapshot.downloaded_bytes = downloaded;
            self.snapshot.total_bytes = total;
        }
    }

    pub fn mark_verifying(&mut self) {
        self.snapshot.state = UpdateState::Verifying;
    }

    pub fn mark_ready_to_install(&mut self) {
        self.snapshot.state = UpdateState::ReadyToInstall;
    }

    pub fn mark_installing(&mut self) {
        self.snapshot.state = UpdateState::Installing;
    }

    pub fn mark_restarting(&mut self) {
        self.snapshot.state = UpdateState::Restarting;
    }

    pub fn mark_completed(&mut self) {
        self.snapshot.state = UpdateState::Completed;
    }

    pub fn mark_failed(&mut self, reason: impl Into<String>) {
        self.snapshot.state = UpdateState::Failed;
        self.snapshot.error = Some(reason.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_trusted_https_update_sources_only() {
        assert!(
            validate_update_source_url(
                "https://pub-93a1cc28ec9e4a4c8cef05f81e410395.r2.dev/windows/stable/latest.json",
                &[]
            )
            .is_ok()
        );
        assert!(
            validate_update_source_url(
                "https://github.com/KevinLaucn/GetRich/releases/latest/download/latest.json",
                &[]
            )
            .is_ok()
        );
        assert!(matches!(
            validate_update_source_url("http://github.com/latest.json", &[]),
            Err(UpdateError::HttpsRequired)
        ));
        assert!(matches!(
            validate_update_source_url("https://untrusted.evil.test/latest.json", &[]),
            Err(UpdateError::UntrustedHost(_))
        ));
    }

    #[test]
    fn rejects_downgrades_and_beta_on_stable_channel() {
        assert!(
            validate_candidate_upgrade("0.1.0", "0.2.0", UpdateChannel::Stable, "windows-x86_64")
                .is_ok()
        );
        assert!(matches!(
            validate_candidate_upgrade("0.2.0", "0.1.9", UpdateChannel::Stable, "windows-x86_64"),
            Err(UpdateError::DowngradeRejected { .. })
        ));
        assert!(matches!(
            validate_candidate_upgrade(
                "0.1.0",
                "0.2.0-beta.1",
                UpdateChannel::Stable,
                "windows-x86_64"
            ),
            Err(UpdateError::InvalidVersion(_))
        ));
        assert!(
            validate_candidate_upgrade(
                "0.1.0",
                "0.2.0-beta.1",
                UpdateChannel::Beta,
                "windows-x86_64"
            )
            .is_ok()
        );
    }

    #[test]
    fn update_state_machine_prevents_concurrent_checks_and_tracks_progress() {
        let mut coord = UpdateCoordinator::new("0.1.0", UpdateChannel::Stable);
        coord.begin_check().unwrap();
        assert!(matches!(
            coord.begin_check(),
            Err(UpdateError::InvalidTransition)
        ));
        coord
            .mark_available(UpdateInfo {
                version: "0.1.1".into(),
                release_notes: "Bug fixes".into(),
                published_at: None,
                channel: UpdateChannel::Stable,
            })
            .unwrap();
        coord.begin_download().unwrap();
        coord.record_download_progress(1024, Some(2048));
        coord.mark_verifying();
        coord.mark_ready_to_install();
        assert_eq!(coord.snapshot().state, UpdateState::ReadyToInstall);
        assert!(matches!(
            coord.begin_check(),
            Err(UpdateError::InvalidTransition)
        ));
        assert!(matches!(
            coord.begin_download(),
            Err(UpdateError::InvalidTransition)
        ));
        coord.mark_failed("network error");
        coord.begin_download().unwrap();
        assert_eq!(coord.snapshot().downloaded_bytes, 0);
        assert_eq!(coord.snapshot().total_bytes, None);
    }
}
