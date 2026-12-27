//! Avatar files are disposable, private R2 objects. Their identity can only
//! be derived after the authorized Google photo lookup succeeds.
use crate::mail_asset_reader::{MailAssetCachePort, mail_asset_cache};
use crate::state::{AppState, PictureCacheError};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{future::Future, time::Duration};
use uuid::Uuid;

fn data_url(bytes: &[u8]) -> String {
    format!("data:image/webp;base64,{}", STANDARD.encode(bytes))
}

fn avatar_digest(
    crypto: &getrich_core::crypto::CredentialCrypto,
    workspace: Uuid,
    account: Uuid,
    generation: i32,
    url: &str,
) -> String {
    crypto.stable_id(
        "mail-avatar-webp-96-v1",
        &[
            &workspace.to_string(),
            &account.to_string(),
            &generation.to_string(),
            url,
        ],
    )
}

/// A failed R2 read never prevents a fresh download. Bound both cache
/// latency and image decode concurrency; no attachment data is involved.
async fn read_or_download<F, Fut>(
    cache: &dyn MailAssetCachePort,
    account: Uuid,
    digest: &str,
    fetch: F,
) -> Result<(Vec<u8>, bool), PictureCacheError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Option<Vec<u8>>>,
{
    if let Some(bytes) =
        tokio::time::timeout(Duration::from_secs(2), cache.get_avatar(account, digest))
            .await
            .ok()
            .flatten()
        && getrich_integrations::contact_avatar::is_normalized_avatar(&bytes)
    {
        return Ok((bytes, false));
    }
    let bytes = fetch().await.ok_or(PictureCacheError::Upstream)?;
    if !getrich_integrations::contact_avatar::is_normalized_avatar(&bytes) {
        return Err(PictureCacheError::Upstream);
    }
    Ok((bytes, true))
}

pub(crate) async fn display_contact_avatar(
    state: &AppState,
    workspace: Uuid,
    account: Uuid,
    generation: i32,
    token_version: i64,
    grant: &str,
    url: &str,
) -> Result<String, PictureCacheError> {
    let cache = mail_asset_cache();
    if !cache.avatar_cache_enabled() {
        return Ok(url.to_owned());
    }
    let crypto = state.crypto.as_ref().ok_or(PictureCacheError::Upstream)?;
    let digest = avatar_digest(crypto, workspace, account, generation, url);
    static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    let (bytes, fresh) = read_or_download(cache.as_ref(), account, &digest, || async {
        let _permit = DOWNLOADS.try_acquire().ok()?;
        getrich_integrations::contact_avatar::download_google_avatar(url).await
    })
    .await?;
    // Never deliver or store a result from a mailbox that was unlinked or
    // superseded while we waited on the private object or the provider.
    let store = state
        .gmail_store
        .as_ref()
        .ok_or(PictureCacheError::Upstream)?;
    let identity = store
        .resolve_account_identity(grant)
        .await
        .map_err(|_| PictureCacheError::Upstream)?
        .ok_or(PictureCacheError::Cancelled)?;
    if identity.0 != workspace
        || identity.1 != account
        || identity.3 != "active"
        || identity.5 != generation
    {
        return Err(PictureCacheError::Cancelled);
    }
    if crate::gmail_mail_ops::load_gmail_settings(state).is_err() {
        return Err(PictureCacheError::Cancelled);
    }
    let current = store
        .read_credentials(workspace, account)
        .await
        .map_err(|_| PictureCacheError::Upstream)?
        .ok_or(PictureCacheError::Cancelled)?;
    if current.auth_state != "active"
        || current.auth_generation != generation
        || current.token_version != token_version
    {
        return Err(PictureCacheError::Cancelled);
    }
    let rendered = data_url(&bytes);
    if fresh {
        // A bounded, opportunistic PUT is not on the visible avatar path.
        // Old generations immediately lose access; the mail/ lifecycle
        // reclaims their immutable objects without using attachment pointers.
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                Duration::from_secs(4),
                cache.put_avatar(account, &digest, &bytes),
            )
            .await;
        });
    }
    Ok(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Cache {
        bytes: Option<Vec<u8>>,
        reads: AtomicUsize,
    }
    #[async_trait::async_trait]
    impl MailAssetCachePort for Cache {
        async fn get_avatar(&self, _: Uuid, _: &str) -> Option<Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.bytes.clone()
        }
    }

    #[tokio::test]
    async fn miss_and_corrupt_cache_reject_invalid_download() {
        for initial in [None, Some(b"unexpected HTML".to_vec())] {
            let cache = Cache {
                bytes: initial,
                reads: AtomicUsize::new(0),
            };
            let v = read_or_download(&cache, Uuid::nil(), "fixture", || async {
                Some(b"not an avatar".to_vec())
            })
            .await;
            assert_eq!(v.unwrap_err(), PictureCacheError::Upstream);
            assert_eq!(cache.reads.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn cache_hit_avoids_google_and_missing_object_recovers() {
        let fixture = STANDARD
            .decode("UklGRiQAAABXRUJQVlA4TBcAAAAvX8AXAAdQsioUuf9hABLC//1SRP9TPwA=")
            .unwrap();
        assert!(getrich_integrations::contact_avatar::is_normalized_avatar(
            &fixture
        ));
        let cache = Cache {
            bytes: Some(fixture.clone()),
            reads: AtomicUsize::new(0),
        };
        let result = read_or_download(&cache, Uuid::nil(), "fixture", || async {
            panic!("cache hit must not fetch upstream")
        })
        .await
        .unwrap();
        assert_eq!(result, (fixture.clone(), false));
        let cache = Cache {
            bytes: None,
            reads: AtomicUsize::new(0),
        };
        let result = read_or_download(&cache, Uuid::nil(), "fixture", || async {
            Some(fixture.clone())
        })
        .await
        .unwrap();
        assert_eq!(result, (fixture, true));
    }

    #[test]
    fn key_is_stable_and_scoped_without_raw_contact_data() {
        let crypto = getrich_core::crypto::CredentialCrypto::from_encoded(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]),
        )
        .unwrap();
        let ws = Uuid::new_v4();
        let acct = Uuid::new_v4();
        let url = "https://lh3.googleusercontent.com/private-photo";
        let digest = avatar_digest(&crypto, ws, acct, 1, url);
        assert_eq!(digest.len(), 64);
        assert_eq!(digest, avatar_digest(&crypto, ws, acct, 1, url));
        assert_ne!(digest, avatar_digest(&crypto, ws, acct, 2, url));
        assert_ne!(digest, avatar_digest(&crypto, Uuid::new_v4(), acct, 1, url));
        assert_ne!(digest, avatar_digest(&crypto, ws, Uuid::new_v4(), 1, url));
        assert_ne!(
            digest,
            avatar_digest(
                &crypto,
                ws,
                acct,
                1,
                "https://lh3.googleusercontent.com/new"
            )
        );
    }
}
