use crate::redis::client::{RedisClient, RedisInfraError};
use redis::Script;
use std::time::Duration;
use uuid::Uuid;

const RELEASE_LOCK_LUA: &str = r#"
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
"#;

#[derive(Debug, Clone)]
pub struct LockLease {
    pub key: String,
    pub token: String,
}

#[derive(Clone)]
pub struct DistributedLock {
    client: RedisClient,
    prefix: String,
}

impl DistributedLock {
    pub fn new(client: RedisClient) -> Self {
        let cfg = client.config();
        let prefix = format!("getrich:{}:{}:lock", cfg.schema_version, cfg.environment);
        Self { client, prefix }
    }

    pub async fn try_acquire(
        &self,
        resource: &str,
        ttl: Duration,
    ) -> Result<Option<LockLease>, RedisInfraError> {
        if !self.client.is_available() {
            return Err(RedisInfraError::Disabled);
        }
        let key = format!("{}:{}", self.prefix, resource);
        let token = Uuid::new_v4().to_string();
        let ttl_ms = (ttl.as_millis() as u64).max(100);
        let ok: Option<String> = self
            .client
            .exec(|mut conn| {
                let k = key.clone();
                let t = token.clone();
                async move {
                    redis::cmd("SET")
                        .arg(k)
                        .arg(t)
                        .arg("NX")
                        .arg("PX")
                        .arg(ttl_ms)
                        .query_async::<Option<String>>(&mut conn)
                        .await
                }
            })
            .await?;
        if ok.as_deref() == Some("OK") {
            Ok(Some(LockLease { key, token }))
        } else {
            Ok(None)
        }
    }

    pub async fn release(&self, lease: &LockLease) -> Result<bool, RedisInfraError> {
        if !self.client.is_available() {
            return Err(RedisInfraError::Disabled);
        }
        let key = lease.key.clone();
        let token = lease.token.clone();
        let deleted: i64 = self
            .client
            .exec(|mut conn| async move {
                Script::new(RELEASE_LOCK_LUA)
                    .key(key)
                    .arg(token)
                    .invoke_async(&mut conn)
                    .await
            })
            .await?;
        Ok(deleted == 1)
    }
}
