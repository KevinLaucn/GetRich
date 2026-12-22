use crate::queue::types::QueueKeys;
use crate::redis::client::{RedisClient, RedisInfraError};
use chrono::Utc;
use redis::Script;

const PROMOTE_DUE_LUA: &str = r#"
local zset = KEYS[1]
local refs = KEYS[2]
local now_ms = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])

local due = redis.call('ZRANGEBYSCORE', zset, '-inf', now_ms, 'LIMIT', 0, limit)
local queues = {}
local seen = {}
for _, member in ipairs(due) do
  redis.call('ZREM', zset, member)
  local queue_name = redis.call('HGET', refs, member)
  redis.call('HDEL', refs, member)
  if queue_name and not seen[queue_name] then
    seen[queue_name] = true
    table.insert(queues, queue_name)
  end
end
return queues
"#;

#[derive(Clone)]
pub struct RedisScheduler {
    client: RedisClient,
    keys: QueueKeys,
}

impl RedisScheduler {
    pub fn new(client: RedisClient) -> Self {
        let keys = QueueKeys::from_config(client.config());
        Self { client, keys }
    }

    pub fn is_enabled(&self) -> bool {
        self.client.config().mode.queue_enabled() && self.client.is_available()
    }

    pub async fn promote_due(&self, batch_limit: usize) -> Result<Vec<String>, RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let now_ms = Utc::now().timestamp_millis();
        let limit = batch_limit.clamp(1, 256);
        let zset = self.keys.delayed_zset();
        let refs = self.keys.delayed_refs();

        let queues: Vec<String> = self
            .client
            .exec(|mut conn| async move {
                Script::new(PROMOTE_DUE_LUA)
                    .key(zset)
                    .key(refs)
                    .arg(now_ms)
                    .arg(limit)
                    .invoke_async(&mut conn)
                    .await
            })
            .await?;
        Ok(queues)
    }
}
