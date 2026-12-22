use crate::redis::config::RedisConfig;
use std::fmt::Write as _;

/// Collision-free percent-encoding for cache key segments.
/// Reserves `:` and `.` as structural delimiters so distinct inputs
/// (e.g. `a:b` vs `a/b` or `a.b` + `c` vs `a` + `b.c`) never map to the same key.
fn encode_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{:02X}", b);
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct CacheKeyBuilder {
    schema_version: String,
    environment: String,
}

impl CacheKeyBuilder {
    pub fn from_config(config: &RedisConfig) -> Self {
        Self {
            schema_version: encode_segment(&config.schema_version),
            environment: encode_segment(&config.environment),
        }
    }

    pub fn epoch_key(&self, domain: &str, scope: &str) -> String {
        format!(
            "getrich:{}:{}:{}:{}:epoch",
            self.schema_version,
            self.environment,
            encode_segment(domain),
            encode_segment(scope),
        )
    }

    pub fn data_key(
        &self,
        domain: &str,
        scope: &str,
        epoch: u64,
        resource: &str,
        variant: &str,
    ) -> String {
        let (prefix, suffix) = self.data_key_parts(domain, scope, resource, variant);
        format!("{prefix}{epoch}{suffix}")
    }

    pub fn data_key_parts(
        &self,
        domain: &str,
        scope: &str,
        resource: &str,
        variant: &str,
    ) -> (String, String) {
        let prefix = format!(
            "getrich:{}:{}:{}:{}:e",
            self.schema_version,
            self.environment,
            encode_segment(domain),
            encode_segment(scope),
        );
        let suffix = format!(":{}:{}", encode_segment(resource), encode_segment(variant));
        (prefix, suffix)
    }

    pub fn mail_scope(app_id: &str, region: &str, account_id: &str) -> String {
        format!(
            "{}.{}.{}",
            encode_segment(app_id),
            encode_segment(region),
            encode_segment(account_id)
        )
    }
}
