use super::account::{parse_json_body, require_auth_and_origin};
use super::integration_settings::{
    audit_credential_access, changed, invalid, require_admin, require_credential_step_up,
    unavailable,
};
use super::{json_error, json_ok};
use crate::integration_settings::{IntegrationAdministration, VaultwardenUnlockChallenge};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use getrich_core::contracts::{
    ApiErrorResponse, IntegrationCapabilities, IntegrationLifecycleSummary,
    IntegrationToggleRequest, IntegrationToggleResponse, VaultwardenConfigurationResponse,
    VaultwardenPinRequest, VaultwardenTestRequest, VaultwardenTestResponse,
    VaultwardenUnlockRequest, VaultwardenUnlockResponse, VaultwardenUpdateRequest,
};
use getrich_db::integration_settings::{VaultPinResult, VaultwardenWrite};
use getrich_integrations::vaultwarden;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

const DEV_PUBLIC_ORIGIN: &str = "http://127.0.0.1:8222";

fn dev_origin_allowed(state: &AppState) -> bool {
    cfg!(feature = "local-vaultwarden-test")
        && state.config.is_docker()
        && state.config.public_port == 4178
        && state.config.public_origin == "http://localhost:4178"
        && std::env::var("FACAI_VAULTWARDEN_DEV_ORIGIN")
            .ok()
            .as_deref()
            == Some(DEV_PUBLIC_ORIGIN)
}

#[cfg(feature = "local-vaultwarden-test")]
fn isolated_https_cert(state: &AppState) -> Option<String> {
    (state.config.is_docker()
        && state.config.public_port == 49319
        && state.config.public_origin == "http://localhost:49319"
        && !state.config.is_mail_enabled()
        && std::env::var("GETRICH_ISOLATED_TEST_MODE").as_deref() == Ok("1"))
    .then(|| std::env::var("GETRICH_VAULT_FIXTURE_CA").ok())
    .flatten()
}

fn normalize_origin(state: &AppState, raw: &str) -> Result<String, &'static str> {
    #[cfg(feature = "local-vaultwarden-test")]
    if raw.trim().trim_end_matches('/') == "https://127.0.0.1:49318/vault"
        && isolated_https_cert(state).is_some()
    {
        return Ok("https://127.0.0.1:49318/vault".into());
    }

    if raw.trim().strip_suffix('/').unwrap_or(raw.trim()) == DEV_PUBLIC_ORIGIN
        && dev_origin_allowed(state)
    {
        return Ok(DEV_PUBLIC_ORIGIN.into());
    }
    vaultwarden::normalize_base(raw)
        .map(|(origin, _)| origin)
        .map_err(|error| error.code())
}

async fn verify_origin(
    state: &AppState,
    raw: &str,
) -> Result<VaultwardenTestResponse, &'static str> {
    let origin = normalize_origin(state, raw)?;
    #[cfg(feature = "local-vaultwarden-test")]
    if origin == "https://127.0.0.1:49318/vault" {
        let ca = isolated_https_cert(state).ok_or("vaultwarden_unavailable")?;
        return vaultwarden::verify_isolated_https_fixture(std::path::Path::new(&ca)).await;
    }

    #[cfg(feature = "local-vaultwarden-test")]
    if origin == DEV_PUBLIC_ORIGIN && dev_origin_allowed(state) {
        return vaultwarden::verify_local_development().await;
    }
    vaultwarden::verify(&origin).await
}

pub(crate) async fn active_vaultwarden_origin(
    state: &AppState,
    headers: &HeaderMap,
) -> Option<String> {
    // Older desktop versions strictly reject unknown session fields.
    if headers
        .get("x-getrich-vaultwarden")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        return None;
    }
    let origin = state
        .integrations
        .as_ref()?
        .vaultwarden_origin
        .borrow()
        .clone()?;
    // A development-only address restored from a database must never activate in production.
    normalize_origin(state, &origin)
        .ok()
        .filter(|normalized| normalized == &origin)
}

async fn owner_session<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    method: &str,
    uri: &Uri,
) -> Result<(&'a IntegrationAdministration, String, [u8; 32]), Response> {
    let (origin, session, token, _) = require_auth_and_origin(state, headers, method, uri).await?;
    if !state
        .sessions
        .as_ref()
        .is_some_and(|sessions| sessions.is_super_admin(&session.email))
    {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    let trusted = reqwest::Url::parse(&origin).is_ok_and(|url| {
        url.scheme() == "https"
            || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
    });
    if !trusted {
        return Err(json_error(StatusCode::FORBIDDEN, "request_not_allowed"));
    }
    let admin = state.integrations.as_ref().ok_or_else(unavailable)?;
    let digest: [u8; 32] = Sha256::digest(
        token
            .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "login_required"))?
            .as_bytes(),
    )
    .into();
    Ok((admin, session.email.trim().to_lowercase(), digest))
}

fn normalized_email(raw: &str) -> Option<String> {
    let email = raw.trim().to_lowercase();
    let (local, domain) = email.split_once('@')?;
    (!local.is_empty()
        && !domain.is_empty()
        && !email.chars().any(|c| c.is_whitespace() || c.is_control())
        && !domain.contains('@')
        && email.len() <= 254)
        .then_some(email)
}

#[utoipa::path(get, path="/api/account/integrations/vaultwarden", operation_id="vaultwardenConfigGet",
    responses((status=200, body=VaultwardenConfigurationResponse), (status=401, body=ApiErrorResponse), (status=403, body=ApiErrorResponse), (status=503, body=ApiErrorResponse)))]
pub async fn get_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let (admin, owner, _) = match owner_session(&state, &headers, "GET", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    match admin.store.read_vaultwarden_for_owner(Some(&owner)).await {
        Ok(config) => json_ok(StatusCode::OK, &config),
        Err(_) => unavailable(),
    }
}

#[utoipa::path(put, path="/api/account/integrations/vaultwarden", operation_id="vaultwardenConfigUpdate",
    request_body=VaultwardenUpdateRequest, responses((status=200, body=VaultwardenConfigurationResponse), (status=400, body=ApiErrorResponse),(status=401, body=ApiErrorResponse),(status=403, body=ApiErrorResponse),(status=409, body=ApiErrorResponse),(status=502,body=ApiErrorResponse),(status=503,body=ApiErrorResponse)))]
pub async fn put_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, owner, _) = match owner_session(&state, &headers, "PUT", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(req) = parse_json_body::<VaultwardenUpdateRequest>(&headers, &body, 16384) else {
        return invalid();
    };
    let expected = match req.revision.as_deref().map(Uuid::parse_str).transpose() {
        Ok(v) => v,
        Err(_) => return invalid(),
    };
    let origin = match normalize_origin(&state, &req.origin) {
        Ok(v) => v,
        Err(e) => return probe_error(e),
    };
    let current = match admin.store.read_vaultwarden_for_owner(Some(&owner)).await {
        Ok(v) => v,
        Err(_) => return unavailable(),
    };
    if current.revision != req.revision {
        return changed();
    }
    let password = req.master_password.as_deref().filter(|p| !p.is_empty());
    if password.is_some()
        && headers
            .get("x-getrich-vault-unlock")
            .and_then(|v| v.to_str().ok())
            != Some("1")
    {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }

    let vault_email = match req.vault_email.as_deref() {
        Some(raw) => match normalized_email(raw) {
            Some(email) => Some(email),
            None => return invalid(),
        },
        None => {
            if current.origin.as_deref() == Some(&origin) {
                current.vault_email.clone()
            } else {
                None
            }
        }
    };
    if password.is_some_and(|p| p.len() > 4096)
        || password.is_some()
            && (vault_email.is_none() || !req.enabled || !origin.starts_with("https://"))
    {
        return invalid();
    }
    // Initial PIN enrollment can only accompany the very password supplied
    // explicitly in this request, never unlock or inherit an unknown secret.
    if req
        .pin
        .as_deref()
        .is_some_and(|pin| !valid_pin(pin) || password.is_none())
    {
        return invalid();
    }
    // Never carry an existing secret to a changed endpoint or vault account.
    if req.vault_email.is_some()
        && password.is_none()
        && (current.origin.as_deref() != Some(&origin)
            || current.vault_email != vault_email
            || !current.has_password)
    {
        return json_error(StatusCode::BAD_REQUEST, "vaultwarden_credentials_required");
    }
    if current.has_password
        && req.enabled
        && password.is_none()
        && (current.origin.as_deref() != Some(&origin) || current.vault_email != vault_email)
    {
        return json_error(StatusCode::BAD_REQUEST, "vaultwarden_credentials_required");
    }
    // Disabling never calls upstream, including if its server is down.
    let version = if req.enabled {
        match verify_origin(&state, &origin).await {
            Ok(v) => Some(v.version),
            Err(e) => return probe_error(e),
        }
    } else if current.origin.as_deref() == Some(&origin) {
        current.verified_version.clone()
    } else {
        None
    };
    let _write_guard = admin.vaultwarden_write.lock().await;
    let Some(sessions) = state.sessions.as_ref() else {
        return unavailable();
    };
    let _session_guard = sessions.lock_session_mutations().await;
    if let Err(e) = owner_session(&state, &headers, "PUT", &uri).await {
        return e;
    }
    match admin
        .store
        .write_vaultwarden(VaultwardenWrite {
            expected,
            origin: &origin,
            enabled: req.enabled,
            verified_version: version.as_deref(),
            owner: &owner,
            vault_email: vault_email.as_deref(),
            master_password: password,
            pin: req.pin.as_deref(),
        })
        .await
    {
        Ok(Some(revision)) => {
            admin.vaultwarden_unlock.lock().await.clear();
            admin
                .vaultwarden_origin
                .send_replace(req.enabled.then(|| origin.clone()));
            let has_password = password.is_some()
                || current.has_password
                    && current.origin.as_deref() == Some(&origin)
                    && current.vault_email == vault_email;
            json_ok(
                StatusCode::OK,
                &VaultwardenConfigurationResponse {
                    revision: Some(revision.to_string()),
                    origin: Some(origin),
                    enabled: req.enabled,
                    verified_version: version,
                    vault_email: if has_password { vault_email } else { None },
                    has_password,
                    has_pin: req.pin.is_some(),
                },
            )
        }
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

pub(super) fn lifecycle_summary(
    config: &VaultwardenConfigurationResponse,
) -> IntegrationLifecycleSummary {
    let configured = config.revision.is_some() && config.origin.is_some();
    let (health, runtime_state) = if !configured {
        ("not_connected", "unconfigured")
    } else if !config.enabled {
        ("disabled", "paused")
    } else if config.verified_version.is_some() {
        ("healthy", "active")
    } else {
        ("unverified", "active")
    };
    IntegrationLifecycleSummary {
        provider_id: "vaultwarden".into(),
        enabled: configured && config.enabled,
        configured,
        health: health.into(),
        runtime_state: runtime_state.into(),
        connected_accounts: None,
        last_checked_at: None,
        updated_at: None,
        revision: config.revision.clone(),
        capabilities: IntegrationCapabilities {
            can_configure: true,
            can_toggle: configured,
            can_authorize: false,
            can_sync: false,
            can_webhook: false,
            can_health_check: true,
        },
    }
}

pub(super) async fn toggle_enabled(
    state: &AppState,
    headers: &HeaderMap,
    uri: &Uri,
    req: IntegrationToggleRequest,
) -> Response {
    let (admin, _, _) = match owner_session(state, headers, "PATCH", uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mut config = match admin.store.read_vaultwarden().await {
        Ok(v) => v,
        Err(_) => return unavailable(),
    };
    let Some(origin) = config.origin.clone() else {
        return json_error(StatusCode::CONFLICT, "integration_not_configured");
    };
    let Some(expected) = req
        .revision
        .as_deref()
        .and_then(|r| Uuid::parse_str(r).ok())
    else {
        return changed();
    };
    if config.revision.as_deref() != req.revision.as_deref() {
        return changed();
    }
    // Disabling does not require the remote service to be reachable. Enabling
    // revalidates the exact saved endpoint and retains credentials on failure.
    let version = if req.enabled {
        match verify_origin(state, &origin).await {
            Ok(v) => Some(v.version),
            Err(e) => return probe_error(e),
        }
    } else {
        config.verified_version.clone()
    };
    let _guard = admin.vaultwarden_write.lock().await;
    match admin
        .store
        .set_vaultwarden_enabled(expected, req.enabled, version.as_deref())
        .await
    {
        Ok(Some(revision)) => {
            admin.vaultwarden_unlock.lock().await.clear();
            admin
                .vaultwarden_origin
                .send_replace(req.enabled.then_some(origin));
            config.revision = Some(revision.to_string());
            config.enabled = req.enabled;
            config.verified_version = version;
            json_ok(
                StatusCode::OK,
                &IntegrationToggleResponse {
                    integration: lifecycle_summary(&config),
                },
            )
        }
        Ok(None) => changed(),
        Err(_) => unavailable(),
    }
}

fn probe_error(code: &'static str) -> Response {
    let status = match code {
        "invalid_url" | "forbidden_outbound_target" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    json_error(status, code)
}

#[utoipa::path(post,path="/api/account/integrations/vaultwarden/test",operation_id="vaultwardenConfigTest",request_body=VaultwardenTestRequest,
    responses((status=200,body=VaultwardenTestResponse),(status=400,body=ApiErrorResponse),(status=401,body=ApiErrorResponse),(status=403,body=ApiErrorResponse),(status=502,body=ApiErrorResponse),(status=503,body=ApiErrorResponse)))]
pub async fn test_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if let Err(e) = require_admin(&state, &headers, "POST", &uri).await {
        return e;
    }
    let Ok(req) = parse_json_body::<VaultwardenTestRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    match verify_origin(&state, &req.origin).await {
        Ok(v) => json_ok(StatusCode::OK, &v),
        Err(e) => probe_error(e),
    }
}

/// One-use, short-lived nonce binds release to authenticated session, owner and
/// committed connection revision. The request is POST and never query/URL encoded.
fn valid_pin(pin: &str) -> bool {
    pin.len() == 6 && pin.bytes().all(|b| b.is_ascii_digit())
}

#[utoipa::path(post,path="/api/account/integrations/vaultwarden/pin",operation_id="vaultwardenPinUpdate",
    request_body=VaultwardenPinRequest, responses((status=200,body=VaultwardenConfigurationResponse),(status=400,body=ApiErrorResponse),(status=401,body=ApiErrorResponse),(status=403,body=ApiErrorResponse),(status=409,body=ApiErrorResponse),(status=429,body=ApiErrorResponse),(status=503,body=ApiErrorResponse)))]
pub async fn update_pin(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, owner, session_digest) = match owner_session(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    if headers
        .get("x-getrich-vault-unlock")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Ok(req) = parse_json_body::<VaultwardenPinRequest>(&headers, &body, 16384) else {
        return invalid();
    };
    let (Ok(revision), Ok(nonce), Ok(origin), Some(email)) = (
        Uuid::parse_str(&req.revision),
        Uuid::parse_str(&req.challenge),
        normalize_origin(&state, &req.origin),
        normalized_email(&req.vault_email),
    ) else {
        return invalid();
    };
    if !valid_pin(&req.pin)
        || req.master_password.is_empty()
        || req.master_password.len() > 4096
        || !origin.starts_with("https://")
    {
        return invalid();
    }
    let _guard = admin.vaultwarden_write.lock().await;
    let mut challenges = admin.vaultwarden_unlock.lock().await;
    if !challenges.get(&session_digest).is_some_and(|challenge| {
        challenge.nonce == nonce
            && challenge.revision == revision
            && challenge.expires > std::time::Instant::now()
    }) {
        return changed();
    }
    challenges.remove(&session_digest);
    drop(challenges);
    let Some(sessions) = state.sessions.as_ref() else {
        return unavailable();
    };
    let _session_guard = sessions.lock_session_mutations().await;
    if let Err(e) = owner_session(&state, &headers, "POST", &uri).await {
        return e;
    }
    let result = match admin
        .store
        .recover_vault_pin(
            revision,
            &owner,
            &origin,
            &email,
            &req.master_password,
            &req.pin,
        )
        .await
    {
        Ok(result) => result,
        Err(_) => return unavailable(),
    };
    let outcome = match result {
        VaultPinResult::Verified => "configuration_authorized",
        VaultPinResult::Changed => return changed(),
        VaultPinResult::Invalid => "verification_failed",
        VaultPinResult::Locked => "rate_limited",
    };
    if result == VaultPinResult::Verified {
        admin.vaultwarden_unlock.lock().await.clear();
    }
    if let Err(e) = audit_credential_access(
        admin,
        &owner,
        "vaultwarden",
        "unlock_pin",
        revision,
        outcome,
    )
    .await
    {
        return e;
    }
    match result {
        VaultPinResult::Verified => {
            match admin.store.read_vaultwarden_for_owner(Some(&owner)).await {
                Ok(config) => json_ok(StatusCode::OK, &config),
                Err(_) => unavailable(),
            }
        }
        VaultPinResult::Invalid => {
            json_error(StatusCode::FORBIDDEN, "vault_master_password_invalid")
        }
        VaultPinResult::Locked => super::json_error_retry_after(
            StatusCode::TOO_MANY_REQUESTS,
            "vault_pin_recovery_rate_limited",
            900,
        ),
        VaultPinResult::Changed => changed(),
    }
}

#[utoipa::path(post,path="/api/account/integrations/vaultwarden/unlock",operation_id="vaultwardenUnlock",
request_body=VaultwardenUnlockRequest,responses((status=200,body=VaultwardenUnlockResponse),(status=400,body=ApiErrorResponse),(status=401,body=ApiErrorResponse),(status=403,body=ApiErrorResponse),(status=404,body=ApiErrorResponse),(status=409,body=ApiErrorResponse),(status=429,body=ApiErrorResponse),(status=503,body=ApiErrorResponse)))]
pub async fn unlock_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    let (admin, owner, session_digest) = match owner_session(&state, &headers, "POST", &uri).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    if headers
        .get("x-getrich-vault-unlock")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        return json_error(StatusCode::FORBIDDEN, "request_not_allowed");
    }
    let Ok(req) = parse_json_body::<VaultwardenUnlockRequest>(&headers, &body, 4096) else {
        return invalid();
    };
    let Ok(origin) = normalize_origin(&state, &req.origin) else {
        return invalid();
    };
    if !origin.starts_with("https://") {
        return invalid();
    }
    let _guard = admin.vaultwarden_write.lock().await;
    let config = match admin.store.read_vaultwarden_for_owner(Some(&owner)).await {
        Ok(v) => v,
        Err(_) => return unavailable(),
    };
    if !config.enabled || !config.has_password || config.origin.as_deref() != Some(&origin) {
        return json_error(StatusCode::NOT_FOUND, "vaultwarden_credentials_missing");
    }
    let Some(revision) = config
        .revision
        .as_deref()
        .and_then(|r| Uuid::parse_str(r).ok())
    else {
        return unavailable();
    };
    let mut slot = admin.vaultwarden_unlock.lock().await;
    if let Some(raw) = req.challenge.as_deref() {
        let Ok(nonce) = Uuid::parse_str(raw) else {
            return invalid();
        };
        let valid = slot.get(&session_digest).is_some_and(|c| {
            c.nonce == nonce
                && c.session_digest == session_digest
                && c.revision == revision
                && c.expires > std::time::Instant::now()
        });
        if !valid {
            return changed();
        }
        // Consume every PIN challenge before trying it, including failures.
        // Existing password fallback retains its established retry semantics.
        if req.pin.is_some() && req.account_password.is_some() {
            return invalid();
        }
        let (actor, _release_guard) = if let Some(pin) = req.pin.as_deref() {
            let pin_generation = slot.get(&session_digest).and_then(|c| c.pin_generation);
            slot.remove(&session_digest);
            drop(slot);
            let Some(pin_generation) = pin_generation else {
                return changed();
            };
            if !valid_pin(pin) {
                return invalid();
            }
            let result = match admin
                .store
                .verify_vault_pin(revision, &owner, pin_generation, pin)
                .await
            {
                Ok(result) => result,
                Err(_) => return unavailable(),
            };
            match result {
                VaultPinResult::Verified => (owner.clone(), _guard),
                VaultPinResult::Changed => return changed(),
                VaultPinResult::Invalid | VaultPinResult::Locked => {
                    let locked = result == VaultPinResult::Locked;
                    if let Err(error) = audit_credential_access(
                        admin,
                        &owner,
                        "vaultwarden",
                        "unlock_pin",
                        revision,
                        if locked {
                            "rate_limited"
                        } else {
                            "verification_failed"
                        },
                    )
                    .await
                    {
                        return error;
                    }
                    return json_error(
                        if locked {
                            StatusCode::TOO_MANY_REQUESTS
                        } else {
                            StatusCode::FORBIDDEN
                        },
                        if locked {
                            "vault_pin_locked"
                        } else {
                            "vault_pin_invalid"
                        },
                    );
                }
            }
        } else {
            // Password verification is expensive; release both locks before checking.
            drop(slot);
            drop(_guard);
            let actor = match require_credential_step_up(
                &state,
                &headers,
                &uri,
                req.account_password.as_deref(),
                "vaultwarden",
                "master_password",
                revision,
            )
            .await
            {
                Ok(actor) => actor,
                Err(error) => return error,
            };
            let _guard = admin.vaultwarden_write.lock().await;
            let mut slot = admin.vaultwarden_unlock.lock().await;
            if !slot.get(&session_digest).is_some_and(|c| {
                c.nonce == nonce
                    && c.session_digest == session_digest
                    && c.revision == revision
                    && c.expires > std::time::Instant::now()
            }) {
                return changed();
            }
            slot.remove(&session_digest);
            drop(slot);
            (actor, _guard)
        };
        match admin
            .store
            .read_vaultwarden_password(revision, &owner, &origin)
            .await
        {
            Ok(Some((email, password))) => {
                if let Err(error) = owner_session(&state, &headers, "POST", &uri).await {
                    return error;
                }
                if let Err(error) = audit_credential_access(
                    admin,
                    &actor,
                    "vaultwarden",
                    "master_password",
                    revision,
                    "released",
                )
                .await
                {
                    return error;
                }
                if let Err(error) = owner_session(&state, &headers, "POST", &uri).await {
                    return error;
                }
                json_ok(
                    StatusCode::OK,
                    &VaultwardenUnlockResponse {
                        challenge: None,
                        email: Some(email),
                        master_password: Some(password),
                    },
                )
            }
            Ok(None) => changed(),
            Err(_) => unavailable(),
        }
    } else {
        if req.pin.is_some() || req.account_password.is_some() {
            return invalid();
        }
        let pin_generation = match admin.store.vault_pin_generation(revision, &owner).await {
            Ok(generation) => generation,
            Err(_) => return unavailable(),
        };
        let nonce = Uuid::new_v4();
        // Independent device sessions must not invalidate each other's challenge.
        slot.retain(|_, challenge| challenge.expires > std::time::Instant::now());
        if slot.len() >= 64 && !slot.contains_key(&session_digest) {
            return json_error(StatusCode::TOO_MANY_REQUESTS, "too_many_attempts");
        }
        slot.insert(
            session_digest,
            VaultwardenUnlockChallenge {
                nonce,
                session_digest,
                revision,
                pin_generation,
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        json_ok(
            StatusCode::OK,
            &VaultwardenUnlockResponse {
                challenge: Some(nonce.to_string()),
                email: None,
                master_password: None,
            },
        )
    }
}
