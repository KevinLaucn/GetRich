//! The Threads app has its own OAuth credentials and account IDs. No Page/IG grants.
use crate::{
    meta::{
        client::{MetaGraphErrorEnvelope, map_meta_error, transport_failure, valid_meta_peer_id},
        report_oauth_failure,
    },
    oauth,
};
use chrono::{DateTime, TimeDelta, Utc};
use getrich_core::chat::ChatCoreError;
use reqwest::{Client, RequestBuilder};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

pub const SCOPE: &str = "threads_basic";
const GRAPH: &str = "https://graph.threads.com";
const AUTHORIZE: &str = "https://threads.com/oauth/authorize";

pub fn authorization_url(app_id: &str, redirect: &str, state: &str) -> String {
    oauth::authorization_url(AUTHORIZE, app_id, redirect, state, SCOPE, None, &[])
        .expect("fixed Threads authorization endpoint")
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Unauthorized,
    InsufficientPermissions,
    Unavailable,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExchangeError {
    Code,
    LongLived,
    Profile,
}

// Numeric IDs in the token response can exceed JS's precise integer range.
#[derive(Deserialize)]
struct ShortToken {
    access_token: String,
    user_id: u64,
}

#[derive(Deserialize)]
struct LongToken {
    access_token: String,
    expires_in: i64,
}

#[derive(Deserialize)]
struct Profile {
    id: String,
    username: String,
}

/// Serialized only as part of encrypted integration settings.
#[derive(Serialize, Deserialize)]
pub struct Grant {
    access_token: String,
    user_id: String,
    pub username: String,
    issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    checked_at: DateTime<Utc>,
}

impl Grant {
    fn should_refresh(&self, now: DateTime<Utc>) -> bool {
        now < self.expires_at
            && now - self.issued_at >= TimeDelta::days(1)
            && self.expires_at - now <= TimeDelta::days(7)
    }

    pub fn check_due(&self, now: DateTime<Utc>) -> bool {
        // Retire an expired encrypted token locally, without sending it to Graph.
        now >= self.expires_at || now - self.checked_at >= TimeDelta::hours(6)
    }
}

async fn request<T: DeserializeOwned>(
    step: &'static str,
    request: RequestBuilder,
) -> Result<T, Error> {
    let response = request.send().await.map_err(|err| {
        report_oauth_failure("threads", step, transport_failure(err), None, None);
        Error::Unavailable
    })?;
    let status = response.status();
    let fail = |category| {
        report_oauth_failure("threads", step, category, Some(status.as_u16()), None);
        Error::Unavailable
    };
    let body = oauth::read_oauth_body(response).await.map_err(|err| {
        fail(match err {
            oauth::OAuthBodyError::TooLarge => "response_too_large",
            oauth::OAuthBodyError::Transport => "transport",
        })
    })?;
    if !status.is_success() {
        // Never include provider responses or token endpoint URLs in errors.
        let detail = serde_json::from_slice::<MetaGraphErrorEnvelope>(&body)
            .ok()
            .map(|e| e.error);
        report_oauth_failure(
            "threads",
            step,
            if detail.is_some() {
                "provider_error"
            } else {
                "invalid_response"
            },
            Some(status.as_u16()),
            detail.as_ref(),
        );
        return Err(match map_meta_error(status.as_u16(), detail) {
            ChatCoreError::Unauthorized => Error::Unauthorized,
            ChatCoreError::PermissionDenied => Error::InsufficientPermissions,
            _ => Error::Unavailable,
        });
    }
    serde_json::from_slice(&body).map_err(|_| fail("invalid_response"))
}

async fn profile(http: &Client, base: &str, token: &str, expected: &str) -> Result<String, Error> {
    let profile: Profile = request(
        "profile",
        http.get(format!("{base}/v1.0/me"))
            .bearer_auth(token)
            .query(&[("fields", "id,username")]),
    )
    .await?;
    // A partial Graph profile must not revoke a previously verified grant.
    if !valid_meta_peer_id(&profile.id)
        || (profile.id == expected && profile.username.trim().is_empty())
    {
        report_oauth_failure("threads", "profile", "invalid_response", None, None);
        return Err(Error::Unavailable);
    }
    if profile.id != expected {
        report_oauth_failure("threads", "profile", "invalid_identity", None, None);
        return Err(Error::Unauthorized);
    }
    Ok(profile.username)
}

async fn long_token(
    step: &'static str,
    request_builder: RequestBuilder,
) -> Result<LongToken, Error> {
    let token: LongToken = request(step, request_builder).await?;
    if token.access_token.trim().is_empty() || !(1..=60 * 86400).contains(&token.expires_in) {
        report_oauth_failure("threads", step, "invalid_token_response", None, None);
        return Err(Error::Unavailable);
    }
    Ok(token)
}

async fn verify(
    http: &Client,
    base: &str,
    token: LongToken,
    user_id: String,
    now: DateTime<Utc>,
) -> Result<Grant, Error> {
    let username = profile(http, base, &token.access_token, &user_id).await?;
    Ok(Grant {
        access_token: token.access_token,
        user_id,
        username,
        issued_at: now,
        expires_at: now + TimeDelta::seconds(token.expires_in),
        checked_at: now,
    })
}

pub async fn exchange(
    http: &Client,
    app_id: &str,
    secret: &str,
    redirect: &str,
    code: &str,
) -> Result<Grant, ExchangeError> {
    exchange_at(http, GRAPH, app_id, secret, redirect, code).await
}

pub(crate) async fn exchange_at(
    http: &Client,
    base: &str,
    app_id: &str,
    secret: &str,
    redirect: &str,
    code: &str,
) -> Result<Grant, ExchangeError> {
    let short: ShortToken = request(
        "code_exchange",
        http.post(format!("{base}/oauth/access_token"))
            .form(&oauth::code_token_form(
                app_id,
                Some(secret),
                redirect,
                code,
                None,
            )),
    )
    .await
    .map_err(|_| ExchangeError::Code)?;
    if short.user_id == 0 || short.access_token.trim().is_empty() {
        report_oauth_failure(
            "threads",
            "code_exchange",
            "invalid_token_response",
            None,
            None,
        );
        return Err(ExchangeError::Code);
    }
    let now = Utc::now();
    let long = long_token(
        "long_lived_exchange",
        http.get(format!("{base}/access_token")).query(&[
            ("grant_type", "th_exchange_token"),
            ("client_secret", secret),
            ("access_token", short.access_token.as_str()),
        ]),
    )
    .await
    .map_err(|_| ExchangeError::LongLived)?;
    verify(http, base, long, short.user_id.to_string(), now)
        .await
        .map_err(|_| ExchangeError::Profile)
}

pub async fn check(http: &Client, grant: &mut Grant) -> Result<(), Error> {
    check_at(http, GRAPH, grant, Utc::now()).await
}

async fn check_at(
    http: &Client,
    base: &str,
    grant: &mut Grant,
    now: DateTime<Utc>,
) -> Result<(), Error> {
    if grant.expires_at <= now {
        return Err(Error::Unauthorized);
    }
    if grant.should_refresh(now) {
        let long = long_token(
            "refresh",
            http.get(format!("{base}/refresh_access_token")).query(&[
                ("grant_type", "th_refresh_token"),
                ("access_token", grant.access_token.as_str()),
            ]),
        )
        .await?;
        *grant = verify(http, base, long, grant.user_id.clone(), now).await?;
    } else {
        grant.username = profile(http, base, &grant.access_token, &grant.user_id).await?;
        grant.checked_at = now;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn login_requests_only_basic_access() {
        let url = reqwest::Url::parse(&authorization_url(
            "123",
            "https://example.test/threads",
            "s",
        ))
        .unwrap();
        assert_eq!(url.host_str(), Some("threads.com"));
        assert_eq!(url.path(), "/oauth/authorize");
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["scope"], "threads_basic");
        assert_eq!(params["state"], "s");
        assert_eq!(params["response_type"], "code");
        assert!(!params.contains_key("config_id"));
    }

    #[tokio::test]
    async fn exchange_refresh_and_reject_foreign_account() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for (prefix, required, body) in [
                (
                    "POST /oauth/access_token ",
                    "grant_type=authorization_code",
                    r#"{"access_token":"short","user_id":17841405793187218}"#,
                ),
                (
                    "GET /access_token?",
                    "grant_type=th_exchange_token",
                    r#"{"access_token":"long","expires_in":5183944}"#,
                ),
                (
                    "GET /v1.0/me?",
                    "authorization: Bearer long",
                    r#"{"id":"17841405793187218","username":"tester"}"#,
                ),
                (
                    "GET /refresh_access_token?",
                    "grant_type=th_refresh_token",
                    r#"{"access_token":"renewed","expires_in":5183944}"#,
                ),
                (
                    "GET /v1.0/me?",
                    "authorization: Bearer renewed",
                    r#"{"id":"17841405793187218","username":"renamed"}"#,
                ),
                (
                    "GET /v1.0/me?",
                    "authorization: Bearer renewed",
                    r#"{"id":"17841405793187218","username":" "}"#,
                ),
                (
                    "GET /v1.0/me?",
                    "authorization: Bearer renewed",
                    r#"{"id":"","username":"tester"}"#,
                ),
                (
                    "GET /v1.0/me?",
                    "authorization: Bearer renewed",
                    r#"{"id":"42","username":"other"}"#,
                ),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !String::from_utf8_lossy(&request).contains(required) {
                    assert!(
                        request.len() < 8192 && socket.read_buf(&mut request).await.unwrap() > 0
                    );
                }
                assert!(request.starts_with(prefix.as_bytes()));
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let http = crate::http_client_builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .unwrap();
        let mut grant = exchange_at(
            &http,
            &base,
            "123",
            "fixture",
            "https://example.test/threads",
            "code",
        )
        .await
        .unwrap();
        assert_eq!(grant.user_id, "17841405793187218");
        assert!(!grant.should_refresh(grant.issued_at));
        assert!(!grant.should_refresh(grant.expires_at));
        assert!(grant.check_due(grant.expires_at));
        let expiry = grant.expires_at;
        assert_eq!(
            check_at(&http, &base, &mut grant, expiry).await,
            Err(Error::Unauthorized)
        );
        grant.expires_at = grant.issued_at + TimeDelta::days(2);
        assert!(!grant.should_refresh(grant.issued_at + TimeDelta::hours(23)));
        assert!(grant.should_refresh(grant.issued_at + TimeDelta::days(1)));
        grant.expires_at = expiry;
        let due = grant.expires_at - TimeDelta::days(3);
        check_at(&http, &base, &mut grant, due).await.unwrap();
        assert_eq!(grant.username, "renamed");
        for _ in 0..2 {
            assert_eq!(
                check_at(&http, &base, &mut grant, due + TimeDelta::minutes(1)).await,
                Err(Error::Unavailable)
            );
            assert_eq!(grant.username, "renamed");
            assert_eq!(grant.checked_at, due);
        }
        assert_eq!(
            check_at(&http, &base, &mut grant, due).await,
            Err(Error::Unauthorized)
        );
        assert_eq!(grant.username, "renamed");
        task.await.unwrap();
    }
}
