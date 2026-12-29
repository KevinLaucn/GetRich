//! Shared authorization intent boundary for optional integrations. Protocol
//! request/response shapes, token exchange and credential binding remain in
//! their provider modules. Gmail retains its account-scoped intent workflow.
use super::{account::require_admin_access_session, apply_api_headers, json_error};
use crate::{
    auth::{read_cookie, resolve_allowed_origin},
    state::AppState,
};
use axum::{
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_db::integration_settings::{
    ConsumedOAuthIntent, INTEGRATION_OAUTH_TTL_SECONDS, OAuthIntentCreated, OAuthIntentStart,
    Provider,
};
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(super) const OAUTH_TTL_SECONDS: i64 = INTEGRATION_OAUTH_TTL_SECONDS;

#[derive(Clone, Copy)]
pub(super) enum OAuthFlow {
    AmazonAds,
    Etsy,
    MetaFacebook,
    MetaInstagram,
    MetaThreads,
}
impl OAuthFlow {
    fn provider(self) -> Provider {
        match self {
            Self::AmazonAds => Provider::AmazonAds,
            Self::Etsy => Provider::Etsy,
            Self::MetaFacebook => Provider::MetaFacebook,
            Self::MetaInstagram => Provider::MetaInstagram,
            Self::MetaThreads => Provider::MetaThreads,
        }
    }
    fn callback_path(self) -> &'static str {
        match self {
            Self::AmazonAds => super::commerce_integrations::AMAZON_ADS_CALLBACK_PATH,
            Self::Etsy => super::commerce_integrations::ETSY_CALLBACK_PATH,
            Self::MetaFacebook => super::meta_auth::META_FB_CALLBACK_PATH,
            Self::MetaInstagram => super::meta_auth::META_IG_CALLBACK_PATH,
            Self::MetaThreads => super::threads::CALLBACK,
        }
    }
}

pub(super) fn new_oauth_state() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn valid_state(value: &str) -> bool {
    value.len() == 43
        && URL_SAFE_NO_PAD
            .decode(value)
            .is_ok_and(|raw| raw.len() == 32 && URL_SAFE_NO_PAD.encode(raw) == value)
}
fn state_digest(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}
fn session_binding(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"getrich-integration-oauth-session-v1\0");
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

fn cookie_name(digest: &str) -> String {
    format!("fcj_oauth_state_{}", &digest[..24])
}
fn state_cookie(flow: OAuthFlow, origin: &str, digest: &str, max_age: i64) -> HeaderValue {
    let value = if max_age > 0 { digest } else { "" };
    let secure = if origin.starts_with("https://") {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!(
        "{}={value}; Path={}; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}",
        cookie_name(digest),
        flow.callback_path()
    ))
    .expect("fixed digest and path cookie")
}
/// The previous commerce cookie cannot correspond to a durable intent after
/// an upgrade. Expire it on the next authorized start, without touching active
/// grants or any new per-intent cookie. Old Meta cookies self-expire in 10m.
pub(super) fn clear_legacy_commerce_cookie(origin: &str) -> HeaderValue {
    let secure = if origin.starts_with("https://") {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!("fcj_commerce_oauth_state=; Path=/api/integrations; HttpOnly; SameSite=Lax; Max-Age=0{secure}"))
        .expect("fixed legacy cookie")
}

fn same_origin_redirect(flow: OAuthFlow, origin: &str, redirect: &str) -> bool {
    reqwest::Url::parse(redirect).is_ok_and(|url| {
        url.origin().ascii_serialization() == origin.trim_end_matches('/')
            && url.path() == flow.callback_path()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

pub(super) struct RegisterOAuthIntent<'a> {
    pub flow: OAuthFlow,
    pub state: &'a str,
    pub revision: Uuid,
    pub origin: &'a str,
    pub redirect_uri: &'a str,
    pub code_verifier: Option<&'a str>,
    pub scopes: &'a [String],
}

pub(super) async fn register_intent(
    state: &AppState,
    headers: &HeaderMap,
    intent: RegisterOAuthIntent<'_>,
) -> Result<HeaderValue, Response> {
    let Some(admin) = state.integrations.as_ref() else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "integration_storage_unavailable",
        ));
    };
    // A consent cookie issued on an alternate origin cannot authorize the
    // configured public callback. Fail before provider navigation, not later.
    if !valid_state(intent.state)
        || !same_origin_redirect(intent.flow, intent.origin, intent.redirect_uri)
    {
        return Err(json_error(StatusCode::CONFLICT, "oauth_origin_mismatch"));
    }
    let token = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(headers));
    require_admin_access_session(state, token.as_deref()).await?;
    let token = token.ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "login_required"))?;
    let digest = state_digest(intent.state);
    match admin
        .store
        .create_integration_oauth_intent(OAuthIntentStart {
            provider: intent.flow.provider(),
            state_digest: &digest,
            session_binding: &session_binding(&token),
            configuration_revision: intent.revision,
            origin: intent.origin,
            redirect_uri: intent.redirect_uri,
            code_verifier: intent.code_verifier,
            scopes: intent.scopes,
        })
        .await
    {
        Ok(OAuthIntentCreated::Created) => Ok(state_cookie(
            intent.flow,
            intent.origin,
            &digest,
            OAUTH_TTL_SECONDS,
        )),
        Ok(OAuthIntentCreated::ConfigurationChanged) => {
            Err(json_error(StatusCode::CONFLICT, "integration_changed"))
        }
        Ok(OAuthIntentCreated::CapacityReached) => Err(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_authorizations",
        )),
        Err(_) => Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "integration_storage_unavailable",
        )),
    }
}

pub(super) enum CallbackFailure {
    FinishInSameOrigin(Response),
    Rejected(&'static str),
}

pub(super) struct OAuthCompletion {
    pub origin: String,
    pub intent: ConsumedOAuthIntent,
    session_token: String,
    clear_cookie: HeaderValue,
}

impl OAuthCompletion {
    /// Remote consent exchange can outlive session revocation or intent expiry.
    /// Recheck the actual initiating browser session after obtaining provider's
    /// write mutex and immediately before CAS persistence.
    pub async fn commit_guard<'a>(
        &self,
        state: &'a AppState,
    ) -> Result<tokio::sync::MutexGuard<'a, ()>, &'static str> {
        let sessions = state.sessions.as_ref().ok_or("login_required")?;
        let guard = sessions.lock_session_mutations().await;
        if self.intent.expires_at <= chrono::Utc::now() {
            return Err("state_expired");
        }
        require_admin_access_session(state, Some(&self.session_token))
            .await
            .map_err(|response| {
                if response.status() == StatusCode::SERVICE_UNAVAILABLE {
                    "storage_unavailable"
                } else {
                    "login_required"
                }
            })?;
        Ok(guard)
    }
    /// Clear only this browser transaction's cookie, never another tab's.
    pub fn finish(&self, mut response: Response) -> Response {
        response
            .headers_mut()
            .append(header::SET_COOKIE, self.clear_cookie.clone());
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        response
    }
}

fn finish_document() -> Response {
    // A cross-site OAuth redirect sends the Lax transaction cookie but not the
    // Strict account cookie. A same-origin document (not another HTTP redirect)
    // changes the navigation context and then exposes the actual current session.
    let nonce = Uuid::new_v4().simple().to_string();
    let document = format!(
        r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>正在完成授权</title><script nonce="{nonce}">const url = new URL(window.location.href); url.searchParams.set('finish', '1'); window.location.replace(url.pathname + url.search);</script><noscript>请返回应用，重新开始授权。</noscript></html>"#
    );
    let mut response = Response::new(axum::body::Body::from(document));
    apply_api_headers(response.headers_mut());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    )).expect("uuid nonce"));
    response
}

pub(super) async fn consume_callback(
    state: &AppState,
    headers: &HeaderMap,
    flow: OAuthFlow,
    raw_state: Option<&str>,
    finish: bool,
) -> Result<OAuthCompletion, CallbackFailure> {
    use CallbackFailure::Rejected;
    let origin =
        resolve_allowed_origin(headers, &state.config).ok_or(Rejected("invalid_origin"))?;
    let raw_state = raw_state
        .filter(|value| valid_state(value))
        .ok_or(Rejected("state_invalid"))?;
    let digest = state_digest(raw_state);
    if read_cookie(headers, &cookie_name(&digest)).as_deref() != Some(digest.as_str()) {
        return Err(Rejected("state_mismatch"));
    }
    let admin = state
        .integrations
        .as_ref()
        .ok_or(Rejected("storage_unavailable"))?;
    let token = state
        .sessions
        .as_ref()
        .and_then(|s| s.read_session_cookie(headers));
    if token.is_none() && !finish {
        return Err(CallbackFailure::FinishInSameOrigin(finish_document()));
    }
    require_admin_access_session(state, token.as_deref())
        .await
        .map_err(|response| {
            Rejected(if response.status() == StatusCode::SERVICE_UNAVAILABLE {
                "storage_unavailable"
            } else {
                "login_required"
            })
        })?;
    let token = token.ok_or(Rejected("login_required"))?;
    let intent = admin
        .store
        .consume_integration_oauth_intent(
            flow.provider(),
            &digest,
            &session_binding(&token),
            &origin,
        )
        .await
        .map_err(|_| Rejected("storage_unavailable"))?
        .ok_or(Rejected("state_expired"))?;
    if !same_origin_redirect(flow, &origin, &intent.redirect_uri) {
        return Err(Rejected("state_invalid"));
    }
    Ok(OAuthCompletion {
        clear_cookie: state_cookie(flow, &origin, &digest, 0),
        origin,
        intent,
        session_token: token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn threads_state_cookie_does_not_authorize_instagram_or_facebook() {
        let origin = "https://example.test";
        let callback = format!("{origin}{}", OAuthFlow::MetaThreads.callback_path());
        assert!(same_origin_redirect(
            OAuthFlow::MetaThreads,
            origin,
            &callback
        ));
        for other in [OAuthFlow::MetaFacebook, OAuthFlow::MetaInstagram] {
            assert!(!same_origin_redirect(other, origin, &callback));
        }
        let cookie = state_cookie(
            OAuthFlow::MetaThreads,
            origin,
            &state_digest(&new_oauth_state()),
            OAUTH_TTL_SECONDS,
        );
        assert!(
            cookie
                .to_str()
                .unwrap()
                .contains("Path=/api/account/integrations/meta/threads/oauth/callback;")
        );
    }

    #[test]
    fn transaction_cookie_isolated_per_tab_and_provider_callback_path() {
        let a = new_oauth_state();
        let b = new_oauth_state();
        assert!(valid_state(&a) && valid_state(&b));
        assert_ne!(
            cookie_name(&state_digest(&a)),
            cookie_name(&state_digest(&b))
        );
        let cookie = state_cookie(
            OAuthFlow::Etsy,
            "https://example.test",
            &state_digest(&a),
            OAUTH_TTL_SECONDS,
        );
        let value = cookie.to_str().unwrap();
        assert!(value.contains("Path=/api/integrations/etsy/callback"));
        assert!(value.contains("HttpOnly; SameSite=Lax; Max-Age=600; Secure"));
        assert!(!valid_state("x"));
        assert!(!same_origin_redirect(
            OAuthFlow::Etsy,
            "https://example.test",
            "https://other.test/api/integrations/etsy/callback"
        ));
        assert!(!same_origin_redirect(
            OAuthFlow::Etsy,
            "https://example.test",
            "https://example.test/api/integrations/amazon-ads/callback"
        ));
        assert_ne!(session_binding("a"), session_binding("b"));
    }
}
