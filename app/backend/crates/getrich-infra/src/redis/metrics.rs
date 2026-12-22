use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Default)]
pub struct InfraMetrics {
    pub cache_hits: AtomicU64,
    pub cache_misses: AtomicU64,
    pub cache_fallbacks: AtomicU64,
    pub cache_invalidations: AtomicU64,
    pub cache_invalidation_failures: AtomicU64,
    pub cache_sets: AtomicU64,
    pub queue_dispatches: AtomicU64,
    pub queue_dispatch_failures: AtomicU64,
    pub queue_acks: AtomicU64,
    pub queue_reclaimed: AtomicU64,
    pub redis_commands: AtomicU64,
    pub redis_errors: AtomicU64,
    pub redis_latency_total_us: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
pub struct InfraMetricsSnapshot {
    pub cache_hits: u64,
    pub cache_misses: u64,
    pub cache_fallbacks: u64,
    pub cache_hit_rate_bps: u64,
    pub cache_invalidations: u64,
    pub cache_invalidation_failures: u64,
    pub cache_sets: u64,
    pub queue_dispatches: u64,
    pub queue_dispatch_failures: u64,
    pub queue_acks: u64,
    pub queue_reclaimed: u64,
    pub redis_commands: u64,
    pub redis_errors: u64,
    pub redis_avg_latency_us: u64,
}

impl InfraMetrics {
    pub fn record_command(&self, elapsed_us: u64, ok: bool) {
        self.redis_commands.fetch_add(1, Ordering::Relaxed);
        self.redis_latency_total_us
            .fetch_add(elapsed_us, Ordering::Relaxed);
        if !ok {
            self.redis_errors.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn snapshot(&self) -> InfraMetricsSnapshot {
        let cmds = self.redis_commands.load(Ordering::Relaxed);
        let total_us = self.redis_latency_total_us.load(Ordering::Relaxed);
        let hits = self.cache_hits.load(Ordering::Relaxed);
        let misses = self.cache_misses.load(Ordering::Relaxed);
        let total_lookups = hits.saturating_add(misses);
        let cache_hit_rate_bps = hits
            .saturating_mul(10_000)
            .checked_div(total_lookups)
            .unwrap_or(0);
        InfraMetricsSnapshot {
            cache_hits: hits,
            cache_misses: misses,
            cache_fallbacks: self.cache_fallbacks.load(Ordering::Relaxed),
            cache_hit_rate_bps,
            cache_invalidations: self.cache_invalidations.load(Ordering::Relaxed),
            cache_invalidation_failures: self.cache_invalidation_failures.load(Ordering::Relaxed),
            cache_sets: self.cache_sets.load(Ordering::Relaxed),
            queue_dispatches: self.queue_dispatches.load(Ordering::Relaxed),
            queue_dispatch_failures: self.queue_dispatch_failures.load(Ordering::Relaxed),
            queue_acks: self.queue_acks.load(Ordering::Relaxed),
            queue_reclaimed: self.queue_reclaimed.load(Ordering::Relaxed),
            redis_commands: cmds,
            redis_errors: self.redis_errors.load(Ordering::Relaxed),
            redis_avg_latency_us: total_us.checked_div(cmds).unwrap_or(0),
        }
    }
}
