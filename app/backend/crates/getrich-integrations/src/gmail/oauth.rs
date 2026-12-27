use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use super::types::{
    GMAIL_AVATAR_SCOPES, GMAIL_REQUIRED_SCOPES, GmailError, GmailErrorKind, GmailSettings,
    GoogleUserInfo, OAuthTokenResponse,
};

use crate::oauth::{self, StandardTokenError};
pub use crate::oauth::{PkceChallenge, generate_pkce_challenge};

pub fn build_authorization_url(
    settings: &GmailSettings,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
    login_hint: Option<&str>,
) -> Result<String, GmailError> {
    let endpoints = settings.endpoints();
    let scopes = GMAIL_REQUIRED_SCOPES
        .iter()
        .chain(GMAIL_AVATAR_SCOPES)
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let mut extras = vec![
        ("access_type", "offline"),
        ("prompt", "consent"),
        ("include_granted_scopes", "true"),
    ];
    if let Some(hint) = login_hint.map(str::trim).filter(|s| !s.is_empty()) {
        extras.push(("login_hint", hint));
    }
    oauth::authorization_url(
        &endpoints.oauth_auth_url,
        &settings.client_id,
        redirect_uri,
        state,
        &scopes,
        Some(code_challenge),
        &extras,
    )
    .map_err(|_| {
        GmailError::new(
            GmailErrorKind::BadRequest,
            "invalid_configuration",
            "Invalid Google OAuth authorization endpoint",
        )
    })
}

pub(crate) fn map_oauth_token_error(status: u16, body: &str) -> GmailError {
    // Only explicit invalid_grant proves that this OAuth grant failed. A transient
    // status, misconfigured client, or malformed error must not revoke a mailbox.
    let (kind, code, message) = match oauth::standard_token_error(status, body.as_bytes()) {
        StandardTokenError::InvalidGrant => (
            GmailErrorKind::AuthRevoked,
            "provider_auth",
            "Google OAuth grant is no longer valid",
        ),
        StandardTokenError::InvalidClient => (
            GmailErrorKind::Unavailable,
            "provider_configuration_invalid",
            "Google OAuth client configuration is invalid or deleted",
        ),
        StandardTokenError::InvalidScope => (
            GmailErrorKind::InsufficientScope,
            "provider_auth",
            "Google OAuth scope is invalid",
        ),
        StandardTokenError::RateLimited => (
            GmailErrorKind::RateLimited,
            "provider_limit",
            "Google OAuth rate limited",
        ),
        StandardTokenError::Unavailable => (
            GmailErrorKind::Unavailable,
            "provider_unavailable",
            "Google OAuth endpoint unavailable",
        ),
        StandardTokenError::Rejected => (
            GmailErrorKind::BadRequest,
            "provider_rejected",
            "Google OAuth request rejected",
        ),
    };
    let mut err = GmailError::new(kind, code, message);
    err.status = Some(status);
    err
}

async fn read_token_response(res: reqwest::Response) -> Result<OAuthTokenResponse, GmailError> {
    let status = res.status().as_u16();
    let body = oauth::read_oauth_body(res).await;
    if !(200..300).contains(&status) {
        let text = body
            .as_ref()
            .ok()
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .unwrap_or("");
        return Err(map_oauth_token_error(status, text));
    }
    let body = body.map_err(|error| match error {
        oauth::OAuthBodyError::Transport => GmailError::new(
            GmailErrorKind::Unavailable,
            "provider_unavailable",
            "Google OAuth response unavailable",
        ),
        oauth::OAuthBodyError::TooLarge => GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Google OAuth response too large",
        ),
    })?;
    let text = std::str::from_utf8(&body).map_err(|_| {
        GmailError::new(
            GmailErrorKind::InvalidResponse,
            "invalid_response",
            "Malformed Google OAuth token response",
        )
    })?;
    parse_token_response(text)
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
        .form(&oauth::code_token_form(
            &settings.client_id,
            Some(&settings.client_secret),
            redirect_uri,
            code,
            Some(code_verifier),
        ))
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("OAuth token exchange transport error: {}", e.without_url()),
            )
        })?;

    read_token_response(res).await
}

pub async fn refresh_access_token(
    client: &Client,
    settings: &GmailSettings,
    refresh_token: &str,
) -> Result<OAuthTokenResponse, GmailError> {
    let endpoints = settings.endpoints();
    let res = client
        .post(&endpoints.oauth_token_url)
        .form(&oauth::refresh_token_form(
            &settings.client_id,
            Some(&settings.client_secret),
            refresh_token,
        ))
        .send()
        .await
        .map_err(|e| {
            GmailError::new(
                GmailErrorKind::Unavailable,
                "provider_unavailable",
                format!("OAuth refresh transport error: {}", e.without_url()),
            )
        })?;

    read_token_response(res).await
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
            (503, "invalid_grant", false),
            (429, "invalid_grant", false),
            (401, "invalid_grant", false),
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
