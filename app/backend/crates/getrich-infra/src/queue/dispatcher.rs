use crate::events::{InfraSignal, RedisEventBus};
use crate::queue::types::{JobRef, QueueKeys};
use crate::redis::client::{RedisClient, RedisInfraError};
use chrono::Utc;
use std::sync::atomic::Ordering;
use uuid::Uuid;

#[derive(Clone)]
pub struct RedisDispatcher {
    client: RedisClient,
    keys: QueueKeys,
    events: RedisEventBus,
}

impl RedisDispatcher {
    pub fn new(client: RedisClient) -> Self {
        let keys = QueueKeys::from_config(client.config());
        let events = RedisEventBus::new(client.clone());
        Self {
            client,
            keys,
            events,
        }
    }

    pub fn keys(&self) -> &QueueKeys {
        &self.keys
    }

    pub fn is_enabled(&self) -> bool {
        self.client.config().mode.queue_enabled() && self.client.is_available()
    }

    // Redis only wakes the authoritative PostgreSQL scheduler; it does not prioritize work.
    pub async fn dispatch(&self, job: &JobRef) -> Result<(), RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let now_ms = Utc::now().timestamp_millis();
        if job.run_at_ms <= now_ms {
            let signal = InfraSignal::QueueDue {
                queue: job.queue.clone(),
            };
            match self.events.publish(&signal).await {
                Ok(_) => {
                    self.client
                        .metrics()
                        .queue_dispatches
                        .fetch_add(1, Ordering::Relaxed);
                    Ok(())
                }
                Err(err) => {
                    self.client
                        .metrics()
                        .queue_dispatch_failures
                        .fetch_add(1, Ordering::Relaxed);
                    Err(err)
                }
            }
        } else {
            let zset = self.keys.delayed_zset();
            let refs = self.keys.delayed_refs();
            let member = job.job_id.to_string();
            let entry = job.queue.clone();
            let score = job.run_at_ms as f64;
            let res = self
                .client
                .exec(|mut conn| {
                    let z = zset.clone();
                    let r = refs.clone();
                    let m = member.clone();
                    let e = entry.clone();
                    async move {
                        let mut pipe = redis::pipe();
                        pipe.atomic()
                            .hset(r, &m, e)
                            .ignore()
                            .zadd(z, m, score)
                            .ignore();
                        pipe.query_async::<()>(&mut conn).await
                    }
                })
                .await;
            match res {
                Ok(_) => {
                    self.client
                        .metrics()
                        .queue_dispatches
                        .fetch_add(1, Ordering::Relaxed);
                    Ok(())
                }
                Err(err) => {
                    self.client
                        .metrics()
                        .queue_dispatch_failures
                        .fetch_add(1, Ordering::Relaxed);
                    Err(err)
                }
            }
        }
    }

    pub async fn cancel_delayed(&self, job_id: Uuid) -> Result<(), RedisInfraError> {
        if !self.is_enabled() {
            return Err(RedisInfraError::Disabled);
        }
        let zset = self.keys.delayed_zset();
        let refs = self.keys.delayed_refs();
        let member = job_id.to_string();
        self.client
            .exec(|mut conn| {
                let z = zset.clone();
                let r = refs.clone();
                let m = member.clone();
                async move {
                    let mut pipe = redis::pipe();
                    pipe.atomic().zrem(z, &m).ignore().hdel(r, m).ignore();
                    pipe.query_async::<()>(&mut conn).await
                }
            })
            .await
    }
}
