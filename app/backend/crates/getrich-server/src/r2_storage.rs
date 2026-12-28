use std::fmt::Write as _;
use std::time::Duration;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

pub fn valid_r2_endpoint(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

pub fn valid_r2_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && bucket
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && bucket
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC can take key of any size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// RFC 3986 percent-encoding required by AWS Signature Version 4.
/// When `encode_slash` is false, `/` path separators are preserved.
pub fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && b == b'/')
        {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

#[derive(Clone)]
pub struct SharedR2Config {
    pub bucket: String,
    pub endpoint: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub request_timeout: Duration,
}

impl std::fmt::Debug for SharedR2Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharedR2Config")
            .field("bucket", &self.bucket)
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("request_timeout", &self.request_timeout)
            .finish()
    }
}

fn read_first_non_empty_env(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(val) = std::env::var(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

impl SharedR2Config {
    /// Resolve private Cloudflare R2 storage settings without depending on
    /// whether the 30-day mail asset cache (`MAIL_R2_ENABLED`) is enabled.
    pub fn from_env() -> Option<Self> {
        let bucket =
            read_first_non_empty_env(&["GETRICH_R2_BUCKET", "R2_BUCKET", "MAIL_R2_BUCKET"])?;
        let endpoint =
            read_first_non_empty_env(&["GETRICH_R2_ENDPOINT", "R2_ENDPOINT", "MAIL_R2_ENDPOINT"])?
                .trim_end_matches('/')
                .to_string();
        let access_key_id = read_first_non_empty_env(&[
            "GETRICH_R2_ACCESS_KEY_ID",
            "R2_ACCESS_KEY_ID",
            "MAIL_R2_ACCESS_KEY_ID",
        ])?;
        let secret_access_key = read_first_non_empty_env(&[
            "GETRICH_R2_SECRET_ACCESS_KEY",
            "R2_SECRET_ACCESS_KEY",
            "MAIL_R2_SECRET_ACCESS_KEY",
        ])?;
        if !valid_r2_endpoint(&endpoint)
            || !valid_r2_bucket(&bucket)
            || access_key_id.is_empty()
            || secret_access_key.is_empty()
        {
            return None;
        }
        let region =
            read_first_non_empty_env(&["GETRICH_R2_REGION", "R2_REGION", "MAIL_R2_REGION"])
                .unwrap_or_else(|| "auto".to_string());
        Some(Self {
            bucket,
            endpoint,
            region,
            access_key_id,
            secret_access_key,
            request_timeout: Duration::from_secs(30),
        })
    }

    pub fn build_http_client(&self) -> reqwest::Client {
        getrich_integrations::http_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.request_timeout)
            .build()
            .unwrap_or_else(|_| {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(self.request_timeout)
                    .build()
                    .expect("fixed R2 HTTP client configuration must be valid")
            })
    }

    pub fn host_header(&self) -> &str {
        self.endpoint
            .strip_prefix("https://")
            .or_else(|| self.endpoint.strip_prefix("http://"))
            .unwrap_or(&self.endpoint)
            .split('/')
            .next()
            .unwrap_or("")
    }

    pub fn bucket_url(&self, query_params: &[(&str, &str)]) -> String {
        let base = format!("{}/{}", self.endpoint, self.bucket);
        if query_params.is_empty() {
            base
        } else {
            format!("{base}?{}", canonical_query_string(query_params))
        }
    }

    pub fn object_url(&self, object_key: &str) -> String {
        let encoded_key = aws_uri_encode(object_key.trim_start_matches('/'), false);
        format!("{}/{}/{}", self.endpoint, self.bucket, encoded_key)
    }

    /// Read-only bearer URL for an upstream messaging API. Never expose it
    /// through chat JSON or log it. It cannot list or write bucket objects.
    pub fn presign_chat_get(&self, key: &str, now: DateTime<Utc>) -> String {
        let date = now.format("%Y%m%d").to_string();
        let timestamp = now.format("%Y%m%dT%H%M%SZ").to_string();
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let credential = format!("{}/{scope}", self.access_key_id);
        let query = canonical_query_string(&[
            ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
            ("X-Amz-Credential", &credential),
            ("X-Amz-Date", &timestamp),
            ("X-Amz-Expires", "600"),
            ("X-Amz-SignedHeaders", "host"),
        ]);
        let uri = format!("/{}/{}", self.bucket, aws_uri_encode(key, false));
        let canonical = format!(
            "GET\n{uri}\n{query}\nhost:{}\n\nhost\nUNSIGNED-PAYLOAD",
            self.host_header()
        );
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
            sha256_hex(canonical.as_bytes())
        );
        let signature = self.signature(&date, &to_sign);
        format!("{}{uri}?{query}&X-Amz-Signature={signature}", self.endpoint)
    }

    fn signature(&self, date: &str, string_to_sign: &str) -> String {
        let secret = format!("AWS4{}", self.secret_access_key);
        let k_date = hmac_sha256(secret.as_bytes(), date.as_bytes());
        let k_region = hmac_sha256(&k_date, self.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()))
    }

    /// Sign an S3/R2 request with AWS Signature Version 4.
    /// `object_key`: `None` for bucket-level calls (like `ListObjectsV2`), or `Some(key)` for object calls.
    /// `extra_signed_headers`: optional lowercase headers that will be included in the signature AND returned.
    pub fn sign_s3_v4_request(
        &self,
        method: &str,
        object_key: Option<&str>,
        query_params: &[(&str, &str)],
        payload_hash: &str,
        now: DateTime<Utc>,
        extra_signed_headers: &[(&'static str, String)],
    ) -> Vec<(&'static str, String)> {
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let canonical_uri = match object_key {
            Some(key) => format!(
                "/{}/{}",
                self.bucket,
                aws_uri_encode(key.trim_start_matches('/'), false)
            ),
            None => format!("/{}", self.bucket),
        };
        let canonical_query = canonical_query_string(query_params);
        let host = self.host_header().to_string();

        let mut to_sign: Vec<(&'static str, String)> =
            Vec::with_capacity(3 + extra_signed_headers.len());
        to_sign.push(("host", host));
        to_sign.push(("x-amz-content-sha256", payload_hash.to_string()));
        to_sign.push(("x-amz-date", amz_date.clone()));
        for (name, val) in extra_signed_headers {
            to_sign.push((name, val.trim().to_string()));
        }
        to_sign.sort_by(|a, b| a.0.cmp(b.0));

        let mut canonical_headers = String::new();
        let mut signed_names = Vec::with_capacity(to_sign.len());
        for (name, val) in &to_sign {
            let _ = writeln!(canonical_headers, "{name}:{val}");
            signed_names.push(*name);
        }
        let signed_headers = signed_names.join(";");

        let canonical_request = format!(
            "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );

        let signature = self.signature(&date_stamp, &string_to_sign);

        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            self.access_key_id, credential_scope, signed_headers, signature
        );

        let mut out = Vec::with_capacity(3 + extra_signed_headers.len());
        out.push(("authorization", authorization));
        out.push(("x-amz-date", amz_date));
        out.push(("x-amz-content-sha256", payload_hash.to_string()));
        for (name, val) in extra_signed_headers {
            out.push((*name, val.clone()));
        }
        out
    }
}

pub fn canonical_query_string(query_params: &[(&str, &str)]) -> String {
    if query_params.is_empty() {
        return String::new();
    }
    let mut encoded: Vec<(String, String)> = query_params
        .iter()
        .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

pub fn sanitized_r2_request_id(headers: &reqwest::header::HeaderMap) -> String {
    headers
        .get("x-amz-request-id")
        .or_else(|| headers.get("cf-ray"))
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .take(48)
                .collect()
        })
        .unwrap_or_default()
}

pub fn classify_r2_http_status(status: u16) -> &'static str {
    match status {
        401 | 403 => "auth_failed",
        404 => "not_found",
        412 => "precondition_failed",
        429 => "rate_limited",
        500..=599 => "server_error",
        _ => "rejected",
    }
}
