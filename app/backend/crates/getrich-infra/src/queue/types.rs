use crate::redis::config::RedisConfig;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueuePriority {
    High,
    Normal,
    Low,
}

impl QueuePriority {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::High => "high",
            Self::Normal => "normal",
            Self::Low => "low",
        }
    }

    pub fn from_queue_name(queue: &str) -> Self {
        match queue {
            "mail_send" | "mail_webhook" => Self::High,
            "notifications" | "task_reminders" | "mail_sync" => Self::Normal,
            _ => Self::Low,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobRef {
    pub job_id: Uuid,
    pub workspace_id: Uuid,
    pub queue: String,
    pub job_type: String,
    pub run_at_ms: i64,
    pub version: i64,
}

#[derive(Clone, Debug)]
pub struct QueueKeys {
    prefix: String,
}

impl QueueKeys {
    pub fn from_config(config: &RedisConfig) -> Self {
        Self {
            prefix: format!(
                "getrich:{}:{}:queue",
                config.schema_version, config.environment
            ),
        }
    }

    pub fn delayed_zset(&self) -> String {
        format!("{}:delayed:zset", self.prefix)
    }

    pub fn delayed_refs(&self) -> String {
        format!("{}:delayed:refs", self.prefix)
    }

    pub fn wakeup_channel(&self) -> String {
        format!("{}:wakeup", self.prefix)
    }
}
