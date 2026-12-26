use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use url::Url;

use super::types::{
    GMAIL_REQUIRED_SCOPES, GmailError, GmailErrorKind, GmailSettings, GoogleUserInfo,
    OAuthTokenResponse,
};

#[derive(Debug, Clone)]
pub struct PkceChallenge {
    pub code_verifier: String,
    pub code_challenge: String,
}

pub fn generate_pkce_challenge() -> PkceChallenge {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let code_verifier = URL_SAFE_NO_PAD.encode(bytes);
    let digest = Sha256::digest(code_verifier.as_bytes());
    let code_challenge = URL_SAFE_NO_PAD.encode(digest);
    PkceChallenge {
        code_verifier,
        code_challenge,
    }
}

pub fn build_authorization_url(
    settings: &GmailSettings,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
    login_hint: Option<&str>,
) -> Result<String, GmailError> {
    let endpoints = settings.endpoints();
    let mut url = Url::parse(&endpoints.oauth_auth_url).map_err(|_| {
        GmailError::new(
            GmailErrorKind::BadRequest,
            "invalid_configuration",
            "Invalid Google OAuth authorization endpoint",
        )
    })?;
    let scopes = GMAIL_REQUIRED_SCOPES.join(" ");
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("client_id", &settings.client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", &scopes)
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent")
            .append_pair("include_granted_scopes", "true")
            .append_pair("state", state)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256");
        if let Some(hint) = login_hint.map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("login_hint", hint);
        }
    }
    Ok(url.to_string())
}

#[derive(Debug, Deserialize)]
struct GoogleTokenErrorBody {
    error: Option<String>,
}

pub(crate) fn map_oauth_token_error(status: u16, body: &str) -> GmailError {
    let parsed = serde_json::from_str::<GoogleTokenErrorBody>(body).ok();
    let err_code = parsed
        .as_ref()
        .and_then(|p| p.error.as_deref())
        .unwrap_or("");
    // Only invalid_grant proves this particular OAuth grant failed. Misconfigured
    // client credentials, proxy HTTP errors and token-endpoint failures must
    // never permanently revoke otherwise valid mailbox credentials.
    let (kind, code, message) = match err_code {
        "invalid_grant" => (
            GmailErrorKind::AuthRevoked,
            "provider_auth",
            "Google OAuth grant is no longer valid",
        ),
        "invalid_client" | "unauthorized_client" | "deleted_client" => (
            GmailErrorKind::Unavailable,
            "provider_configuration_invalid",
            "Google OAuth client configuration is invalid or deleted",
        ),
        "invalid_scope" => (
            GmailErrorKind::InsufficientScope,
            "provider_auth",
            "Google OAuth scope is invalid",
        ),
        _ if status == 429 => (
            GmailErrorKind::RateLimited,
            "provider_limit",
            "Google OAuth rate limited",
        ),
        _ if status >= 500 || status == 401 || status == 403 => (
            GmailErrorKind::Unavailable,
            "provider_unavailable",
            "Google OAuth endpoint unavailable",
        ),
        _ => (
            GmailErrorKind::BadRequest,
            "provider_rejected",
            "Google OAuth request rejected",
        ),
    };
    // Do not propagate arbitrary OAuth response bodies or descriptions to logs,
    // which may contain reflected request parameters or credentials.
    let mut err = GmailError::new(kind, code, message);
    err.status = Some(status);
    err
}

pub async fn exchange_code(
    client: &Client,
    settings: &GmailSettings,
    code: &str,
    redirect_uri: &str,
    code_verifier: &str,
) -> Result<OAuthTokenResponse, GmailError> {
    let endpoints = settings.endpoints();
    let res = client
        .post(&endpoints.oauth_token_url)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("client_id", settings.client_id.as_str()),
            ("client_secret", settings.client_secret.as_str()),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("OAuth token exchange transport error: {}", e.without_url()),
            )
        })?;

    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(map_oauth_token_error(status, &text));
    }

    parse_token_response(&text)
}

pub async fn refresh_access_token(
    client: &Client,
    settings: &GmailSettings,
    refresh_token: &str,
) -> Result<OAuthTokenResponse, GmailError> {
    let endpoints = settings.endpoints();
    let res = client
        .post(&endpoints.oauth_token_url)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", settings.client_id.as_str()),
            ("client_secret", settings.client_secret.as_str()),
        ])
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("OAuth refresh transport error: {}", e.without_url()),
            )
        })?;

    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(map_oauth_token_error(status, &text));
    }

    parse_token_response(&text)
}

fn parse_token_response(body: &str) -> Result<OAuthTokenResponse, GmailError> {
    let invalid = || {
        GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Malformed Google OAuth token response",
        )
    };
    let token: OAuthTokenResponse = serde_json::from_str(body).map_err(|_| invalid())?;
    if token.access_token.trim().is_empty()
        || token
            .expires_in
            .is_some_and(|expires| !(1..=86_400).contains(&expires))
        || token
            .token_type
            .as_deref()
            .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
    {
        return Err(invalid());
    }
    Ok(token)
}

pub async fn revoke_token(
    client: &Client,
    settings: &GmailSettings,
    token: &str,
) -> Result<(), GmailError> {
    let endpoints = settings.endpoints();
    let res = client
        .post(&endpoints.oauth_revoke_url)
        .form(&[("token", token)])
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("OAuth revoke transport error: {}", e.without_url()),
            )
        })?;

    let status = res.status().as_u16();
    // Google returns 200 on success, 400 invalid_token if already revoked.
    if (200..300).contains(&status) || status == 400 {
        Ok(())
    } else {
        Err(GmailError::new(
            GmailErrorKind::Unavailable,
            "provider_unavailable",
            format!("OAuth revoke failed with status {status}"),
        ))
    }
}

pub async fn fetch_userinfo(
    client: &Client,
    settings: &GmailSettings,
    access_token: &str,
) -> Result<GoogleUserInfo, GmailError> {
    let endpoints = settings.endpoints();
    let res = client
        .get(&endpoints.userinfo_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("Userinfo transport error: {}", e.without_url()),
            )
        })?;

    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(map_oauth_token_error(status, &text));
    }
    serde_json::from_str::<GoogleUserInfo>(&text).map_err(|_| {
        GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Malformed Google userinfo response",
        )
    })
}

// ============================================================================
// Google Pub/Sub Push OIDC JWT Verification with Cached JWKS
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
struct JwkEntry {
    kid: String,
    kty: String,
    n: String,
    e: String,
}

#[derive(Debug, Deserialize)]
struct JwksResponse {
    keys: Vec<JwkEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GooglePubSubJwtClaims {
    pub iss: String,
    pub aud: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: Option<bool>,
    pub exp: usize,
}

#[derive(Debug, Clone)]
struct CachedJwks {
    keys: HashMap<String, JwkEntry>,
    expires_at: Instant,
    last_refresh_at: Instant,
}

#[derive(Debug, Clone, Default)]
pub struct GoogleJwksCache {
    inner: Arc<RwLock<Option<CachedJwks>>>,
    refresh_lock: Arc<tokio::sync::Mutex<()>>,
}

impl GoogleJwksCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn verify_pubsub_jwt(
        &self,
        client: &Client,
        certs_url: &str,
        bearer_token: &str,
        expected_audience: &str,
        expected_service_account_email: &str,
    ) -> Result<GooglePubSubJwtClaims, GmailError> {
        let header = decode_header(bearer_token).map_err(|_| {
            GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Invalid Pub/Sub JWT header",
            )
        })?;
        let kid = header.kid.ok_or_else(|| {
            GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Pub/Sub JWT missing kid",
            )
        })?;

        let keys = self.get_or_refresh(client, certs_url, &kid).await?;
        let jwk = keys.get(&kid).ok_or_else(|| {
            GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Pub/Sub JWT kid not found in Google JWKS",
            )
        })?;
        if jwk.kty != "RSA" {
            return Err(GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Unsupported Google JWK key type",
            ));
        }

        let decoding_key = DecodingKey::from_rsa_components(&jwk.n, &jwk.e).map_err(|_| {
            GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Invalid Google JWK RSA components",
            )
        })?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[expected_audience]);
        validation.set_issuer(&["accounts.google.com", "https://accounts.google.com"]);

        let claims = decode::<GooglePubSubJwtClaims>(bearer_token, &decoding_key, &validation)
            .map(|data| data.claims)
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::AuthRevoked,
                    "invalid_pubsub_jwt",
                    "Pub/Sub JWT signature or claims verification failed",
                )
            })?;
        if claims.email_verified != Some(true) {
            return Err(GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Pub/Sub JWT email_verified must be true",
            ));
        }
        let expected_sa = expected_service_account_email.trim();
        let actual_sa = claims.email.as_deref().map(str::trim).unwrap_or("");
        if expected_sa.is_empty() || !actual_sa.eq_ignore_ascii_case(expected_sa) {
            return Err(GmailError::new(
                GmailErrorKind::AuthRevoked,
                "invalid_pubsub_jwt",
                "Pub/Sub JWT service account email mismatch",
            ));
        }
        Ok(claims)
    }

    async fn get_or_refresh(
        &self,
        client: &Client,
        certs_url: &str,
        required_kid: &str,
    ) -> Result<HashMap<String, JwkEntry>, GmailError> {
        {
            let guard = self.inner.read().await;
            if let Some(cached) = guard.as_ref()
                && cached.expires_at > Instant::now()
                && cached.keys.contains_key(required_kid)
            {
                return Ok(cached.keys.clone());
            }
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        {
            let guard = self.inner.read().await;
            if let Some(cached) = guard.as_ref()
                && cached.expires_at > Instant::now()
            {
                if cached.keys.contains_key(required_kid) {
                    return Ok(cached.keys.clone());
                }
                if cached.last_refresh_at.elapsed() < Duration::from_secs(10) {
                    return Err(GmailError::new(
                        GmailErrorKind::AuthRevoked,
                        "invalid_pubsub_jwt",
                        "Pub/Sub JWT kid not found (JWKS refresh rate-limited)",
                    ));
                }
            }
        }

        let res = client.get(certs_url).send().await.map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("Failed to fetch Google JWKS: {}", e.without_url()),
            )
        })?;
        let max_age = res
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_cache_max_age)
            .unwrap_or(300)
            .clamp(60, 86400);

        let jwks: JwksResponse = res.json().await.map_err(|_| {
            GmailError::new(
                GmailErrorKind::InvalidResponse,
                "invalid_response",
                "Malformed Google JWKS payload",
            )
        })?;
        let keys: HashMap<String, JwkEntry> =
            jwks.keys.into_iter().map(|k| (k.kid.clone(), k)).collect();
        if keys.is_empty() {
            return Err(GmailError::new(
                GmailErrorKind::InvalidResponse,
                "invalid_response",
                "Empty Google JWKS response",
            ));
        }

        let mut guard = self.inner.write().await;
        let now = Instant::now();
        *guard = Some(CachedJwks {
            keys: keys.clone(),
            expires_at: now + Duration::from_secs(max_age),
            last_refresh_at: now,
        });
        Ok(keys)
    }
}

fn parse_cache_max_age(header: &str) -> Option<u64> {
    header.split(',').find_map(|part| {
        let (k, v) = part.trim().split_once('=')?;
        if k.trim().eq_ignore_ascii_case("max-age") {
            v.trim().trim_matches('"').parse().ok()
        } else {
            None
        }
    })
}

#[cfg(test)]
mod token_lifecycle_tests {
    use super::*;

    #[test]
    fn only_invalid_grant_revokes_and_error_text_is_redacted() {
        for (status, code, revoked) in [
            (400, "invalid_grant", true),
            (401, "invalid_client", false),
            (400, "unauthorized_client", false),
            (403, "", false),
            (429, "", false),
            (503, "", false),
        ] {
            let body = serde_json::json!({"error": code, "error_description": "SECRET_VALUE"});
            let err = map_oauth_token_error(status, &body.to_string());
            assert_eq!(err.is_auth_failure(), revoked);
            assert!(!err.to_string().contains("SECRET_VALUE"));
        }
    }

    #[test]
    fn reject_invalid_credentials_and_redact_debug() {
        assert!(parse_token_response(r#"{"access_token":"", "expires_in":3600}"#).is_err());
        assert!(parse_token_response(r#"{"access_token":"secret", "expires_in":-1}"#).is_err());
        assert!(
            parse_token_response(r#"{"access_token":"secret", "expires_in":9223372036854775807}"#)
                .is_err()
        );
        let tok = parse_token_response(r#"{"access_token":"ACCESS_SECRET","refresh_token":"REFRESH_SECRET","id_token":"ID_SECRET","expires_in":3600}"#).unwrap();
        assert!(!format!("{tok:?}").contains("SECRET"));
    }
}
