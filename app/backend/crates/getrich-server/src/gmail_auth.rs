use std::collections::HashMap;
use std::sync::{Arc, Weak};
use tokio::sync::{Mutex, OwnedMutexGuard, watch};
use uuid::Uuid;

use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore, StoredGmailCredentials};
use getrich_integrations::gmail::types::{GmailError, GmailErrorKind, GmailSettings};
use getrich_integrations::gmail::{GmailClient, refresh_access_token};

use crate::integration_settings::SavedGmailSettings;

/// Per-account single-flight OAuth token manager.
/// Guarantees concurrent requests for the same mailbox share one refresh call,
/// supports refresh token rotation, and atomically persists via `token_version` CAS.
type AccountLockMap = Arc<Mutex<HashMap<(Uuid, Uuid), Weak<Mutex<()>>>>>;

#[derive(Clone, Default)]
pub struct GmailTokenManager {
    locks: AccountLockMap,
    configuration: Option<watch::Receiver<Option<SavedGmailSettings>>>,
}

impl GmailTokenManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_configuration(
        configuration: Option<watch::Receiver<Option<SavedGmailSettings>>>,
    ) -> Self {
        Self {
            configuration,
            ..Self::default()
        }
    }

    pub(crate) fn ensure_current_configuration(
        &self,
        settings: &GmailSettings,
    ) -> Result<(), GmailError> {
        if self.configuration.as_ref().is_some_and(|configuration| {
            !configuration.borrow().as_ref().is_some_and(|current| {
                current.enabled
                    && current.client_id == settings.client_id
                    && current.client_secret == settings.client_secret
            })
        }) {
            return Err(stale_credentials_error());
        }
        Ok(())
    }

    /// Serialize local credential deletion with any in-flight token refresh, so
    /// disconnect can use an exact credential-version fence and avoid resurrection.
    pub async fn lock_account_lifecycle(
        &self,
        workspace_id: Uuid,
        account_id: Uuid,
    ) -> OwnedMutexGuard<()> {
        self.account_lock(workspace_id, account_id)
            .await
            .lock_owned()
            .await
    }

    async fn account_lock(&self, workspace_id: Uuid, account_id: Uuid) -> Arc<Mutex<()>> {
        let mut entries = self.locks.lock().await;
        // A waiter, owned lifecycle guard or in-flight refresh owns an Arc.
        // Remove only idle Weak entries while holding the map lock, so neither
        // a queued waiter nor a concurrent caller can get a second mutex.
        entries.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = entries
            .get(&(workspace_id, account_id))
            .and_then(Weak::upgrade)
        {
            return existing;
        }
        let created = Arc::new(Mutex::new(()));
        entries.insert((workspace_id, account_id), Arc::downgrade(&created));
        created
    }

    /// Returns a valid access token for `(workspace_id, account_id)`, refreshing
    /// via Google OAuth if expired or within 60 seconds of expiration.
    pub async fn get_valid_access_token(
        &self,
        store: &PostgresGmailStore,
        client: &GmailClient,
        settings: &GmailSettings,
        workspace_id: Uuid,
        account_id: Uuid,
        force_refresh: bool,
    ) -> Result<String, GmailError> {
        Ok(self
            .get_valid_credentials(
                store,
                client,
                settings,
                workspace_id,
                account_id,
                force_refresh,
            )
            .await?
            .tokens
            .access_token)
    }

    /// Returns the exact authorization/version used by the outbound request.
    /// A later 401 may revoke only that snapshot, never a re-authorized identity.
    pub async fn get_valid_credentials(
        &self,
        store: &PostgresGmailStore,
        client: &GmailClient,
        settings: &GmailSettings,
        workspace_id: Uuid,
        account_id: Uuid,
        force_refresh: bool,
    ) -> Result<StoredGmailCredentials, GmailError> {
        self.get_valid_credentials_inner(
            store,
            client,
            settings,
            workspace_id,
            account_id,
            force_refresh,
            None,
        )
        .await
    }

    /// An access token can expire during a long read. Only refresh the
    /// authorization that actually received the 401; never revoke from the
    /// read response itself or attempt to refresh a superseded authorization.
    pub async fn refresh_after_unauthorized(
        &self,
        store: &PostgresGmailStore,
        client: &GmailClient,
        settings: &GmailSettings,
        failed: &StoredGmailCredentials,
    ) -> Result<StoredGmailCredentials, GmailError> {
        self.get_valid_credentials_inner(
            store,
            client,
            settings,
            failed.workspace_id,
            failed.account_id,
            true,
            Some(failed),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn get_valid_credentials_inner(
        &self,
        store: &PostgresGmailStore,
        client: &GmailClient,
        settings: &GmailSettings,
        workspace_id: Uuid,
        account_id: Uuid,
        force_refresh: bool,
        failed: Option<&StoredGmailCredentials>,
    ) -> Result<StoredGmailCredentials, GmailError> {
        self.ensure_current_configuration(settings)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let creds = store
            .read_credentials(workspace_id, account_id)
            .await
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::Unavailable,
                    "database_unavailable",
                    "Failed to read Gmail credentials",
                )
            })?
            .ok_or_else(|| {
                GmailError::new(
                    GmailErrorKind::AuthRevoked,
                    "mail_not_connected",
                    "Gmail credentials not found for mailbox",
                )
            })?;

        self.ensure_current_configuration(settings)?;
        validate_credentials(&creds, settings)?;
        if let Some(failed) = failed {
            if !same_authorization(&creds, failed) {
                return Err(stale_credentials_error());
            }
            if creds.token_version != failed.token_version {
                return if creds.tokens.expires_at_ms > now_ms + 60_000 {
                    Ok(creds)
                } else {
                    Err(stale_credentials_error())
                };
            }
        }
        if !force_refresh && creds.tokens.expires_at_ms > now_ms + 60_000 {
            return Ok(creds);
        }

        let lock = self.account_lock(workspace_id, account_id).await;
        let _flight = lock.lock().await;

        // Double-check after acquiring single-flight lock in case another caller just refreshed.
        let latest = store
            .read_credentials(workspace_id, account_id)
            .await
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::Unavailable,
                    "database_unavailable",
                    "Failed to re-read Gmail credentials",
                )
            })?
            .ok_or_else(|| {
                GmailError::new(
                    GmailErrorKind::AuthRevoked,
                    "mail_not_connected",
                    "Gmail credentials missing",
                )
            })?;

        self.ensure_current_configuration(settings)?;
        validate_credentials(&latest, settings)?;
        if failed.is_some_and(|failed| !same_authorization(&latest, failed)) {
            return Err(stale_credentials_error());
        }
        let now_ms = chrono::Utc::now().timestamp_millis();
        if latest.tokens.expires_at_ms > now_ms + 60_000
            && (!force_refresh || latest.token_version != creds.token_version)
        {
            return Ok(latest);
        }

        if failed.is_some_and(|failed| failed.token_version != latest.token_version) {
            return Err(stale_credentials_error());
        }

        if latest.tokens.refresh_token.trim().is_empty() {
            return Err(GmailError::new(
                GmailErrorKind::AuthRevoked,
                "missing_refresh_token",
                "Gmail refresh token missing; please re-authorize",
            ));
        }

        let refresh_result =
            refresh_access_token(client.http(), settings, &latest.tokens.refresh_token).await;
        // A worker that completed using obsolete OAuth settings cannot revoke or
        // overwrite a credential based on the superseded configuration.
        self.ensure_current_configuration(settings)?;
        let refreshed = match refresh_result {
            Ok(tok) => tok,
            Err(err) if err.is_auth_failure() => {
                let revoked = store
                    .mark_auth_revoked_guarded(
                        workspace_id,
                        account_id,
                        latest.token_version,
                        latest.auth_generation,
                        latest.oauth_client_id.as_deref(),
                        "revoked",
                        "refresh_revoked",
                    )
                    .await
                    .map_err(|_| credential_db_error())?;
                if !revoked {
                    return Err(stale_credentials_error());
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        };

        let expires_in_secs = refreshed.expires_in.unwrap_or(3600);
        let new_tokens = GmailOAuthTokens {
            access_token: refreshed.access_token.clone(),
            refresh_token: refreshed
                .refresh_token
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| latest.tokens.refresh_token.clone()),
            expires_at_ms: chrono::Utc::now().timestamp_millis() + expires_in_secs * 1000,
            scopes: refreshed
                .scope
                .map(|s| s.split_whitespace().map(str::to_string).collect())
                .unwrap_or_else(|| latest.tokens.scopes.clone()),
            token_type: refreshed
                .token_type
                .unwrap_or_else(|| latest.tokens.token_type.clone()),
        };

        let swapped = store
            .compare_and_swap_tokens_guarded(
                workspace_id,
                account_id,
                latest.token_version,
                latest.auth_generation,
                latest.oauth_client_id.as_deref(),
                &new_tokens,
            )
            .await
            .map_err(|_| {
                GmailError::new(
                    GmailErrorKind::Unavailable,
                    "database_unavailable",
                    "Failed to persist refreshed Gmail tokens",
                )
            })?;

        if !swapped {
            let winner = store
                .read_credentials(workspace_id, account_id)
                .await
                .map_err(|_| credential_db_error())?
                .ok_or_else(stale_credentials_error)?;
            self.ensure_current_configuration(settings)?;
            validate_credentials(&winner, settings)?;
            if winner.auth_generation != latest.auth_generation
                || winner.oauth_client_id != latest.oauth_client_id
                || winner.token_version <= latest.token_version
                || winner.tokens.expires_at_ms <= chrono::Utc::now().timestamp_millis()
            {
                return Err(stale_credentials_error());
            }
            return Ok(winner);
        }

        self.ensure_current_configuration(settings)?;
        Ok(StoredGmailCredentials {
            tokens: new_tokens,
            token_version: latest.token_version + 1,
            ..latest
        })
    }
}

fn validate_credentials(
    credentials: &StoredGmailCredentials,
    settings: &GmailSettings,
) -> Result<(), GmailError> {
    if credentials.auth_state != "active" {
        return Err(GmailError::new(
            GmailErrorKind::AuthRevoked,
            "provider_auth",
            "Gmail authorization was revoked; please re-authorize",
        ));
    }
    if credentials.oauth_client_id.as_deref() != Some(settings.client_id.as_str()) {
        return Err(GmailError::new(
            GmailErrorKind::AuthRevoked,
            "provider_auth",
            "OAuth client configuration changed; please re-authorize mailbox",
        ));
    }
    Ok(())
}

fn same_authorization(a: &StoredGmailCredentials, b: &StoredGmailCredentials) -> bool {
    a.auth_generation == b.auth_generation
        && a.oauth_client_id == b.oauth_client_id
        && a.google_sub == b.google_sub
}

fn stale_credentials_error() -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        "stale_gmail_credentials",
        "Gmail authorization changed while a request was in progress",
    )
}

fn credential_db_error() -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        "database_unavailable",
        "Failed to read or update Gmail credentials",
    )
}

#[cfg(test)]
mod lifecycle_lock_tests {
    use super::*;

    #[tokio::test]
    async fn weak_locks_keep_active_and_queued_owners_but_evict_idle_entries() {
        let manager = GmailTokenManager::new();
        let workspace = Uuid::new_v4();
        let account = Uuid::new_v4();
        let active = manager.account_lock(workspace, account).await;
        let active_guard = active.clone().lock_owned().await;
        let waiter = manager.account_lock(workspace, account).await;
        let mut queued = Box::pin(waiter.clone().lock_owned());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(1), &mut queued)
                .await
                .is_err()
        );
        drop(active_guard);
        let guard = queued.await;
        let current = manager.account_lock(workspace, account).await;
        assert!(Arc::ptr_eq(&active, &current));
        drop(active);
        drop(guard);
        drop(waiter);
        drop(current);
        let next_account = Uuid::new_v4();
        let next = manager.account_lock(workspace, next_account).await;
        let entries = manager.locks.lock().await;
        assert!(!entries.contains_key(&(workspace, account)));
        assert!(Arc::ptr_eq(
            &next,
            &entries
                .get(&(workspace, next_account))
                .unwrap()
                .upgrade()
                .unwrap()
        ));
    }
}
