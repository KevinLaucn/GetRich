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
    Gmail,
}

#[derive(Clone)]
pub struct AppConfig {
    pub runtime: RuntimeMode,
    pub mail_provider: MailProviderMode,
    pub dev_mode: bool,
    pub port: u16,
    pub public_port: u16,
    pub public_origin: String,
    pub allowed_hosts: Vec<String>,
    pub admin_email: Option<String>,
    pub admin_verifier: Option<String>,
    pub production_admin: bool,
    pub local_mail_sync: bool,
    pub frankfurter_defaults: Option<FrankfurterSettings>,
    pub web_push_enabled: bool,
    pub web_push_vapid_file: String,
    pub mail_pixel_origin: Option<String>,
    pub app_data_dir: PathBuf,
    pub dist_dir: PathBuf,
}

impl std::fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppConfig")
            .field("runtime", &self.runtime)
            .field("mail_provider", &self.mail_provider)
            .field("dev_mode", &self.dev_mode)
            .field("port", &self.port)
            .field("public_port", &self.public_port)
            .field("production_admin", &self.production_admin)
            .field("admin_verifier", &"[REDACTED]")
            .field("local_mail_sync", &self.local_mail_sync)
            .field("web_push_enabled", &self.web_push_enabled)
            .finish_non_exhaustive()
    }
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        let runtime_str = env("FACAI_RUNTIME").unwrap_or_else(|_| "host".to_string());
        let runtime = match runtime_str.as_str() {
            "host" => RuntimeMode::Host,
            "docker" => RuntimeMode::Docker,
            _ => return Err("Invalid application runtime.".to_string()),
        };

        let provider_str = env("FACAI_MAIL_PROVIDER").unwrap_or_else(|_| "none".to_string());
        let mail_provider = match provider_str.as_str() {
            "none" => MailProviderMode::None,
            "gmail" => MailProviderMode::Gmail,
            _ => return Err("Invalid mail provider.".to_string()),
        };

        let docker_runtime = runtime == RuntimeMode::Docker;
        let enable_mail = mail_provider == MailProviderMode::Gmail;
        let dev_mode = env("FACAI_PREVIEW_MODE").ok().as_deref() == Some("development");

        let port = listener_port(docker_runtime, enable_mail)?;
        let public_port: u16 = if docker_runtime {
            env_port("FACAI_PUBLIC_PORT", port)?
        } else {
            port
        };
        let configured_origin = match env("FACAI_PUBLIC_ORIGIN") {
            Ok(value) => Some(value),
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => return Err("Invalid FACAI_PUBLIC_ORIGIN.".into()),
        };
        let (public_origin, allowed_hosts) =
            public_origin_config(configured_origin.as_deref(), public_port)?;

        let admin_email_raw = env("FACAI_SUPER_ADMIN_EMAIL")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let admin_verifier = env("FACAI_SUPER_ADMIN_VERIFIER")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let production_admin = docker_runtime && !dev_mode && admin_verifier.is_some();
        if docker_runtime && !dev_mode && (admin_email_raw.is_some() != admin_verifier.is_some()) {
            return Err("Invalid production administrator configuration.".to_string());
        }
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
        if docker_runtime && !dev_mode && enable_mail && !production_admin {
            return Err(
                "Production mail requires the configured administrator session.".to_string(),
            );
        }
        if public_origin.starts_with("https://") && !production_admin {
            return Err(
                "FACAI_PUBLIC_ORIGIN requires production administrator credentials.".into(),
            );
        }

        let mail_pixel_origin = env("FACAI_MAIL_PIXEL_ORIGIN")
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

        let app_data_dir = env("FACAI_APP_DATA_DIR")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
                PathBuf::from(home).join(".facai-mail")
            });

        let dist_dir = env("FACAI_DIST_DIR")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("dist"));

        Ok(Self {
            runtime,
            mail_provider,
            dev_mode,
            port,
            public_port,
            public_origin,
            allowed_hosts,
            admin_email: admin_email_raw,
            admin_verifier,
            production_admin,
            local_mail_sync: dev_mode && env("FACAI_LOCAL_MAIL_SYNC").ok().as_deref() == Some("1"),
            frankfurter_defaults: frankfurter_defaults_from(|name| env(name).ok())?,
            web_push_enabled: dev_mode && env("FACAI_WEB_PUSH").ok().as_deref() == Some("1"),
            web_push_vapid_file: env("FACAI_WEB_PUSH_VAPID_FILE")
                .unwrap_or_else(|_| "/data/app/web-push-vapid.json".to_string()),
            mail_pixel_origin,
            app_data_dir,
            dist_dir,
        })
    }

    pub fn is_docker(&self) -> bool {
        self.runtime == RuntimeMode::Docker
    }

    pub fn is_mail_enabled(&self) -> bool {
        self.mail_provider == MailProviderMode::Gmail
    }

    pub fn uses_public_https(&self) -> bool {
        self.public_origin.starts_with("https://")
    }

    pub fn session_cookie_port(&self) -> u16 {
        if self.uses_public_https() {
            // Public cookie namespace must not change with the listener or Docker mapping.
            Url::parse(&self.public_origin)
                .ok()
                .and_then(|url| url.port())
                .unwrap_or(443)
        } else {
            self.public_port
        }
    }

    /// All integrations derive callbacks from the configured HTTPS origin.
    /// Local SSH previews retain their validated localhost/127.0.0.1 alias.
    pub fn integration_callback_url(&self, request_origin: &str, path: &str) -> String {
        let origin = if self.uses_public_https() {
            &self.public_origin
        } else {
            request_origin
        };
        format!("{origin}{path}")
    }
}

/// Canonical settings win when explicitly present. Existing installations can
/// keep their FACAI_* deployment keys until they adopt the new template.
pub fn env(legacy: &str) -> Result<String, std::env::VarError> {
    let canonical = match legacy {
        "FACAI_SUPER_ADMIN_EMAIL" => "GETRICH_ADMIN_EMAIL".into(),
        "FACAI_SUPER_ADMIN_VERIFIER" => "GETRICH_ADMIN_VERIFIER".into(),
        "FACAI_PUBLIC_PORT" => "GETRICH_HOST_PORT".into(),
        value => match value.strip_prefix("FACAI_") {
            Some(suffix) => format!("GETRICH_{suffix}"),
            None => return std::env::var(value),
        },
    };
    std::env::var(canonical).or_else(|error| match error {
        std::env::VarError::NotPresent => std::env::var(legacy),
        other => Err(other),
    })
}

fn env_port(name: &str, default: u16) -> Result<u16, String> {
    match env(name) {
        Err(std::env::VarError::NotPresent) => Ok(default),
        Ok(raw) => raw
            .parse::<u16>()
            .ok()
            .filter(|p| *p > 1023)
            .ok_or_else(|| format!("Invalid {name}: expected a port from 1024 to 65535.")),
        Err(_) => Err(format!("Invalid {name}.")),
    }
}

pub fn listener_port(docker_runtime: bool, enable_mail: bool) -> Result<u16, String> {
    env_port(
        "PORT",
        if docker_runtime || enable_mail {
            4180
        } else {
            4178
        },
    )
}

fn public_origin_config(value: Option<&str>, port: u16) -> Result<(String, Vec<String>), String> {
    let Some(value) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((
            format!("http://localhost:{port}"),
            vec![format!("127.0.0.1:{port}"), format!("localhost:{port}")],
        ));
    };
    let invalid = || {
        "FACAI_PUBLIC_ORIGIN must be an HTTPS origin without credentials, path, query or fragment."
            .to_string()
    };
    // Validate the raw authority before URL normalization can remove dot segments,
    // discard empty userinfo, or turn backslashes into path separators.
    let (scheme, rest) = value.split_once("://").ok_or_else(invalid)?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.ends_with(':')
        || authority.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '@' | '?' | '#' | '%')
        })
    {
        return Err(invalid());
    }
    let url = Url::parse(value).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return Err(invalid());
    }
    let origin = url.origin().ascii_serialization();
    let host = origin
        .strip_prefix("https://")
        .ok_or_else(invalid)?
        .to_string();
    Ok((origin, vec![host]))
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
    fn public_origin_is_explicit_https_and_keeps_local_defaults() {
        let (origin, hosts) = public_origin_config(Some("https://App.Example.com/"), 4178).unwrap();
        assert_eq!(origin, "https://app.example.com");
        assert_eq!(hosts, ["app.example.com"]);
        let (origin, hosts) =
            public_origin_config(Some("https://app.example.com:8443"), 4178).unwrap();
        assert_eq!(origin, "https://app.example.com:8443");
        assert_eq!(hosts, ["app.example.com:8443"]);
        let (origin, hosts) = public_origin_config(None, 4178).unwrap();
        assert_eq!(origin, "http://localhost:4178");
        assert_eq!(hosts, ["127.0.0.1:4178", "localhost:4178"]);
        for value in [
            "http://app.example.com",
            "https://user:pass@app.example.com",
            "https://app.example.com/path",
            "https://app.example.com/.",
            "https://app.example.com/a/..",
            "https://@app.example.com",
            "https://app.example.com:",
            r"https://app.example.com\",
            "https://app.exa\tmple.com",
            "https://app.example.com?x=1",
            "https://app.example.com#x",
            "https://app.example.com:0",
            "//app.example.com",
        ] {
            assert!(public_origin_config(Some(value), 4178).is_err(), "{value}");
        }
    }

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

#[cfg(test)]
mod secret_debug_tests {
    use super::*;
    #[test]
    fn config_debug_never_exposes_admin_verifier() {
        let config = AppConfig {
            runtime: RuntimeMode::Host,
            mail_provider: MailProviderMode::None,
            dev_mode: false,
            port: 4180,
            public_port: 4180,
            public_origin: "http://localhost:4180".into(),
            allowed_hosts: vec![],
            admin_email: Some("fixture@example.test".into()),
            admin_verifier: Some("VERIFIER_MARKER".into()),
            production_admin: false,
            local_mail_sync: false,
            frankfurter_defaults: None,
            web_push_enabled: false,
            web_push_vapid_file: String::new(),
            mail_pixel_origin: None,
            app_data_dir: PathBuf::new(),
            dist_dir: PathBuf::new(),
        };
        let debug = format!("{config:?}");
        assert!(!debug.contains("VERIFIER_MARKER"));
        assert!(debug.contains("4180"));
    }
}
