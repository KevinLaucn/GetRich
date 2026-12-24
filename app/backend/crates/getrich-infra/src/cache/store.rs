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
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock, watch};

/// Guardrail against caching oversized payloads in a shared 256MB Redis instance.
pub const MAX_CACHE_VALUE_BYTES: usize = 256 * 1024;
const MAX_BATCH_CACHE_BYTES: usize = 1024 * 1024;
const MAX_FENCE_ENTRIES: usize = 4096;
const EPOCH_TTL_SECS: i64 = 7 * 24 * 3600;
const CACHE_READ_BUDGET: Duration = Duration::from_millis(150);
const CACHE_WRITE_BUDGET: Duration = Duration::from_millis(150);
const INVALIDATION_FENCE_DURATION: Duration = Duration::from_secs(960);

const MAX_BACKFILL_CONCURRENCY: usize = 32;

const GET_OR_INIT_EPOCH_LUA: &str = r#"
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  return tonumber(v)
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return tonumber(ARGV[1])
"#;

const GET_WITH_EPOCH_LUA: &str = r#"
local v = redis.call('GET', KEYS[1])
local epoch
if v then
  redis.call('EXPIRE', KEYS[1], ARGV[4])
  epoch = tonumber(v)
else
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
  epoch = tonumber(ARGV[3])
end
local data_key = ARGV[1] .. tostring(epoch) .. ARGV[2]
local payload = redis.call('GET', data_key)
return { tostring(epoch), payload }
"#;

const BUMP_EPOCH_LUA: &str = r#"
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local floor = tonumber(ARGV[1])
local next_val = cur + 1
if next_val <= floor then
  next_val = floor + 1
end
redis.call('SET', KEYS[1], tostring(next_val), 'EX', ARGV[2])
return next_val
"#;

#[derive(Clone, Debug)]
struct FenceEntry {
    domain: String,
    scope: String,
    seq: u64,
    until: Instant,
}

type InflightMap = Arc<Mutex<HashMap<String, watch::Sender<bool>>>>;
type FallbackGateMap = Arc<Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>>;
type FenceMap = Arc<RwLock<HashMap<String, FenceEntry>>>;

struct InflightGuard {
    key: String,
    inflight: InflightMap,
    done_tx: watch::Sender<bool>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        let _ = self.done_tx.send(true);
        if let Ok(mut map) = self.inflight.try_lock() {
            map.remove(&self.key);
            return;
        }
        let inflight = Arc::clone(&self.inflight);
        let key = std::mem::take(&mut self.key);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut map = inflight.lock().await;
                map.remove(&key);
            });
        }
    }
}

#[derive(Clone)]
pub struct CacheStore {
    client: RedisClient,
    keys: CacheKeyBuilder,
    runtime_namespace: Arc<str>,
    inflight: InflightMap,
    fallback_gates: FallbackGateMap,
    failed_invalidations: FenceMap,
    last_epoch_floor: Arc<AtomicU64>,
    fence_seq: Arc<AtomicU64>,
    backfill_gate: Arc<tokio::sync::Semaphore>,
}

impl CacheStore {
    pub fn new(client: RedisClient) -> Self {
        let keys = CacheKeyBuilder::from_config(client.config());
        Self {
            client,
            keys,
            runtime_namespace: uuid::Uuid::new_v4().simple().to_string().into(),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            fallback_gates: Arc::new(Mutex::new(HashMap::new())),
            failed_invalidations: Arc::new(RwLock::new(HashMap::new())),
            last_epoch_floor: Arc::new(AtomicU64::new(0)),
            fence_seq: Arc::new(AtomicU64::new(0)),
            backfill_gate: Arc::new(tokio::sync::Semaphore::new(MAX_BACKFILL_CONCURRENCY)),
        }
    }

    fn next_fence_seq(&self) -> u64 {
        self.fence_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn next_monotonic_floor(&self) -> u64 {
        let wall = Utc::now().timestamp_millis().max(1) as u64;
        loop {
            let prev = self.last_epoch_floor.load(Ordering::Relaxed);
            let next = wall.max(prev.saturating_add(1));
            if self
                .last_epoch_floor
                .compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
            {
                return next;
            }
        }
    }

    async fn acquire_fallback_permit(
        &self,
        logical_key: &str,
    ) -> Option<tokio::sync::OwnedSemaphorePermit> {
        let sem = {
            let mut map = self.fallback_gates.lock().await;
            if map.len() > MAX_FENCE_ENTRIES {
                map.retain(|_, s| Arc::strong_count(s) > 1);
            }
            Arc::clone(
                map.entry(logical_key.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(2))),
            )
        };
        sem.acquire_owned().await.ok()
    }

    async fn has_invalidation_fence(&self, epoch_key: &str) -> bool {
        let now = Instant::now();
        {
            let map = self.failed_invalidations.read().await;
            if let Some(entry) = map.get(epoch_key)
                && entry.until > now
            {
                return true;
            }
        }
        let mut map = self.failed_invalidations.write().await;
        if let Some(entry) = map.get(epoch_key) {
            if entry.until > now {
                return true;
            }
            map.remove(epoch_key);
        }
        false
    }

    // Fence before issuing Redis I/O. A reader arriving after a DB commit
    // must not use the old key while the epoch bump is still in flight.
    async fn begin_invalidation(&self, epoch_key: &str, domain: &str, scope: &str) -> u64 {
        let now = Instant::now();
        let mut map = self.failed_invalidations.write().await;
        if map.len() >= MAX_FENCE_ENTRIES {
            map.retain(|_, entry| entry.until > now);
        }
        // Do not evict an active fence: that could resurrect an old cache
        // entry. Active scopes are pruned after their bounded lifetime.
        let seq = self.next_fence_seq();
        map.insert(
            epoch_key.to_string(),
            FenceEntry {
                domain: domain.to_string(),
                scope: scope.to_string(),
                seq,
                until: now + INVALIDATION_FENCE_DURATION,
            },
        );
        seq
    }

    async fn clear_invalidation_fence(&self, epoch_key: &str, op_seq: u64) {
        let mut map = self.failed_invalidations.write().await;
        if let Some(existing) = map.get(epoch_key)
            && existing.seq <= op_seq
        {
            map.remove(epoch_key);
        }
    }

    pub async fn prune_expired_fences(&self) {
        let now = Instant::now();
        let mut map = self.failed_invalidations.write().await;
        map.retain(|_, entry| entry.until > now);
    }

    pub async fn flush_pending_invalidations(&self) {
        if !self.is_enabled() {
            return;
        }
        let pending: Vec<(String, String)> = {
            let now = Instant::now();
            let map = self.failed_invalidations.read().await;
            map.values()
                .filter(|entry| entry.until > now)
                .map(|entry| (entry.domain.clone(), entry.scope.clone()))
                .collect()
        };
        for (domain, scope) in pending {
            let _ = self.bump_epoch(&domain, &scope).await;
        }
        self.prune_expired_fences().await;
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
        let mut total_bytes = 0usize;
        for (k, v) in entries {
            let encoded = serde_json::to_string(v)?;
            if encoded.len() > MAX_CACHE_VALUE_BYTES {
                tracing::debug!(key = %k, bytes = encoded.len(), "Skipping oversized Redis batch entry");
                continue;
            }
            if total_bytes.saturating_add(encoded.len()) > MAX_BATCH_CACHE_BYTES {
                tracing::debug!(total_bytes, "Capping Redis set_many batch size");
                break;
            }
            total_bytes += encoded.len();
            serialized.push((k.clone(), encoded));
        }
        if serialized.is_empty() {
            return Ok(());
        }
        let written = serialized.len() as u64;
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
            .fetch_add(written, Ordering::Relaxed);
        Ok(())
    }

    /// Atomically read or initialize epoch with a monotonic floor so expired/restarted
    /// Redis never collides with older cached epochs and errors are never masked.
    pub async fn get_epoch(&self, domain: &str, scope: &str) -> Result<u64, RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let key = self.keys.epoch_key(domain, scope);
        let floor = self.next_monotonic_floor();
        self.client
            .exec(|mut conn| {
                let k = key.clone();
                async move {
                    redis::Script::new(GET_OR_INIT_EPOCH_LUA)
                        .key(k)
                        .arg(floor)
                        .arg(EPOCH_TTL_SECS)
                        .invoke_async::<u64>(&mut conn)
                        .await
                }
            })
            .await
    }

    pub async fn bump_epoch(&self, domain: &str, scope: &str) -> Option<u64> {
        let key = self.keys.epoch_key(domain, scope);
        self.bump_epoch_with(domain, scope, || async {
            let floor = self.next_monotonic_floor();
            self.client
                .exec(|mut conn| {
                    let k = key.clone();
                    async move {
                        redis::Script::new(BUMP_EPOCH_LUA)
                            .key(k)
                            .arg(floor)
                            .arg(EPOCH_TTL_SECS)
                            .invoke_async::<u64>(&mut conn)
                            .await
                    }
                })
                .await
        })
        .await
    }

    async fn bump_epoch_with<F, Fut>(&self, domain: &str, scope: &str, bump: F) -> Option<u64>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<u64, RedisInfraError>>,
    {
        if !self.client.config().mode.cache_enabled() {
            return None;
        }
        let key = self.keys.epoch_key(domain, scope);
        let op_seq = self.begin_invalidation(&key, domain, scope).await;
        let res = if self.is_enabled() {
            tokio::time::timeout(CACHE_WRITE_BUDGET, bump()).await
        } else {
            Ok(Err(RedisInfraError::CircuitOpen))
        };
        match res {
            Ok(Ok(val)) => {
                self.clear_invalidation_fence(&key, op_seq).await;
                self.client
                    .metrics()
                    .cache_invalidations
                    .fetch_add(1, Ordering::Relaxed);
                Some(val)
            }
            // A failure or cancellation leaves the fence installed. Never
            // reinsert an older failure after a newer operation has succeeded.
            Ok(Err(err)) => {
                self.client
                    .metrics()
                    .cache_invalidation_failures
                    .fetch_add(1, Ordering::Relaxed);
                tracing::warn!(epoch_key = %key, error = %err, "Redis rejected epoch bump; fencing scope to bypass stale cache");
                None
            }
            Err(_) => {
                self.client
                    .metrics()
                    .cache_invalidation_failures
                    .fetch_add(1, Ordering::Relaxed);
                tracing::warn!(epoch_key = %key, "Redis timed out during epoch bump; fencing scope to bypass stale cache");
                None
            }
        }
    }

    /// Cache-Aside with race-free singleflight protection against cache stampede and
    /// bounded fallback concurrency when Redis is unavailable.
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
        let policy = CachePolicy::resolve(policy_id);
        let logical_key = format!("{}:{}:{}:{}", policy.domain, scope, resource, variant);

        if !self.is_enabled() {
            if self.client.config().mode.cache_enabled() {
                self.client
                    .metrics()
                    .cache_fallbacks
                    .fetch_add(1, Ordering::Relaxed);
            }
            let _permit = self.acquire_fallback_permit(&logical_key).await;
            return loader().await;
        }

        let epoch_key = self.keys.epoch_key(policy.domain, scope);
        if self.has_invalidation_fence(&epoch_key).await {
            self.client
                .metrics()
                .cache_fallbacks
                .fetch_add(1, Ordering::Relaxed);
            let _permit = self.acquire_fallback_permit(&logical_key).await;
            // The periodic invalidation flusher retries fenced scopes.
            // A read during an active bump must not start another bump.
            return loader().await;
        }

        let (prefix, suffix) = self
            .keys
            .data_key_parts(policy.domain, scope, resource, variant);
        // Keep the account epoch shared, but do not trust data left by a previous
        // process: it may have committed a DB mutation while Redis was unable to
        // record invalidation. Old runtime keys expire normally.
        let suffix = format!("{suffix}:runtime:{}", self.runtime_namespace);
        let floor = self.next_monotonic_floor();
        let read_probe = tokio::time::timeout(CACHE_READ_BUDGET, async {
            let ek = epoch_key.clone();
            let pfx = prefix.clone();
            let sfx = suffix.clone();
            let (epoch_str, raw_opt): (String, Option<String>) = self
                .client
                .exec(|mut conn| {
                    let ek = ek.clone();
                    let pfx = pfx.clone();
                    let sfx = sfx.clone();
                    async move {
                        redis::Script::new(GET_WITH_EPOCH_LUA)
                            .key(ek)
                            .arg(pfx)
                            .arg(sfx)
                            .arg(floor)
                            .arg(EPOCH_TTL_SECS)
                            .invoke_async(&mut conn)
                            .await
                    }
                })
                .await?;
            let epoch: u64 = serde_json::from_str(&epoch_str)?;
            let key = format!("{prefix}{epoch}{suffix}");
            let hit = raw_opt
                .as_deref()
                .and_then(|raw| serde_json::from_str::<T>(raw).ok());
            Ok::<_, RedisInfraError>((epoch, key, hit))
        })
        .await;

        let (epoch, key) = match read_probe {
            Ok(Ok((_, _, Some(hit)))) if !self.has_invalidation_fence(&epoch_key).await => {
                self.client
                    .metrics()
                    .cache_hits
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(hit);
            }
            Ok(Ok((epoch, key, None))) => (epoch, key),
            Ok(Ok((_, _, Some(_)))) | Ok(Err(_)) | Err(_) => {
                self.client
                    .metrics()
                    .cache_fallbacks
                    .fetch_add(1, Ordering::Relaxed);
                let _permit = self.acquire_fallback_permit(&logical_key).await;
                return loader().await;
            }
        };

        // Race-free singleflight using watch::channel(false) so completed leaders
        // never drop wakeups for late-joining followers.
        let (is_leader, done_tx, mut done_rx) = {
            let mut map = self.inflight.lock().await;
            if let Some(existing) = map.get(&key) {
                (false, existing.clone(), existing.subscribe())
            } else {
                let (tx, rx) = watch::channel(false);
                map.insert(key.clone(), tx.clone());
                (true, tx, rx)
            }
        };

        if !is_leader {
            let _ =
                tokio::time::timeout(Duration::from_millis(1500), done_rx.wait_for(|d| *d)).await;
            // A follower may have waited across an epoch change. Recheck
            // the current epoch before returning the old singleflight key.
            if !self.has_invalidation_fence(&epoch_key).await
                && let Ok(Ok(Some(hit))) = tokio::time::timeout(CACHE_READ_BUDGET, async {
                    let current = self.get_epoch(policy.domain, scope).await?;
                    if current != epoch {
                        return Ok(None);
                    }
                    self.get::<T>(&key).await
                })
                .await
                && !self.has_invalidation_fence(&epoch_key).await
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
            let _permit = self.acquire_fallback_permit(&logical_key).await;
            return loader().await;
        }

        let _guard = InflightGuard {
            key: key.clone(),
            inflight: Arc::clone(&self.inflight),
            done_tx,
        };

        self.client
            .metrics()
            .cache_misses
            .fetch_add(1, Ordering::Relaxed);
        let result = loader().await;

        if let Ok(ref value) = result
            && !self.has_invalidation_fence(&epoch_key).await
            && let Ok(encoded) = serde_json::to_string(value)
            && encoded.len() <= MAX_CACHE_VALUE_BYTES
            && let Ok(permit) = Arc::clone(&self.backfill_gate).try_acquire_owned()
        {
            let store = self.clone();
            let scope_owned = scope.to_string();
            let key_owned = key.clone();
            let epoch_key_owned = epoch_key.clone();
            let ttl = policy.ttl_with_jitter();
            let domain = policy.domain;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _permit = permit;
                    let _ = tokio::time::timeout(CACHE_WRITE_BUDGET, async {
                        if store.has_invalidation_fence(&epoch_key_owned).await {
                            return;
                        }
                        if let Ok(latest_epoch) = store.get_epoch(domain, &scope_owned).await
                            && latest_epoch == epoch
                        {
                            let ttl_secs = ttl.as_secs().max(1);
                            if store
                                .client
                                .exec(|mut conn| {
                                    let k = key_owned.clone();
                                    let v = encoded.clone();
                                    async move { conn.set_ex::<_, _, ()>(k, v, ttl_secs).await }
                                })
                                .await
                                .is_ok()
                            {
                                store
                                    .client
                                    .metrics()
                                    .cache_sets
                                    .fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    })
                    .await;
                });
            }
        }

        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redis::metrics::InfraMetrics;

    fn test_cache_store() -> CacheStore {
        let client = RedisClient::disabled(Arc::new(InfraMetrics::default()));
        CacheStore::new(client)
    }

    #[tokio::test]
    async fn stale_success_does_not_clear_newer_invalidation_fence() {
        let store = test_cache_store();
        let epoch_key = store.keys().epoch_key("mail_inbox", "acct_a");

        // Older op A starts first, newer op B starts and fails, recording a fence.
        let op_a = store
            .begin_invalidation(&epoch_key, "mail_inbox", "acct_a")
            .await;
        let op_b = store
            .begin_invalidation(&epoch_key, "mail_inbox", "acct_a")
            .await;
        assert!(op_b > op_a);
        assert!(store.has_invalidation_fence(&epoch_key).await);

        // Older op A completes late and attempts to clear the fence: must NOT clear op_b's fence.
        store.clear_invalidation_fence(&epoch_key, op_a).await;
        assert!(
            store.has_invalidation_fence(&epoch_key).await,
            "stale success must not clear a newer invalidation fence"
        );

        // Other mailbox scopes remain unaffected.
        let other_key = store.keys().epoch_key("mail_inbox", "acct_b");
        assert!(!store.has_invalidation_fence(&other_key).await);

        // Newer op C succeeds after op_b and clears the fence.
        let op_c = store
            .begin_invalidation(&epoch_key, "mail_inbox", "acct_a")
            .await;
        assert!(op_c > op_b);
        store.clear_invalidation_fence(&epoch_key, op_c).await;
        assert!(!store.has_invalidation_fence(&epoch_key).await);
    }

    #[tokio::test]
    async fn live_redis_fences_pending_failure_and_late_success() {
        use crate::redis::config::{RedisConfig, RedisMode};

        let require_live = std::env::var("GETRICH_REQUIRE_LIVE_REDIS").as_deref() == Ok("1");
        let url = match std::env::var("GETRICH_TEST_REDIS_URL") {
            Ok(url) if !url.trim().is_empty() => url,
            _ if require_live => panic!("GETRICH_TEST_REDIS_URL is required"),
            _ => return,
        };
        let cfg = RedisConfig {
            mode: RedisMode::CacheOnly,
            url: Some(url),
            environment: format!("test_{}", uuid::Uuid::new_v4().simple()),
            ..Default::default()
        };
        let store = CacheStore::new(
            RedisClient::connect(cfg.clone(), Arc::new(InfraMetrics::default()))
                .await
                .unwrap(),
        );
        let scope = "acct_a";
        let other = "acct_b";
        let policy = CachePolicyId::MailTotalCount;
        let domain = CachePolicy::resolve(policy).domain;
        let ek = store.keys().epoch_key(domain, scope);
        let old_epoch = store.get_epoch(domain, scope).await.unwrap();

        // Install a known warm value without racing asynchronous backfill.
        for (s, value) in [(scope, 10u64), (other, 50)] {
            let epoch = store.get_epoch(domain, s).await.unwrap();
            let (prefix, suffix) = store.keys().data_key_parts(domain, s, "total", "default");
            let key = format!(
                "{prefix}{epoch}{suffix}:runtime:{}",
                store.runtime_namespace
            );
            store
                .set(&key, &value, Duration::from_secs(60))
                .await
                .unwrap();
        }
        let cached = |s, v| {
            store.get_or_load::<u64, (), _, _>(policy, s, "total", "default", move || async move {
                Ok(v)
            })
        };
        assert_eq!(cached(scope, 99).await.unwrap(), 10);
        assert_eq!(cached(other, 99).await.unwrap(), 50);

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        // Simulate the late delivery of an older Redis success response.
        // Keep the warm epoch unchanged until the second operation completes.
        let a = store.bump_epoch_with(domain, scope, || async {
            started_tx.send(()).unwrap();
            release_rx.await.unwrap();
            Ok(old_epoch)
        });
        let b = async {
            started_rx.await.unwrap();
            // The epoch is unchanged but pending invalidation must bypass old values.
            assert_eq!(cached(scope, 20).await.unwrap(), 20);
            assert_eq!(cached(other, 99).await.unwrap(), 50);
            // Actual Redis failure: epoch key has the wrong type. All keys
            // are isolated by the unique test environment prefix.
            let mut conn = store.client.connection_manager().unwrap();
            let _: () = redis::cmd("DEL")
                .arg(&ek)
                .query_async(&mut conn)
                .await
                .unwrap();
            let _: i64 = redis::cmd("HSET")
                .arg(&ek)
                .arg("test")
                .arg("wrongtype")
                .query_async(&mut conn)
                .await
                .unwrap();
            assert_eq!(store.bump_epoch(domain, scope).await, None);
            // Simulate Redis recovery with the old epoch and warm cached data retained.
            let _: () = redis::cmd("SET")
                .arg(&ek)
                .arg(old_epoch)
                .arg("EX")
                .arg(EPOCH_TTL_SECS)
                .query_async(&mut conn)
                .await
                .unwrap();
            release_tx.send(()).unwrap();
        };
        let (a_result, ()) = tokio::join!(a, b);
        assert_eq!(a_result, Some(old_epoch));
        assert!(store.has_invalidation_fence(&ek).await);
        assert_eq!(cached(scope, 30).await.unwrap(), 30);
        assert_eq!(cached(other, 99).await.unwrap(), 50);

        // A new runtime must not see the old value even though Redis is warm.
        let restarted = CacheStore::new(
            RedisClient::connect(cfg, Arc::new(InfraMetrics::default()))
                .await
                .unwrap(),
        );
        assert_eq!(
            restarted
                .get_or_load::<u64, (), _, _>(policy, scope, "total", "default", || async {
                    Ok(30)
                },)
                .await
                .unwrap(),
            30
        );
        assert!(store.bump_epoch(domain, scope).await.is_some());
        assert!(!store.has_invalidation_fence(&ek).await);
        assert_eq!(cached(scope, 30).await.unwrap(), 30);
        assert_eq!(cached(other, 99).await.unwrap(), 50);
    }

    #[test]
    fn each_cache_store_instance_gets_unique_runtime_namespace() {
        let a = test_cache_store();
        let b = test_cache_store();
        assert_ne!(a.runtime_namespace.as_ref(), b.runtime_namespace.as_ref());
    }
}
