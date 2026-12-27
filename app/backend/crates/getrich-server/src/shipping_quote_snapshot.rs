//! One-hour, process-local snapshots of complete shipping-tool quotes. A
//! transient cache need not survive App restarts. Keeping it bounded in memory
//! also avoids putting quote/address data into Redis or using an unconditional
//! Redis write that allows an older concurrent refresh to overwrite a newer one.
use chrono::{SecondsFormat, Utc};
use getrich_core::contracts::{
    ShippingCarrierQuoteOutcome, ShippingQuoteSnapshot, ShippingRateQuoteResponse,
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

pub(crate) type SnapshotKey = [u8; 32];
const TTL: Duration = Duration::from_secs(60 * 60);
const MAX_ENTRIES: usize = 64;
const MAX_ENTRY_BYTES: usize = 256 * 1024;

struct Entry {
    response: ShippingRateQuoteResponse,
    expires: Instant,
}

#[derive(Default)]
struct Active {
    count: usize,
    latest_saved: u64,
}

#[derive(Default)]
struct State {
    entries: HashMap<SnapshotKey, Entry>,
    active: HashMap<SnapshotKey, Active>,
    sequence: u64,
}

#[derive(Default)]
#[doc(hidden)]
pub struct ShippingQuoteSnapshots {
    state: Mutex<State>,
}

/// Only created after admission to the existing bounded live quote semaphore;
/// drop also releases tracking on a cancelled/aborted HTTP request.
pub(crate) struct Flight<'a> {
    cache: &'a ShippingQuoteSnapshots,
    key: SnapshotKey,
    generation: u64,
}

impl ShippingQuoteSnapshots {
    pub(crate) fn get(&self, key: &SnapshotKey) -> Option<ShippingRateQuoteResponse> {
        let mut state = self.state.lock().ok()?;
        let now = Instant::now();
        state.entries.retain(|_, entry| entry.expires > now);
        let mut response = state.entries.get(key)?.response.clone();
        response.snapshot.as_mut()?.hit = true;
        Some(response)
    }

    pub(crate) fn begin(&self, key: SnapshotKey) -> Option<Flight<'_>> {
        let mut state = self.state.lock().ok()?;
        state.sequence = state.sequence.checked_add(1)?;
        let generation = state.sequence;
        state.active.entry(key).or_default().count += 1;
        Some(Flight {
            cache: self,
            key,
            generation,
        })
    }
}

impl Flight<'_> {
    /// Capture only successful results from every requested carrier. Never
    /// replace a good snapshot when a refresh is partial, failed or too large.
    pub(crate) fn capture(&self, response: &mut ShippingRateQuoteResponse) {
        if !cacheable(&response.carriers) {
            return;
        }
        let Ok(bytes) = serde_json::to_vec(response) else {
            return;
        };
        if bytes.len() > MAX_ENTRY_BYTES {
            return;
        }
        let Ok(mut state) = self.cache.state.lock() else {
            return;
        };
        let Some(active) = state.active.get_mut(&self.key) else {
            return;
        };
        if self.generation < active.latest_saved {
            return;
        }
        active.latest_saved = self.generation;
        let now = Instant::now();
        state.entries.retain(|_, entry| entry.expires > now);
        if !state.entries.contains_key(&self.key)
            && state.entries.len() >= MAX_ENTRIES
            && let Some(oldest) = state
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires)
                .map(|(key, _)| *key)
        {
            state.entries.remove(&oldest);
        }
        let captured = Utc::now();
        response.snapshot = Some(ShippingQuoteSnapshot {
            captured_at: captured.to_rfc3339_opts(SecondsFormat::Millis, true),
            expires_at: (captured + chrono::Duration::hours(1))
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            hit: false,
        });
        state.entries.insert(
            self.key,
            Entry {
                response: response.clone(),
                expires: now + TTL,
            },
        );
    }
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.cache.state.lock()
            && let Some(active) = state.active.get_mut(&self.key)
        {
            active.count -= 1;
            if active.count == 0 {
                state.active.remove(&self.key);
            }
        }
    }
}

fn cacheable(carriers: &[ShippingCarrierQuoteOutcome]) -> bool {
    !carriers.is_empty()
        && carriers.iter().all(|carrier| {
            carrier.success
                && carrier.error.is_none()
                && carrier.quotes.iter().any(|quote| {
                    !quote.is_sandbox
                        && quote
                            .currency
                            .as_deref()
                            .is_some_and(|currency| !currency.is_empty())
                        && quote
                            .total_amount
                            .as_deref()
                            .and_then(|amount| amount.parse::<f64>().ok())
                            .is_some_and(|amount| amount.is_finite() && amount > 0.0)
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use getrich_core::contracts::ShippingQuoteOption;

    fn result(amount: &str) -> ShippingRateQuoteResponse {
        ShippingRateQuoteResponse {
            carriers: vec![ShippingCarrierQuoteOutcome {
                provider_id: "ups".into(),
                carrier_name: "UPS".into(),
                success: true,
                warning: None,
                error: None,
                duration_ms: 10,
                quotes: vec![ShippingQuoteOption {
                    provider_id: "ups".into(),
                    carrier_name: "UPS".into(),
                    service_name: "Express".into(),
                    service_code: None,
                    rate_kind: "negotiated".into(),
                    total_amount: Some(amount.into()),
                    currency: Some("USD".into()),
                    transit_days: None,
                    delivery_date: None,
                    billed_weight: None,
                    billed_weight_unit: None,
                    surcharges: vec![],
                    is_sandbox: false,
                }],
            }],
            snapshot: None,
        }
    }

    #[test]
    fn complete_success_only_and_failed_refresh_keeps_good_snapshot() {
        let cache = ShippingQuoteSnapshots::default();
        let key = [1; 32];
        assert!(cache.get(&key).is_none());
        let mut valid = result("5.00");
        cache.begin(key).unwrap().capture(&mut valid);
        let fresh = valid.snapshot.unwrap();
        assert!(!fresh.hit);
        let hit = cache.get(&key).unwrap().snapshot.unwrap();
        assert!(hit.hit);
        assert_eq!(fresh.captured_at, hit.captured_at);
        assert_eq!(fresh.expires_at, hit.expires_at);

        let mut partial = result("8.00");
        let mut failed = partial.carriers[0].clone();
        failed.success = false;
        failed.error = Some("upstream error".into());
        failed.quotes.clear();
        partial.carriers.push(failed);
        cache.begin(key).unwrap().capture(&mut partial);
        assert!(partial.snapshot.is_none());
        assert_eq!(
            cache.get(&key).unwrap().carriers[0].quotes[0]
                .total_amount
                .as_deref(),
            Some("5.00")
        );
        for amount in ["", "0", "NaN", "Infinity", "-2"] {
            let mut invalid = result(amount);
            cache.begin([2; 32]).unwrap().capture(&mut invalid);
            assert!(cache.get(&[2; 32]).is_none());
        }
        let mut sandbox = result("9.00");
        sandbox.carriers[0].quotes[0].is_sandbox = true;
        cache.begin([2; 32]).unwrap().capture(&mut sandbox);
        assert!(cache.get(&[2; 32]).is_none());
    }

    #[test]
    fn newer_success_cannot_be_overwritten_by_earlier_flight() {
        let cache = ShippingQuoteSnapshots::default();
        let key = [3; 32];
        let older = cache.begin(key).unwrap();
        let newer = cache.begin(key).unwrap();
        newer.capture(&mut result("8.00"));
        drop(newer);
        older.capture(&mut result("5.00"));
        drop(older);
        assert_eq!(
            cache.get(&key).unwrap().carriers[0].quotes[0]
                .total_amount
                .as_deref(),
            Some("8.00")
        );
        assert!(cache.state.lock().unwrap().active.is_empty());
        let canceled = cache.begin(key).unwrap();
        drop(canceled);
        assert!(cache.state.lock().unwrap().active.is_empty());
    }

    #[test]
    fn expired_and_oversize_entries_are_not_returned_and_capacity_is_bounded() {
        let cache = ShippingQuoteSnapshots::default();
        let key = [4; 32];
        cache.begin(key).unwrap().capture(&mut result("8.00"));
        cache
            .state
            .lock()
            .unwrap()
            .entries
            .get_mut(&key)
            .unwrap()
            .expires = Instant::now();
        assert!(cache.get(&key).is_none());
        let mut oversized = result("2.00");
        oversized.carriers[0].quotes[0].service_name = "a".repeat(MAX_ENTRY_BYTES);
        cache.begin(key).unwrap().capture(&mut oversized);
        assert!(cache.get(&key).is_none());
        for i in 0..=MAX_ENTRIES {
            cache
                .begin([i as u8; 32])
                .unwrap()
                .capture(&mut result("2.00"));
        }
        assert_eq!(cache.state.lock().unwrap().entries.len(), MAX_ENTRIES);
    }
}
