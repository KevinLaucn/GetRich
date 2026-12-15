use getrich_core::contracts::{
    FrankfurterSettings, FrankfurterSyncFrequency, FrankfurterUpdateRequest,
};
use getrich_core::crypto::is_valid_verifier;
use getrich_core::validation::normalize_login_email;
use getrich_db::frankfurter::{default_frankfurter_settings, normalize_assets};
use std::path::PathBuf;
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeMode {
    Host,
    Docker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MailProviderMode {
    None,
    Nylas,
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub runtime: RuntimeMode,
    pub mail_provider: MailProviderMode,
    pub dev_mode: bool,
    pub port: u16,
    pub public_port: u16,
    pub local_origin: String,
    pub allowed_hosts: Vec<String>,
    pub admin_email: Option<String>,
    pub admin_verifier: Option<String>,
    pub production_admin: bool,
    pub write_enabled: bool,
    pub local_mail_sync: bool,
    pub frankfurter_defaults: Option<FrankfurterSettings>,
    pub web_push_enabled: bool,
    pub web_push_vapid_file: String,
    pub mail_pixel_origin: Option<String>,
    pub webhook_destination_id: Option<String>,
    pub app_data_dir: PathBuf,
    pub dist_dir: PathBuf,
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        let runtime_str = std::env::var("FACAI_RUNTIME").unwrap_or_else(|_| "host".to_string());
        let runtime = match runtime_str.as_str() {
            "host" => RuntimeMode::Host,
            "docker" => RuntimeMode::Docker,
            _ => return Err("Invalid application runtime.".to_string()),
        };

        let provider_str =
            std::env::var("FACAI_MAIL_PROVIDER").unwrap_or_else(|_| "none".to_string());
        let mail_provider = match provider_str.as_str() {
            "none" => MailProviderMode::None,
            "nylas" => MailProviderMode::Nylas,
            _ => return Err("Invalid mail provider.".to_string()),
        };

        let docker_runtime = runtime == RuntimeMode::Docker;
        let enable_nylas = mail_provider == MailProviderMode::Nylas;
        let dev_mode = std::env::var("FACAI_PREVIEW_MODE").ok().as_deref() == Some("development");

        let default_port = if docker_runtime || enable_nylas {
            4180
        } else {
            4178
        };
        let port: u16 = std::env::var("PORT")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(default_port);
        let public_port: u16 = if docker_runtime {
            std::env::var("FACAI_PUBLIC_PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(port)
        } else {
            port
        };
        if port <= 1023 || public_port <= 1023 {
            return Err("Invalid preview port.".to_string());
        }

        let local_origin = format!("http://localhost:{public_port}");
        let allowed_hosts = vec![
            format!("127.0.0.1:{public_port}"),
            format!("localhost:{public_port}"),
        ];

        let admin_email_raw = std::env::var("FACAI_SUPER_ADMIN_EMAIL")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let admin_verifier = std::env::var("FACAI_SUPER_ADMIN_VERIFIER")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let production_admin = docker_runtime && !dev_mode && admin_verifier.is_some();
        if production_admin {
            let valid_email = admin_email_raw
                .as_deref()
                .and_then(normalize_login_email)
                .is_some();
            let valid_ver = admin_verifier.as_deref().is_some_and(is_valid_verifier);
            if !valid_email || !valid_ver {
                return Err("Invalid production administrator configuration.".to_string());
            }
        }
        if docker_runtime && !dev_mode && enable_nylas && !production_admin {
            return Err(
                "Production Nylas requires the configured administrator session.".to_string(),
            );
        }

        let mail_pixel_origin = std::env::var("FACAI_MAIL_PIXEL_ORIGIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref origin_str) = mail_pixel_origin {
            let parsed = Url::parse(origin_str)
                .map_err(|_| "Expected a dedicated HTTPS mail pixel origin.".to_string())?;
            let host = parsed.host_str().unwrap_or("");
            let is_ip = host.bytes().all(|b| b.is_ascii_digit() || b == b'.');
            if parsed.scheme() != "https"
                || parsed.as_str() != format!("{}/", parsed.origin().ascii_serialization())
                || !host.contains('.')
                || host.ends_with(".local")
                || is_ip
            {
                return Err("Expected a dedicated HTTPS mail pixel origin.".to_string());
            }
        }

        let app_data_dir = std::env::var("FACAI_APP_DATA_DIR")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
                PathBuf::from(home).join(".facai-nylas")
            });

        let dist_dir = std::env::var("FACAI_DIST_DIR")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("dist"));

        Ok(Self {
            runtime,
            mail_provider,
            dev_mode,
            port,
            public_port,
            local_origin,
            allowed_hosts,
            admin_email: admin_email_raw,
            admin_verifier,
            production_admin,
            write_enabled: dev_mode
                && std::env::var("FACAI_LOCAL_MAIL_WRITES").ok().as_deref() == Some("1"),
            local_mail_sync: dev_mode
                && std::env::var("FACAI_LOCAL_MAIL_SYNC").ok().as_deref() == Some("1"),
            frankfurter_defaults: frankfurter_defaults_from(|name| std::env::var(name).ok())?,
            web_push_enabled: dev_mode
                && std::env::var("FACAI_WEB_PUSH").ok().as_deref() == Some("1"),
            web_push_vapid_file: std::env::var("FACAI_WEB_PUSH_VAPID_FILE")
                .unwrap_or_else(|_| "/data/app/web-push-vapid.json".to_string()),
            mail_pixel_origin,
            webhook_destination_id: std::env::var("NYLAS_WEBHOOK_DESTINATION_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            app_data_dir,
            dist_dir,
        })
    }

    pub fn is_docker(&self) -> bool {
        self.runtime == RuntimeMode::Docker
    }

    pub fn is_nylas_enabled(&self) -> bool {
        self.mail_provider == MailProviderMode::Nylas
    }
}

fn frankfurter_defaults_from(
    read: impl Fn(&str) -> Option<String>,
) -> Result<Option<FrankfurterSettings>, String> {
    match read("FACAI_FRANKFURTER_ENABLED").as_deref().map(str::trim) {
        None | Some("" | "0") => return Ok(None),
        Some("1") => {}
        _ => return Err("Invalid FACAI_FRANKFURTER_ENABLED; expected 0 or 1.".into()),
    }
    let get = |name| {
        read(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let mut settings = default_frankfurter_settings();
    settings.enabled = true;
    if let Some(base) = get("FACAI_FRANKFURTER_BASE") {
        settings.base_currency = base.to_ascii_uppercase();
    }
    if let Some(quotes) = get("FACAI_FRANKFURTER_QUOTES") {
        let quotes: Vec<_> = quotes
            .split(',')
            .map(|code| code.trim().to_ascii_uppercase())
            .collect();
        let patch = FrankfurterUpdateRequest {
            base_currency: Some(settings.base_currency.clone()),
            enabled_assets: Some(quotes.clone()),
            ..Default::default()
        };
        if !patch.is_valid() {
            return Err("Invalid FACAI_FRANKFURTER_BASE or FACAI_FRANKFURTER_QUOTES.".into());
        }
        settings.enabled_assets = normalize_assets(&quotes);
    }
    settings
        .enabled_assets
        .retain(|quote| quote != &settings.base_currency);
    if !getrich_core::validation::is_valid_currency_code(&settings.base_currency)
        || settings.enabled_assets.is_empty()
    {
        return Err("Frankfurter needs a valid base and at least one distinct quote.".into());
    }
    if let Some(frequency) = get("FACAI_FRANKFURTER_FREQUENCY") {
        settings.sync_frequency = match frequency.as_str() {
            "15m" => FrankfurterSyncFrequency::Every15m,
            "hourly" => FrankfurterSyncFrequency::Hourly,
            "6h" => FrankfurterSyncFrequency::Every6h,
            "daily" => FrankfurterSyncFrequency::Daily,
            _ => return Err("Invalid FACAI_FRANKFURTER_FREQUENCY.".into()),
        };
    }
    Ok(Some(settings))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frankfurter_environment_is_opt_in_and_validated() {
        assert!(frankfurter_defaults_from(|_| None).unwrap().is_none());
        let read = |name: &str| match name {
            "FACAI_FRANKFURTER_ENABLED" => Some("1".into()),
            "FACAI_FRANKFURTER_BASE" => Some("cny".into()),
            "FACAI_FRANKFURTER_QUOTES" => Some("USD, eur,USD,CNY".into()),
            "FACAI_FRANKFURTER_FREQUENCY" => Some("daily".into()),
            _ => None,
        };
        let defaults = frankfurter_defaults_from(read).unwrap().unwrap();
        assert_eq!(defaults.base_currency, "CNY");
        assert_eq!(defaults.enabled_assets, ["USD", "EUR"]);
        assert_eq!(defaults.sync_frequency, FrankfurterSyncFrequency::Daily);
        assert!(defaults.enabled);
        assert!(
            frankfurter_defaults_from(|name| if name == "FACAI_FRANKFURTER_QUOTES" {
                Some("CNY,invalid!".into())
            } else {
                read(name)
            })
            .is_err()
        );
    }
}
