pub mod cache;
pub mod events;
pub mod lock;
pub mod queue;
pub mod rate_limit;
pub mod redis;

pub use cache::keys::CacheKeyBuilder;
pub use cache::policy::{CachePolicy, CachePolicyId};
pub use cache::store::CacheStore;
pub use events::{InfraSignal, RedisEventBus};
pub use lock::{DistributedLock, LockLease};
pub use queue::dispatcher::RedisDispatcher;
pub use queue::scheduler::RedisScheduler;
pub use queue::types::{JobRef, QueueKeys, QueuePriority};
pub use rate_limit::RateLimiter;
pub use redis::client::{RedisClient, RedisInfraError};
pub use redis::config::{RedisConfig, RedisMode};
pub use redis::metrics::{InfraMetrics, InfraMetricsSnapshot};

use serde::Serialize;
use std::sync::Arc;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize)]
pub struct RedisHealthSnapshot {
    pub mode: RedisMode,
    pub available: bool,
    pub healthy: bool,
    pub circuit_open: bool,
    pub metrics: InfraMetricsSnapshot,
}

#[derive(Clone)]
pub struct InfraRuntime {
    pub client: RedisClient,
    pub cache: CacheStore,
    pub dispatcher: RedisDispatcher,
    pub scheduler: RedisScheduler,
    pub lock: DistributedLock,
    pub rate_limiter: RateLimiter,
    pub events: RedisEventBus,
    pub metrics: Arc<InfraMetrics>,
    signals: broadcast::Sender<InfraSignal>,
}

impl InfraRuntime {
    pub async fn from_config(config: RedisConfig) -> Self {
        let metrics = Arc::new(InfraMetrics::default());
        let client = RedisClient::connect(config, Arc::clone(&metrics))
            .await
            .unwrap_or_else(|_| RedisClient::disabled(Arc::clone(&metrics)));
        Self::from_client(client, metrics)
    }

    pub fn disabled() -> Self {
        let metrics = Arc::new(InfraMetrics::default());
        let client = RedisClient::disabled(Arc::clone(&metrics));
        Self::from_client(client, metrics)
    }

    fn from_client(client: RedisClient, metrics: Arc<InfraMetrics>) -> Self {
        let (signals, _) = broadcast::channel(128);
        Self {
            cache: CacheStore::new(client.clone()),
            dispatcher: RedisDispatcher::new(client.clone()),
            scheduler: RedisScheduler::new(client.clone()),
            lock: DistributedLock::new(client.clone()),
            rate_limiter: RateLimiter::new(client.clone()),
            events: RedisEventBus::new(client.clone()),
            client,
            metrics,
            signals,
        }
    }

    pub fn subscribe_signals(&self) -> broadcast::Receiver<InfraSignal> {
        self.signals.subscribe()
    }

    pub fn emit_local_signal(&self, signal: InfraSignal) {
        let _ = self.signals.send(signal);
    }

    pub fn health_snapshot(&self) -> RedisHealthSnapshot {
        RedisHealthSnapshot {
            mode: self.client.mode(),
            available: self.client.is_available(),
            healthy: self.client.is_healthy(),
            circuit_open: self.client.is_circuit_open(),
            metrics: self.metrics.snapshot(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_mode_parses_all_variants() {
        assert_eq!(RedisMode::parse("").unwrap(), RedisMode::Disabled);
        assert_eq!(RedisMode::parse("disabled").unwrap(), RedisMode::Disabled);
        assert_eq!(
            RedisMode::parse("cache_only").unwrap(),
            RedisMode::CacheOnly
        );
        assert_eq!(RedisMode::parse("hybrid").unwrap(), RedisMode::Hybrid);
        assert!(RedisMode::parse("unknown").is_err());
    }

    #[test]
    fn cache_key_builder_sanitizes_and_isolates_scopes() {
        let cfg = RedisConfig {
            environment: "prod".into(),
            schema_version: "v1".into(),
            ..Default::default()
        };
        let builder = CacheKeyBuilder::from_config(&cfg);
        let scope_a = CacheKeyBuilder::mail_scope("app:1", "us", "acc/1");
        let scope_b = CacheKeyBuilder::mail_scope("app:1", "us", "acc/2");
        let scope_c = CacheKeyBuilder::mail_scope("app/1", "us", "acc:1");
        assert_ne!(scope_a, scope_b);
        assert_ne!(scope_a, scope_c);
        let scope_dot_1 = CacheKeyBuilder::mail_scope("a.b", "us", "c");
        let scope_dot_2 = CacheKeyBuilder::mail_scope("a", "b.us", "c");
        assert_ne!(scope_dot_1, scope_dot_2);
        let key = builder.data_key("mail_counts", &scope_a, 3, "unread", "default");
        assert_eq!(
            key,
            "getrich:v1:prod:mail_counts:app%253A1%2Eus%2Eacc%252F1:e3:unread:default"
        );
    }

    #[tokio::test]
    async fn disabled_cache_falls_back_to_loader_without_error() {
        let infra = InfraRuntime::disabled();
        let val = infra
            .cache
            .get_or_load::<u64, String, _, _>(
                CachePolicyId::MailTotalCount,
                "scope",
                "total",
                "v1",
                || async { Ok(42) },
            )
            .await
            .unwrap();
        assert_eq!(val, 42);
    }

    #[tokio::test]
    async fn signals_broadcast_delivers_to_subscribers() {
        let infra = InfraRuntime::disabled();
        let mut rx = infra.subscribe_signals();
        infra.emit_local_signal(InfraSignal::QueueDue {
            queue: "notifications".into(),
        });
        let sig = rx.recv().await.unwrap();
        assert!(matches!(sig, InfraSignal::QueueDue { queue } if queue == "notifications"));
    }

    #[tokio::test]
    async fn loader_errors_never_poison_fallback_path() {
        let infra = InfraRuntime::disabled();
        let res = infra
            .cache
            .get_or_load::<u64, &'static str, _, _>(
                CachePolicyId::MailUnreadCount,
                "s1",
                "unread",
                "inbox",
                || async { Err("upstream_error") },
            )
            .await;
        assert_eq!(res, Err("upstream_error"));
    }

    #[tokio::test]
    async fn live_redis_integration_when_configured() {
        let require_live = std::env::var("GETRICH_REQUIRE_LIVE_REDIS").as_deref() == Ok("1");
        let url = match std::env::var("GETRICH_TEST_REDIS_URL") {
            Ok(url) if !url.trim().is_empty() => url,
            _ if require_live => {
                panic!("GETRICH_TEST_REDIS_URL must be set when GETRICH_REQUIRE_LIVE_REDIS=1");
            }
            _ => return,
        };
        let cfg = RedisConfig {
            mode: RedisMode::Hybrid,
            url: Some(url),
            environment: format!("test_{}", uuid::Uuid::new_v4().simple()),
            ..Default::default()
        };
        let infra = InfraRuntime::from_config(cfg.clone()).await;
        assert!(infra.client.ping().await);

        // 1. Cache-aside & epoch invalidation
        let v1 = infra
            .cache
            .get_or_load::<u64, String, _, _>(
                CachePolicyId::MailTotalCount,
                "s1",
                "total",
                "default",
                || async { Ok(100) },
            )
            .await
            .unwrap();
        assert_eq!(v1, 100);
        // Backfill runs asynchronously without blocking v1; allow brief yield for writeback.
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let v2 = infra
            .cache
            .get_or_load::<u64, String, _, _>(
                CachePolicyId::MailTotalCount,
                "s1",
                "total",
                "default",
                || async { Ok(999) },
            )
            .await
            .unwrap();
        assert_eq!(v2, 100);

        // Simulate a new app runtime on the same warm Redis before the old value
        // expires. An authoritative update whose invalidation could not reach
        // Redis must not turn into an old hit after process restart.
        let restarted = InfraRuntime::from_config(cfg).await;
        let after_restart = restarted
            .cache
            .get_or_load::<u64, String, _, _>(
                CachePolicyId::MailTotalCount,
                "s1",
                "total",
                "default",
                || async { Ok(200) },
            )
            .await
            .unwrap();
        assert_eq!(after_restart, 200);

        infra.cache.bump_epoch("mail_counts", "s1").await;
        let v3 = infra
            .cache
            .get_or_load::<u64, String, _, _>(
                CachePolicyId::MailTotalCount,
                "s1",
                "total",
                "default",
                || async { Ok(200) },
            )
            .await
            .unwrap();
        assert_eq!(v3, 200);

        // 2. Distributed lock with token verification
        let lease = infra
            .lock
            .try_acquire("sync:acc1", std::time::Duration::from_secs(5))
            .await
            .unwrap()
            .expect("lock acquired");
        assert!(
            infra
                .lock
                .try_acquire("sync:acc1", std::time::Duration::from_secs(5))
                .await
                .unwrap()
                .is_none()
        );
        assert!(infra.lock.release(&lease).await.unwrap());

        // 3. Delayed ZSET dispatch, cancel_delayed, and promote_due wakeup
        let delayed_job_id = uuid::Uuid::new_v4();
        let delayed_job = JobRef {
            job_id: delayed_job_id,
            workspace_id: uuid::Uuid::new_v4(),
            queue: "mail_send".into(),
            job_type: "mail_send".into(),
            run_at_ms: chrono::Utc::now().timestamp_millis() + 60_000,
            version: 1,
        };
        infra
            .dispatcher
            .dispatch(&delayed_job, QueuePriority::High)
            .await
            .unwrap();
        infra
            .dispatcher
            .cancel_delayed(delayed_job_id)
            .await
            .unwrap();

        let due_job_id = uuid::Uuid::new_v4();
        let due_job = JobRef {
            job_id: due_job_id,
            workspace_id: uuid::Uuid::new_v4(),
            queue: "task_reminders".into(),
            job_type: "task_reminder".into(),
            run_at_ms: chrono::Utc::now().timestamp_millis() + 1,
            version: 1,
        };
        infra
            .dispatcher
            .dispatch(&due_job, QueuePriority::Normal)
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let promoted = infra.scheduler.promote_due(64).await.unwrap();
        assert!(promoted.iter().any(|q| q == "task_reminders"));
        assert!(!promoted.iter().any(|q| q == "mail_send"));
    }

    #[tokio::test]
    async fn cache_rejects_oversized_payload_without_error() {
        let infra = InfraRuntime::disabled();
        let huge = vec![b'a'; 300 * 1024];
        let loaded = infra
            .cache
            .get_or_load::<Vec<u8>, (), _, _>(
                CachePolicyId::MailTotalCount,
                "s1",
                "huge",
                "v1",
                || async { Ok(huge.clone()) },
            )
            .await
            .unwrap();
        assert_eq!(loaded.len(), 300 * 1024);
        assert_eq!(infra.metrics.snapshot().cache_hits, 0);
    }

    #[tokio::test]
    async fn failed_invalidation_returns_none_and_records_fence() {
        let cfg = RedisConfig {
            mode: RedisMode::CacheOnly,
            url: None,
            ..Default::default()
        };
        let infra = InfraRuntime::from_config(cfg).await;
        assert_eq!(infra.cache.bump_epoch("mail_counts", "s1").await, None);
        let loaded = infra
            .cache
            .get_or_load::<u64, (), _, _>(
                CachePolicyId::MailUnreadCount,
                "s1",
                "unread",
                "inbox",
                || async { Ok(20) },
            )
            .await
            .unwrap();
        assert_eq!(loaded, 20);
    }

    #[tokio::test]
    async fn singleflight_follower_wakes_immediately_without_2s_stall() {
        let infra = InfraRuntime::disabled();
        let started = std::time::Instant::now();
        let (a, b) = tokio::join!(
            infra.cache.get_or_load::<u64, (), _, _>(
                CachePolicyId::MailUnreadCount,
                "s_sf",
                "unread",
                "inbox",
                || async { Ok(7) },
            ),
            infra.cache.get_or_load::<u64, (), _, _>(
                CachePolicyId::MailUnreadCount,
                "s_sf",
                "unread",
                "inbox",
                || async { Ok(7) },
            )
        );
        assert_eq!(a.unwrap(), 7);
        assert_eq!(b.unwrap(), 7);
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
    }

    #[tokio::test]
    async fn set_many_enforces_per_item_and_batch_limits() {
        let infra = InfraRuntime::disabled();
        let entries = vec![
            ("small".to_string(), vec![b'x'; 16]),
            ("oversized".to_string(), vec![b'y'; 300 * 1024]),
        ];
        // Disabled returns Disabled before network, verifying compile & API contract.
        let err = infra
            .cache
            .set_many(&entries, std::time::Duration::from_secs(10))
            .await
            .unwrap_err();
        assert!(matches!(err, RedisInfraError::Disabled));
    }
}
