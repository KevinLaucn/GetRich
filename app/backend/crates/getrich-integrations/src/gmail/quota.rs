use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Official Gmail API v1 per-method quota units.
/// Reference: https://developers.google.com/workspace/gmail/api/reference/quota
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GmailQuotaMethod {
    UsersGetProfile,
    UsersWatch,
    UsersStop,
    LabelsList,
    SendAsList,
    HistoryList,
    MessagesList,
    MessagesGetFull,
    MessagesGetMinimal,
    MessagesAttachmentsGet,
    MessagesModify,
    MessagesBatchModify,
    MessagesTrash,
    MessagesUntrash,
    MessagesDelete,
    MessagesSend,
    ThreadsGetFull,
    ThreadsGetMinimal,
    ThreadsModify,
    ThreadsTrash,
    ThreadsUntrash,
    DraftsGet,
    DraftsGetMetadata,
    DraftsList,
    DraftsCreate,
    DraftsUpdate,
    DraftsDelete,
    DraftsSend,
}

impl GmailQuotaMethod {
    pub const fn units(self) -> u32 {
        match self {
            Self::UsersGetProfile | Self::LabelsList | Self::SendAsList => 1,
            Self::HistoryList => 2,
            Self::MessagesList
            | Self::MessagesModify
            | Self::MessagesUntrash
            | Self::DraftsList => 5,
            Self::MessagesGetMinimal | Self::MessagesAttachmentsGet | Self::DraftsGetMetadata => 20,
            Self::ThreadsGetMinimal => 40,
            Self::MessagesGetFull | Self::DraftsGet => 60,
            Self::ThreadsGetFull => 120,
            Self::MessagesDelete
            | Self::ThreadsModify
            | Self::ThreadsUntrash
            | Self::DraftsCreate
            | Self::DraftsDelete => 10,
            Self::DraftsUpdate => 15,
            Self::MessagesTrash | Self::ThreadsTrash => 20,
            Self::MessagesBatchModify | Self::UsersStop => 50,
            Self::UsersWatch | Self::MessagesSend | Self::DraftsSend => 100,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum GmailRequestPriority {
    /// Interactive sends and foreground user actions (never starved by sync).
    Send = 3,
    Interactive = 2,
    BackgroundSync = 1,
}

#[derive(Debug, Clone)]
struct BucketState {
    tokens: f64,
    last_refill: Instant,
    cooldown_until: Option<Instant>,
    cooldown_gen: u64,
}

impl BucketState {
    fn new(capacity: f64) -> Self {
        Self {
            tokens: capacity,
            last_refill: Instant::now(),
            cooldown_until: None,
            cooldown_gen: 0,
        }
    }

    fn refill(&mut self, rate_per_sec: f64, capacity: f64, now: Instant) {
        let elapsed = now
            .saturating_duration_since(self.last_refill)
            .as_secs_f64();
        self.tokens = (self.tokens + elapsed * rate_per_sec).min(capacity);
        self.last_refill = now;
    }
}

/// RAII guard that releases one in-flight request slot for `mailbox_key` on drop.
#[derive(Debug)]
pub struct GmailInflightPermit {
    inner: Arc<Mutex<LimiterInner>>,
    mailbox_key: String,
    generation: u64,
}

impl GmailInflightPermit {
    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl Drop for GmailInflightPermit {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock()
            && let Some(count) = guard.inflight_per_mailbox.get_mut(&self.mailbox_key)
        {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.inflight_per_mailbox.remove(&self.mailbox_key);
            }
        }
    }
}
/// and application-wide quota scheduler. Reserves headroom so background sync
/// never crowds out foreground interactive reads or message sends.
#[derive(Debug, Clone)]
pub struct GmailQuotaLimiter {
    inner: Arc<Mutex<LimiterInner>>,
}

#[derive(Debug)]
struct LimiterInner {
    per_mailbox: HashMap<String, BucketState>,
    app_bucket: BucketState,
    inflight_per_mailbox: HashMap<String, usize>,
}

// Gmail permits 6,000 units/user/project/minute. The maximum token-bucket
// consumption over a minute includes its starting burst (600), leaving at
// least 600 units of margin for other clients and timing jitter.
const MAILBOX_RATE_PER_SEC: f64 = 80.0;
const MAILBOX_CAPACITY: f64 = 600.0;
const MAILBOX_SYNC_RESERVE: f64 = 200.0;
const APP_RATE_PER_SEC: f64 = 1200.0;
const APP_CAPACITY: f64 = 2000.0;
const MAX_MAILBOX_INFLIGHT: usize = 6;
const MAX_MAILBOX_SYNC_INFLIGHT: usize = 3;

impl Default for GmailQuotaLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl GmailQuotaLimiter {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(LimiterInner {
                per_mailbox: HashMap::new(),
                app_bucket: BucketState::new(APP_CAPACITY),
                inflight_per_mailbox: HashMap::new(),
            })),
        }
    }

    /// Acquires quota units for a mailbox and method at the requested priority.
    /// Returns the mailbox's cooldown generation at acquisition time so a
    /// late-arriving 2xx response cannot clear a newer 429 cooldown.
    pub async fn acquire(
        &self,
        mailbox_key: &str,
        method: GmailQuotaMethod,
        priority: GmailRequestPriority,
    ) -> u64 {
        loop {
            match self.try_acquire(mailbox_key, method, priority).await {
                Ok(generation) => return generation,
                Err(delay) => tokio::time::sleep(delay.min(Duration::from_secs(30))).await,
            }
        }
    }

    /// Reserve quota and an in-flight concurrency slot immediately, returning an RAII permit.
    pub fn try_acquire_permit(
        &self,
        mailbox_key: &str,
        method: GmailQuotaMethod,
        priority: GmailRequestPriority,
    ) -> Result<GmailInflightPermit, Duration> {
        let cost = f64::from(method.units());
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let inner = &mut *guard;
        let now = Instant::now();
        inner.app_bucket.refill(APP_RATE_PER_SEC, APP_CAPACITY, now);
        if inner.per_mailbox.len() > 64 {
            inner.per_mailbox.retain(|k, b| {
                k == mailbox_key
                    || b.cooldown_until.is_some_and(|u| u > now)
                    || now.saturating_duration_since(b.last_refill) < Duration::from_secs(3600)
            });
        }

        let mb = inner
            .per_mailbox
            .entry(mailbox_key.to_string())
            .or_insert_with(|| BucketState::new(MAILBOX_CAPACITY));
        mb.refill(MAILBOX_RATE_PER_SEC, MAILBOX_CAPACITY, now);

        let app_cooldown_wait = if let Some(until) = inner.app_bucket.cooldown_until {
            if until > now {
                Some(until.saturating_duration_since(now))
            } else {
                inner.app_bucket.cooldown_until = None;
                None
            }
        } else {
            None
        };

        let mb_cooldown_wait = if let Some(until) = mb.cooldown_until {
            if until > now {
                Some(until.saturating_duration_since(now))
            } else {
                mb.cooldown_until = None;
                None
            }
        } else {
            None
        };

        let cooldown_wait = match (app_cooldown_wait, mb_cooldown_wait) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };

        let inflight = inner
            .inflight_per_mailbox
            .get(mailbox_key)
            .copied()
            .unwrap_or(0);
        let inflight_limit = match priority {
            GmailRequestPriority::BackgroundSync => MAX_MAILBOX_SYNC_INFLIGHT,
            GmailRequestPriority::Interactive | GmailRequestPriority::Send => MAX_MAILBOX_INFLIGHT,
        };

        if let Some(wait) = cooldown_wait {
            Err(wait)
        } else if inflight >= inflight_limit {
            Err(Duration::from_millis(50))
        } else {
            let min_remaining = match priority {
                GmailRequestPriority::Send => 0.0,
                GmailRequestPriority::Interactive => 20.0,
                GmailRequestPriority::BackgroundSync => MAILBOX_SYNC_RESERVE,
            };
            let mb_ok = mb.tokens - cost >= min_remaining
                || (priority == GmailRequestPriority::Send && mb.tokens >= cost);
            let app_ok = inner.app_bucket.tokens >= cost;
            if mb_ok && app_ok {
                mb.tokens -= cost;
                inner.app_bucket.tokens -= cost;
                let generation = mb.cooldown_gen;
                *inner
                    .inflight_per_mailbox
                    .entry(mailbox_key.to_string())
                    .or_insert(0) += 1;
                Ok(GmailInflightPermit {
                    inner: Arc::clone(&self.inner),
                    mailbox_key: mailbox_key.to_string(),
                    generation,
                })
            } else {
                let mb_deficit = ((min_remaining + cost) - mb.tokens).max(0.0);
                let mb_wait = Duration::from_secs_f64(mb_deficit / MAILBOX_RATE_PER_SEC);
                let app_deficit = (cost - inner.app_bucket.tokens).max(0.0);
                let app_wait = Duration::from_secs_f64(app_deficit / APP_RATE_PER_SEC);
                Err(mb_wait.max(app_wait).max(Duration::from_millis(25)))
            }
        }
    }

    /// Reserve quota immediately, or return a retry delay without sleeping.
    pub async fn try_acquire(
        &self,
        mailbox_key: &str,
        method: GmailQuotaMethod,
        priority: GmailRequestPriority,
    ) -> Result<u64, Duration> {
        self.try_acquire_permit(mailbox_key, method, priority)
            .map(|permit| permit.generation())
    }

    pub async fn cooldown_remaining(&self, mailbox_key: &str) -> Option<Duration> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let mb_wait = guard
            .per_mailbox
            .get(mailbox_key)
            .and_then(|mb| mb.cooldown_until)
            .filter(|until| *until > now)
            .map(|until| until.saturating_duration_since(now));
        let app_wait = guard
            .app_bucket
            .cooldown_until
            .filter(|until| *until > now)
            .map(|until| until.saturating_duration_since(now));
        match (mb_wait, app_wait) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        }
    }

    pub async fn note_app_rate_limit(&self, retry_after: Duration) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let until = now + retry_after;
        guard.app_bucket.cooldown_until = Some(match guard.app_bucket.cooldown_until {
            Some(existing) if existing > until => existing,
            _ => until,
        });
        guard.app_bucket.cooldown_gen = guard.app_bucket.cooldown_gen.saturating_add(1);
        guard.app_bucket.tokens = 0.0;
    }

    /// Applies an explicit provider cooldown (from Retry-After or 429/403 quota)
    /// to a specific mailbox so all workers back off cleanly.
    pub async fn note_rate_limit(&self, mailbox_key: &str, retry_after: Duration) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let until = now + retry_after;
        let mb = guard
            .per_mailbox
            .entry(mailbox_key.to_string())
            .or_insert_with(|| BucketState::new(MAILBOX_CAPACITY));
        mb.cooldown_until = Some(match mb.cooldown_until {
            Some(existing) if existing > until => existing,
            _ => until,
        });
        mb.cooldown_gen = mb.cooldown_gen.saturating_add(1);
        mb.tokens = 0.0;
    }

    pub async fn cooldown_gen(&self, mailbox_key: &str) -> u64 {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .per_mailbox
            .get(mailbox_key)
            .map_or(0, |mb| mb.cooldown_gen)
    }

    pub async fn clear_cooldown_if_unmodified(&self, mailbox_key: &str, expected_gen: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if let Some(mb) = guard.per_mailbox.get_mut(mailbox_key)
            && mb.cooldown_gen == expected_gen
            && mb.cooldown_until.is_none_or(|until| until <= now)
        {
            mb.cooldown_until = None;
        }
    }

    pub async fn clear_cooldown(&self, mailbox_key: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mb) = guard.per_mailbox.get_mut(mailbox_key) {
            mb.cooldown_until = None;
        }
    }
}

#[cfg(test)]
mod minute_budget_tests {
    use super::*;

    #[test]
    fn full_burst_plus_refill_stays_below_google_user_minute_budget() {
        let mut bucket = BucketState::new(MAILBOX_CAPACITY);
        let start = bucket.last_refill;
        let mut used = bucket.tokens;
        bucket.tokens = 0.0;
        // A fully saturated caller consuming every refill is the worst case.
        for second in 1..=60 {
            bucket.refill(
                MAILBOX_RATE_PER_SEC,
                MAILBOX_CAPACITY,
                start + Duration::from_secs(second),
            );
            used += bucket.tokens;
            bucket.tokens = 0.0;
        }
        assert_eq!(used, 5400.0);
        assert!(used < 6000.0);
        assert_eq!(GmailQuotaMethod::UsersStop.units(), 50);
    }
}
