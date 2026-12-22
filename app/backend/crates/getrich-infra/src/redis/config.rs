use serde::{Deserialize, Serialize};
use std::fmt;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RedisMode {
    #[default]
    Disabled,
    CacheOnly,
    Hybrid,
}

impl RedisMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "disabled" | "off" | "false" => Ok(Self::Disabled),
            "cache_only" | "cache-only" | "cache" => Ok(Self::CacheOnly),
            "hybrid" | "full" | "enabled" => Ok(Self::Hybrid),
            other => Err(format!("Invalid GETRICH_REDIS_MODE: {other}")),
        }
    }

    pub fn cache_enabled(self) -> bool {
        matches!(self, Self::CacheOnly | Self::Hybrid)
    }

    pub fn queue_enabled(self) -> bool {
        matches!(self, Self::Hybrid)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::CacheOnly => "cache_only",
            Self::Hybrid => "hybrid",
        }
    }
}

#[derive(Clone)]
pub struct RedisConfig {
    pub mode: RedisMode,
    pub url: Option<String>,
    pub environment: String,
    pub schema_version: String,
    pub connect_timeout: Duration,
    pub command_timeout: Duration,
    pub circuit_failure_threshold: u32,
    pub circuit_cooldown: Duration,
}

impl fmt::Debug for RedisConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedisConfig")
            .field("mode", &self.mode)
            .field("url_configured", &self.url.is_some())
            .field("environment", &self.environment)
            .field("schema_version", &self.schema_version)
            .field("connect_timeout", &self.connect_timeout)
            .field("command_timeout", &self.command_timeout)
            .field("circuit_failure_threshold", &self.circuit_failure_threshold)
            .field("circuit_cooldown", &self.circuit_cooldown)
            .finish()
    }
}

impl Default for RedisConfig {
    fn default() -> Self {
        Self {
            mode: RedisMode::Disabled,
            url: None,
            environment: "dev".to_string(),
            schema_version: "v1".to_string(),
            connect_timeout: Duration::from_millis(800),
            command_timeout: Duration::from_millis(350),
            circuit_failure_threshold: 5,
            circuit_cooldown: Duration::from_secs(10),
        }
    }
}

impl RedisConfig {
    pub fn from_env() -> Result<Self, String> {
        let mode_raw = std::env::var("GETRICH_REDIS_MODE").unwrap_or_default();
        let mode = RedisMode::parse(&mode_raw)?;
        let url = std::env::var("GETRICH_REDIS_URL")
            .ok()
            .or_else(|| std::env::var("REDIS_URL").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        if mode != RedisMode::Disabled && url.is_none() {
            return Err(
                "GETRICH_REDIS_URL must be configured when GETRICH_REDIS_MODE is enabled".into(),
            );
        }

        let environment = std::env::var("GETRICH_REDIS_ENV")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if std::env::var("FACAI_RUNTIME").ok().as_deref() == Some("docker") {
                    "prod".to_string()
                } else {
                    "dev".to_string()
                }
            });

        let command_timeout_ms = std::env::var("GETRICH_REDIS_COMMAND_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| (20..=5000).contains(&v))
            .unwrap_or(350);

        let connect_timeout_ms = std::env::var("GETRICH_REDIS_CONNECT_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| (100..=10000).contains(&v))
            .unwrap_or(800);

        Ok(Self {
            mode,
            url,
            environment,
            schema_version: "v1".to_string(),
            connect_timeout: Duration::from_millis(connect_timeout_ms),
            command_timeout: Duration::from_millis(command_timeout_ms),
            circuit_failure_threshold: 5,
            circuit_cooldown: Duration::from_secs(10),
        })
    }
}
