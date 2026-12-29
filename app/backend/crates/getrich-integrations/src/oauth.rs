//! Small OAuth 2.0 protocol primitives used by the actual Gmail, Etsy and Meta
//! adapters. Endpoint selection, scopes, callback state, provider response
//! schemas, token persistence and lifecycle are owned by their respective layers.
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;
use zeroize::Zeroize;

#[derive(Clone)]
pub struct PkceChallenge {
    pub code_verifier: String,
    pub code_challenge: String,
}

impl std::fmt::Debug for PkceChallenge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PkceChallenge")
            .field("code_verifier", &"[redacted]")
            .field("code_challenge", &"[redacted]")
            .finish()
    }
}

/// RFC 7636 S256; keep the exact original verifier for the token exchange.
pub fn pkce_s256_challenge(code_verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(code_verifier.as_bytes()))
}

pub fn generate_pkce_challenge() -> PkceChallenge {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let code_verifier = URL_SAFE_NO_PAD.encode(bytes.as_slice());
    // The short-lived RNG buffer is no longer needed after deriving the verifier.
    bytes.zeroize();
    let code_challenge = pkce_s256_challenge(&code_verifier);
    PkceChallenge {
        code_verifier,
        code_challenge,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct InvalidAuthorizationUrl;

/// Build only the shared authorization-code query. The caller must choose its
/// own endpoint, scope delimiter, PKCE requirement and provider-specific options.
/// Retain non-conflicting endpoint query parameters but refuse duplicate
/// parameters rather than send ambiguous state/redirect/client identity.
pub(crate) fn authorization_url(
    endpoint: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    scope: &str,
    code_challenge: Option<&str>,
    extras: &[(&str, &str)],
) -> Result<String, InvalidAuthorizationUrl> {
    let mut url = Url::parse(endpoint).map_err(|_| InvalidAuthorizationUrl)?;
    let reserved = [
        "client_id",
        "redirect_uri",
        "state",
        "scope",
        "response_type",
        "code_challenge",
        "code_challenge_method",
    ];
    if url.fragment().is_some()
        || url.query_pairs().any(|(key, _)| {
            reserved.contains(&key.as_ref()) || extras.iter().any(|(extra, _)| key == *extra)
        })
        || extras.iter().enumerate().any(|(i, (key, _))| {
            reserved.contains(key) || extras[..i].iter().any(|(prior, _)| prior == key)
        })
    {
        return Err(InvalidAuthorizationUrl);
    }
    let mut pairs = url.query_pairs_mut();
    pairs
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code");
    // Facebook Login for Business config_id defines the requested scopes.
    if !scope.is_empty() {
        pairs.append_pair("scope", scope);
    }
    pairs.append_pair("state", state);
    if let Some(challenge) = code_challenge {
        pairs
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
    }
    for (key, value) in extras {
        pairs.append_pair(key, value);
    }
    drop(pairs);
    Ok(url.into())
}

/// The shared RFC 6749 form for providers using POST body client credentials.
/// Proprietary Meta GET token exchanges intentionally do not use these helpers.
pub(crate) fn code_token_form<'a>(
    client_id: &'a str,
    client_secret: Option<&'a str>,
    redirect_uri: &'a str,
    code: &'a str,
    code_verifier: Option<&'a str>,
) -> Vec<(&'static str, &'a str)> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("code", code),
    ];
    if let Some(secret) = client_secret {
        form.push(("client_secret", secret));
    }
    if let Some(verifier) = code_verifier {
        form.push(("code_verifier", verifier));
    }
    form
}

pub(crate) fn refresh_token_form<'a>(
    client_id: &'a str,
    client_secret: Option<&'a str>,
    refresh_token: &'a str,
) -> Vec<(&'static str, &'a str)> {
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("refresh_token", refresh_token),
    ];
    if let Some(secret) = client_secret {
        form.push(("client_secret", secret));
    }
    form
}

/// No arbitrary provider error description or response body is exposed here.
/// A transient HTTP status overrides any conflicting body. Only an explicit
/// RFC token error in the expected status class may invalidate a grant/client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StandardTokenError {
    InvalidGrant,
    InvalidClient,
    InvalidScope,
    RateLimited,
    Unavailable,
    Rejected,
}

#[derive(Deserialize)]
struct StandardTokenErrorBody<'a> {
    #[serde(borrow)]
    error: Option<&'a str>,
}

pub(crate) fn standard_token_error(status: u16, body: &[u8]) -> StandardTokenError {
    if status == 429 {
        return StandardTokenError::RateLimited;
    }
    if status >= 500 || status == 408 {
        return StandardTokenError::Unavailable;
    }
    let code = serde_json::from_slice::<StandardTokenErrorBody<'_>>(body)
        .ok()
        .and_then(|value| value.error);
    match (status, code) {
        (400, Some("invalid_grant")) => StandardTokenError::InvalidGrant,
        (400 | 401, Some("invalid_client" | "unauthorized_client" | "deleted_client")) => {
            StandardTokenError::InvalidClient
        }
        (400, Some("invalid_scope")) => StandardTokenError::InvalidScope,
        (401 | 403, _) => StandardTokenError::Unavailable,
        _ => StandardTokenError::Rejected,
    }
}

/// Shared upper bound for small token endpoint bodies, also used for OAuth
/// errors. Reject oversized chunked responses instead of logging or parsing
/// partial secrets. Request transport itself remains provider-owned.
const MAX_OAUTH_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OAuthBodyError {
    Transport,
    TooLarge,
}

pub(crate) async fn read_oauth_body(
    mut response: reqwest::Response,
) -> Result<Vec<u8>, OAuthBodyError> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_OAUTH_RESPONSE_BYTES as u64)
    {
        return Err(OAuthBodyError::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| OAuthBodyError::Transport)?
    {
        if chunk.len() > MAX_OAUTH_RESPONSE_BYTES.saturating_sub(body.len()) {
            return Err(OAuthBodyError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc7636_vector_has_exact_s256_challenge_and_debug_redaction() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_s256_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let challenge = generate_pkce_challenge();
        assert_eq!(challenge.code_verifier.len(), 43);
        assert_eq!(
            challenge.code_challenge,
            pkce_s256_challenge(&challenge.code_verifier)
        );
        let debug = format!("{challenge:?}");
        assert!(!debug.contains(&challenge.code_verifier));
        assert!(!debug.contains(&challenge.code_challenge));
    }

    #[test]
    fn shared_url_preserves_exact_decoded_values_and_rejects_duplicates() {
        let result = authorization_url(
            "https://id.example.test/auth?tenant=a",
            "public+id",
            "https://app.example.test/callback?q=a+b",
            "state-&+",
            "scope1 scope2",
            Some("challenge"),
            &[("prompt", "consent")],
        )
        .unwrap();
        let pairs: std::collections::HashMap<_, _> = Url::parse(&result)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect();
        assert_eq!(&pairs["tenant"], "a");
        assert_eq!(&pairs["client_id"], "public+id");
        assert_eq!(
            &pairs["redirect_uri"],
            "https://app.example.test/callback?q=a+b"
        );
        assert_eq!(&pairs["state"], "state-&+");
        assert_eq!(&pairs["scope"], "scope1 scope2");
        assert_eq!(&pairs["code_challenge_method"], "S256");
        assert_eq!(&pairs["prompt"], "consent");
        assert!(
            authorization_url(
                "https://id.example.test/auth?state=wrong",
                "id",
                "uri",
                "state",
                "scope",
                None,
                &[]
            )
            .is_err()
        );
        assert!(
            authorization_url(
                "https://id.example.test/auth",
                "id",
                "uri",
                "state",
                "scope",
                None,
                &[("state", "wrong")]
            )
            .is_err()
        );
    }

    #[test]
    fn form_shapes_preserve_public_and_confidential_distinction() {
        let public = code_token_form("etsy-id", None, "callback", "code", Some("verifier"));
        assert!(public.contains(&("code_verifier", "verifier")));
        assert!(!public.iter().any(|(key, _)| *key == "client_secret"));
        let confidential = code_token_form("meta-id", Some("secret"), "callback", "code", None);
        assert!(confidential.contains(&("client_secret", "secret")));
        assert!(!confidential.iter().any(|(key, _)| *key == "code_verifier"));
        let refresh = refresh_token_form("gmail-id", Some("secret"), "refresh");
        assert!(refresh.contains(&("grant_type", "refresh_token")));
        assert!(refresh.contains(&("refresh_token", "refresh")));
    }

    #[test]
    fn only_authoritative_token_errors_are_classified() {
        let invalid_grant = br#"{"error":"invalid_grant","error_description":"secret"}"#;
        assert_eq!(
            standard_token_error(400, invalid_grant),
            StandardTokenError::InvalidGrant
        );
        assert_eq!(
            standard_token_error(503, invalid_grant),
            StandardTokenError::Unavailable
        );
        assert_eq!(
            standard_token_error(429, invalid_grant),
            StandardTokenError::RateLimited
        );
        assert_eq!(
            standard_token_error(401, invalid_grant),
            StandardTokenError::Unavailable
        );
        assert_eq!(
            standard_token_error(401, br#"{"error":"invalid_client"}"#),
            StandardTokenError::InvalidClient
        );
        assert_eq!(
            standard_token_error(400, b"gateway"),
            StandardTokenError::Rejected
        );
        assert_eq!(
            standard_token_error(400, br#"{"error":"invalid_scope"}"#),
            StandardTokenError::InvalidScope
        );
    }

    #[tokio::test]
    async fn bounded_body_rejects_declared_and_streamed_oversize() {
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn response_body(head: String, payload: Vec<u8>) -> Result<Vec<u8>, OAuthBodyError> {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/token", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|v| v == b"\r\n\r\n") {
                    let mut bytes = [0; 1024];
                    let count = stream.read(&mut bytes).await.unwrap();
                    if count == 0 {
                        return;
                    }
                    request.extend_from_slice(&bytes[..count]);
                }
                if stream.write_all(head.as_bytes()).await.is_ok() {
                    // A client may abort as soon as the response exceeds the bound.
                    let _ = stream.write_all(&payload).await;
                }
            });
            let client = crate::http_client_builder()
                .no_proxy()
                .timeout(Duration::from_secs(3))
                .build()
                .unwrap();
            let response = client.post(&url).send().await.unwrap();
            let result = read_oauth_body(response).await;
            server.await.unwrap();
            result
        }

        let oversized = MAX_OAUTH_RESPONSE_BYTES + 1;
        let head =
            format!("HTTP/1.1 200 OK\r\nContent-Length: {oversized}\r\nConnection: close\r\n\r\n");
        assert_eq!(
            response_body(head, Vec::new()).await,
            Err(OAuthBodyError::TooLarge)
        );

        let mut chunk = format!("{oversized:x}\r\n").into_bytes();
        chunk.extend(std::iter::repeat_n(b'x', oversized));
        chunk.extend_from_slice(b"\r\n0\r\n\r\n");
        let head =
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_owned();
        assert_eq!(
            response_body(head, chunk).await,
            Err(OAuthBodyError::TooLarge)
        );
    }
}
