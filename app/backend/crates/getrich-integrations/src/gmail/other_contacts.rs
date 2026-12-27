//! Optional People API address-to-photo projection. No contact writes or mail quota coupling.
use super::{GmailClient, GmailError, GmailErrorKind, GmailSettings, PeoplePerson, person_photo};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const MAX_ACCOUNTS: usize = 8;
const MAX_CONTACTS: usize = 10_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const REFRESH_INTERVAL: Duration = Duration::from_secs(15 * 60);
const MAX_PAGES: usize = 50;
const PAGE_SIZE: &str = "200";

type ContactPhotos = BTreeMap<String, (Vec<String>, String)>;

#[derive(Clone, Default)]
pub(super) struct OtherContactsCache {
    accounts: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<Snapshot>>>>>,
}

#[derive(Default)]
struct Snapshot {
    contacts: ContactPhotos,
    sync_token: Option<String>,
    refreshed: Option<Instant>,
    retry: Option<(Instant, GmailErrorKind)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    #[serde(default)]
    other_contacts: Vec<Contact>,
    next_page_token: Option<String>,
    next_sync_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contact {
    resource_name: String,
    #[serde(default)]
    metadata: Metadata,
    #[serde(flatten)]
    person: PeoplePerson,
}

#[derive(Default, Deserialize)]
struct Metadata {
    #[serde(default)]
    deleted: bool,
}

fn invalid() -> GmailError {
    GmailError::new(
        GmailErrorKind::InvalidResponse,
        "invalid_response",
        "Invalid Other Contacts response",
    )
}

fn unavailable() -> GmailError {
    GmailError::new(
        GmailErrorKind::Unavailable,
        "provider_unavailable",
        "Other Contacts unavailable",
    )
}

impl Snapshot {
    fn photo(&self, email: &str) -> Option<String> {
        self.contacts.values().find_map(|(emails, url)| {
            emails
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(email))
                .then(|| url.clone())
        })
    }
}

impl GmailClient {
    /// Scope key includes workspace, mailbox, OAuth configuration, authorization
    /// generation and credential version, constructed by the authorized caller.
    pub async fn lookup_other_contact_picture_url(
        &self,
        settings: &GmailSettings,
        access_token: &str,
        scope_key: &str,
        email: &str,
    ) -> Result<Option<String>, GmailError> {
        let slot = {
            let mut accounts = self.other_contacts.accounts.lock().unwrap();
            if !accounts.contains_key(scope_key) && accounts.len() >= MAX_ACCOUNTS {
                // Never evict an active sync or block unrelated accounts on I/O.
                let victim = accounts
                    .iter()
                    .filter(|(_, slot)| Arc::strong_count(slot) == 1)
                    .min_by_key(|(_, slot)| slot.try_lock().ok().and_then(|s| s.refreshed))
                    .map(|(key, _)| key.clone())
                    .ok_or_else(unavailable)?;
                accounts.remove(&victim);
            }
            accounts.entry(scope_key.to_owned()).or_default().clone()
        };
        let mut snapshot = slot.lock().await;
        if snapshot
            .refreshed
            .is_some_and(|at| at.elapsed() < REFRESH_INTERVAL)
        {
            return Ok(snapshot.photo(email));
        }
        if let Some((until, kind)) = snapshot.retry
            && Instant::now() < until
        {
            return Err(GmailError::new(
                kind,
                "provider_unavailable",
                "Other Contacts retry delayed",
            ));
        }

        let refresh = async {
            match self
                .sync_other_contacts(settings, access_token, &snapshot)
                .await
            {
                Err(error) if error.kind == GmailErrorKind::HistoryExpired => {
                    self.sync_other_contacts(settings, access_token, &Snapshot::default())
                        .await
                }
                result => result,
            }
        };
        match tokio::time::timeout(Duration::from_secs(10), refresh).await {
            Ok(Ok(new)) => *snapshot = new,
            result => {
                let error = match result {
                    Ok(Err(error)) => error,
                    _ => unavailable(),
                };
                // A 401 is retried by the mailbox's existing credential manager.
                // All other failures are throttled independently of Gmail.
                if error.status != Some(401) {
                    snapshot.retry = Some((
                        Instant::now()
                            + error
                                .retry_after
                                .unwrap_or(Duration::from_secs(30))
                                .max(Duration::from_secs(30)),
                        error.kind,
                    ));
                }
                return Err(error);
            }
        }
        Ok(snapshot.photo(email))
    }

    async fn sync_other_contacts(
        &self,
        settings: &GmailSettings,
        access_token: &str,
        previous: &Snapshot,
    ) -> Result<Snapshot, GmailError> {
        // Publish only after the last page. A failed incremental run never advances the cursor.
        let mut contacts = previous.contacts.clone();
        let mut page_token: Option<String> = None;
        let mut seen = std::collections::HashSet::new();
        let url = format!(
            "{}/otherContacts",
            settings.endpoints().people_api_base.trim_end_matches('/')
        );
        for _ in 0..MAX_PAGES {
            let mut request = self.inner.get(&url).bearer_auth(access_token).query(&[
                ("readMask", "emailAddresses,photos,metadata"),
                ("sources", "READ_SOURCE_TYPE_CONTACT"),
                ("sources", "READ_SOURCE_TYPE_PROFILE"),
                ("pageSize", PAGE_SIZE),
                ("requestSyncToken", "true"),
            ]);
            if let Some(token) = previous.sync_token.as_deref() {
                request = request.query(&[("syncToken", token)]);
            }
            if let Some(token) = page_token.as_deref() {
                request = request.query(&[("pageToken", token)]);
            }
            let response = request
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .map_err(|e| super::transport_error(e, false))?;
            let status = response.status().as_u16();
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(super::parse_retry_after);
            let body = crate::oauth::read_oauth_body(response)
                .await
                .map_err(|_| unavailable())?;
            if !(200..300).contains(&status) {
                let expired = previous.sync_token.is_some()
                    && serde_json::from_slice::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|v| {
                            v.pointer("/error/details")
                                .and_then(|v| v.as_array())
                                .map(|details| {
                                    details.iter().any(|detail| {
                                        detail.get("reason").and_then(|v| v.as_str())
                                            == Some("EXPIRED_SYNC_TOKEN")
                                    })
                                })
                        })
                        .unwrap_or(false);
                let kind = match status {
                    _ if expired => GmailErrorKind::HistoryExpired,
                    401 => GmailErrorKind::AuthRevoked,
                    403 => GmailErrorKind::InsufficientScope,
                    429 => GmailErrorKind::RateLimited,
                    _ => GmailErrorKind::Unavailable,
                };
                let mut error = GmailError::new(
                    kind,
                    "provider_unavailable",
                    "Other Contacts request failed",
                );
                error.status = Some(status);
                error.retry_after = retry_after;
                return Err(error);
            }
            let page: Page = serde_json::from_slice(&body).map_err(|_| invalid())?;
            for contact in page.other_contacts {
                if contact.resource_name.is_empty() || contact.resource_name.len() > 512 {
                    return Err(invalid());
                }
                contacts.remove(&contact.resource_name);
                if !contact.metadata.deleted
                    && let Some(url) = person_photo(&contact.person)
                {
                    let emails: Vec<_> = contact
                        .person
                        .email_addresses
                        .iter()
                        .filter_map(|entry| entry.value.as_deref())
                        .map(|v| v.trim().to_ascii_lowercase())
                        .filter(|v| !v.is_empty() && v.len() <= 320)
                        .collect();
                    if !emails.is_empty() {
                        contacts.insert(contact.resource_name, (emails, url));
                    }
                }
            }
            let bytes: usize = contacts
                .iter()
                .map(|(id, (emails, url))| {
                    id.len() + url.len() + emails.iter().map(String::len).sum::<usize>()
                })
                .sum();
            if contacts.len() > MAX_CONTACTS || bytes > MAX_BYTES {
                return Err(invalid());
            }
            match page.next_page_token {
                Some(token) if !token.is_empty() && seen.insert(token.clone()) => {
                    page_token = Some(token)
                }
                Some(_) => return Err(invalid()),
                None => {
                    let sync_token = page
                        .next_sync_token
                        .filter(|v| !v.is_empty())
                        .ok_or_else(invalid)?;
                    return Ok(Snapshot {
                        contacts,
                        sync_token: Some(sync_token),
                        refreshed: Some(Instant::now()),
                        retry: None,
                    });
                }
            }
        }
        Err(invalid())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn paginates_caches_updates_deletes_and_resets_expired_cursor() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let settings = super::super::tests::sample_settings(Some(format!(
            "http://{}",
            listener.local_addr().unwrap()
        )));
        let server = tokio::spawn(async move {
            let steps = [
                (
                    None,
                    None,
                    200,
                    r#"{"otherContacts":[{"resourceName":"otherContacts/1","emailAddresses":[{"value":"alice@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/a"}]}],"nextPageToken":"page2"}"#,
                ),
                (
                    None,
                    Some("page2"),
                    200,
                    r#"{"otherContacts":[{"resourceName":"otherContacts/2","emailAddresses":[{"value":"bob@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/default","default":true},{"url":"https://evil.test/b"},{"url":"https://lh3.googleusercontent.com/b"}]}],"nextSyncToken":"sync1"}"#,
                ),
                (
                    Some("sync1"),
                    None,
                    200,
                    r#"{"otherContacts":[{"resourceName":"otherContacts/1","metadata":{"deleted":true}},{"resourceName":"otherContacts/2","emailAddresses":[{"value":"bob@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/new"}]}],"nextSyncToken":"sync2"}"#,
                ),
                (
                    Some("sync2"),
                    None,
                    410,
                    r#"{"error":{"details":[{"reason":"EXPIRED_SYNC_TOKEN"}]}}"#,
                ),
                (None, None, 200, r#"{"nextSyncToken":"sync3"}"#),
                // Separate account cannot reuse the first account's private contacts.
                (
                    None,
                    None,
                    200,
                    r#"{"otherContacts":[{"resourceName":"otherContacts/1","emailAddresses":[{"value":"alice@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/other-account"}]}],"nextSyncToken":"isolated"}"#,
                ),
                (
                    Some("sync3"),
                    None,
                    429,
                    r#"{"error":{"status":"RESOURCE_EXHAUSTED"}}"#,
                ),
            ];
            for (sync, page, status, body) in steps {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                    let mut buf = [0; 2048];
                    let read = socket.read(&mut buf).await.unwrap();
                    assert!(read > 0);
                    bytes.extend_from_slice(&buf[..read]);
                }
                let req = String::from_utf8(bytes).unwrap();
                let path = req
                    .lines()
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap();
                let url = reqwest::Url::parse(&format!("http://localhost{path}")).unwrap();
                assert_eq!(url.path(), "/people/v1/otherContacts");
                let get = |key: &str| {
                    url.query_pairs()
                        .find(|(k, _)| k == key)
                        .map(|(_, v)| v.into_owned())
                };
                assert_eq!(get("syncToken").as_deref(), sync);
                assert_eq!(get("pageToken").as_deref(), page);
                assert_eq!(
                    get("readMask").as_deref(),
                    Some("emailAddresses,photos,metadata")
                );
                assert_eq!(get("requestSyncToken").as_deref(), Some("true"));
                assert_eq!(url.query_pairs().filter(|(k, _)| k == "sources").count(), 2);
                assert!(
                    req.to_ascii_lowercase()
                        .contains("authorization: bearer fixture")
                );
                socket.write_all(format!("HTTP/1.1 {status} response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nRetry-After: 60\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let client = GmailClient::new();
        let lookup = |scope, email| {
            client.lookup_other_contact_picture_url(&settings, "fixture", scope, email)
        };
        let (a, b) = tokio::join!(
            lookup("mailbox-a", "ALICE@example.com"),
            lookup("mailbox-a", "bob@example.com")
        );
        assert_eq!(
            a.unwrap().as_deref(),
            Some("https://lh3.googleusercontent.com/a")
        );
        assert_eq!(
            b.unwrap().as_deref(),
            Some("https://lh3.googleusercontent.com/b")
        );
        let slot = client.other_contacts.accounts.lock().unwrap()["mailbox-a"].clone();
        let expire = || async {
            slot.lock().await.refreshed = Some(Instant::now() - REFRESH_INTERVAL);
        };
        expire().await;
        assert_eq!(
            lookup("mailbox-a", "alice@example.com").await.unwrap(),
            None
        );
        assert_eq!(
            lookup("mailbox-a", "bob@example.com")
                .await
                .unwrap()
                .as_deref(),
            Some("https://lh3.googleusercontent.com/new")
        );
        expire().await;
        assert_eq!(lookup("mailbox-a", "bob@example.com").await.unwrap(), None);
        assert_eq!(
            lookup("mailbox-b", "alice@example.com")
                .await
                .unwrap()
                .as_deref(),
            Some("https://lh3.googleusercontent.com/other-account")
        );
        expire().await;
        assert_eq!(
            lookup("mailbox-a", "alice@example.com")
                .await
                .unwrap_err()
                .kind,
            GmailErrorKind::RateLimited
        );
        assert_eq!(
            lookup("mailbox-a", "bob@example.com")
                .await
                .unwrap_err()
                .kind,
            GmailErrorKind::RateLimited
        );
        assert_eq!(slot.lock().await.sync_token.as_deref(), Some("sync3"));
        server.await.unwrap();
    }
}
