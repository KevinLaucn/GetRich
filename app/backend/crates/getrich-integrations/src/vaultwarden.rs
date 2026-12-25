//! Read-only verification of an administrator-configured external Vaultwarden.
//! Never accepts credentials or follows service-supplied URLs.
use crate::outbound::{
    OutboundUrlError, normalize_strict_https_origin, resolve_pinned_https_client,
};
use getrich_core::contracts::VaultwardenTestResponse;
use serde_json::Value;
use std::time::Duration;

const MAX_BODY_BYTES: usize = 64 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

async fn json(client: &reqwest::Client, origin: &str, path: &str) -> Result<Value, &'static str> {
    let mut response = client
        .get(format!("{origin}{path}"))
        .send()
        .await
        .map_err(|_| "vaultwarden_unavailable")?;
    if !response.status().is_success() {
        return Err("vaultwarden_unavailable");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "vaultwarden_unavailable")?
    {
        if chunk.len() > MAX_BODY_BYTES.saturating_sub(body.len()) {
            return Err("vaultwarden_invalid_response");
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| "vaultwarden_invalid_response")
}

fn validate(
    origin: &str,
    alive: &Value,
    config: &Value,
    version: &Value,
) -> Result<String, &'static str> {
    let alive = alive
        .as_str()
        .filter(|s| s.len() < 100 && chrono::DateTime::parse_from_rfc3339(s).is_ok());
    let version = version.as_str().filter(|s| {
        !s.is_empty()
            && s.len() <= 100
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-+_".contains(&c))
    });
    let env = &config["environment"];
    let same = |field: &str, suffix: &str| {
        env[field]
            .as_str()
            .is_some_and(|url| url.strip_suffix('/').unwrap_or(url) == format!("{origin}{suffix}"))
    };
    if alive.is_none()
        || config["object"] != "config"
        || config["server"]["name"] != "Vaultwarden"
        || !same("vault", "")
        || !same("api", "/api")
        || !same("identity", "/identity")
        || !same("notifications", "/notifications")
    {
        return Err("vaultwarden_invalid_response");
    }
    version
        .map(str::to_owned)
        .ok_or("vaultwarden_invalid_response")
}

async fn probe(
    client: &reqwest::Client,
    transport: &str,
    origin: &str,
) -> Result<VaultwardenTestResponse, &'static str> {
    let (alive, config, version) = tokio::try_join!(
        json(client, transport, "/api/alive"),
        json(client, transport, "/api/config"),
        json(client, transport, "/api/version"),
    )?;
    let version = validate(origin, &alive, &config, &version)?;
    Ok(VaultwardenTestResponse {
        origin: origin.to_owned(),
        version,
    })
}

/// Vaultwarden is the only integration allowed to use the literal /vault base
/// path. Validate the raw path before URL parsing can normalize dot segments or
/// encoded separators. DNS resolution and SSRF protection are still applied to
/// the root HTTPS authority by the existing shared outbound transport.
pub fn normalize_base(raw: &str) -> Result<(String, String), OutboundUrlError> {
    let raw = raw.trim();
    let invalid = || OutboundUrlError::InvalidUrl("请填写 HTTPS 服务根地址或 /vault 路径。");
    if raw
        .bytes()
        .any(|b| b.is_ascii_control() || matches!(b, b'?' | b'#' | b'%' | b'\\' | b'@'))
    {
        return Err(invalid());
    }
    let (scheme, rest) = raw.split_once("://").ok_or_else(invalid)?;
    if !scheme.eq_ignore_ascii_case("https") {
        return Err(invalid());
    }
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    if authority.is_empty() || !matches!(path, "" | "vault" | "vault/") {
        return Err(invalid());
    }
    let (root, _) = normalize_strict_https_origin(&format!("https://{authority}"))?;
    let base = if path.is_empty() {
        root.clone()
    } else {
        format!("{root}/vault")
    };
    Ok((base, root))
}

pub async fn verify(raw_origin: &str) -> Result<VaultwardenTestResponse, &'static str> {
    let (base, root) = normalize_base(raw_origin).map_err(|e| e.code())?;
    tokio::time::timeout(PROBE_TIMEOUT, async {
        let (_, client) = resolve_pinned_https_client(&root, PROBE_TIMEOUT)
            .await
            .map_err(|e| e.code())?;
        probe(&client, &base, &base).await
    })
    .await
    .map_err(|_| "vaultwarden_unavailable")?
}

/// Explicit local-build-feature-only fixed test service, gated separately by the server runtime.
/// No caller-controlled host, port, path, or credentials reach this transport.
#[cfg(feature = "local-vaultwarden-test")]
pub async fn verify_local_development() -> Result<VaultwardenTestResponse, &'static str> {
    let client = crate::http_client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROBE_TIMEOUT)
        .build()
        .map_err(|_| "vaultwarden_unavailable")?;
    tokio::time::timeout(
        PROBE_TIMEOUT,
        probe(
            &client,
            "http://getrich-vaultwarden-dev",
            "http://127.0.0.1:8222",
        ),
    )
    .await
    .map_err(|_| "vaultwarden_unavailable")?
}

/// Local isolated HTTPS fixture only. Fixed authority, exact port, fixture CA.
#[cfg(feature = "local-vaultwarden-test")]
pub async fn verify_isolated_https_fixture(
    cert_path: &std::path::Path,
) -> Result<VaultwardenTestResponse, &'static str> {
    const ORIGIN: &str = "https://127.0.0.1:49318/vault";
    let cert = std::fs::read(cert_path).map_err(|_| "vaultwarden_unavailable")?;
    let cert = reqwest::Certificate::from_pem(&cert).map_err(|_| "vaultwarden_unavailable")?;
    let client = crate::http_client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROBE_TIMEOUT)
        .add_root_certificate(cert)
        .build()
        .map_err(|_| "vaultwarden_unavailable")?;
    tokio::time::timeout(PROBE_TIMEOUT, probe(&client, ORIGIN, ORIGIN))
        .await
        .map_err(|_| "vaultwarden_unavailable")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const ORIGIN: &str = "https://vault.example.com";
    #[test]
    fn validates_provider_identity_and_same_origin_environment() {
        let mut config = json!({
            "object":"config","server":{"name":"Vaultwarden"},"environment":{
            "vault":ORIGIN,"api":format!("{ORIGIN}/api"),"identity":format!("{ORIGIN}/identity"),
            "notifications":format!("{ORIGIN}/notifications")}
        });
        let alive = json!("2026-12-25T07:50:00.000Z");
        let version = json!("1.35.0");
        assert_eq!(
            validate(ORIGIN, &alive, &config, &version),
            Ok("1.35.0".into())
        );
        config["environment"]["identity"] = json!("https://evil.example/identity");
        assert!(validate(ORIGIN, &alive, &config, &version).is_err());
        assert!(validate(ORIGIN, &json!({}), &config, &version).is_err());
    }
    #[test]
    fn accepts_only_root_and_exact_vault_base() {
        for (raw, expected) in [
            ("https://Vault.Example.COM/", "https://vault.example.com"),
            (
                "https://vault.example.com/vault",
                "https://vault.example.com/vault",
            ),
            (
                "https://vault.example.com:443/vault/",
                "https://vault.example.com/vault",
            ),
        ] {
            assert_eq!(
                normalize_base(raw).unwrap(),
                (expected.into(), ORIGIN.into())
            );
        }
        for bad in [
            "https://vault.example.com/vault//",
            "https://vault.example.com//vault",
            "https://vault.example.com/Vault",
            "https://vault.example.com/vault/other",
            "https://vault.example.com/other/../vault",
            "https://vault.example.com/vault/..",
            "https://vault.example.com/%76ault",
            "https://vault.example.com/vault%2f",
            "https://vault.example.com/vault/%2e%2e",
            "https://vault.example.com/vault?test=1",
            "https://vault.example.com/vault#test",
            "https://vault.example.com:8223/vault",
            "https://vault.example.com\\vault",
            "https://user@vault.example.com/vault",
            "https://127.0.0.1/vault",
            "http://127.0.0.1:8222/vault",
        ] {
            assert!(normalize_base(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn requires_provider_environment_to_preserve_vault_prefix() {
        let base = format!("{ORIGIN}/vault");
        let mut config = json!({
            "object":"config","server":{"name":"Vaultwarden"},"environment":{
                "vault":base,"api":format!("{base}/api"),"identity":format!("{base}/identity"),
                "notifications":format!("{base}/notifications")}
        });
        let alive = json!("2026-12-25T07:50:00.000Z");
        let version = json!("1.38.0");
        assert_eq!(
            validate(&base, &alive, &config, &version),
            Ok("1.38.0".into())
        );
        for (field, suffix) in [
            ("vault", ""),
            ("api", "/api"),
            ("identity", "/identity"),
            ("notifications", "/notifications"),
        ] {
            let original = config["environment"][field].clone();
            config["environment"][field] = json!(format!("{ORIGIN}{suffix}"));
            assert!(validate(&base, &alive, &config, &version).is_err());
            config["environment"][field] = original;
        }
    }

    #[tokio::test]
    async fn prohibits_private_and_insecure_targets() {
        for url in [
            "http://vault.example.com",
            "https://127.0.0.1",
            "https://169.254.169.254",
            "https://vault.local",
            "https://user:pass@vault.example.com",
        ] {
            assert!(verify(url).await.is_err());
        }
    }
}
