use crate::cache::keys::CacheKeyBuilder;
use crate::cache::policy::{CachePolicy, CachePolicyId};
use crate::redis::client::{RedisClient, RedisInfraError};
use chrono::Utc;
use redis::AsyncCommands;
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, RwLock};

/// Guardrail against caching oversized payloads in a shared 256MB Redis instance.
pub const MAX_CACHE_VALUE_BYTES: usize = 256 * 1024;
const EPOCH_TTL_SECS: i64 = 7 * 24 * 3600;
const CACHE_READ_BUDGET: Duration = Duration::from_millis(150);
const CACHE_WRITE_BUDGET: Duration = Duration::from_millis(150);
const INVALIDATION_FENCE_DURATION: Duration = Duration::from_secs(960);

struct InflightGuard {
    key: String,
    inflight: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    notify: Arc<Notify>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.inflight.try_lock() {
            map.remove(&self.key);
            self.notify.notify_waiters();
            return;
        }
        let inflight = Arc::clone(&self.inflight);
        let key = std::mem::take(&mut self.key);
        let notify = Arc::clone(&self.notify);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut map = inflight.lock().await;
                map.remove(&key);
                notify.notify_waiters();
            });
        } else {
            self.notify.notify_waiters();
        }
    }
}

#[derive(Clone)]
pub struct CacheStore {
    client: RedisClient,
    keys: CacheKeyBuilder,
    inflight: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    failed_invalidations: Arc<RwLock<HashMap<String, Instant>>>,
}

impl CacheStore {
    pub fn new(client: RedisClient) -> Self {
        let keys = CacheKeyBuilder::from_config(client.config());
        Self {
            client,
            keys,
            inflight: Arc::new(Mutex::new(HashMap::new())),
            failed_invalidations: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    async fn has_invalidation_fence(&self, epoch_key: &str) -> bool {
        let now = Instant::now();
        {
            let map = self.failed_invalidations.read().await;
            if let Some(&until) = map.get(epoch_key)
                && until > now
            {
                return true;
            }
        }
        let mut map = self.failed_invalidations.write().await;
        if let Some(&until) = map.get(epoch_key) {
            if until > now {
                return true;
            }
            map.remove(epoch_key);
        }
        false
    }

    async fn record_invalidation_fence(&self, epoch_key: &str) {
        let mut map = self.failed_invalidations.write().await;
        map.insert(
            epoch_key.to_string(),
            Instant::now() + INVALIDATION_FENCE_DURATION,
        );
    }

    async fn clear_invalidation_fence(&self, epoch_key: &str) {
        let mut map = self.failed_invalidations.write().await;
        map.remove(epoch_key);
    }

    pub fn keys(&self) -> &CacheKeyBuilder {
        &self.keys
    }

    pub fn is_enabled(&self) -> bool {
        self.client.config().mode.cache_enabled() && self.client.is_available()
    }

    pub async fn get<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let raw: Option<String> = self
            .client
            .exec(|mut conn| {
                let k = key.to_string();
                async move { conn.get(k).await }
            })
            .await?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let parsed = serde_json::from_str::<T>(&raw)?;
        Ok(Some(parsed))
    }

    pub async fn set<T: Serialize>(
        &self,
        key: &str,
        value: &T,
        ttl: Duration,
    ) -> Result<(), RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let payload = serde_json::to_string(value)?;
        if payload.len() > MAX_CACHE_VALUE_BYTES {
            tracing::debug!(key = %key, bytes = payload.len(), "Skipping oversized Redis cache entry");
            return Ok(());
        }
        let ttl_secs = ttl.as_secs().max(1);
        self.client
            .exec(|mut conn| {
                let k = key.to_string();
                let v = payload.clone();
                async move { conn.set_ex::<_, _, ()>(k, v, ttl_secs).await }
            })
            .await?;
        self.client
            .metrics()
            .cache_sets
            .fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    pub async fn delete(&self, key: &str) -> Result<(), RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        self.client
            .exec(|mut conn| {
                let k = key.to_string();
                async move { conn.del::<_, ()>(k).await }
            })
            .await?;
        self.client
            .metrics()
            .cache_invalidations
            .fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    pub async fn get_many<T: DeserializeOwned>(
        &self,
        keys: &[String],
    ) -> Result<Vec<Option<T>>, RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let raw_list: Vec<Option<String>> = self
            .client
            .exec(|mut conn| {
                let ks = keys.to_vec();
                async move { conn.mget(ks).await }
            })
            .await?;
        let mut out = Vec::with_capacity(raw_list.len());
        for item in raw_list {
            match item {
                Some(raw) => out.push(serde_json::from_str::<T>(&raw).ok()),
                None => out.push(None),
            }
        }
        Ok(out)
    }

    pub async fn set_many<T: Serialize>(
        &self,
        entries: &[(String, T)],
        ttl: Duration,
    ) -> Result<(), RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        if entries.is_empty() {
            return Ok(());
        }
        let mut serialized = Vec::with_capacity(entries.len());
        for (k, v) in entries {
            serialized.push((k.clone(), serde_json::to_string(v)?));
        }
        let ttl_secs = ttl.as_secs().max(1);
        self.client
            .exec(|mut conn| async move {
                let mut pipe = redis::pipe();
                for (k, v) in serialized {
                    pipe.set_ex(k, v, ttl_secs).ignore();
                }
                pipe.query_async::<()>(&mut conn).await
            })
            .await?;
        self.client
            .metrics()
            .cache_sets
            .fetch_add(entries.len() as u64, Ordering::Relaxed);
        Ok(())
    }

    /// Initialize epoch with a monotonic millisecond timestamp on first sight
    /// so an expired or restarted Redis never collides with older cached epochs.
    pub async fn get_epoch(&self, domain: &str, scope: &str) -> u64 {
        if !self.is_enabled() {
            return 0;
        }
        let key = self.keys.epoch_key(domain, scope);
        let init = Utc::now().timestamp_millis().max(1) as u64;
        self.client
            .exec(|mut conn| {
                let k = key.clone();
                async move {
                    let existing: Option<u64> = conn.get(&k).await?;
                    if let Some(val) = existing {
                        return Ok(val);
                    }
                    let _: bool = conn.set_nx(&k, init).await?;
                    let _: bool = conn.expire(&k, EPOCH_TTL_SECS).await?;
                    let current: Option<u64> = conn.get(&k).await?;
                    Ok(current.unwrap_or(init))
                }
            })
            .await
            .unwrap_or(init)
    }

    pub async fn bump_epoch(&self, domain: &str, scope: &str) -> Option<u64> {
        if !self.client.config().mode.cache_enabled() {
            return None;
        }
        let key = self.keys.epoch_key(domain, scope);
        if !self.is_enabled() {
            self.record_invalidation_fence(&key).await;
            tracing::warn!(epoch_key = %key, "Redis unavailable during cache invalidation; bypassing stale cache");
            return None;
        }
        let floor = Utc::now().timestamp_millis().max(1) as u64;
        let res = tokio::time::timeout(
            CACHE_WRITE_BUDGET,
            self.client.exec(|mut conn| {
                let k = key.clone();
                async move {
                    let _: bool = conn.set_nx(&k, floor).await?;
                    let val: u64 = conn.incr(&k, 1u64).await?;
                    let _: bool = conn.expire(&k, EPOCH_TTL_SECS).await?;
                    Ok(val)
                }
            }),
        )
        .await;
        match res {
            Ok(Ok(val)) => {
                self.clear_invalidation_fence(&key).await;
                self.client
                    .metrics()
                    .cache_invalidations
                    .fetch_add(1, Ordering::Relaxed);
                Some(val)
            }
            Ok(Err(err)) => {
                self.record_invalidation_fence(&key).await;
                tracing::warn!(epoch_key = %key, error = %err, "Redis rejected epoch bump; fencing scope to bypass stale cache");
                None
            }
            Err(_) => {
                self.record_invalidation_fence(&key).await;
                tracing::warn!(epoch_key = %key, "Redis timed out during epoch bump; fencing scope to bypass stale cache");
                None
            }
        }
    }

    /// Cache-Aside with singleflight protection against cache stampede and
    /// automatic fallback to the authoritative loader when Redis is unavailable.
    pub async fn get_or_load<T, E, F, Fut>(
        &self,
        policy_id: CachePolicyId,
        scope: &str,
        resource: &str,
        variant: &str,
        loader: F,
    ) -> Result<T, E>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
    {
        if !self.is_enabled() {
            if self.client.config().mode.cache_enabled() {
                self.client
                    .metrics()
                    .cache_fallbacks
                    .fetch_add(1, Ordering::Relaxed);
            }
            return loader().await;
        }

        let policy = CachePolicy::resolve(policy_id);
        let epoch_key = self.keys.epoch_key(policy.domain, scope);
        if self.has_invalidation_fence(&epoch_key).await {
            self.client
                .metrics()
                .cache_fallbacks
                .fetch_add(1, Ordering::Relaxed);
            let result = loader().await;
            if result.is_ok() {
                // Attempt recovery of the fenced epoch only after reading authoritative data.
                let _ = self.bump_epoch(policy.domain, scope).await;
            }
            return result;
        }

        let read_probe = tokio::time::timeout(CACHE_READ_BUDGET, async {
            let epoch = self.get_epoch(policy.domain, scope).await;
            let key = self
                .keys
                .data_key(policy.domain, scope, epoch, resource, variant);
            let hit = self.get::<T>(&key).await;
            (epoch, key, hit)
        })
        .await;

        let (epoch, key) = match read_probe {
            Ok((_, _, Ok(Some(hit)))) => {
                self.client
                    .metrics()
                    .cache_hits
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(hit);
            }
            Ok((epoch, key, _)) => (epoch, key),
            Err(_) => {
                self.client
                    .metrics()
                    .cache_fallbacks
                    .fetch_add(1, Ordering::Relaxed);
                return loader().await;
            }
        };

        // Singleflight: coalesce concurrent cache misses for the same hot key.
        let (is_leader, notify) = {
            let mut map = self.inflight.lock().await;
            if let Some(existing) = map.get(&key) {
                (false, Arc::clone(existing))
            } else {
                let n = Arc::new(Notify::new());
                map.insert(key.clone(), Arc::clone(&n));
                (true, n)
            }
        };

        if !is_leader {
            let _ = tokio::time::timeout(Duration::from_secs(2), notify.notified()).await;
            if !self.has_invalidation_fence(&epoch_key).await
                && let Ok(Ok(Some(hit))) =
                    tokio::time::timeout(CACHE_READ_BUDGET, self.get::<T>(&key)).await
            {
                self.client
                    .metrics()
                    .cache_hits
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(hit);
            }
            self.client
                .metrics()
                .cache_misses
                .fetch_add(1, Ordering::Relaxed);
            return loader().await;
        }

        let _guard = InflightGuard {
            key: key.clone(),
            inflight: Arc::clone(&self.inflight),
            notify: Arc::clone(&notify),
        };

        self.client
            .metrics()
            .cache_misses
            .fetch_add(1, Ordering::Relaxed);
        let result = loader().await;

        if let Ok(ref value) = result
            && !self.has_invalidation_fence(&epoch_key).await
        {
            let _ = tokio::time::timeout(CACHE_WRITE_BUDGET, async {
                let latest_epoch = self.get_epoch(policy.domain, scope).await;
                if latest_epoch == epoch {
                    let _ = self.set(&key, value, policy.ttl_with_jitter()).await;
                }
            })
            .await;
        }

        result
    }
}
