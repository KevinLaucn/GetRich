use crate::redis::client::{RedisClient, RedisInfraError};
use redis::Script;
use std::time::Duration;

const RATE_LIMIT_LUA: &str = r#"
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
"#;

#[derive(Clone)]
pub struct RateLimiter {
    client: RedisClient,
    prefix: String,
}

impl RateLimiter {
    pub fn new(client: RedisClient) -> Self {
        let cfg = client.config();
        let prefix = format!(
            "getrich:{}:{}:ratelimit",
            cfg.schema_version, cfg.environment
        );
        Self { client, prefix }
    }

    pub async fn check_and_increment(
        &self,
        bucket: &str,
        limit: u64,
        window: Duration,
    ) -> Result<bool, RedisInfraError> {
        if !self.client.is_available() {
            return Err(RedisInfraError::Disabled);
        }
        let key = format!("{}:{}", self.prefix, bucket);
        let window_ms = (window.as_millis() as u64).max(100);
        let count: u64 = self
            .client
            .exec(|mut conn| async move {
                Script::new(RATE_LIMIT_LUA)
                    .key(key)
                    .arg(window_ms)
                    .invoke_async(&mut conn)
                    .await
            })
            .await?;
        Ok(count <= limit)
    }
}
