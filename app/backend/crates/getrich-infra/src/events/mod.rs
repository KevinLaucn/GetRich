use crate::redis::client::{RedisClient, RedisInfraError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InfraSignal {
    QueueDue { queue: String },
    JobCompleted { queue: String, job_id: String },
    MailInvalidated { scope: String },
    ChatChanged { workspace_id: String },
    NotificationReady { workspace_id: String },
}

#[derive(Clone)]
pub struct RedisEventBus {
    client: RedisClient,
    channel: String,
}

impl RedisEventBus {
    pub fn new(client: RedisClient) -> Self {
        let cfg = client.config();
        let channel = format!("getrich:{}:{}:events", cfg.schema_version, cfg.environment);
        Self { client, channel }
    }

    pub fn channel(&self) -> &str {
        &self.channel
    }

    pub async fn publish(&self, signal: &InfraSignal) -> Result<(), RedisInfraError> {
        if !self.client.is_available() {
            return Err(RedisInfraError::Disabled);
        }
        let payload = serde_json::to_string(signal)?;
        let ch = self.channel.clone();
        self.client
            .exec(|mut conn| async move {
                redis::AsyncCommands::publish::<_, _, i64>(&mut conn, ch, payload).await
            })
            .await?;
        Ok(())
    }

    /// Open a dedicated Pub/Sub connection isolated from ordinary cache commands.
    pub async fn subscribe(&self) -> Result<redis::aio::PubSub, RedisInfraError> {
        let Some(raw) = self.client.raw_client() else {
            return Err(RedisInfraError::Disabled);
        };
        let mut pubsub =
            tokio::time::timeout(self.client.config().connect_timeout, raw.get_async_pubsub())
                .await
                .map_err(|_| RedisInfraError::Timeout)??;
        pubsub.subscribe(&self.channel).await?;
        Ok(pubsub)
    }
}
