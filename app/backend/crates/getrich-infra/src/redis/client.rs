use crate::redis::config::{RedisConfig, RedisMode};
use crate::redis::metrics::InfraMetrics;
use redis::aio::ConnectionManager;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RedisInfraError {
    #[error("redis is disabled")]
    Disabled,
    #[error("redis circuit breaker is open")]
    CircuitOpen,
    #[error("redis command timed out")]
    Timeout,
    #[error("redis client error: {0}")]
    Redis(#[from] redis::RedisError),
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

struct CircuitBreaker {
    failures: AtomicU32,
    open_until_ms: AtomicU64,
    threshold: u32,
    cooldown_ms: u64,
}

impl CircuitBreaker {
    fn new(threshold: u32, cooldown_ms: u64) -> Self {
        Self {
            failures: AtomicU32::new(0),
            open_until_ms: AtomicU64::new(0),
            threshold: threshold.max(1),
            cooldown_ms: cooldown_ms.max(1000),
        }
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    fn allow(&self) -> bool {
        let open_until = self.open_until_ms.load(Ordering::Relaxed);
        open_until == 0 || Self::now_ms() >= open_until
    }

    fn is_open(&self) -> bool {
        !self.allow()
    }

    fn on_success(&self) {
        self.failures.store(0, Ordering::Relaxed);
        self.open_until_ms.store(0, Ordering::Relaxed);
    }

    fn on_failure(&self) {
        let count = self.failures.fetch_add(1, Ordering::Relaxed) + 1;
        if count >= self.threshold {
            self.open_until_ms
                .store(Self::now_ms() + self.cooldown_ms, Ordering::Relaxed);
        }
    }
}

#[derive(Clone)]
pub struct RedisClient {
    config: RedisConfig,
    raw_client: Option<redis::Client>,
    manager: Arc<std::sync::RwLock<Option<ConnectionManager>>>,
    rebuild_lock: Arc<tokio::sync::Mutex<()>>,
    breaker: Arc<CircuitBreaker>,
    metrics: Arc<InfraMetrics>,
    healthy: Arc<AtomicBool>,
}

impl RedisClient {
    async fn build_manager(
        raw_client: &redis::Client,
        config: &RedisConfig,
    ) -> Option<ConnectionManager> {
        let conn_config = redis::aio::ConnectionManagerConfig::new()
            .set_connection_timeout(Some(config.connect_timeout))
            .set_response_timeout(Some(config.command_timeout))
            .set_number_of_retries(2);
        match tokio::time::timeout(
            config.connect_timeout,
            ConnectionManager::new_with_config(raw_client.clone(), conn_config),
        )
        .await
        {
            Ok(Ok(mgr)) => Some(mgr),
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "Redis connection failed; running in degraded fallback mode");
                None
            }
            Err(_) => {
                tracing::warn!("Redis connection timed out; running in degraded fallback mode");
                None
            }
        }
    }

    pub async fn connect(
        config: RedisConfig,
        metrics: Arc<InfraMetrics>,
    ) -> Result<Self, RedisInfraError> {
        let breaker = Arc::new(CircuitBreaker::new(
            config.circuit_failure_threshold,
            config.circuit_cooldown.as_millis() as u64,
        ));
        if config.mode == RedisMode::Disabled {
            return Ok(Self {
                config,
                raw_client: None,
                manager: Arc::new(std::sync::RwLock::new(None)),
                rebuild_lock: Arc::new(tokio::sync::Mutex::new(())),
                breaker,
                metrics,
                healthy: Arc::new(AtomicBool::new(false)),
            });
        }
        let Some(ref url) = config.url else {
            return Err(RedisInfraError::Disabled);
        };
        let raw_client = redis::Client::open(url.as_str())?;
        let manager = Self::build_manager(&raw_client, &config).await;
        if manager.is_some() {
            breaker.on_success();
        } else {
            breaker.on_failure();
        }
        let healthy = Arc::new(AtomicBool::new(manager.is_some()));
        Ok(Self {
            config,
            raw_client: Some(raw_client),
            manager: Arc::new(std::sync::RwLock::new(manager)),
            rebuild_lock: Arc::new(tokio::sync::Mutex::new(())),
            breaker,
            metrics,
            healthy,
        })
    }

    pub fn disabled(metrics: Arc<InfraMetrics>) -> Self {
        Self {
            config: RedisConfig::default(),
            raw_client: None,
            manager: Arc::new(std::sync::RwLock::new(None)),
            rebuild_lock: Arc::new(tokio::sync::Mutex::new(())),
            breaker: Arc::new(CircuitBreaker::new(5, 10_000)),
            metrics,
            healthy: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn config(&self) -> &RedisConfig {
        &self.config
    }

    pub fn mode(&self) -> RedisMode {
        self.config.mode
    }

    pub fn metrics(&self) -> &Arc<InfraMetrics> {
        &self.metrics
    }

    pub fn is_available(&self) -> bool {
        self.config.mode != RedisMode::Disabled
            && self.manager.read().ok().is_some_and(|m| m.is_some())
            && self.breaker.allow()
    }

    pub fn is_circuit_open(&self) -> bool {
        self.breaker.is_open()
    }

    pub fn is_healthy(&self) -> bool {
        self.healthy.load(Ordering::Relaxed)
    }

    pub fn raw_client(&self) -> Option<&redis::Client> {
        self.raw_client.as_ref()
    }

    pub fn connection_manager(&self) -> Result<ConnectionManager, RedisInfraError> {
        if self.config.mode == RedisMode::Disabled {
            return Err(RedisInfraError::Disabled);
        }
        if !self.breaker.allow() {
            return Err(RedisInfraError::CircuitOpen);
        }
        self.manager
            .read()
            .ok()
            .and_then(|guard| guard.clone())
            .ok_or(RedisInfraError::CircuitOpen)
    }

    pub async fn exec<T, F, Fut>(&self, op: F) -> Result<T, RedisInfraError>
    where
        F: FnOnce(ConnectionManager) -> Fut,
        Fut: std::future::Future<Output = Result<T, redis::RedisError>>,
    {
        let mgr = self.connection_manager()?;
        let started = Instant::now();
        let res = tokio::time::timeout(self.config.command_timeout, op(mgr)).await;
        let elapsed_us = started.elapsed().as_micros() as u64;
        match res {
            Ok(Ok(val)) => {
                self.breaker.on_success();
                self.healthy.store(true, Ordering::Relaxed);
                self.metrics.record_command(elapsed_us, true);
                Ok(val)
            }
            Ok(Err(err)) => {
                self.breaker.on_failure();
                self.healthy.store(false, Ordering::Relaxed);
                self.metrics.record_command(elapsed_us, false);
                Err(RedisInfraError::Redis(err))
            }
            Err(_) => {
                self.breaker.on_failure();
                self.healthy.store(false, Ordering::Relaxed);
                self.metrics.record_command(elapsed_us, false);
                Err(RedisInfraError::Timeout)
            }
        }
    }

    pub async fn ping(&self) -> bool {
        if self.config.mode == RedisMode::Disabled {
            self.healthy.store(false, Ordering::Relaxed);
            return false;
        }
        let current = self.manager.read().ok().and_then(|guard| guard.clone());
        let mgr = match current {
            Some(m) => m,
            None => {
                if !self.breaker.allow() {
                    self.healthy.store(false, Ordering::Relaxed);
                    return false;
                }
                let _guard = self.rebuild_lock.lock().await;
                if let Some(existing) = self.manager.read().ok().and_then(|g| g.clone()) {
                    existing
                } else {
                    let Some(ref raw) = self.raw_client else {
                        return false;
                    };
                    match Self::build_manager(raw, &self.config).await {
                        Some(new_mgr) => {
                            if let Ok(mut guard) = self.manager.write() {
                                *guard = Some(new_mgr.clone());
                            }
                            new_mgr
                        }
                        None => {
                            self.breaker.on_failure();
                            self.healthy.store(false, Ordering::Relaxed);
                            return false;
                        }
                    }
                }
            }
        };
        let started = Instant::now();
        let res = tokio::time::timeout(self.config.command_timeout, async move {
            let mut conn = mgr;
            redis::cmd("PING").query_async::<String>(&mut conn).await
        })
        .await;
        let elapsed_us = started.elapsed().as_micros() as u64;
        match res {
            Ok(Ok(pong)) if pong == "PONG" => {
                self.breaker.on_success();
                self.healthy.store(true, Ordering::Relaxed);
                self.metrics.record_command(elapsed_us, true);
                true
            }
            _ => {
                self.breaker.on_failure();
                self.healthy.store(false, Ordering::Relaxed);
                self.metrics.record_command(elapsed_us, false);
                false
            }
        }
    }
}
