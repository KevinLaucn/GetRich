use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::contracts::job_queue::{JobQueueStore, JobSubmission};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_db::jobs::{BackgroundJobQueue, SYSTEM_WORKSPACE_ID};
use getrich_integrations::gmail::GmailClient;
use getrich_server::gmail_auth::GmailTokenManager;
use getrich_server::gmail_send::{GmailSendJobPayload, GmailSendProcessor};
use getrich_server::gmail_sync::GmailSyncEngine;
use getrich_server::integration_settings::SavedGmailSettings;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Default)]
struct MockGmailState {
    refresh_calls: AtomicUsize,
    userinfo_calls: AtomicUsize,
    userinfo_fail_once: AtomicBool,
    people_warmup_calls: AtomicUsize,
    people_search_calls: AtomicUsize,
    other_contacts_calls: AtomicUsize,
    people_search_fail_once: AtomicBool,
    send_calls: AtomicUsize,
    last_submit_at: Mutex<Option<chrono::DateTime<chrono::Utc>>>,
    fail_send_500_once: AtomicBool,
    reject_send_401_count: AtomicUsize,
    reject_sent_read_401_count: AtomicUsize,
    history_404_once: AtomicBool,
    sent_messages: Mutex<Vec<Value>>,
    last_query_msgid: Mutex<Option<String>>,
    last_sent_raw_sha: Mutex<Option<String>>,
}

async fn start_mock_gmail_server(mock: Arc<MockGmailState>) -> String {
    let app = Router::new()
        .route(
            "/token",
            post(|State(s): State<Arc<MockGmailState>>| async move {
                let n = s.refresh_calls.fetch_add(1, Ordering::SeqCst);
                Json(json!({
                    "access_token": format!("access-tok-{n}"),
                    "refresh_token": format!("rotated-refresh-{n}"),
                    "expires_in": 3600,
                    "token_type": "Bearer"
                }))
            }),
        )
        .route(
            "/oauth2/v3/userinfo",
            get(|State(s): State<Arc<MockGmailState>>| async move {
                let call = s.userinfo_calls.fetch_add(1, Ordering::SeqCst) + 1;
                if s.userinfo_fail_once.swap(false, Ordering::SeqCst) {
                    return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":"temporarily_unavailable"})));
                }
                (StatusCode::OK, Json(json!({
                    "sub": "sub-real", "email": "real@example.com", "email_verified": true,
                    "picture": format!("https://lh3.googleusercontent.com/avatar-{call}")
                })))
            }),
        )
        .route(
            "/people/v1/people:searchContacts",
            get(|State(s): State<Arc<MockGmailState>>, Query(q): Query<HashMap<String, String>>| async move {
                assert_eq!(q.get("readMask").map(String::as_str), Some("photos,emailAddresses"));
                let query = q.get("query").unwrap();
                if query.is_empty() {
                    s.people_warmup_calls.fetch_add(1, Ordering::SeqCst);
                    return (StatusCode::OK, Json(json!({})));
                }
                s.people_search_calls.fetch_add(1, Ordering::SeqCst);
                if s.people_search_fail_once.swap(false, Ordering::SeqCst) {
                    return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"message":"transient"}})));
                }
                (StatusCode::OK, Json(json!({"results":[{"person":{
                    "emailAddresses":[{"value":"known@example.com"}],
                    "photos":[{"url":"https://lh3.googleusercontent.com/contact-picture","default":false}]
                }}]})))
            }),
        )
        .route(
            "/people/v1/otherContacts",
            get(|State(s): State<Arc<MockGmailState>>| async move {
                s.other_contacts_calls.fetch_add(1, Ordering::SeqCst);
                Json(json!({"otherContacts":[
                    {"resourceName":"otherContacts/1","emailAddresses":[{"value":"other@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/other-picture"}]},
                    {"resourceName":"otherContacts/2","emailAddresses":[{"value":"known@example.com"}],"photos":[{"url":"https://lh3.googleusercontent.com/lower-priority"}]}
                ],"nextSyncToken":"fixture-other-sync"}))
            }),
        )
        .route(
            "/gmail/v1/users/me/profile",
            get(|| async {
                Json(json!({
                    "emailAddress": "alice@example.com",
                    "messagesTotal": 2,
                    "threadsTotal": 2,
                    "historyId": "100"
                }))
            }),
        )
        .route(
            "/gmail/v1/users/me/messages",
            get(
                |State(s): State<Arc<MockGmailState>>, Query(q): Query<HashMap<String, String>>| async move {
                    if let Some(query) = q.get("q")
                        && query.starts_with("rfc822msgid:")
                    {
                        let target_msgid = query
                            .trim_start_matches("rfc822msgid:<")
                            .trim_end_matches('>');
                        *s.last_query_msgid.lock().await = Some(target_msgid.to_string());
                        let sent = s.sent_messages.lock().await;
                        let matched: Vec<Value> = sent
                            .iter()
                            .filter(|m| {
                                let stored = m["rfc_message_id"].as_str();
                                stored == Some(target_msgid) || stored == Some("dynamic")
                            })
                            .map(|m| json!({ "id": m["id"], "threadId": m["threadId"] }))
                            .collect();
                        return Json(json!({ "messages": matched }));
                    }
                    Json(json!({
                        "messages": [
                            { "id": "msg-1", "threadId": "th-1" },
                            { "id": "msg-bad", "threadId": "th-bad" }
                        ]
                    }))
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}",
            get(
                |State(s): State<Arc<MockGmailState>>, Path(id): Path<String>| async move {
                    if id == "msg-bad" {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "error": { "message": "corrupt mime" } })),
                        );
                    }
                    if id == "msg-sent-1" && s.reject_sent_read_401_count.try_update(
                        Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1)
                    ).is_ok() {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"expired"}})));
                    }
                    if id.starts_with("msg-sent-") {
                        let last_msgid = s.last_query_msgid.lock().await.clone();
                        let sent = s.sent_messages.lock().await;
                        if let Some(m) = sent.iter().find(|x| x["id"] == id) {
                            let mut out = m.clone();
                            let hdr_msgid = if out["rfc_message_id"].as_str() == Some("dynamic") {
                                last_msgid.unwrap_or_else(|| "dynamic@getrich.mail".to_string())
                            } else {
                                out["rfc_message_id"]
                                    .as_str()
                                    .unwrap_or("unique-send-1@getrich.mail")
                                    .to_string()
                            };
                            out["payload"] = json!({
                                "headers": [{ "name": "Message-ID", "value": format!("<{hdr_msgid}>") }]
                            });
                            return (StatusCode::OK, Json(out));
                        }
                    }
                    let body_b64 = URL_SAFE_NO_PAD.encode("<p>Hello from Gmail</p>");
                    (
                        StatusCode::OK,
                        Json(json!({
                            "id": id,
                            "threadId": "th-1",
                            "labelIds": ["INBOX", "UNREAD"],
                            "snippet": "Hello from Gmail",
                            "historyId": "101",
                            "internalDate": "1700000000000",
                            "payload": {
                                "mimeType": "text/html",
                                "headers": [
                                    { "name": "Message-ID", "value": "<inbound-1@example.com>" },
                                    { "name": "From", "value": "bob@example.com" },
                                    { "name": "To", "value": "alice@example.com" },
                                    { "name": "Subject", "value": "Test Subject" }
                                ],
                                "body": { "data": body_b64 }
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/history",
            get(|State(s): State<Arc<MockGmailState>>| async move {
                if s.history_404_once.swap(false, Ordering::SeqCst) {
                    return (
                        StatusCode::NOT_FOUND,
                        Json(json!({ "error": { "message": "startHistoryId not found" } })),
                    );
                }
                (
                    StatusCode::OK,
                    Json(json!({
                        "historyId": "105",
                        "history": [
                            {
                                "id": "101",
                                "messagesAdded": [{ "message": { "id": "msg-1", "threadId": "th-1" } }]
                            }
                        ]
                    })),
                )
            }),
        )
        .route(
            "/gmail/v1/users/me/messages/send",
            post(|State(s): State<Arc<MockGmailState>>, Json(body): Json<Value>| async move {
                *s.last_submit_at.lock().await = Some(chrono::Utc::now());
                s.send_calls.fetch_add(1, Ordering::SeqCst);
                if s.reject_send_401_count.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok() {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"expired access token"}})));
                }
                let raw_str = body["raw"].as_str().unwrap_or("");
                {
                    use sha2::{Digest, Sha256};
                    *s.last_sent_raw_sha.lock().await = Some(hex::encode(Sha256::digest(raw_str.as_bytes())));
                }
                let rfc_id = if let Ok(bytes) = URL_SAFE_NO_PAD.decode(raw_str) {
                    let text = String::from_utf8_lossy(&bytes);
                    text.lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("message-id:"))
                        .map(|l| {
                            l.split_once(':')
                                .map(|(_, v)| v.trim().trim_matches(|c| c == '<' || c == '>').to_string())
                                .unwrap_or_else(|| "dynamic".to_string())
                        })
                        .unwrap_or_else(|| "unique-send-1@getrich.mail".to_string())
                } else {
                    "unique-send-1@getrich.mail".to_string()
                };
                let mut sent = s.sent_messages.lock().await;
                let id = format!("msg-sent-{}", sent.len() + 1);
                sent.push(json!({
                    "id": id,
                    "threadId": "th-1",
                    "labelIds": ["SENT"],
                    "rfc_message_id": rfc_id,
                    "internalDate": "1700000005000"
                }));
                if s.fail_send_500_once.swap(false, Ordering::SeqCst) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": { "message": "transient upstream 500" } })),
                    );
                }
                (
                    StatusCode::OK,
                    Json(json!({ "id": id, "threadId": "th-1", "labelIds": ["SENT"] })),
                )
            }).layer(axum::extract::DefaultBodyLimit::max(36_000_000)),
        )
        .with_state(mock);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock gmail");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_migration_sync_reconciliation_and_legacy_send_block() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPool::connect(&db_url).await.expect("connect test pg");
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("crypto");

    let mock = Arc::new(MockGmailState {
        fail_send_500_once: AtomicBool::new(true),
        history_404_once: AtomicBool::new(false),
        ..Default::default()
    });
    let base_url = start_mock_gmail_server(Arc::clone(&mock)).await;

    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "test-client-id".to_string(),
        client_secret: "test-client-secret".to_string(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: true,
    };
    let settings = saved.settings(Some(base_url.clone()));

    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client = GmailClient::new();
    let token_manager = GmailTokenManager::new();

    // 1. Upsert Gmail account with expired access_token to test single-flight refresh & rotation.
    let (ws, acct) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            "gmail:alice@example.com",
            "alice@example.com",
            Some("sub-1"),
            Some("Alice"),
            &GmailOAuthTokens {
                access_token: "expired-tok".to_string(),
                refresh_token: "init-refresh".to_string(),
                expires_at_ms: 0,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .expect("upsert gmail account");

    let (t1, t2) = tokio::join!(
        token_manager.get_valid_access_token(&store, &client, &settings, ws, acct, false),
        token_manager.get_valid_access_token(&store, &client, &settings, ws, acct, false),
    );
    assert_eq!(t1.unwrap(), t2.unwrap());
    assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 1);
    let updated_creds = store.read_credentials(ws, acct).await.unwrap().unwrap();
    assert_eq!(updated_creds.tokens.refresh_token, "rotated-refresh-0");

    // 2. Bootstrap sync + bad message isolation + history 404 safe rebuild.
    let accounts = store.list_accounts().await.unwrap();
    let acct_row = accounts
        .into_iter()
        .find(|a| a.account_id == acct)
        .expect("find inserted gmail account");
    let sync_engine = GmailSyncEngine::new(store.clone(), client.clone(), token_manager.clone());
    sync_engine
        .sync_account(&saved, Some(&base_url), &acct_row)
        .await
        .expect("bootstrap sync");
    let sync_state = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(sync_state.history_id, Some(105));
    assert_eq!(sync_state.provider_messages_total, Some(2));
    assert!(sync_state.provider_total_checked_at.is_some());
    let observation_lease = uuid::Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, observation_lease, 60)
            .await
            .unwrap()
    );
    assert!(
        !store
            .record_profile_total_cas(
                ws,
                acct,
                uuid::Uuid::new_v4(),
                sync_state.scan_generation,
                Some(9999)
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .record_profile_total_cas(
                ws,
                acct,
                observation_lease,
                sync_state.scan_generation + 1,
                Some(9999)
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .record_profile_total_cas(
                ws,
                acct,
                observation_lease,
                sync_state.scan_generation,
                Some(3)
            )
            .await
            .unwrap()
    );
    let observed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(observed.provider_messages_total, Some(3));
    assert_eq!(observed.history_id, sync_state.history_id);
    assert_eq!(observed.scan_generation, sync_state.scan_generation);
    store
        .release_sync_lease(ws, acct, observation_lease)
        .await
        .unwrap();

    // Trigger incremental sync which hits 404 once and safely rebuilds.
    mock.history_404_once.store(true, Ordering::SeqCst);
    sync_engine
        .sync_account(&saved, Some(&base_url), &acct_row)
        .await
        .expect("history 404 safe rebuild");

    // 3. Pub/Sub persistence & deduplication.
    assert!(
        store
            .enqueue_pubsub_notification("alice@example.com", 105, "pubsub-msg-1", None)
            .await
            .unwrap()
    );
    assert!(
        !store
            .enqueue_pubsub_notification("alice@example.com", 105, "pubsub-msg-1", None)
            .await
            .unwrap()
    );

    // 4. Send reconciliation: 500 on first POST -> uncertain -> reconcile via rfc822msgid -> NO 2nd POST!
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let processor = GmailSendProcessor::new(
        pool.clone(),
        store.clone(),
        client.clone(),
        token_manager.clone(),
    );
    let send_payload = GmailSendJobPayload {
        provider: "gmail".to_string(),
        account_grant: "gmail:alice@example.com".to_string(),
        request_key: "req-1".to_string(),
        rfc_message_id: "unique-send-1@getrich.mail".to_string(),
        raw_mime_b64: URL_SAFE_NO_PAD.encode("From: alice@example.com\r\n\r\nhi"),
        thread_id: None,
        draft_id: None,
        auto_archive_thread_id: None,
        baseline_last_message_id: None,
        submission_phase: "pending".to_string(),
        gmail_message_id: None,
        gmail_thread_id: None,
        reconcile_attempt: 0,
        account_uuid: Some(acct),
        auth_generation: Some(
            store
                .read_credentials(ws, acct)
                .await
                .unwrap()
                .unwrap()
                .auth_generation,
        ),
        ..Default::default()
    };
    let enqueued = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail.send".to_string(),
            subject_ref: format!("gmail:{acct}"),
            dedupe_key: "gmail-send:test:1".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 5,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap();
    let job_id = enqueued.job.id;
    let lease1 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_id)
        .bind(lease1)
        .bind(serde_json::to_value(&send_payload).unwrap())
        .execute(&pool)
        .await
        .unwrap();

    processor
        .process_job(
            &queue,
            job_id,
            lease1,
            Some(serde_json::to_value(&send_payload).unwrap()),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);

    // Re-claim after 500 uncertain submission -> must reconcile via rfc822msgid and NOT send a 2nd POST.
    let updated_payload: Value =
        sqlx::query_scalar("SELECT payload FROM facai.background_jobs WHERE id = $1")
            .bind(job_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let lease2 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes' WHERE id = $1")
        .bind(job_id)
        .bind(lease2)
        .execute(&pool)
        .await
        .unwrap();
    processor
        .process_job(
            &queue,
            job_id,
            lease2,
            Some(updated_payload),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let final_status: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(final_status, "succeeded");

    // 5. Legacy Nylas send job is strictly blocked without touching Gmail send API.
    let legacy_enqueued = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail_send".to_string(),
            subject_ref: "legacy:1".to_string(),
            dedupe_key: "legacy-send:1".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 5,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap();
    let legacy_lease = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = '{\"accountId\":\"old\"}'::jsonb WHERE id = $1")
        .bind(legacy_enqueued.job.id)
        .bind(legacy_lease)
        .execute(&pool)
        .await
        .unwrap();
    processor
        .process_job(
            &queue,
            legacy_enqueued.job.id,
            legacy_lease,
            Some(json!({"accountId": "old"})),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let legacy_status: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(legacy_enqueued.job.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(legacy_status, "blocked");
}

#[derive(Default)]
struct HardeningMockState {
    fail_page2_503_once: AtomicBool,
    rate_limit_alice_429: AtomicBool,
    watch_calls: AtomicUsize,
}

async fn start_hardening_mock_server(mock: Arc<HardeningMockState>) -> String {
    let app = Router::new()
        .route(
            "/gmail/v1/users/me/profile",
            get(|| async {
                Json(json!({
                    "emailAddress": "alice@example.com",
                    "messagesTotal": 1,
                    "threadsTotal": 1,
                    "historyId": "18446744073709551600"
                }))
            }),
        )
        .route(
            "/gmail/v1/users/me/watch",
            post(|State(s): State<Arc<HardeningMockState>>| async move {
                s.watch_calls.fetch_add(1, Ordering::SeqCst);
                Json(json!({
                    "historyId": "18446744073709551605",
                    "expiration": (chrono::Utc::now().timestamp_millis() + 7 * 86400 * 1000).to_string()
                }))
            }),
        )
        .route(
            "/gmail/v1/users/me/messages",
            get(|| async {
                Json(json!({
                    "messages": [{ "id": "msg-1", "threadId": "th-1" }]
                }))
            }),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}",
            get(|Path(id): Path<String>| async move {
                if id == "msg-bad" {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": { "message": "corrupt mime" } })),
                    );
                }
                let labels = if id == "msg-1" {
                    vec!["TRASH"]
                } else {
                    vec!["INBOX", "UNREAD"]
                };
                let body_b64 = URL_SAFE_NO_PAD.encode(format!("<p>Body {id}</p>"));
                (
                    StatusCode::OK,
                    Json(json!({
                        "id": id,
                        "threadId": "th-1",
                        "labelIds": labels,
                        "snippet": "Test",
                        "historyId": "18446744073709551602",
                        "internalDate": "1700000000000",
                        "payload": {
                            "mimeType": "text/html",
                            "headers": [
                                { "name": "Message-ID", "value": format!("<{id}@example.com>") },
                                { "name": "From", "value": "bob@example.com" },
                                { "name": "To", "value": "alice@example.com" },
                                { "name": "Subject", "value": "Hardening" }
                            ],
                            "body": { "data": body_b64 }
                        }
                    })),
                )
            }),
        )
        .route(
            "/gmail/v1/users/me/history",
            get(
                |State(s): State<Arc<HardeningMockState>>,
                 Query(q): Query<HashMap<String, String>>| async move {
                    if s.rate_limit_alice_429.load(Ordering::SeqCst) {
                        return (
                            StatusCode::TOO_MANY_REQUESTS,
                            [(axum::http::header::RETRY_AFTER, "60")],
                            Json(json!({ "error": { "message": "rate limit" } })),
                        )
                            .into_response();
                    }
                    let start = q.get("startHistoryId").map(String::as_str).unwrap_or("");
                    let page_token = q.get("pageToken").map(String::as_str);
                    if start == "18446744073709551600" {
                        // During-scan new message captured immediately after bootstrap
                        return Json(json!({
                            "historyId": "18446744073709551601",
                            "history": [
                                {
                                    "id": "18446744073709551601",
                                    "messagesAdded": [{ "message": { "id": "msg-during-scan", "threadId": "th-1" } }]
                                }
                            ]
                        }))
                        .into_response();
                    }
                    match page_token {
                        None => Json(json!({
                            "nextPageToken": "p2",
                            "historyId": "18446744073709551606",
                            "history": [
                                {
                                    "id": "18446744073709551602",
                                    "labelsAdded": [{ "message": { "id": "msg-1", "threadId": "th-1" }, "labelIds": ["TRASH"] }]
                                }
                            ]
                        }))
                        .into_response(),
                        Some("p2") => {
                            if s.fail_page2_503_once.swap(false, Ordering::SeqCst) {
                                return (
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    Json(json!({ "error": { "message": "page 2 503" } })),
                                )
                                    .into_response();
                            }
                            Json(json!({
                                "historyId": "18446744073709551610",
                                "history": [
                                    {
                                        "id": "18446744073709551607",
                                        "messagesDeleted": [{ "message": { "id": "msg-during-scan", "threadId": "th-1" } }]
                                    },
                                    {
                                        "id": "18446744073709551608",
                                        "messagesAdded": [{ "message": { "id": "msg-bad", "threadId": "th-bad" } }]
                                    }
                                ]
                            }))
                            .into_response()
                        }
                        _ => Json(json!({ "historyId": start, "history": [] })).into_response(),
                    }
                },
            ),
        )
        .with_state(mock);

    use axum::response::IntoResponse;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_incremental_sync_hardening_e2e() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPool::connect(&db_url).await.expect("connect test pg");
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("crypto");

    let mock = Arc::new(HardeningMockState {
        fail_page2_503_once: AtomicBool::new(true),
        ..Default::default()
    });
    let base_url = start_hardening_mock_server(Arc::clone(&mock)).await;

    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "hardening-client".to_string(),
        client_secret: "secret".to_string(),
        pubsub_project_id: Some("proj".to_string()),
        pubsub_topic: Some("topic".to_string()),
        pubsub_subscription: Some("sub".to_string()),
        pubsub_audience: Some("https://fixture.test/webhooks/gmail/pubsub".to_string()),
        pubsub_service_account_email: Some("push@fixture.test".to_string()),
        pubsub_enabled: true,
        sync_enabled: true,
        tracking_enabled: true,
    };

    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client = GmailClient::new();
    let token_manager = GmailTokenManager::new();
    let sync_engine = GmailSyncEngine::new(store.clone(), client.clone(), token_manager.clone());

    let future_exp = chrono::Utc::now().timestamp_millis() + 3_600_000;
    let (ws_a, acct_a) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            "gmail:alice-hardening@example.com",
            "alice-hardening@example.com",
            Some("sub-alice-hardening"),
            None,
            &GmailOAuthTokens {
                access_token: "tok-a".to_string(),
                refresh_token: "ref-a".to_string(),
                expires_at_ms: future_exp,
                scopes: vec![],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();
    let (ws_b, acct_b) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            "gmail:bob-hardening@example.com",
            "bob-hardening@example.com",
            Some("sub-bob-hardening"),
            None,
            &GmailOAuthTokens {
                access_token: "tok-b".to_string(),
                refresh_token: "ref-b".to_string(),
                expires_at_ms: future_exp,
                scopes: vec![],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();

    let accounts = store.list_accounts().await.unwrap();
    let acct_a_row = accounts
        .iter()
        .find(|a| a.account_id == acct_a)
        .unwrap()
        .clone();
    let acct_b_row = accounts
        .iter()
        .find(|a| a.account_id == acct_b)
        .unwrap()
        .clone();

    // 1. Bootstrap + immediate chase captures msg-during-scan and handles uint64 > i64::MAX + Watch.
    sync_engine
        .sync_account(&saved, Some(&base_url), &acct_a_row)
        .await
        .expect("bootstrap + chase");
    let st1 = store.get_sync_state(ws_a, acct_a).await.unwrap().unwrap();
    assert_eq!(st1.history_id, Some(18_446_744_073_709_551_601));
    assert_eq!(
        st1.observed_latest_history_id,
        Some(18_446_744_073_709_551_605)
    );
    assert_eq!(mock.watch_calls.load(Ordering::SeqCst), 1);

    // Verify msg-during-scan was persisted immediately.
    type SyncSnap = (
        bool,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<Vec<String>>,
    );
    let during_scan_row: Option<SyncSnap> =
        sqlx::query_as(
            "SELECT message_exists, deleted_at, gmail_label_ids FROM facai.gmail_message_sync_snapshot($1, $2, 'msg-during-scan')",
        )
        .bind(ws_a)
        .bind(acct_a)
        .fetch_optional(&pool)
        .await
        .unwrap();
    assert!(
        during_scan_row
            .as_ref()
            .is_some_and(|r| r.0 && r.1.is_none())
    );

    // 2. Out-of-order Pub/Sub updates observed_latest_history_id without jumping processed_history_id.
    store
        .record_observed_history_id(ws_a, acct_a, 18_446_744_073_709_551_610)
        .await
        .unwrap();
    store
        .record_observed_history_id(ws_a, acct_a, 18_446_744_073_709_551_608)
        .await
        .unwrap();
    let st_obs = store.get_sync_state(ws_a, acct_a).await.unwrap().unwrap();
    assert_eq!(st_obs.history_id, Some(18_446_744_073_709_551_601));
    assert_eq!(
        st_obs.observed_latest_history_id,
        Some(18_446_744_073_709_551_610)
    );

    // 3. Page 2 503 failure must NOT advance processed_history_id.
    let err = sync_engine
        .sync_account(&saved, Some(&base_url), &acct_a_row)
        .await
        .unwrap_err();
    assert!(err.is_retryable_read());
    let st_after_503 = store.get_sync_state(ws_a, acct_a).await.unwrap().unwrap();
    assert_eq!(st_after_503.history_id, Some(18_446_744_073_709_551_601));
    assert_eq!(st_after_503.sync_status, "error");

    // 4. Recovery succeeds: TRASH label != permanent delete, messagesDeleted = permanent delete,
    //    bad message isolated -> status = 'repair_needed'.
    sync_engine
        .sync_account(&saved, Some(&base_url), &acct_a_row)
        .await
        .expect("recovery sync");
    let st_recovered = store.get_sync_state(ws_a, acct_a).await.unwrap().unwrap();
    assert_eq!(st_recovered.history_id, Some(18_446_744_073_709_551_610));
    assert_eq!(st_recovered.sync_status, "repair_needed");
    assert_eq!(st_recovered.unresolved_bad_messages, 1);

    let msg1_snap: (bool, Option<chrono::DateTime<chrono::Utc>>, Option<Vec<String>>) =
        sqlx::query_as(
            "SELECT message_exists, deleted_at, gmail_label_ids FROM facai.gmail_message_sync_snapshot($1, $2, 'msg-1')",
        )
        .bind(ws_a)
        .bind(acct_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(msg1_snap.1.is_none(), "TRASH label must not set deleted_at");
    assert!(
        msg1_snap
            .2
            .as_deref()
            .is_some_and(|labels| labels.iter().any(|l| l == "TRASH")),
        "TRASH label must be persisted"
    );

    let scan_msg_snap: (bool, Option<chrono::DateTime<chrono::Utc>>, Option<Vec<String>>) =
        sqlx::query_as(
            "SELECT message_exists, deleted_at, gmail_label_ids FROM facai.gmail_message_sync_snapshot($1, $2, 'msg-during-scan')",
        )
        .bind(ws_a)
        .bind(acct_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        scan_msg_snap.1.is_some(),
        "messagesDeleted must set deleted_at"
    );

    // 5. Stale worker CAS protection: stale lease cannot overwrite cursor.
    let stale_ok = store
        .advance_processed_history_cas(
            ws_a,
            acct_a,
            Uuid::new_v4(),
            18_446_744_073_709_551_614,
            false,
        )
        .await
        .unwrap();
    assert!(!stale_ok);

    // 6. Cross-mailbox rate-limit isolation: 429 on A does not block B.
    mock.rate_limit_alice_429.store(true, Ordering::SeqCst);
    let _ = sync_engine
        .sync_account(&saved, Some(&base_url), &acct_a_row)
        .await;
    let st_a_rl = store.get_sync_state(ws_a, acct_a).await.unwrap().unwrap();
    assert_eq!(st_a_rl.sync_status, "rate_limited");
    assert!(st_a_rl.cooldown_until.is_some());

    mock.rate_limit_alice_429.store(false, Ordering::SeqCst);
    sync_engine
        .sync_account(&saved, Some(&base_url), &acct_b_row)
        .await
        .expect("mailbox B must sync independently");
    let st_b = store.get_sync_state(ws_b, acct_b).await.unwrap().unwrap();
    assert_eq!(st_b.history_id, Some(18_446_744_073_709_551_601));
}

#[derive(Default)]
struct SendEdgeMockState {
    draft_refresh_calls: AtomicUsize,
    send_calls: AtomicUsize,
    draft_send_calls: AtomicUsize,
    draft_get_calls: AtomicUsize,
    draft_put_calls: AtomicUsize,
    draft_delete_calls: AtomicUsize,
    remote_draft_recipient: Mutex<Option<String>>,
    submitted_draft: Mutex<Option<Value>>,
    /// Number of initial rfc822msgid lookups that return empty before becoming visible.
    delayed_empty_lookups: AtomicUsize,
    /// Return 2 matching messages to test ambiguous/duplicate match rejection.
    return_duplicate_match: AtomicBool,
    /// Always return empty to test window exhaustion -> blocked.
    always_empty: AtomicBool,
    last_query_msgid: Mutex<Option<String>>,
}

async fn start_send_edge_mock_server(mock: Arc<SendEdgeMockState>) -> String {
    use axum::response::IntoResponse;
    let app = Router::new()
        .route("/token", post(|State(s): State<Arc<SendEdgeMockState>>| async move {
            s.draft_refresh_calls.fetch_add(1, Ordering::SeqCst);
            Json(json!({"access_token":"draft-refreshed","expires_in":3600,"token_type":"Bearer"}))
        }))
        .route(
            "/gmail/v1/users/me/messages/send",
            post(|State(s): State<Arc<SendEdgeMockState>>| async move {
                s.send_calls.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": { "message": "crash after accept" } })),
                )
            }),
        )
        .route(
            "/gmail/v1/users/me/drafts/send",
            post(|State(s): State<Arc<SendEdgeMockState>>, headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
                s.draft_send_calls.fetch_add(1, Ordering::SeqCst);
                if body["id"] == "draft-reauth" && headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some("Bearer draft-refreshed") {
                    return (StatusCode::BAD_REQUEST, Json(json!({"error":{"message":"wrong refreshed token"}})));
                }
                *s.submitted_draft.lock().await = Some(body);
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": { "message": "crash after draft accept" } })),
                )
            }),
        )
        .route(
            "/gmail/v1/users/me/drafts/{id}",
            get(|State(s): State<Arc<SendEdgeMockState>>, axum::extract::Path(id): axum::extract::Path<String>, headers: axum::http::HeaderMap| async move {
                s.draft_get_calls.fetch_add(1, Ordering::SeqCst);
                if id == "draft-reauth" {
                    if headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some("Bearer draft-refreshed") {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"expired"}})));
                    }
                    return (StatusCode::OK, Json(json!({"id":id,"message":{"id":"reauth-msg","labelIds":["DRAFT"],"payload":{"headers":[]}}})));
                }
                if id == "draft-forbidden" {
                    return (StatusCode::FORBIDDEN, Json(json!({"error":{"errors":[{"reason":"insufficientPermissions"}]}})));
                }
                if s.draft_send_calls.load(Ordering::SeqCst) == 0 {
                    // Simulate a second device changing the cloud recipient
                    // after the response snapshot was taken.
                    let previous = "approved@example.test";
                    *s.remote_draft_recipient.lock().await = Some("changed@example.test".to_string());
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "id": id,
                            "message": {
                                "id": "msg-draft-1", "threadId": "th-draft-1", "labelIds": ["DRAFT"],
                                "payload": { "headers": [{ "name": "To", "value": previous }] }
                            }
                        })),
                    );
                }
                // Draft disappeared (404) after send must NEVER be treated as proof of send or non-send.
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": { "message": "draft not found" } })),
                )
            })
            .put(|State(s): State<Arc<SendEdgeMockState>>| async move {
                s.draft_put_calls.fetch_add(1, Ordering::SeqCst);
                StatusCode::BAD_REQUEST
            })
            .delete(|State(s): State<Arc<SendEdgeMockState>>| async move {
                s.draft_delete_calls.fetch_add(1, Ordering::SeqCst);
                StatusCode::BAD_REQUEST
            }),
        )
        .route(
            "/gmail/v1/users/me/messages",
            get(
                |State(s): State<Arc<SendEdgeMockState>>,
                 Query(q): Query<HashMap<String, String>>| async move {
                    if let Some(query) = q.get("q")
                        && query.starts_with("rfc822msgid:")
                    {
                        let target = query
                            .trim_start_matches("rfc822msgid:<")
                            .trim_end_matches('>')
                            .to_string();
                        *s.last_query_msgid.lock().await = Some(target);
                    }
                    if s.always_empty.load(Ordering::SeqCst) {
                        return Json(json!({ "messages": [] })).into_response();
                    }
                    if s.return_duplicate_match.load(Ordering::SeqCst) {
                        return Json(json!({
                            "messages": [
                                { "id": "dup-1", "threadId": "th-1" },
                                { "id": "dup-2", "threadId": "th-1" }
                            ]
                        }))
                        .into_response();
                    }
                    if s.delayed_empty_lookups.load(Ordering::SeqCst) > 0 {
                        s.delayed_empty_lookups.fetch_sub(1, Ordering::SeqCst);
                        return Json(json!({ "messages": [] })).into_response();
                    }
                    Json(json!({
                        "messages": [{ "id": "gm-reconciled-1", "threadId": "th-1" }]
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}",
            get(
                |State(s): State<Arc<SendEdgeMockState>>, Path(id): Path<String>| async move {
                    let msgid = s
                        .last_query_msgid
                        .lock()
                        .await
                        .clone()
                        .unwrap_or_else(|| "edge@getrich.mail".to_string());
                    Json(json!({
                        "id": id,
                        "threadId": "th-1",
                        "labelIds": ["SENT", "INBOX"],
                        "internalDate": "1700000010000",
                        "payload": {
                            "headers": [{ "name": "Message-ID", "value": format!("<{msgid}>") }]
                        }
                    }))
                },
            ),
        )
        .with_state(mock);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_send_reconciliation_and_edge_cases_e2e() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPool::connect(&db_url).await.expect("connect test pg");
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("crypto");

    let mock = Arc::new(SendEdgeMockState {
        delayed_empty_lookups: AtomicUsize::new(1),
        ..Default::default()
    });
    let base_url = start_send_edge_mock_server(Arc::clone(&mock)).await;

    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "send-edge-client".to_string(),
        client_secret: "secret".to_string(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: true,
    };

    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client = GmailClient::new();
    let token_manager = GmailTokenManager::new();
    let sync_engine = GmailSyncEngine::new(store.clone(), client.clone(), token_manager.clone());
    let processor = GmailSendProcessor::new(
        pool.clone(),
        store.clone(),
        client.clone(),
        token_manager.clone(),
    );
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();

    let future_exp = chrono::Utc::now().timestamp_millis() + 3_600_000;
    let (ws, acct) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            "gmail:sender-edge@example.com",
            "sender-edge@example.com",
            Some("sub-sender-edge"),
            Some("Alias Name"),
            &GmailOAuthTokens {
                access_token: "tok-edge".to_string(),
                refresh_token: "ref-edge".to_string(),
                expires_at_ms: future_exp,
                scopes: vec![],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();

    // A. Delayed readback after 500: 1st reconcile returns empty -> stays retrying; 2nd reconcile finds SENT -> succeeded. Still only 1 POST!
    let payload_a = GmailSendJobPayload {
        provider: "gmail".to_string(),
        account_grant: "gmail:sender-edge@example.com".to_string(),
        request_key: "edge-req-a".to_string(),
        rfc_message_id: "edge-a@getrich.mail".to_string(),
        raw_mime_b64: URL_SAFE_NO_PAD.encode("From: alias@example.com\r\n\r\nhi"),
        thread_id: None,
        draft_id: None,
        auto_archive_thread_id: None,
        baseline_last_message_id: None,
        submission_phase: "pending".to_string(),
        gmail_message_id: None,
        gmail_thread_id: None,
        reconcile_attempt: 0,
        account_uuid: Some(acct),
        auth_generation: Some(
            store
                .read_credentials(ws, acct)
                .await
                .unwrap()
                .unwrap()
                .auth_generation,
        ),
        ..Default::default()
    };
    let job_a = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail.send".to_string(),
            subject_ref: format!("gmail:{acct}"),
            dedupe_key: "edge:a".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 6,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap()
    .job
    .id;

    let l1 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_a).bind(l1).bind(serde_json::to_value(&payload_a).unwrap()).execute(&pool).await.unwrap();
    processor
        .process_job(
            &queue,
            job_a,
            l1,
            Some(serde_json::to_value(&payload_a).unwrap()),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);

    // 1st reconciliation -> delayed empty -> stays pending (retry), NO 2nd POST.
    let p_after_1: Value =
        sqlx::query_scalar("SELECT payload FROM facai.background_jobs WHERE id = $1")
            .bind(job_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    let l2 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes' WHERE id = $1")
        .bind(job_a).bind(l2).execute(&pool).await.unwrap();
    processor
        .process_job(&queue, job_a, l2, Some(p_after_1), &saved, Some(&base_url))
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let st_mid: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(st_mid, "pending");

    // 2nd reconciliation -> visible in SENT -> succeeded, NO 2nd POST.
    let p_after_2: Value =
        sqlx::query_scalar("SELECT payload FROM facai.background_jobs WHERE id = $1")
            .bind(job_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    let l3 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes' WHERE id = $1")
        .bind(job_a).bind(l3).execute(&pool).await.unwrap();
    processor
        .process_job(&queue, job_a, l3, Some(p_after_2), &saved, Some(&base_url))
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let st_done: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(st_done, "succeeded");

    // B. Duplicate match in SENT is rejected (never falsely confirmed, never re-sent).
    mock.return_duplicate_match.store(true, Ordering::SeqCst);
    let payload_dup = GmailSendJobPayload {
        request_key: "edge-req-dup".to_string(),
        rfc_message_id: "edge-dup@getrich.mail".to_string(),
        submission_phase: "submitted_uncertain".to_string(),
        ..payload_a.clone()
    };
    let job_dup = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail.send".to_string(),
            subject_ref: format!("gmail:{acct}"),
            dedupe_key: "edge:dup".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 6,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap()
    .job
    .id;
    let ld = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_dup).bind(ld).bind(serde_json::to_value(&payload_dup).unwrap()).execute(&pool).await.unwrap();
    processor
        .process_job(
            &queue,
            job_dup,
            ld,
            Some(serde_json::to_value(&payload_dup).unwrap()),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let st_dup: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_dup)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_ne!(st_dup, "succeeded");

    // C. Exhausted empty readback -> blocked (send_unconfirmed), NO 2nd POST.
    mock.return_duplicate_match.store(false, Ordering::SeqCst);
    mock.always_empty.store(true, Ordering::SeqCst);
    let payload_empty = GmailSendJobPayload {
        request_key: "edge-req-empty".to_string(),
        rfc_message_id: "edge-empty@getrich.mail".to_string(),
        submission_phase: "submitted_uncertain".to_string(),
        reconcile_attempt: 10,
        ..payload_a.clone()
    };
    let job_empty = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail.send".to_string(),
            subject_ref: format!("gmail:{acct}"),
            dedupe_key: "edge:empty".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 6,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap()
    .job
    .id;
    let le = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_empty).bind(le).bind(serde_json::to_value(&payload_empty).unwrap()).execute(&pool).await.unwrap();
    processor
        .process_job(
            &queue,
            job_empty,
            le,
            Some(serde_json::to_value(&payload_empty).unwrap()),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    let st_empty: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_empty)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(st_empty, "blocked");

    // D. Draft send crash -> reconciled via SENT only, never re-invokes drafts.send.
    mock.always_empty.store(false, Ordering::SeqCst);
    let frozen_mime = concat!(
        "From: alias@example.com\r\n",
        "To: approved@example.test\r\n",
        "Cc: cc@example.test\r\n",
        "Bcc: bcc@example.test\r\n",
        "Message-ID: <edge-draft@getrich.mail>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=frozen\r\n\r\n",
        "--frozen\r\nContent-Type: text/plain\r\n\r\nhi\r\n",
        "--frozen\r\nContent-Type: application/octet-stream\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\nAAEC/w==\r\n",
        "--frozen--\r\n"
    );
    let payload_draft = GmailSendJobPayload {
        request_key: "edge-req-draft".to_string(),
        rfc_message_id: "edge-draft@getrich.mail".to_string(),
        draft_id: Some("draft-1".to_string()),
        raw_mime_b64: URL_SAFE_NO_PAD.encode(frozen_mime),
        thread_id: Some("th-draft-1".to_string()),
        submission_phase: "pending".to_string(),
        ..payload_a
    };
    let job_draft = JobQueueStore::enqueue(
        &queue,
        &JobSubmission {
            kind: "mail.send".to_string(),
            subject_ref: format!("gmail:{acct}"),
            dedupe_key: "edge:draft".to_string(),
            run_at: chrono::Utc::now(),
            max_attempts: 6,
            correlation: Default::default(),
        },
    )
    .await
    .unwrap()
    .job
    .id;
    let ldr1 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_draft).bind(ldr1).bind(serde_json::to_value(&payload_draft).unwrap()).execute(&pool).await.unwrap();
    let sends_before_draft = mock.send_calls.load(Ordering::SeqCst);
    processor
        .process_job(
            &queue,
            job_draft,
            ldr1,
            Some(serde_json::to_value(&payload_draft).unwrap()),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), sends_before_draft);
    assert_eq!(mock.draft_send_calls.load(Ordering::SeqCst), 1);

    let sent = mock.submitted_draft.lock().await.clone().unwrap();
    assert_eq!(sent["id"], "draft-1");
    assert_eq!(sent["message"]["threadId"], "th-draft-1");
    assert_eq!(
        URL_SAFE_NO_PAD
            .decode(sent["message"]["raw"].as_str().unwrap())
            .unwrap(),
        frozen_mime.as_bytes()
    );
    assert_eq!(
        mock.remote_draft_recipient.lock().await.as_deref(),
        Some("changed@example.test")
    );
    assert_eq!(mock.draft_put_calls.load(Ordering::SeqCst), 0);

    let mut p_draft_2: Value =
        sqlx::query_scalar("SELECT payload FROM facai.background_jobs WHERE id = $1")
            .bind(job_draft)
            .fetch_one(&pool)
            .await
            .unwrap();
    // Compatibility with an interrupted pre-0104 process whose durable fence
    // committed but whose JSON phase remained pending: do not resubmit.
    p_draft_2["submissionPhase"] = json!("pending");
    let ldr2 = Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status = 'running', lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
        .bind(job_draft).bind(ldr2).bind(&p_draft_2).execute(&pool).await.unwrap();
    processor
        .process_job(
            &queue,
            job_draft,
            ldr2,
            Some(p_draft_2),
            &saved,
            Some(&base_url),
        )
        .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), sends_before_draft);
    assert_eq!(mock.draft_send_calls.load(Ordering::SeqCst), 1);
    let st_draft: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(job_draft)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(st_draft, "succeeded");
    assert_eq!(mock.draft_get_calls.load(Ordering::SeqCst), 1);
    assert_eq!(mock.draft_delete_calls.load(Ordering::SeqCst), 0);

    // F. Identity changes and DB outages before vs after the durable send
    // fence, plus real HTTP draft preflight 401/403/404. No hidden POSTs.
    let broken_pool = PgPool::connect(&db_url).await.unwrap();
    broken_pool.close().await;
    let broken_store = PostgresGmailStore::new(
        broken_pool,
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let broken = GmailSendProcessor::new(
        pool.clone(),
        broken_store,
        client.clone(),
        token_manager.clone(),
    );
    // The preceding burst of reconciliation reads deliberately shares one
    // quota budget. Isolate the authentication regression, so it cannot pass
    // or fail merely because that unrelated burst delays send admission.
    let reauth_processor = GmailSendProcessor::new(
        pool.clone(),
        store.clone(),
        GmailClient::new(),
        token_manager.clone(),
    );
    for (name, draft, started, stale, unavailable, status, expected_posts) in [
        ("stale-before", None, false, true, false, "failed", 0),
        ("stale-after", None, true, true, false, "blocked", 0),
        ("db-before", None, false, false, true, "pending", 0),
        ("db-after", None, true, false, true, "pending", 0),
        (
            "forbidden",
            Some("draft-forbidden"),
            false,
            false,
            false,
            "failed",
            0,
        ),
        (
            "missing",
            Some("draft-missing"),
            false,
            false,
            false,
            "failed",
            0,
        ),
        (
            "reauth",
            Some("draft-reauth"),
            false,
            false,
            false,
            "pending",
            1,
        ),
    ] {
        let mut payload = payload_draft.clone();
        payload.request_key = format!("edge-test-{name}");
        payload.rfc_message_id = format!("{name}@getrich.mail");
        payload.draft_id = draft.map(str::to_string);
        if stale {
            payload.auth_generation = Some(i32::MAX);
        }
        payload.submission_phase = if started {
            "submitted_uncertain"
        } else {
            "pending"
        }
        .into();
        let id = JobQueueStore::enqueue(
            &queue,
            &JobSubmission {
                kind: "mail.send".into(),
                subject_ref: format!("gmail:{acct}"),
                dedupe_key: format!("edge:{name}"),
                run_at: chrono::Utc::now(),
                max_attempts: 6,
                correlation: Default::default(),
            },
        )
        .await
        .unwrap()
        .job
        .id;
        let lease = Uuid::new_v4();
        let raw = serde_json::to_value(&payload).unwrap();
        sqlx::query("UPDATE facai.background_jobs SET status='running', mail_submission_started=$2, lease_token=$3, lease_until=clock_timestamp()+interval '2 minutes', payload=$4 WHERE id=$1")
            .bind(id).bind(started).bind(lease).bind(&raw).execute(&pool).await.unwrap();
        let before =
            mock.send_calls.load(Ordering::SeqCst) + mock.draft_send_calls.load(Ordering::SeqCst);
        let p = if unavailable {
            &broken
        } else if name == "reauth" {
            &reauth_processor
        } else {
            &processor
        };
        p.process_job(&queue, id, lease, Some(raw), &saved, Some(&base_url))
            .await;
        let (actual, fence, stored): (String, Option<bool>, Value) = sqlx::query_as(
            "SELECT status, mail_submission_started, payload FROM facai.background_jobs WHERE id=$1")
            .bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(actual, status, "{name}");
        assert_eq!(
            mock.send_calls.load(Ordering::SeqCst) + mock.draft_send_calls.load(Ordering::SeqCst),
            before + expected_posts,
            "{name}: draft_gets={}, refreshes={}, fence={fence:?}, phase={}",
            mock.draft_get_calls.load(Ordering::SeqCst),
            mock.draft_refresh_calls.load(Ordering::SeqCst),
            stored["submissionPhase"]
        );
        if name == "reauth" {
            assert_eq!(fence, Some(true));
            assert_eq!(stored["submissionPhase"], "submitted_uncertain");
            assert_eq!(
                mock.submitted_draft.lock().await.as_ref().unwrap()["id"],
                "draft-reauth"
            );
        }
        if unavailable {
            assert_eq!(fence == Some(true), started);
            assert_eq!(stored["rawMimeB64"], payload.raw_mime_b64);
        }
    }
    assert_eq!(mock.draft_refresh_calls.load(Ordering::SeqCst), 1);

    // E. Same message carrying both SENT + INBOX labels upserts idempotently without duplicate rows.
    let self_msg = getrich_integrations::gmail::types::MessageResource {
        id: "gm-self-1".to_string(),
        thread_id: Some("th-self".to_string()),
        label_ids: vec!["SENT".to_string(), "INBOX".to_string()],
        snippet: Some("Self".to_string()),
        history_id: Some(200),
        internal_date: Some(1_700_000_010_000),
        payload: None,
        size_estimate: None,
        raw: None,
    };
    sync_engine
        .persist_message_resource(ws, acct, "sender-edge@example.com", &self_msg)
        .await
        .unwrap();
    sync_engine
        .persist_message_resource(ws, acct, "sender-edge@example.com", &self_msg)
        .await
        .unwrap();
    let snap: (bool, Option<chrono::DateTime<chrono::Utc>>, Option<Vec<String>>) = sqlx::query_as(
        "SELECT message_exists, deleted_at, gmail_label_ids FROM facai.gmail_message_sync_snapshot($1, $2, 'gm-self-1')",
    )
    .bind(ws)
    .bind(acct)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(snap.0 && snap.1.is_none());
    let labels = snap.2.unwrap();
    assert!(labels.contains(&"SENT".to_string()) && labels.contains(&"INBOX".to_string()));
}

static ROUTER_E2E_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// These long scenarios poll the entire Axum router inline. In debug builds
// their combined frames can exceed libtest's default stack. Keep the extra
// stack local to the two fixtures and propagate any panic to the test runner.
fn run_router_fixture<F: std::future::Future<Output = ()> + 'static>(fixture: fn() -> F) {
    let result = std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(Box::pin(fixture()));
        })
        .unwrap()
        .join();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[test]
#[ignore = "requires isolated PostgreSQL fixture"]
fn gmail_real_router_auth_pubsub_role_and_supervisor_e2e() {
    run_router_fixture(router_auth_pubsub_role_and_supervisor);
}

async fn router_auth_pubsub_role_and_supervisor() {
    let _guard = ROUTER_E2E_LOCK.lock().await;
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode, header},
    };
    use tower::ServiceExt;

    let db_url = std::env::var("GETRICH_GMAIL_SEND_SUPERVISOR_TEST_DB_URL")
        .expect("isolated postgres test database URL");
    let pool = getrich_db::pool::open_url_pool(&db_url, 5).await.unwrap();

    // The real send supervisor drains every due job in its queue. A dedicated
    // clean database keeps other E2E cases out of this mock provider's scope.
    let existing_jobs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs WHERE queue='mail_send'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        existing_jobs, 0,
        "send supervisor fixture must be exclusive"
    );

    // 1. Verify 0099 blocked any legacy Nylas mail.send jobs.
    let legacy_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO facai.background_jobs
           (id, workspace_id, queue, job_type, subject_ref, dedupe_key, status, payload)
         VALUES ($1, $2, 'mail_send', 'mail.send', 'mail/legacy/1', 'legacy-nylas-1', 'pending',
                 '{\"provider\":\"nylas\",\"account_id\":\"legacy-grant\"}'::jsonb)",
    )
    .bind(legacy_id)
    .bind(getrich_db::jobs::SYSTEM_WORKSPACE_ID)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE facai.background_jobs
         SET status = 'blocked', lease_token = NULL, lease_until = NULL,
             payload = coalesce(payload, '{}'::jsonb) || '{\"blocked_reason\":\"nylas_migrated_blocked\"}'::jsonb
         WHERE id = $1 AND coalesce(payload->>'provider', 'nylas') <> 'gmail'",
    )
    .bind(legacy_id)
    .execute(&pool)
    .await
    .unwrap();
    let legacy_status: String =
        sqlx::query_scalar("SELECT status FROM facai.background_jobs WHERE id = $1")
            .bind(legacy_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(legacy_status, "blocked");

    // 2. Spin up mock Gmail API + real AppState + real Router.
    let mock = Arc::new(MockGmailState::default());
    let base_url = start_mock_gmail_server(Arc::clone(&mock)).await;

    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    const HOST: &str = "desk.example.test";
    const ORIGIN: &str = "https://desk.example.test";
    const EMAIL: &str = "admin@example.test";

    let crypto = getrich_core::crypto::CredentialCrypto::from_encoded(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    )
    .unwrap();
    let sessions = Arc::new(getrich_server::auth::AccountSessionStore::new(
        Some(VERIFIER.to_owned()),
        Some(EMAIL.to_owned()),
        true,
        443,
    ));
    let (token, _) = sessions
        .authenticate(EMAIL, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = sessions.cookie_header(&token, 600);
    let cookie = cookie.split(';').next().unwrap().to_string();

    let settings_store = getrich_db::integration_settings::IntegrationSettingsStore::new(
        pool.clone(),
        crypto.clone(),
    );
    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "router-client-id".to_string(),
        client_secret: "router-client-secret".to_string(),
        pubsub_project_id: Some("gcp-proj".to_string()),
        pubsub_topic: Some("gmail-topic".to_string()),
        pubsub_subscription: Some("gmail-sub".to_string()),
        pubsub_audience: None, // Intentionally missing to test fail-closed!
        pubsub_service_account_email: None,
        pubsub_enabled: true,
        sync_enabled: true,
        tracking_enabled: true,
    };
    let existing_rev = settings_store
        .read::<SavedGmailSettings>(getrich_db::integration_settings::Provider::Gmail)
        .await
        .unwrap()
        .map(|(r, _)| r);
    settings_store
        .write(
            getrich_db::integration_settings::Provider::Gmail,
            existing_rev,
            &saved,
        )
        .await
        .unwrap()
        .unwrap();
    let mut admin = getrich_server::integration_settings::IntegrationAdministration::new(
        settings_store,
        false,
        false,
        false,
    )
    .await
    .unwrap();
    admin.gmail_origin_override = Some(base_url.clone());

    let gmail_store = PostgresGmailStore::new(pool.clone(), crypto.clone());
    let (ws, acct) = gmail_store
        .upsert_account_with_tokens(
            "router-client-id",
            "gmail:real@example.com",
            "real@example.com",
            Some("sub-real"),
            Some("Real User"),
            &GmailOAuthTokens {
                access_token: "valid-token".to_string(),
                refresh_token: "valid-refresh".to_string(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();
    let acct_opaque = getrich_server::gmail_mail_ops::gmail_account_opaque_id(
        Some(&crypto),
        "gmail:real@example.com",
    );

    let archive = getrich_db::mail_archive::MailArchiveStore::new(pool.clone());
    let mail_runtime = Arc::new(getrich_server::state::MailRuntime {
        archive: Some(archive),
        handles: Default::default(),
        handle_secret: [23; 32],
        picture_cache: Default::default(),
    });
    let (codex, codex_enabled, agent_runtime) = getrich_server::state::build_agent_subsystems(
        &std::env::temp_dir().join("getrich-router-e2e"),
        false,
    );
    let config = getrich_server::config::AppConfig {
        runtime: getrich_server::config::RuntimeMode::Docker,
        mail_provider: getrich_server::config::MailProviderMode::Gmail,
        dev_mode: false,
        public_origin: ORIGIN.to_owned(),
        allowed_hosts: vec![HOST.to_owned()],
        port: 4180,
        public_port: 443,
        admin_email: Some(EMAIL.to_owned()),
        admin_verifier: Some(VERIFIER.to_owned()),
        production_admin: true,
        local_mail_sync: false,
        frankfurter_defaults: None,
        web_push_enabled: false,
        web_push_vapid_file: String::new(),
        mail_pixel_origin: None,
        app_data_dir: Default::default(),
        dist_dir: Default::default(),
    };
    let state = Arc::new(getrich_server::state::AppState {
        config,
        crypto: Some(crypto.clone()),
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: None,
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: tokio::sync::Mutex::default(),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: GmailClient::new(),
        gmail_store: Some(gmail_store.clone()),
        gmail_token_manager: GmailTokenManager::new(),
        mail: Some(mail_runtime),
        push: None,
        notifications: None,
        tasks: None,
        integrations: Some(admin),
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
    });
    let app = getrich_server::routes::build_router(Arc::clone(&state));

    // A canceled Google consent follows the exact bound intent through the
    // two-step callback and returns to its initiating page, without provider I/O.
    let mut intents = Vec::new();
    for destination in ["mail", "settings"] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/integrations/gmail/authorize")
                    .header(header::HOST, HOST)
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::COOKIE, cookie.as_str())
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({"returnTo":destination}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let scoped = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|h| h.to_str().unwrap())
            .find(|s| s.starts_with("fcj_gmail_state_"))
            .expect("scoped Gmail intent cookie")
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let value: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let url = url::Url::parse(value["url"].as_str().unwrap()).unwrap();
        let state = url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .into_owned();
        intents.push((state, scoped));
    }
    let (first_state, first_cookie) = &intents[0];
    let path = format!("/api/integrations/gmail/callback?error=access_denied&state={first_state}");
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(&path)
                .header(header::HOST, HOST)
                .header(header::COOKIE, first_cookie.as_str())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/html")
    );

    let sessions = state.sessions.as_ref().unwrap();
    let (other_token, _) = sessions
        .authenticate(EMAIL, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let other_cookie = sessions.cookie_header(&other_token, 600);
    let wrong_cookie = format!(
        "{}; {first_cookie}",
        other_cookie.split(';').next().unwrap()
    );
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("{path}&finish=1"))
                .header(header::HOST, HOST)
                .header(header::COOKIE, wrong_cookie.as_str())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FOUND);
    assert!(
        response.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .ends_with("/app/settings/mail?gmail_oauth=denied")
    );
    assert!(!response.headers().contains_key(header::SET_COOKIE));

    for (state, scoped) in &intents {
        let path =
            format!("/api/integrations/gmail/callback?error=access_denied&state={state}&finish=1");
        let combined = format!("{cookie}; {scoped}");
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(&path)
                    .header(header::HOST, HOST)
                    .header(header::COOKIE, combined.as_str())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FOUND);
        let destination = if state == first_state {
            "/app/mail?gmail_oauth=denied"
        } else {
            "/app/settings/mail?gmail_oauth=denied"
        };
        assert!(
            response.headers()[header::LOCATION]
                .to_str()
                .unwrap()
                .ends_with(destination)
        );
        let cleared = response.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(cleared.starts_with(&format!("{}=;", scoped.split('=').next().unwrap())));
        assert!(cleared.contains("Max-Age=0"));
        assert_eq!(
            response
                .headers()
                .get_all(header::SET_COOKIE)
                .iter()
                .count(),
            1
        );

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(&path)
                    .header(header::HOST, HOST)
                    .header(header::COOKIE, combined.as_str())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FOUND);
        assert!(
            response.headers()[header::LOCATION]
                .to_str()
                .unwrap()
                .ends_with("/app/settings/mail?gmail_oauth=denied")
        );
        assert!(!response.headers().contains_key(header::SET_COOKIE));
    }

    // 3. P0-1 Negative Auth Matrix: anonymous / wrong Origin / wrong Host must return 401/403 with 0 provider hits.
    for (method, path, body_str, send_cookie, origin_hdr) in [
        ("GET", "/api/mail/accounts", None, false, ORIGIN),
        (
            "GET",
            "/api/mail/accounts",
            None,
            true,
            "https://evil.example.test",
        ),
        (
            "GET",
            &format!("/api/mail/connection-check?account={acct_opaque}"),
            None,
            false,
            ORIGIN,
        ),
        (
            "GET",
            &format!("/api/mail/aliases?account={acct_opaque}"),
            None,
            false,
            ORIGIN,
        ),
        (
            "POST",
            &format!("/api/mail/send?account={acct_opaque}"),
            Some("{}"),
            false,
            ORIGIN,
        ),
        (
            "GET",
            &format!("/api/mail/scheduled?account={acct_opaque}"),
            None,
            false,
            ORIGIN,
        ),
        (
            "POST",
            &format!("/api/mail/scheduled?account={acct_opaque}"),
            Some("{}"),
            true,
            "https://evil.example.test",
        ),
        (
            "POST",
            &format!("/api/mail/unread?account={acct_opaque}"),
            Some("{}"),
            false,
            ORIGIN,
        ),
        (
            "POST",
            &format!("/api/mail/disconnect?account={acct_opaque}"),
            Some("{}"),
            false,
            ORIGIN,
        ),
    ] {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::ORIGIN, origin_hdr)
            .header("sec-fetch-site", "same-origin")
            .header(header::CONTENT_TYPE, "application/json");
        if send_cookie {
            builder = builder.header(header::COOKIE, &cookie);
        }
        let req = builder
            .body(body_str.map_or_else(Body::empty, |s| Body::from(s.to_string())))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert!(
            res.status() == StatusCode::UNAUTHORIZED || res.status() == StatusCode::FORBIDDEN,
            "expected 401/403 for {method} {path} (cookie={send_cookie}, origin={origin_hdr}), got {}",
            res.status()
        );
    }
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 0);

    // Avatar route: no photo on one contact is not evidence that the entire
    // mailbox lacks a source. Old Gmail grants still have their account
    // profile, and provider failure cannot populate the negative cache.
    let lookup_picture = |email: &str, authenticated: bool| {
        let mut builder = Request::builder()
            .method("GET")
            .uri(format!(
                "/api/mail/contact-picture?account={acct_opaque}&email={email}"
            ))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin");
        if authenticated {
            builder = builder.header(header::COOKIE, &cookie);
        }
        app.clone().oneshot(builder.body(Body::empty()).unwrap())
    };
    assert_eq!(
        lookup_picture("real@example.com", false)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(mock.userinfo_calls.load(Ordering::SeqCst), 0);
    let no_scope = lookup_picture("known@example.com", true).await.unwrap();
    assert_eq!(no_scope.status(), StatusCode::OK);
    let no_scope: Value =
        serde_json::from_slice(&to_bytes(no_scope.into_body(), 16384).await.unwrap()).unwrap();
    assert!(no_scope["url"].is_null());
    assert_eq!(no_scope["source"], "initials");
    assert_eq!(mock.people_search_calls.load(Ordering::SeqCst), 0);

    // Isolated public-brand result: no real DNS, Google or arbitrary HTTPS
    // access in the router fixture. It is independent of People permission,
    // shares the public domain entry across addresses, and is not "contact".
    let brand_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
    state
        .mail
        .as_ref()
        .unwrap()
        .picture_cache
        .lookup_or_fetch(
            getrich_server::state::PictureCacheKey {
                provider: "brand",
                config_scope: String::new(),
                account_id: String::new(),
                email: "google.com".into(),
            },
            chrono::Utc::now().timestamp_millis(),
            || async { Ok(Some(brand_png.to_owned())) },
        )
        .await
        .unwrap();
    for email in ["support@google.com", "billing@google.com"] {
        let response = lookup_picture(email, true).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let picture: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 16384).await.unwrap()).unwrap();
        assert_eq!(picture["url"], brand_png);
        assert_eq!(picture["source"], "brand");
    }
    assert_eq!(mock.people_search_calls.load(Ordering::SeqCst), 0);
    mock.userinfo_fail_once.store(true, Ordering::SeqCst);
    assert_eq!(
        lookup_picture("real@example.com", true)
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    for _ in 0..2 {
        let self_photo = lookup_picture("real@example.com", true).await.unwrap();
        assert_eq!(self_photo.status(), StatusCode::OK);
        let self_photo: Value =
            serde_json::from_slice(&to_bytes(self_photo.into_body(), 16384).await.unwrap())
                .unwrap();
        assert_eq!(
            self_photo["url"],
            "https://lh3.googleusercontent.com/avatar-2"
        );
        assert_eq!(self_photo["source"], "contact");
    }
    assert_eq!(mock.userinfo_calls.load(Ordering::SeqCst), 2);

    // Simulate an explicit, pre-existing optional contacts permission, not a
    // mandatory default OAuth scope. Reauthorization must bypass both the
    // prior missing-contact cache and the previous positive own-profile cache.
    gmail_store
        .upsert_account_with_tokens(
            "router-client-id",
            "gmail:real@example.com",
            "real@example.com",
            Some("sub-real"),
            Some("Real User"),
            &GmailOAuthTokens {
                access_token: "valid-token".to_owned(),
                refresh_token: "valid-refresh".to_owned(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec![
                    "https://www.googleapis.com/auth/gmail.modify".to_owned(),
                    "https://www.googleapis.com/auth/contacts.readonly".to_owned(),
                    "https://www.googleapis.com/auth/contacts.other.readonly".to_owned(),
                ],
                token_type: "Bearer".to_owned(),
            },
        )
        .await
        .unwrap();
    let self_photo = lookup_picture("real@example.com", true).await.unwrap();
    let self_photo: Value =
        serde_json::from_slice(&to_bytes(self_photo.into_body(), 16384).await.unwrap()).unwrap();
    assert_eq!(
        self_photo["url"],
        "https://lh3.googleusercontent.com/avatar-3"
    );
    let contact = lookup_picture("known@example.com", true).await.unwrap();
    assert_eq!(contact.status(), StatusCode::OK);
    let contact: Value =
        serde_json::from_slice(&to_bytes(contact.into_body(), 16384).await.unwrap()).unwrap();
    assert_eq!(
        contact["url"],
        "https://lh3.googleusercontent.com/contact-picture"
    );
    mock.people_search_fail_once.store(true, Ordering::SeqCst);
    assert_eq!(
        lookup_picture("missing@example.com", true)
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let missing = lookup_picture("missing@example.com", true).await.unwrap();
    assert_eq!(missing.status(), StatusCode::OK);
    let missing: Value =
        serde_json::from_slice(&to_bytes(missing.into_body(), 16384).await.unwrap()).unwrap();
    assert!(
        missing["url"].is_null(),
        "unmatched email must not reuse a different contact's photo"
    );
    assert_eq!(mock.people_warmup_calls.load(Ordering::SeqCst), 1);
    assert_eq!(mock.people_search_calls.load(Ordering::SeqCst), 3);
    for _ in 0..2 {
        let response = lookup_picture("other@example.com", true).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let picture: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 16384).await.unwrap()).unwrap();
        assert_eq!(
            picture["url"],
            "https://lh3.googleusercontent.com/other-picture"
        );
        assert_eq!(picture["source"], "contact");
    }
    assert_eq!(mock.other_contacts_calls.load(Ordering::SeqCst), 1);

    // 4. P0-2 Pub/Sub fail-closed when audience/subscription/SA missing.
    let pubsub_rows_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.gmail_pubsub_notifications")
            .fetch_one(&pool)
            .await
            .unwrap();
    let pubsub_app = getrich_server::public_mail::gmail_pubsub::router(Arc::new(
        getrich_server::public_mail::gmail_pubsub::GmailPubSubState {
            allowed_hosts: Some(vec![HOST.to_string()]),
            settings: tokio::sync::watch::channel(Some(saved.clone())).1,
            override_origin: Some(base_url.clone()),
            client: GmailClient::new(),
            store: gmail_store.clone(),
        },
    ));
    let pubsub_req = Request::builder()
        .method("POST")
        .uri("/webhooks/gmail/pubsub")
        .header(header::HOST, HOST)
        .body(Body::from("{}"))
        .unwrap();
    let pubsub_res = pubsub_app.oneshot(pubsub_req).await.unwrap();
    assert_eq!(pubsub_res.status(), StatusCode::UNAUTHORIZED);
    let pubsub_rows_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.gmail_pubsub_notifications")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(pubsub_rows_after, pubsub_rows_before);

    // 5. P0-3 Least-privilege getrich_mail_app DB role scoped reads via real HTTP router & SECURITY DEFINER SQL.
    let receipt_at = chrono::Utc::now().timestamp();
    let _msg_id = gmail_store
        .upsert_archived_message(
            ws,
            acct,
            &serde_json::json!({
                "id": "gm-role-1",
                "thread_id": "th-role-1",
                "subject": "Role Scoped Subject",
                "snippet": "Role Scoped Snippet",
                "date": receipt_at,
                "body_text": "Receipt fixture",
                "direction": "inbound",
                "unread": true,
                "starred": false,
                "from": [{"name": "Alice", "email": "alice@example.com"}],
                "label_ids": ["INBOX", "UNREAD"]
            }),
            chrono::Utc::now(),
        )
        .await
        .unwrap();
    let previews: Vec<(String, String)> = sqlx::query_as(
        "SELECT external_id, subject FROM facai.read_local_mail_notification_preview('router-client-id', 'google', 'gmail:real@example.com')",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        previews
            .iter()
            .any(|(tid, subj)| tid == "th-role-1" && subj == "Role Scoped Subject")
    );

    let unread_req = Request::builder()
        .method("GET")
        .uri(format!("/api/mail/unread-count?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let unread_res = app.clone().oneshot(unread_req).await.unwrap();
    assert_eq!(unread_res.status(), StatusCode::OK);
    let unread_json: Value =
        serde_json::from_slice(&to_bytes(unread_res.into_body(), 64 * 1024).await.unwrap())
            .unwrap();
    assert!(unread_json["unreadCount"].as_u64().unwrap_or(0) >= 1);

    let preview_req = Request::builder()
        .method("GET")
        .uri(format!(
            "/api/mail/notification-preview?account={acct_opaque}"
        ))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let preview_res = app.clone().oneshot(preview_req).await.unwrap();
    assert_eq!(preview_res.status(), StatusCode::OK);
    let preview_json: Value =
        serde_json::from_slice(&to_bytes(preview_res.into_body(), 64 * 1024).await.unwrap())
            .unwrap();
    assert!(!preview_json["messages"].as_array().unwrap().is_empty());

    // The sync-status HTTP contract exposes the same semantic revision as
    // desktop replication. Repeated checks must not move it; a local label
    // write should move it without depending on Gmail's History cursor.
    let revision_request = || {
        Request::builder()
            .method("GET")
            .uri(format!("/api/mail/sync-status?account={acct_opaque}"))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap()
    };
    let read_revision = |response: axum::response::Response| async move {
        assert_eq!(response.status(), StatusCode::OK);
        let value: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        value["dataRevision"]
            .as_str()
            .expect("semantic revision")
            .parse::<i64>()
            .unwrap()
    };
    let first_revision =
        read_revision(app.clone().oneshot(revision_request()).await.unwrap()).await;
    assert!(first_revision > 0);
    assert_eq!(
        read_revision(app.clone().oneshot(revision_request()).await.unwrap()).await,
        first_revision
    );
    sqlx::query("SELECT facai.patch_gmail_message_labels($1,$2,$3,$4,$5,$6)")
        .bind("router-client-id")
        .bind("google")
        .bind("gmail:real@example.com")
        .bind(vec!["gm-role-1"])
        .bind(vec!["STARRED"])
        .bind(Vec::<String>::new())
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        read_revision(app.clone().oneshot(revision_request()).await.unwrap()).await
            > first_revision
    );

    // Batch requests share one authoritative snapshot but a missing mailbox
    // is represented independently, without leaking any raw mailbox identity.
    let missing = "f".repeat(64);
    let batch_request = |accounts: &str, authenticated: bool| {
        let mut builder = Request::builder()
            .method("GET")
            .uri(format!("/api/mail/sync-status-batch?accounts={accounts}"))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin");
        if authenticated {
            builder = builder.header(header::COOKIE, &cookie);
        }
        builder.body(Body::empty()).unwrap()
    };
    let batch_res = app
        .clone()
        .oneshot(batch_request(&format!("{acct_opaque},{missing}"), true))
        .await
        .unwrap();
    assert_eq!(batch_res.status(), StatusCode::OK);
    let batch: Value =
        serde_json::from_slice(&to_bytes(batch_res.into_body(), 64 * 1024).await.unwrap()).unwrap();
    let single_res = app.clone().oneshot(revision_request()).await.unwrap();
    let single: Value =
        serde_json::from_slice(&to_bytes(single_res.into_body(), 64 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(batch["items"][0]["account"], acct_opaque);
    assert_eq!(batch["items"][0]["outcome"], "ok");
    assert_eq!(batch["items"][0]["status"], single);
    assert_eq!(
        chrono::DateTime::parse_from_rfc3339(single["lastReceivedAt"].as_str().unwrap())
            .unwrap()
            .timestamp(),
        receipt_at
    );
    assert_eq!(
        batch["items"][1],
        json!({"account":missing,"outcome":"error","error":"mail_not_connected"})
    );
    for invalid in [
        format!("{acct_opaque},{acct_opaque}"),
        "malformed".to_owned(),
        (1..=17)
            .map(|n| format!("{n:064x}"))
            .collect::<Vec<_>>()
            .join(","),
    ] {
        let res = app
            .clone()
            .oneshot(batch_request(&invalid, true))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }
    let anonymous = app
        .clone()
        .oneshot(batch_request(&acct_opaque, false))
        .await
        .unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);

    // 6. P0-4 & P0-5 Real HTTP POST /api/mail/send -> supervise_gmail_send -> GET /api/mail/send/{jobId}.
    // Stage real binary bodies through the authenticated Axum router, not
    // direct SQL, then exercise the actual send supervisor and Gmail request.
    let draft_local = Uuid::new_v4();
    let prep_key = Uuid::new_v4();
    let stage_uri =
        format!("/api/mail/drafts/attachments?account={acct_opaque}&draftLocalId={draft_local}");
    let stage_request = |method: &str, suffix: String, body: Body| {
        Request::builder()
            .method(method)
            .uri(format!("{stage_uri}{suffix}"))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, &cookie)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .unwrap()
    };
    let begin = app
        .clone()
        .oneshot(stage_request(
            "DELETE",
            format!("&prepareKey={prep_key}"),
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(begin.status(), StatusCode::OK);
    let mut staged_refs = Vec::new();
    for (suffix, bytes) in [
        ("&filename=router-file.bin&clientUploadKey=attachment-router&contentType=application%2Foctet-stream".to_string(), vec![0x41u8; 10_000_000]),
        (format!("&filename=router-cid.png&clientUploadKey=prep%3A{prep_key}%3A0&contentType=image%2Fpng&contentId=router-cid%40fixture"), vec![0x42u8; 8_000_000]),
    ] {
        let res = app.clone().oneshot(stage_request("POST", suffix, Body::from(bytes))).await.unwrap();
        let status = res.status();
        let body: Value = serde_json::from_slice(&to_bytes(res.into_body(), 64 * 1024).await.unwrap()).unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        staged_refs.push(json!({"id":body["id"], "sha256":body["sha256"], "byteSize":body["byteSize"]}));
    }
    let over = app
        .clone()
        .oneshot(stage_request(
            "POST",
            format!("&filename=over.bin&clientUploadKey=prep%3A{prep_key}%3A1"),
            Body::from(vec![0u8]),
        ))
        .await
        .unwrap();
    assert_eq!(over.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let send_body = serde_json::json!({
        "kind": "new",
        "subject": "Real Router Send",
        "body": "<p>Hello via router</p><img src=\"cid:router-cid@fixture\">",
        "requestKey": "router-send-key-1",
        "to": [{"email": "dest@example.com"}],
        "draft": {"mailbox":acct_opaque, "localId":draft_local},
        "stagedAttachments":staged_refs,
        "delaySeconds": 0
    });
    let send_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/send?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(send_body.to_string()))
        .unwrap();
    let send_res = app.clone().oneshot(send_req).await.unwrap();
    assert_eq!(send_res.status(), StatusCode::OK);
    let send_json: Value =
        serde_json::from_slice(&to_bytes(send_res.into_body(), 64 * 1024).await.unwrap()).unwrap();
    let job_id = send_json["jobId"].as_str().unwrap().to_string();
    let frozen_raw: String = sqlx::query_scalar(
        "SELECT payload->>'rawMimeB64' FROM facai.background_jobs WHERE id=$1::uuid",
    )
    .bind(&job_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    use sha2::{Digest, Sha256};
    let frozen_sha = hex::encode(Sha256::digest(frozen_raw.as_bytes()));
    let mime = String::from_utf8(URL_SAFE_NO_PAD.decode(&frozen_raw).unwrap()).unwrap();
    assert!(mime.contains("Content-ID: <router-cid@fixture>"));
    assert!(mime.contains("Content-Disposition: inline;"));
    assert!(mime.contains("Content-Disposition: attachment;"));
    for (filename, expected_len, expected_byte) in [
        ("router-file.bin", 10_000_000, 0x41),
        ("router-cid.png", 8_000_000, 0x42),
    ] {
        let disposition = mime
            .lines()
            .find(|line| line.starts_with("Content-Disposition:") && line.contains(filename))
            .unwrap();
        let section = mime.split_once(disposition).unwrap().1;
        let base64_data = section
            .split_once("\r\n\r\n")
            .unwrap()
            .1
            .split("\r\n--")
            .next()
            .unwrap()
            .replace("\r\n", "");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(base64_data)
            .unwrap();
        assert_eq!(decoded.len(), expected_len);
        assert!(decoded.iter().all(|b| *b == expected_byte));
    }
    drop(mime);
    drop(frozen_raw);

    // Conflicting content with same requestKey must return 409 Conflict.
    let conflict_body = serde_json::json!({
        "kind": "new",
        "subject": "DIFFERENT SUBJECT",
        "body": "<p>Different</p>",
        "requestKey": "router-send-key-1",
        "to": [{"email": "dest@example.com"}],
        "delaySeconds": 0
    });
    let conflict_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/send?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(conflict_body.to_string()))
        .unwrap();
    let conflict_res = app.clone().oneshot(conflict_req).await.unwrap();
    assert_eq!(conflict_res.status(), StatusCode::CONFLICT);

    // A prior committed intent must win over every later rejection attempt,
    // even when the integration is temporarily disabled. A fresh rejection
    // must instead acquire its own durable tombstone before returning proof.
    let protocol_send = |account: &str, payload: &Value, protocol: &str| {
        Request::builder()
            .method("POST")
            .uri(format!("/api/mail/send?account={account}"))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, &cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-getrich-mail-send-protocol", protocol)
            .body(Body::from(payload.to_string()))
            .unwrap()
    };
    let mut disabled = saved.clone();
    disabled.enabled = false;
    state
        .integrations
        .as_ref()
        .unwrap()
        .gmail
        .send_replace(Some(disabled));
    let replay = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &send_body, "4"))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::OK);
    let replay: Value =
        serde_json::from_slice(&to_bytes(replay.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(replay["jobId"], job_id);
    assert!(replay.get("admissionRejected").is_none());
    let replay_conflict = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &conflict_body, "4"))
        .await
        .unwrap();
    assert_eq!(replay_conflict.status(), StatusCode::CONFLICT);
    let replay_conflict: Value = serde_json::from_slice(
        &to_bytes(replay_conflict.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(replay_conflict.get("admissionRejected").is_none());

    let mut rejected = send_body.clone();
    rejected["requestKey"] = json!("router-definite-rejection-1");
    let receipt = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &rejected, "4"))
        .await
        .unwrap();
    assert_eq!(receipt.status(), StatusCode::OK);
    let receipt: Value =
        serde_json::from_slice(&to_bytes(receipt.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(receipt["admissionRejected"], true);
    assert_eq!(receipt["rejectedRequestKey"], rejected["requestKey"]);
    assert_eq!(receipt["state"], "cancelled");
    assert_eq!(receipt["sent"], false);
    assert_eq!(receipt["errorCode"], "integration_disabled");
    let rejected_job_id = receipt["jobId"].as_str().unwrap();
    let rejected_job = sqlx::query_as::<_, (String, Value)>(
        "SELECT status,payload FROM facai.background_jobs WHERE id=$1::uuid",
    )
    .bind(rejected_job_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(rejected_job.0, "cancelled");
    assert_eq!(rejected_job.1["not_admitted"], true);
    assert!(rejected_job.1.get("rawMimeB64").is_none());

    let mut legacy_reject = send_body.clone();
    legacy_reject["requestKey"] = json!("router-legacy-rejection");
    let legacy_response = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &legacy_reject, "2"))
        .await
        .unwrap();
    assert_eq!(legacy_response.status(), StatusCode::CONFLICT);
    let legacy_json: Value = serde_json::from_slice(
        &to_bytes(legacy_response.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(legacy_json.get("admissionRejected").is_none());

    state
        .integrations
        .as_ref()
        .unwrap()
        .gmail
        .send_replace(Some(saved.clone()));
    let late = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &rejected, "4"))
        .await
        .unwrap();
    assert_eq!(late.status(), StatusCode::OK);
    let late: Value =
        serde_json::from_slice(&to_bytes(late.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(late["jobId"], rejected_job_id);
    assert_eq!(late["admissionRejected"], true);
    assert_eq!(late["errorCode"], "integration_disabled");

    // A scoped, read-only Gmail account really rejects the send in
    // enqueue_gmail_send, not in client-side validation.
    let readonly_grant = "gmail:readonly-router@example.com";
    gmail_store
        .upsert_account_with_tokens(
            &saved.client_id,
            readonly_grant,
            "readonly-router@example.com",
            Some("sub-readonly-router"),
            None,
            &GmailOAuthTokens {
                access_token: "readonly-token".into(),
                refresh_token: "readonly-refresh".into(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.readonly".into()],
                token_type: "Bearer".into(),
            },
        )
        .await
        .unwrap();
    let readonly_account =
        getrich_server::gmail_mail_ops::gmail_account_opaque_id(Some(&crypto), readonly_grant);
    let mut auth_reject = send_body.clone();
    auth_reject["requestKey"] = json!("router-auth-rejection");
    auth_reject.as_object_mut().unwrap().remove("draft");
    auth_reject
        .as_object_mut()
        .unwrap()
        .remove("stagedAttachments");
    let auth_receipt = app
        .clone()
        .oneshot(protocol_send(&readonly_account, &auth_reject, "4"))
        .await
        .unwrap();
    assert_eq!(auth_receipt.status(), StatusCode::OK);
    let auth_receipt: Value =
        serde_json::from_slice(&to_bytes(auth_receipt.into_body(), 64 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(auth_receipt["admissionRejected"], true);
    assert_eq!(auth_receipt["errorCode"], "provider_auth");
    // A different mailbox cannot adopt that receipt even with the key.
    let wrong_account = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &auth_reject, "4"))
        .await
        .unwrap();
    assert_eq!(wrong_account.status(), StatusCode::CONFLICT);
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 0);

    // Start real supervise_gmail_send worker (claims "mail.send", NO manual SQL status updates).
    let (settings_tx, _) = tokio::sync::watch::channel(Some(saved.clone()));
    let start_worker = |owner: &str| {
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let processor = GmailSendProcessor::new(
            pool.clone(),
            gmail_store.clone(),
            GmailClient::new(),
            GmailTokenManager::new(),
        )
        .with_sender_authority(&crypto, Some(owner));
        let handle = tokio::spawn(getrich_server::gmail_send::supervise_gmail_send(
            Arc::new(processor),
            settings_tx.subscribe(),
            Some(base_url.clone()),
            stop_rx,
        ));
        (stop_tx, handle)
    };
    let (stop_tx, sup_handle) = start_worker(EMAIL);

    let status_json = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let req = Request::builder()
                .method("GET")
                .uri(format!("/api/mail/send/{job_id}"))
                .header(header::HOST, HOST)
                .header(header::ORIGIN, ORIGIN)
                .header("sec-fetch-site", "same-origin")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let body: Value =
                serde_json::from_slice(&to_bytes(res.into_body(), 64 * 1024).await.unwrap())
                    .unwrap();
            // Provider-confirmed send is terminal before the separately
            // queued local projection. Leave the worker running until the
            // canonical message is observable too, not stop at acceptance.
            if body["state"] == "sent" && body["messageId"].as_str().is_some() {
                break body;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("supervise_gmail_send did not complete mail.send job");

    assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        mock.last_sent_raw_sha.lock().await.as_deref(),
        Some(frozen_sha.as_str())
    );
    assert!(status_json["messageId"].as_str().is_some());
    let released = app
        .clone()
        .oneshot(stage_request("GET", String::new(), Body::empty()))
        .await
        .unwrap();
    assert_eq!(released.status(), StatusCode::OK);
    let released: Value =
        serde_json::from_slice(&to_bytes(released.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(
        released["attachments"],
        json!([]),
        "SENT confirmation releases staged parts"
    );

    // Sensitive rawMimeB64 must be stripped after terminal completion.
    let persisted_payload: Value =
        sqlx::query_scalar("SELECT payload FROM facai.background_jobs WHERE id = $1::uuid")
            .bind(&job_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(persisted_payload.get("rawMimeB64").is_none());

    Box::pin(scheduled_mail_lifecycle(
        &app,
        &pool,
        &mock,
        &cookie,
        &acct_opaque,
        &readonly_account,
    ))
    .await;
    let _ = stop_tx.send(true);
    sup_handle.await.unwrap();

    // Restart with another administrator after scheduling. A still-valid
    // mailbox grant alone must not authorize the previous owner's delivery.
    let calls = mock.send_calls.load(Ordering::SeqCst);
    let after_restart = json!({
        "kind":"new","to":[{"email":"dest@example.test"}],
        "subject":"old owner","body":"<p>old owner fixture</p>",
        "requestKey":"scheduled-owner-change",
        "scheduledAt":(chrono::Utc::now()+chrono::Duration::seconds(2)).to_rfc3339()
    });
    let res = app
        .clone()
        .oneshot(protocol_send(&acct_opaque, &after_restart, "4"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let admitted: Value =
        serde_json::from_slice(&to_bytes(res.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(admitted["state"], "pending");
    let id = Uuid::parse_str(admitted["jobId"].as_str().unwrap()).unwrap();
    let (stop_tx, handle) = start_worker("replacement@example.test");
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let rejected = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            let job = queue.find_mail_send(Some(id), None).await.unwrap().unwrap();
            if !matches!(job.status.as_str(), "pending" | "running") {
                break job;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("revoked owner did not reach a terminal state");
    stop_tx.send(true).unwrap();
    handle.await.unwrap();
    assert_eq!(rejected.status, "failed");
    assert_eq!(
        queue.latest_error_code(id).await.unwrap().as_deref(),
        Some("identity_changed_reauth_required")
    );
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), calls);

    // Search must filter the full mailbox before pagination, not only the
    // newest 50 messages. All reads and fixture writes use the app role.
    for i in 0..109 {
        let (subject, labels) = if i < 52 {
            (
                format!("archive-search-needle-{i:03}"),
                json!(["INBOX", "IMPORTANT"]),
            )
        } else if i == 52 {
            ("archive-search-needle-other".to_owned(), json!(["INBOX"]))
        } else if i == 53 {
            ("archive-search-needle-sent".to_owned(), json!(["SENT"]))
        } else if i == 108 {
            (
                "literal%_\\marker".to_owned(),
                json!(["INBOX", "IMPORTANT"]),
            )
        } else {
            (
                format!("unrelated-newer-{i:03}"),
                json!(["INBOX", "IMPORTANT"]),
            )
        };
        gmail_store
            .upsert_archived_message(
                ws,
                acct,
                &json!({
                    "id": format!("gm-search-{i}"),
                    "thread_id": format!("th-search-{i}"),
                    "subject": subject,
                    "snippet": "fixture",
                    "date": 1_700_000_000 + i,
                    "body_text": "fixture",
                    "direction": "inbound",
                    "unread": true,
                    "starred": false,
                    "from": [{"name": "Fixture", "email": "fixture@example.test"}],
                    "label_ids": labels
                }),
                chrono::Utc::now(),
            )
            .await
            .unwrap();
    }
    let search_request = |view: &str, search: Option<&str>, cursor: Option<&str>| {
        let mut uri = format!("/api/mail/inbox?account={acct_opaque}&view={view}");
        if let Some(search) = search {
            uri.push_str(&format!("&search={search}"));
        }
        if let Some(cursor) = cursor {
            uri.push_str(&format!("&cursor={cursor}"));
        }
        Request::builder()
            .method("GET")
            .uri(uri)
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap()
    };
    let read_page = |response: axum::response::Response| async move {
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice::<Value>(&to_bytes(response.into_body(), 256 * 1024).await.unwrap())
            .unwrap()
    };
    let first = read_page(
        app.clone()
            .oneshot(search_request(
                "important",
                Some("archive-search-needle"),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    let cursor = first["nextCursor"]
        .as_str()
        .expect("50 results have continuation");
    let second = read_page(
        app.clone()
            .oneshot(search_request(
                "important",
                Some("archive-search-needle"),
                Some(cursor),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(first["threads"].as_array().unwrap().len(), 50);
    assert_eq!(second["threads"].as_array().unwrap().len(), 2);
    assert!(second["nextCursor"].is_null());
    let subjects: Vec<_> = first["threads"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["threads"].as_array().unwrap())
        .map(|thread| thread["subject"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        subjects,
        (0..52)
            .rev()
            .map(|i| format!("archive-search-needle-{i:03}"))
            .collect::<Vec<_>>()
    );
    let other = read_page(
        app.clone()
            .oneshot(search_request("other", Some("archive-search-needle"), None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(other["threads"].as_array().unwrap().len(), 1);
    assert_eq!(
        other["threads"][0]["subject"],
        "archive-search-needle-other"
    );
    for (view, search) in [
        ("important", None),
        ("important", Some("unrelated-newer")),
        ("other", Some("archive-search-needle")),
    ] {
        let response = app
            .clone()
            .oneshot(search_request(view, search, Some(cursor)))
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::CONFLICT,
            "cursor must bind query and view"
        );
        let json: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(json["error"], "mail_cursor_expired");
    }
    let trimmed = read_page(
        app.clone()
            .oneshot(search_request(
                "important",
                Some("%20archive-search-needle%20"),
                Some(cursor),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        trimmed, second,
        "whitespace normalization must be consistent across pages"
    );
    let ordinary = read_page(
        app.clone()
            .oneshot(search_request("important", None, None))
            .await
            .unwrap(),
    )
    .await;
    let ordinary_cursor = ordinary["nextCursor"].as_str().unwrap();
    let ordinary_next = read_page(
        app.clone()
            .oneshot(search_request(
                "important",
                Some("%20"),
                Some(ordinary_cursor),
            ))
            .await
            .unwrap(),
    )
    .await;
    let ordinary_ids: std::collections::HashSet<_> = ordinary["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(ordinary_ids.len(), 50);
    assert_eq!(ordinary_next["threads"].as_array().unwrap().len(), 50);
    assert!(
        ordinary_next["threads"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| !ordinary_ids.contains(row["id"].as_str().unwrap()))
    );
    let changed = app
        .clone()
        .oneshot(search_request(
            "important",
            Some("archive-search-needle"),
            Some(ordinary_cursor),
        ))
        .await
        .unwrap();
    assert_eq!(
        changed.status(),
        StatusCode::CONFLICT,
        "ordinary cursor must not enter search"
    );

    let mut other_mailbox =
        search_request("important", Some("archive-search-needle"), Some(cursor));
    *other_mailbox.uri_mut() = format!("/api/mail/inbox?account={readonly_account}&view=important&search=archive-search-needle&cursor={cursor}").parse().unwrap();
    let other_mailbox_response = app.clone().oneshot(other_mailbox).await.unwrap();
    assert_eq!(other_mailbox_response.status(), StatusCode::CONFLICT);
    let error: Value = serde_json::from_slice(
        &to_bytes(other_mailbox_response.into_body(), 4096)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(error["error"], "mail_cursor_expired");

    let receipts = getrich_db::mail_archive::MailArchiveStore::new(pool.clone());
    let pixel_db = std::env::var("GETRICH_GMAIL_PIXEL_TEST_DB_URL").unwrap();
    let pixel = getrich_db::mail_archive::MailArchiveStore::new(
        getrich_db::pool::open_url_pool(&pixel_db, 1).await.unwrap(),
    );
    let digest = "ac".repeat(32);
    let grant = "gmail:real@example.com";
    let client = "router-client-id";
    let (mid, tid) = gmail_store
        .resolve_sent_mail_local_refs(client, "google", grant, "gm-search-53")
        .await
        .unwrap()
        .unwrap();
    let msg = format!("676574726963682d6172636869766501{}", mid.simple());
    let refs = msg.clone();
    let tracking_request = |account: &str, ids: &str| {
        let mut req = search_request("sent", None, None);
        *req.uri_mut() = format!("/api/mail/tracking?account={account}&refs={ids}")
            .parse()
            .unwrap();
        req
    };
    let mut anonymous = tracking_request(&acct_opaque, &refs);
    anonymous.headers_mut().remove(header::COOKIE);
    assert_eq!(
        app.clone().oneshot(anonymous).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    for invalid in [
        "bad".to_owned(),
        format!("{tid}:1700000001"),
        vec![msg.clone(); 51].join(","),
    ] {
        let res = app
            .clone()
            .oneshot(tracking_request(&acct_opaque, &invalid))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }
    assert!(
        receipts
            .prepare_receipt(client, "google", grant, &digest)
            .await
            .unwrap()
    );
    receipts
        .confirm_receipt(
            client,
            "google",
            grant,
            &digest,
            "gm-search-53",
            Some("th-search-53"),
        )
        .await
        .unwrap();
    let pending = read_page(
        app.clone()
            .oneshot(tracking_request(&acct_opaque, &refs))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(pending, json!({"opened": {}, "pending": [msg]}));
    let identity_list = || {
        let mut req = search_request("sent", Some("archive-search-needle-sent"), None);
        req.headers_mut()
            .insert("x-getrich-mail-identity", "1".parse().unwrap());
        req
    };
    let list = read_page(app.clone().oneshot(identity_list()).await.unwrap()).await;
    assert_eq!(list["threads"][0]["trackingMessageId"], msg);
    assert_eq!(list["threads"][0]["originalThreadIds"], json!([tid]));
    assert_eq!(list["threads"][0]["tracking"], "pending");
    let legacy = read_page(
        app.clone()
            .oneshot(search_request(
                "sent",
                Some("archive-search-needle-sent"),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert!(legacy["threads"][0].get("trackingMessageId").is_none());
    assert!(legacy["threads"][0].get("originalThreadIds").is_none());
    assert_eq!(legacy["threads"][0]["tracking"], "pending");
    pixel.record_pixel(&digest).await.unwrap();
    let opened = read_page(
        app.clone()
            .oneshot(tracking_request(&acct_opaque, &refs))
            .await
            .unwrap(),
    )
    .await;
    let timestamp = opened["opened"][&msg].as_str().unwrap();
    let list = read_page(app.clone().oneshot(identity_list()).await.unwrap()).await;
    assert_eq!(list["threads"][0]["trackingOpenedAt"], timestamp);
    assert!(chrono::DateTime::parse_from_rfc3339(timestamp).is_ok());
    let other = read_page(
        app.clone()
            .oneshot(tracking_request(&readonly_account, &refs))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(other, json!({"opened": {}, "pending": []}));

    // A newer tracked message can replace the receipt even though the visible
    // row (a filtered search match) still represents the same conversation.
    gmail_store
        .upsert_archived_message(
            ws,
            acct,
            &json!({
                "id":"gm-second","thread_id":"th-search-53","subject":"second receipt",
                "date":1700000054,"direction":"outbound","label_ids":["SENT"],
                "from":[{"email":"real@example.com"}],"to":[{"email":"fixture@example.test"}]
            }),
            chrono::Utc::now(),
        )
        .await
        .unwrap();
    let untracked = read_page(app.clone().oneshot(identity_list()).await.unwrap()).await;
    assert_eq!(untracked["threads"][0]["originalThreadIds"], json!([tid]));
    for field in ["trackingMessageId", "tracking", "trackingOpenedAt"] {
        assert!(untracked["threads"][0][field].is_null(), "{field}");
    }
    let digest2 = "bd".repeat(32);
    assert!(
        receipts
            .prepare_receipt(client, "google", grant, &digest2)
            .await
            .unwrap()
    );
    receipts
        .confirm_receipt(
            client,
            "google",
            grant,
            &digest2,
            "gm-second",
            Some("th-search-53"),
        )
        .await
        .unwrap();
    let next_list = read_page(app.clone().oneshot(identity_list()).await.unwrap()).await;
    let next = &next_list["threads"][0];
    assert_eq!(next["tracking"], "pending");
    let second_ref = next["trackingMessageId"].as_str().unwrap();
    assert_ne!(second_ref, msg);
    let both = read_page(
        app.clone()
            .oneshot(tracking_request(
                &acct_opaque,
                &format!("{msg},{second_ref}"),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(both["opened"][&msg], timestamp);
    assert_eq!(both["pending"], json!([second_ref]));

    // The prior local substring search treated SQL wildcard characters as
    // literal user input. Server search must preserve that expectation.
    for search in ["%25", "%5F", "%5C", "literal%25%5F%5C"] {
        let result = read_page(
            app.clone()
                .oneshot(search_request("important", Some(search), None))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            result["threads"].as_array().unwrap().len(),
            1,
            "literal query {search}"
        );
        assert_eq!(result["threads"][0]["subject"], "literal%_\\marker");
        assert!(result["nextCursor"].is_null());
    }
    Box::pin(scheduled_mail_disconnect(
        &app,
        &pool,
        &gmail_store,
        &crypto,
        &cookie,
    ))
    .await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), calls);
}

async fn scheduled_http(
    app: &Router,
    cookie: &str,
    path: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, header},
    };
    use tower::ServiceExt;
    let request = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(path)
        .header(header::HOST, "desk.example.test")
        .header(header::ORIGIN, "https://desk.example.test")
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice::<Value>(&bytes).unwrap())
}

async fn scheduled_file(app: &Router, cookie: &str, account: &str, local_id: Uuid) -> Value {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, header},
    };
    use tower::ServiceExt;
    let staged = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/mail/drafts/attachments?account={account}&draftLocalId={local_id}&filename=staged.txt&clientUploadKey=scheduled-test"))
                .header(header::HOST, "desk.example.test")
                .header(header::ORIGIN, "https://desk.example.test")
                .header("sec-fetch-site", "same-origin")
                .header(header::COOKIE, cookie)
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(Body::from("scheduled fixture file"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(staged.status(), StatusCode::OK);
    let file: Value =
        serde_json::from_slice(&to_bytes(staged.into_body(), 64 * 1024).await.unwrap()).unwrap();
    json!({"id":file["id"], "sha256":file["sha256"], "byteSize":file["byteSize"]})
}

// This fixture runs after the worker stops. Distinguish an untouched future
// delivery from a crash after the durable fence but before the provider reply.
async fn scheduled_mail_disconnect(
    app: &Router,
    pool: &PgPool,
    store: &PostgresGmailStore,
    crypto: &CredentialCrypto,
    cookie: &str,
) {
    use chrono::{Duration, Utc};
    use getrich_db::jobs::GmailSubmissionFence;
    let client = "router-client-id";
    let grant = "gmail:scheduled-disconnect@example.test";
    let email = "scheduled-disconnect@example.test";
    let connect = async || {
        store
            .upsert_account_with_tokens(
                client,
                grant,
                email,
                Some("sub-scheduled-disconnect"),
                None,
                &GmailOAuthTokens {
                    access_token: "fixture-token".into(),
                    refresh_token: "fixture-refresh".into(),
                    expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
                    scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                    token_type: "Bearer".into(),
                },
            )
            .await
            .unwrap()
    };
    let (ws, mailbox) = connect().await;
    let generation = store
        .resolve_account_identity(grant)
        .await
        .unwrap()
        .unwrap()
        .5;
    let account = getrich_server::gmail_mail_ops::gmail_account_opaque_id(Some(crypto), grant);
    let http =
        async |path: &str, body: Option<&Value>| scheduled_http(app, cookie, path, body).await;
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let send = format!("/api/mail/send?account={account}");
    let draft = Uuid::new_v4();
    let file = scheduled_file(app, cookie, &account, draft).await;
    let mut body = json!({
        "kind":"new","subject":"disconnect fixture","body":"<p>private scheduled text</p>",
        "requestKey":"disconnect-awaiting","to":[{"email":"dest@example.test"}],
        "draft":{"mailbox":account,"localId":draft},"stagedAttachments":[file],
        "scheduledAt":(Utc::now()+Duration::days(2)).to_rfc3339()
    });
    let (status, pending) = http(&send, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{pending}");
    let job = Uuid::parse_str(pending["jobId"].as_str().unwrap()).unwrap();
    let source = queue.draft_source_for_mail_job(job).await.unwrap().unwrap();
    let held = async || {
        queue
            .mail_draft_send_states(&source.owner_scope, client, "google", grant, &[draft], &[])
            .await
            .unwrap()
    };
    assert_eq!(held().await[0].status, "pending");

    let immediate = json!({
        "kind":"new","subject":"interrupted","body":"<p>no acknowledgement</p>",
        "requestKey":"disconnect-submitting","to":[{"email":"dest@example.test"}],"delaySeconds":0
    });
    let (status, started) = http(&send, Some(&immediate)).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let leased = queue.claim_mail_send(60_000).await.unwrap().unwrap();
    assert_eq!(started["jobId"], leased.id.to_string());
    assert_eq!(
        queue
            .begin_gmail_submission(
                leased.id,
                leased.lease_token.unwrap(),
                ws,
                mailbox,
                generation,
                grant,
                client
            )
            .await
            .unwrap(),
        GmailSubmissionFence::Started
    );
    let (status, result) = http(
        &format!("/api/mail/disconnect?account={account}"),
        Some(&json!({"confirmEmail":email})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["disconnected"], true);
    let interrupted = queue
        .find_mail_send(Some(leased.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(interrupted.status, "blocked");
    assert_eq!(interrupted.mail_submission_started, Some(true));
    let cancelled = queue
        .find_mail_send(Some(job), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.attempts, 0);
    assert!(cancelled.payload.unwrap().get("rawMimeB64").is_none());
    assert!(
        held().await.is_empty(),
        "draft must be editable after disconnect"
    );

    connect().await;
    let (status, previous) = http(&format!("/api/mail/send/{job}"), None).await;
    assert_eq!(status, StatusCode::OK, "{previous}");
    assert_eq!(previous["state"], "cancelled");
    let (status, attachments) = http(
        &format!("/api/mail/drafts/attachments?account={account}&draftLocalId={draft}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(attachments["attachments"], json!([]));
    body["requestKey"] = json!("after-disconnect-edited");
    body["stagedAttachments"] = json!([scheduled_file(app, cookie, &account, draft).await]);
    assert_ne!(body["stagedAttachments"][0]["id"], file["id"]);
    let (status, edited) = http(&send, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    let scheduled = format!("/api/mail/scheduled?account={account}");
    let (_, listed) = http(&scheduled, None).await;
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["items"][0]["jobId"], edited["jobId"]);
    let cancel = json!({"jobId":edited["jobId"],"action":"cancel","revision":listed["items"][0]["revision"]});
    assert_eq!(http(&scheduled, Some(&cancel)).await.0, StatusCode::OK);
    assert!(queue.claim_mail_send(60_000).await.unwrap().is_none());

    // Confirm this request really reached the mailbox lock before its
    // deadline. Holding it across expiry must not turn it into "send now".
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended(
        jsonb_build_array($1::uuid,$2::text,$3::text,$4::text)::text, 2350826))",
    )
    .bind(SYSTEM_WORKSPACE_ID)
    .bind(client)
    .bind("google")
    .bind(grant)
    .execute(&mut *tx)
    .await
    .unwrap();
    let deadline = queue.database_time().await.unwrap() + Duration::seconds(2);
    body["requestKey"] = json!("scheduled-expire-on-lock");
    body["scheduledAt"] = json!(deadline.to_rfc3339());
    let unlock = async {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
                 AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap()
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("admission did not wait on the mailbox lock");
        assert!(queue.database_time().await.unwrap() < deadline);
        sqlx::query("SELECT pg_sleep(greatest(extract(epoch FROM ($1::timestamptz-clock_timestamp())),0)+0.01)")
            .bind(deadline).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
    };
    let ((status, rejected), ()) = tokio::join!(http(&send, Some(&body)), unlock);
    assert_eq!(status, StatusCode::BAD_REQUEST, "{rejected}");
    assert_eq!(rejected["error"], "invalid_mail_input");
    assert!(
        queue
            .find_mail_send(None, Some("scheduled-expire-on-lock"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(held().await.is_empty());
    assert!(queue.claim_mail_send(60_000).await.unwrap().is_none());
}

// Run with the preceding authenticated app and its live supervisor. No direct
// SQL changes to leases, submission phase, or the database clock are needed.
async fn scheduled_mail_lifecycle(
    app: &Router,
    pool: &PgPool,
    mock: &MockGmailState,
    cookie: &str,
    account: &str,
    other_account: &str,
) {
    use chrono::{Duration, Utc};
    use sha2::{Digest, Sha256};

    let http =
        async |path: &str, body: Option<&Value>| scheduled_http(app, cookie, path, body).await;
    let send = format!("/api/mail/send?account={account}");
    let scheduled = format!("/api/mail/scheduled?account={account}");
    let other = format!("/api/mail/scheduled?account={other_account}");
    let list = async || {
        let (status, data) = http(&scheduled, None).await;
        assert_eq!(status, StatusCode::OK, "{data}");
        data["items"].as_array().unwrap().clone()
    };
    let envelope = async |job: &Value| {
        sqlx::query_as::<_, (Value, Option<Value>)>(
            "SELECT payload, scheduled_send FROM facai.background_jobs WHERE id=$1::uuid",
        )
        .bind(job["jobId"].as_str().unwrap())
        .fetch_one(pool)
        .await
        .unwrap()
    };
    let assert_scrubbed = async |job: &Value| {
        let (terminal, schedule) = envelope(job).await;
        assert!(
            schedule.is_none(),
            "retained scheduled summary after terminal state"
        );
        for field in ["scheduledSend", "rawMimeB64"] {
            assert!(
                terminal.get(field).is_none(),
                "retained {field} after terminal state"
            );
        }
        assert!(!terminal.to_string().contains("scheduled-fixture-subject"));
    };
    let wait_sent = async |job: &Value| {
        let path = format!("/api/mail/send/{}", job["jobId"].as_str().unwrap());
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let (status, data) = http(&path, None).await;
                assert_eq!(status, StatusCode::OK, "{data}");
                if data["state"] == "sent" && data["messageId"].is_string() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("scheduled send never reached SENT");
        assert_scrubbed(job).await;
    };
    let before = mock.send_calls.load(Ordering::SeqCst);
    let later = (Utc::now() + Duration::days(3)).to_rfc3339();
    let local_id = Uuid::new_v4();
    let file = scheduled_file(app, cookie, account, local_id).await;
    let mut body = json!({
        "kind": "new", "to": [{"email":"dest@example.test"}],
        "subject":"scheduled-fixture-subject", "body":"<p>scheduled-fixture-body</p>",
        "stagedAttachments":[file],
        "requestKey":"scheduled-cancel-1", "scheduledAt":later,
        "draft":{"mailbox":account, "localId":local_id}
    });
    for (index, at) in [
        (Utc::now() - Duration::minutes(1)).to_rfc3339(),
        (Utc::now() + Duration::days(366)).to_rfc3339(),
        "2028-06-21T12:00:00".to_owned(),
    ]
    .into_iter()
    .enumerate()
    {
        let mut invalid = body.clone();
        invalid["scheduledAt"] = json!(at);
        invalid["requestKey"] = json!(format!("scheduled-invalid-{index}"));
        assert_eq!(http(&send, Some(&invalid)).await.0, StatusCode::BAD_REQUEST);
    }
    let mut ambiguous = body.clone();
    ambiguous["requestKey"] = json!("scheduled-with-delay");
    ambiguous["delaySeconds"] = json!(5);
    assert_eq!(
        http(&send, Some(&ambiguous)).await.0,
        StatusCode::BAD_REQUEST
    );
    assert!(list().await.is_empty());

    let (status, first) = http(&send, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["sent"], false);
    assert_eq!(http(&send, Some(&body)).await.1["jobId"], first["jobId"]);
    let mut changed = body.clone();
    changed["scheduledAt"] = json!((Utc::now() + Duration::days(4)).to_rfc3339());
    assert_eq!(http(&send, Some(&changed)).await.0, StatusCode::CONFLICT);
    let items = list().await;
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item["jobId"], first["jobId"]);
    assert_eq!(item["requestKey"], body["requestKey"]);
    assert_eq!(item["subject"], body["subject"]);
    assert_eq!(item["fileCount"], 1);
    assert_eq!(item["to"], json!(["dest@example.test"]));
    assert!(!item["revision"].is_null());
    assert!(!item.to_string().contains("scheduled-fixture-body"));
    let (status, history) = http(&format!("/api/mail/send-history?account={account}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        history["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["jobId"] != item["jobId"])
    );
    let action = |item: &Value, name: &str| json!({"jobId":item["jobId"],"revision":item["revision"],"action":name});
    let stale_cancel = action(item, "cancel");
    let (status, data) = http(&other, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data["items"], json!([]));
    assert!(matches!(
        http(&other, Some(&stale_cancel)).await.0,
        StatusCode::NOT_FOUND | StatusCode::CONFLICT
    ));
    let legacy_cancel = format!("/api/mail/send/{}/cancel", item["jobId"].as_str().unwrap());
    assert_eq!(
        http(&legacy_cancel, Some(&json!({}))).await.0,
        StatusCode::CONFLICT
    );

    let mut edit = action(item, "reschedule");
    edit["scheduledAt"] = changed["scheduledAt"].clone();
    let (left, right) = tokio::join!(http(&scheduled, Some(&edit)), http(&scheduled, Some(&edit)));
    assert!(
        matches!(
            (left.0, right.0),
            (StatusCode::OK, StatusCode::CONFLICT) | (StatusCode::CONFLICT, StatusCode::OK)
        ),
        "only one change may win: {left:?} {right:?}"
    );
    assert_eq!(
        http(&scheduled, Some(&stale_cancel)).await.0,
        StatusCode::CONFLICT
    );
    let moved = list().await.pop().unwrap();
    assert_ne!(moved["revision"], item["revision"]);
    assert_ne!(moved["scheduledAt"], item["scheduledAt"]);
    assert_eq!(
        http(&scheduled, Some(&action(&moved, "cancel"))).await.0,
        StatusCode::OK
    );
    assert_scrubbed(item).await;
    assert!(list().await.is_empty());
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), before);

    // A cancelled draft may be edited and resubmitted with a new intent.
    body["requestKey"] = json!("scheduled-immediate-2");
    body["subject"] = json!("scheduled-fixture-subject-edited");
    let (status, now_job) = http(&send, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{now_job}");
    let now_item = list().await.pop().unwrap();
    let now_action = action(&now_item, "sendNow");
    assert_eq!(http(&scheduled, Some(&now_action)).await.0, StatusCode::OK);
    assert_eq!(
        http(&scheduled, Some(&now_action)).await.0,
        StatusCode::CONFLICT
    );
    wait_sent(&now_job).await;
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), before + 1);

    // No client intervention after admission. Check the actual MIME posted
    // to the provider, including the attachment, and the time it arrived.
    body["requestKey"] = json!("scheduled-due-3");
    body["draft"]["localId"] = json!(Uuid::new_v4());
    body.as_object_mut().unwrap().remove("stagedAttachments");
    body["files"] = json!([{"filename":"scheduled.txt","content":"SGVsbG8="}]);
    let due = Utc::now() + Duration::seconds(2);
    body["scheduledAt"] = json!(due.to_rfc3339_opts(chrono::SecondsFormat::Micros, true));
    let (status, due_job) = http(&send, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{due_job}");
    let (job, schedule) = envelope(&due_job).await;
    let schedule = schedule.expect("pending summary in a separate column");
    assert!(schedule["summary"].get("subject").is_some());
    assert!(schedule.get("rawMimeB64").is_none());
    assert!(job.get("scheduledSend").is_none());
    let raw = job["rawMimeB64"].as_str().unwrap();
    let mime = String::from_utf8(URL_SAFE_NO_PAD.decode(raw).unwrap()).unwrap();
    assert!(mime.contains("scheduled.txt") && mime.contains("SGVsbG8="));
    wait_sent(&due_job).await;
    assert!(mock.last_submit_at.lock().await.unwrap() >= due);
    let expected = hex::encode(Sha256::digest(raw.as_bytes()));
    assert_eq!(
        mock.last_sent_raw_sha.lock().await.as_ref(),
        Some(&expected)
    );
    assert_eq!(http(&send, Some(&body)).await.1["jobId"], due_job["jobId"]);
    assert_eq!(mock.send_calls.load(Ordering::SeqCst), before + 2);
    assert!(list().await.is_empty());
}

#[test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
fn gmail_actions_labels_and_dsn_e2e() {
    run_router_fixture(actions_labels_and_dsn);
}

async fn actions_labels_and_dsn() {
    let _guard = ROUTER_E2E_LOCK.lock().await;
    use axum::{
        Json, Router,
        body::Body,
        http::{Request, StatusCode, header},
        response::IntoResponse,
        routing::post,
    };
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use tower::ServiceExt;

    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = getrich_db::pool::open_url_pool(&db_url, 5).await.unwrap();
    let owner_url = std::env::var("GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL")
        .expect("isolated postgres owner test database URL");
    let owner_pool = getrich_db::pool::open_url_pool(&owner_url, 2)
        .await
        .unwrap();

    let batch_calls = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let batch_attempts = Arc::new(AtomicUsize::new(0));
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let attempts = Arc::clone(&batch_attempts);
    let refresh = Arc::clone(&refresh_calls);
    let trash_calls = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
    let untrash_calls = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
    let restore_inbox_calls = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));

    let bc = Arc::clone(&batch_calls);
    let tc = Arc::clone(&trash_calls);
    let uc = Arc::clone(&untrash_calls);
    let ic = Arc::clone(&restore_inbox_calls);
    let second_trash_started = Arc::new(tokio::sync::Notify::new());
    let release_second_trash = Arc::new(tokio::sync::Notify::new());
    let entered = Arc::clone(&second_trash_started);
    let release = Arc::clone(&release_second_trash);

    let mock_router = Router::new()
        .route(
            "/gmail/v1/users/me/messages/batchModify",
            post(move |headers: axum::http::HeaderMap, Json(body): Json<Value>| {
                let bc = Arc::clone(&bc);
                let attempts = Arc::clone(&attempts);
                async move {
                    let n = attempts.fetch_add(1, Ordering::SeqCst);
                    let header = headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok());
                    if n == 0 {
                        assert_eq!(header, Some("Bearer valid-token"));
                        return StatusCode::UNAUTHORIZED;
                    }
                    assert_eq!(header, Some("Bearer refreshed-actions-token"));
                    bc.lock().await.push(body);
                    StatusCode::NO_CONTENT
                }
            }),
        )
        .route("/token", post(move || {
            let refresh = Arc::clone(&refresh);
            async move {
                refresh.fetch_add(1, Ordering::SeqCst);
                Json(json!({"access_token":"refreshed-actions-token","expires_in":3600,"token_type":"Bearer"}))
            }
        }))
        .route(
            "/gmail/v1/users/me/messages/{id}/trash",
            post(
                move |headers: axum::http::HeaderMap, axum::extract::Path(id): axum::extract::Path<String>| {
                    let tc = Arc::clone(&tc);
                    let entered = Arc::clone(&entered);
                    let release = Arc::clone(&release);
                    async move {
                        assert_eq!(headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()), Some("0"));
                        if id == "gm-trash-failure" {
                            return StatusCode::BAD_REQUEST.into_response();
                        }
                        let count = {
                            let mut calls = tc.lock().await;
                            calls.push(id.clone());
                            calls.len()
                        };
                        if count == 2 || count == 4 {
                            entered.notify_one();
                            release.notified().await;
                        }
                        let labels = if id.contains("sent") { json!(["TRASH", "SENT"]) } else { json!(["TRASH"]) };
                        Json(json!({ "id": id, "labelIds": labels })).into_response()
                    }
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}/untrash",
            post(
                move |headers: axum::http::HeaderMap, axum::extract::Path(id): axum::extract::Path<String>| {
                    let uc = Arc::clone(&uc);
                    async move {
                        uc.lock().await.push(id.clone());
                        assert_eq!(headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()), Some("0"));
                        // Restore from a previous Gmail archive (or SENT)
                        // may return no INBOX at all. GetRich must explicitly
                        // move eligible messages to Inbox.
                        let labels = if id.contains("sent") { json!(["SENT"]) } else { json!(["IMPORTANT"]) };
                        Json(json!({ "id": id, "labelIds": labels }))
                    }
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}/modify",
            post(move |axum::extract::Path(id): axum::extract::Path<String>, Json(body): Json<Value>| {
                let ic = Arc::clone(&ic);
                async move {
                    assert_eq!(body["addLabelIds"], json!(["INBOX"]));
                    assert_eq!(body["removeLabelIds"], json!(["SPAM"]));
                    ic.lock().await.push(id.clone());
                    let labels = if id.contains("sent") { json!(["INBOX", "SENT"]) } else { json!(["INBOX", "IMPORTANT"]) };
                    Json(json!({ "id": id, "labelIds": labels }))
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, mock_router).await.unwrap();
    });

    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    const HOST: &str = "desk.example.test";
    const ORIGIN: &str = "https://desk.example.test";
    const EMAIL: &str = "admin@example.test";

    let crypto = getrich_core::crypto::CredentialCrypto::from_encoded(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    )
    .unwrap();
    let sessions = Arc::new(getrich_server::auth::AccountSessionStore::new(
        Some(VERIFIER.to_owned()),
        Some(EMAIL.to_owned()),
        true,
        443,
    ));
    let (token, _) = sessions
        .authenticate(EMAIL, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = sessions.cookie_header(&token, 600);
    let cookie = cookie.split(';').next().unwrap().to_string();

    let settings_store = getrich_db::integration_settings::IntegrationSettingsStore::new(
        pool.clone(),
        crypto.clone(),
    );
    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "actions-client-id".to_string(),
        client_secret: "actions-client-secret".to_string(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: true,
    };
    let existing_rev = settings_store
        .read::<SavedGmailSettings>(getrich_db::integration_settings::Provider::Gmail)
        .await
        .unwrap()
        .map(|(r, _)| r);
    settings_store
        .write(
            getrich_db::integration_settings::Provider::Gmail,
            existing_rev,
            &saved,
        )
        .await
        .unwrap()
        .unwrap();
    let mut admin = getrich_server::integration_settings::IntegrationAdministration::new(
        settings_store,
        false,
        false,
        false,
    )
    .await
    .unwrap();
    admin.gmail_origin_override = Some(base_url.clone());

    let gmail_store = PostgresGmailStore::new(pool.clone(), crypto.clone());
    let (ws, acct_uuid) = gmail_store
        .upsert_account_with_tokens(
            "actions-client-id",
            "gmail:actions@example.test",
            "actions@example.test",
            Some("sub-actions"),
            Some("Actions User"),
            &GmailOAuthTokens {
                access_token: "valid-token".to_string(),
                refresh_token: "valid-refresh".to_string(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();
    let acct_opaque = getrich_server::gmail_mail_ops::gmail_account_opaque_id(
        Some(&crypto),
        "gmail:actions@example.test",
    );
    gmail_store
        .upsert_account_with_tokens(
            "actions-client-id",
            "gmail:actions-other@example.test",
            "actions-other@example.test",
            Some("sub-actions-other"),
            Some("Other Actions User"),
            &GmailOAuthTokens {
                access_token: "other-token".to_owned(),
                refresh_token: "other-refresh".to_owned(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_owned()],
                token_type: "Bearer".to_owned(),
            },
        )
        .await
        .unwrap();
    let other_opaque = getrich_server::gmail_mail_ops::gmail_account_opaque_id(
        Some(&crypto),
        "gmail:actions-other@example.test",
    );

    // Seed two threads merged into one logical conversation:
    // Thread 1 has inbound (INBOX), sent-only (SENT), and draft (DRAFT).
    // Thread 2 has inbound (INBOX).
    let now = chrono::Utc::now();
    for (msg_id, tid, dir, labels) in [
        (
            "gm-in-1",
            "th-act-1",
            "inbound",
            json!(["INBOX", "IMPORTANT"]),
        ),
        ("gm-sent-1", "th-act-1", "outbound", json!(["SENT"])),
        ("gm-draft-1", "th-act-1", "outbound", json!(["DRAFT"])),
        ("gm-in-2", "th-act-2", "inbound", json!(["INBOX"])),
        (
            "gm-only-sent",
            "th-act-sent-only",
            "outbound",
            json!(["SENT"]),
        ),
        (
            "gm-trash-failure",
            "th-act-failure",
            "inbound",
            json!(["INBOX"]),
        ),
    ] {
        gmail_store
            .upsert_archived_message(
                ws,
                acct_uuid,
                &json!({
                    "id": msg_id,
                    "thread_id": tid,
                    "subject": "Merged Action Test",
                    "direction": dir,
                    "date": now.timestamp(),
                    "label_ids": labels,
                    "from": [{"email": "peer@example.test"}],
                }),
                now,
            )
            .await
            .unwrap();
    }

    let conv_store = getrich_db::mail_conversations::MailConversationStore::new(pool.clone());
    let th1_uuid = conv_store
        .resolve_target(
            "actions-client-id",
            "google",
            "gmail:actions@example.test",
            "th-act-1",
        )
        .await
        .unwrap()
        .and_then(|t| t.thread_id)
        .unwrap();
    let th2_uuid = conv_store
        .resolve_target(
            "actions-client-id",
            "google",
            "gmail:actions@example.test",
            "th-act-2",
        )
        .await
        .unwrap()
        .and_then(|t| t.thread_id)
        .unwrap();
    let sent_only_uuid = conv_store
        .resolve_target(
            "actions-client-id",
            "google",
            "gmail:actions@example.test",
            "th-act-sent-only",
        )
        .await
        .unwrap()
        .and_then(|t| t.thread_id)
        .unwrap();
    let failure_uuid = conv_store
        .resolve_target(
            "actions-client-id",
            "google",
            "gmail:actions@example.test",
            "th-act-failure",
        )
        .await
        .unwrap()
        .and_then(|t| t.thread_id)
        .unwrap();
    conv_store
        .merge(
            "actions-client-id",
            "google",
            "gmail:actions@example.test",
            &[th1_uuid.to_string(), th2_uuid.to_string()],
            None,
            None,
        )
        .await
        .unwrap();

    let archive = getrich_db::mail_archive::MailArchiveStore::new(pool.clone());
    let mail_runtime = Arc::new(getrich_server::state::MailRuntime {
        archive: Some(archive),
        handles: Default::default(),
        handle_secret: [29; 32],
        picture_cache: Default::default(),
    });
    let (codex, codex_enabled, agent_runtime) = getrich_server::state::build_agent_subsystems(
        &std::env::temp_dir().join("getrich-actions-e2e"),
        false,
    );
    let config = getrich_server::config::AppConfig {
        runtime: getrich_server::config::RuntimeMode::Docker,
        mail_provider: getrich_server::config::MailProviderMode::Gmail,
        dev_mode: false,
        public_origin: ORIGIN.to_owned(),
        allowed_hosts: vec![HOST.to_owned()],
        port: 4180,
        public_port: 443,
        admin_email: Some(EMAIL.to_owned()),
        admin_verifier: Some(VERIFIER.to_owned()),
        production_admin: true,
        local_mail_sync: false,
        frankfurter_defaults: None,
        web_push_enabled: false,
        web_push_vapid_file: String::new(),
        mail_pixel_origin: None,
        app_data_dir: Default::default(),
        dist_dir: Default::default(),
    };
    let state = Arc::new(getrich_server::state::AppState {
        config,
        crypto: Some(crypto.clone()),
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: None,
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: tokio::sync::Mutex::default(),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: GmailClient::new(),
        gmail_store: Some(gmail_store.clone()),
        gmail_token_manager: GmailTokenManager::new(),
        mail: Some(mail_runtime),
        push: None,
        notifications: None,
        tasks: None,
        integrations: Some(admin),
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
    });
    let (mutation_stop, mutation_stop_rx) = tokio::sync::watch::channel(false);
    getrich_server::gmail_mail_ops::start_mutation_workers(&state, pool.clone(), mutation_stop_rx);
    let app = getrich_server::routes::build_router(Arc::clone(&state));

    // Unknown local UUID must return 404 with 0 Gmail API calls
    let unknown_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/archive?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "thread": Uuid::new_v4().to_string() }).to_string(),
        ))
        .unwrap();
    let unknown_res = app.clone().oneshot(unknown_req).await.unwrap();
    assert_eq!(unknown_res.status(), StatusCode::NOT_FOUND);
    assert!(batch_calls.lock().await.is_empty());

    // Archive is local only: merged incoming members are archived but actual
    // Gmail INBOX / SENT / DRAFT labels remain unchanged.
    let arch_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/archive?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "thread": th1_uuid.to_string() }).to_string(),
        ))
        .unwrap();
    let arch_res = app.clone().oneshot(arch_req).await.unwrap();
    assert_eq!(arch_res.status(), StatusCode::OK);
    assert_eq!(batch_attempts.load(Ordering::SeqCst), 0);
    let archived_members: Vec<(String, Option<bool>, Option<Vec<String>>)> = sqlx::query_as(
        "SELECT external_id,getrich_archived,gmail_label_ids FROM facai.mail_messages WHERE account_id=$1 ORDER BY external_id"
    ).bind(acct_uuid).fetch_all(&owner_pool).await.unwrap();
    for (id, archived, labels) in &archived_members {
        if matches!(id.as_str(), "gm-in-1" | "gm-in-2") {
            assert_eq!(*archived, Some(true));
            assert!(labels.as_ref().unwrap().iter().any(|l| l == "INBOX"));
        } else {
            assert_ne!(*archived, Some(true));
        }
    }
    // Verify the old client's synchronous 401-refresh path using a provider
    // label action instead of internal archive.
    let mark_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/unread?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"thread": th1_uuid.to_string(), "unread": true}).to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(mark_req).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(batch_attempts.load(Ordering::SeqCst), 2);
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
    {
        let calls = batch_calls.lock().await;
        assert_eq!(calls.len(), 1);
        let ids: Vec<&str> = calls[0]["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(ids.contains(&"gm-in-1"));
        assert!(ids.contains(&"gm-in-2"));
        assert!(!ids.contains(&"gm-draft-1"));
        assert_eq!(calls[0]["addLabelIds"], json!(["UNREAD"]));
    }

    // Trash & restore via local UUID -> never trashes gm-draft-1; restore untrashing does not add INBOX to SENT
    let trash_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/trash?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "thread": th1_uuid.to_string() }).to_string(),
        ))
        .unwrap();
    // Abort the real HTTP route future while the second upstream request is
    // in flight. The first provider success must have a durable checkpoint;
    // the remaining steps must finish without the caller.
    let request = tokio::spawn(app.clone().oneshot(trash_req));
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        second_trash_started.notified(),
    )
    .await
    .unwrap();
    let progress: i64 = sqlx::query_scalar(
        "SELECT (payload->>'nextStep')::bigint FROM facai.background_jobs
         WHERE queue='mail_mutations' AND subject_ref=$1 AND status='running'",
    )
    .bind(acct_uuid.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(progress, 1);
    request.abort();
    let _ = request.await;
    release_second_trash.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let active: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM facai.background_jobs WHERE queue='mail_mutations' AND subject_ref=$1 AND status IN ('pending','running')"
            ).bind(acct_uuid.to_string()).fetch_one(&pool).await.unwrap();
            if active == 0 { break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    {
        let trashed = trash_calls.lock().await;
        assert!(trashed.contains(&"gm-in-1".to_string()));
        assert!(trashed.contains(&"gm-sent-1".to_string()));
        assert!(trashed.contains(&"gm-in-2".to_string()));
        assert!(!trashed.contains(&"gm-draft-1".to_string()));
    }

    let restore_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/trash?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "thread": th1_uuid.to_string(), "restore": true }).to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(restore_req).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(
        untrash_calls
            .lock()
            .await
            .contains(&"gm-sent-1".to_string())
    );
    {
        let calls = restore_inbox_calls.lock().await;
        assert_eq!(calls.len(), 2);
        assert!(calls.contains(&"gm-in-1".to_string()));
        assert!(calls.contains(&"gm-in-2".to_string()));
        assert!(!calls.contains(&"gm-sent-1".to_string()));
    }
    let restored_members: Vec<(String, Option<bool>, Option<Vec<String>>)> = sqlx::query_as(
        "SELECT external_id,getrich_archived,gmail_label_ids FROM facai.mail_messages WHERE account_id=$1 ORDER BY external_id"
    ).bind(acct_uuid).fetch_all(&owner_pool).await.unwrap();
    for (id, archived, labels) in restored_members {
        if matches!(id.as_str(), "gm-in-1" | "gm-in-2") {
            assert_eq!(archived, Some(false));
            assert!(labels.as_ref().unwrap().iter().any(|l| l == "INBOX"));
            assert!(!labels.as_ref().unwrap().iter().any(|l| l == "TRASH"));
        } else if id == "gm-sent-1" {
            let labels = labels.unwrap();
            assert!(labels.iter().any(|l| l == "SENT"));
            assert!(!labels.iter().any(|l| l == "INBOX" || l == "TRASH"));
        }
    }

    // Async clients receive durable receipt without waiting for the provider.
    // A pure-SENT conversation is deliberately restored into Inbox via one
    // exact representative, retaining its SENT membership.
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/trash?account={acct_opaque}&async=true"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"thread": sent_only_uuid.to_string()}).to_string(),
        ))
        .unwrap();
    let res = tokio::time::timeout(std::time::Duration::from_secs(3), app.clone().oneshot(req))
        .await
        .expect("async receipt before provider completion")
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let receipt: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    let mutation_id = receipt["mutationId"].as_str().expect("durable receipt");
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        second_trash_started.notified(),
    )
    .await
    .unwrap();
    let status_request = |account: &str| {
        Request::builder()
            .method("GET")
            .uri(format!(
                "/api/mail/mutation-status?account={account}&jobId={mutation_id}"
            ))
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap()
    };
    let status = app
        .clone()
        .oneshot(status_request(&acct_opaque))
        .await
        .unwrap();
    assert_eq!(status.status(), StatusCode::OK);
    let status_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(status.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status_body["state"], "pending");
    assert_eq!(
        app.clone()
            .oneshot(status_request(&"0".repeat(64)))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.clone()
            .oneshot(status_request(&other_opaque))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    release_second_trash.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let status = app
                .clone()
                .oneshot(status_request(&acct_opaque))
                .await
                .unwrap();
            assert_eq!(status.status(), StatusCode::OK);
            let body: Value = serde_json::from_slice(
                &axum::body::to_bytes(status.into_body(), 64 * 1024)
                    .await
                    .unwrap(),
            )
            .unwrap();
            if body["state"] == "succeeded" {
                break;
            }
            assert_eq!(body["state"], "pending");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let restore_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/trash?account={acct_opaque}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"thread": sent_only_uuid.to_string(), "restore": true}).to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(restore_req).await.unwrap().status(),
        StatusCode::OK
    );
    let labels: Vec<String> = sqlx::query_scalar("SELECT gmail_label_ids FROM facai.mail_messages WHERE account_id=$1 AND external_id='gm-only-sent'")
        .bind(acct_uuid).fetch_one(&owner_pool).await.unwrap();
    assert!(labels.iter().any(|l| l == "INBOX"));
    assert!(labels.iter().any(|l| l == "SENT"));
    assert!(!labels.iter().any(|l| l == "TRASH"));

    let failure_req = Request::builder()
        .method("POST")
        .uri(format!("/api/mail/trash?account={acct_opaque}&async=true"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"thread": failure_uuid.to_string()}).to_string(),
        ))
        .unwrap();
    let failure_res = app.clone().oneshot(failure_req).await.unwrap();
    assert_eq!(failure_res.status(), StatusCode::OK);
    let failure_receipt: Value = serde_json::from_slice(
        &axum::body::to_bytes(failure_res.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    let failure_job_id = failure_receipt["mutationId"].as_str().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let req = Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/mail/mutation-status?account={acct_opaque}&jobId={failure_job_id}"
                ))
                .header(header::HOST, HOST)
                .header(header::ORIGIN, ORIGIN)
                .header("sec-fetch-site", "same-origin")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let body: Value = serde_json::from_slice(
                &axum::body::to_bytes(res.into_body(), 64 * 1024)
                    .await
                    .unwrap(),
            )
            .unwrap();
            if body["state"] == "failed" {
                assert_eq!(body["errorCode"], "mail_mutation_partial");
                break;
            }
            assert_eq!(body["state"], "pending");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let labels: Vec<String> = sqlx::query_scalar("SELECT gmail_label_ids FROM facai.mail_messages WHERE account_id=$1 AND external_id='gm-trash-failure'")
        .bind(acct_uuid).fetch_one(&owner_pool).await.unwrap();
    assert!(labels.iter().any(|l| l == "INBOX"));
    assert!(!labels.iter().any(|l| l == "TRASH"));

    mutation_stop.send(true).unwrap();

    // RFC 3464 DSN Bounce E2E: record DSN against succeeded mail.send job & query via recent_mail_outbox_bounces
    let sent_job_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO facai.background_jobs
           (id, workspace_id, queue, job_type, subject_ref, dedupe_key, status, payload)
         VALUES ($1, $2, 'mail_send', 'mail.send', 'mail/dsn/1', 'dsn-e2e-1', 'succeeded',
                 $3::jsonb)",
    )
    .bind(sent_job_id)
    .bind(getrich_db::jobs::SYSTEM_WORKSPACE_ID)
    .bind(json!({
        "provider": "gmail",
        "owner_scope": "super_admin:admin@example.test",
        "app_id": "actions-client-id",
        "region": "google",
        "account_id": "gmail:actions@example.test",
        "rfc_message_id": "dsn-e2e-msg-1@example.test",
        "provider_message_id": "gm-sent-dsn-1",
        "recipientEmails": ["bad@example.test"]
    }))
    .execute(&pool)
    .await
    .unwrap();

    let dsn_text = "Reporting-MTA: dns; mx.example.test\r\n\
Original-Message-ID: <dsn-e2e-msg-1@example.test>\r\n\r\n\
Final-Recipient: rfc822; bad@example.test\r\n\
Action: failed\r\n\
Status: 5.1.1\r\n\
Diagnostic-Code: smtp; 550 5.1.1 No such user\r\n";
    let dsn_msg = getrich_integrations::gmail::types::MessageResource {
        id: "gm-dsn-inbound-1".to_string(),
        thread_id: Some("th-dsn-1".to_string()),
        label_ids: vec!["INBOX".to_string()],
        snippet: None,
        history_id: None,
        internal_date: Some(chrono::Utc::now().timestamp_millis()),
        size_estimate: None,
        raw: None,
        payload: Some(getrich_integrations::gmail::types::MessagePart {
            part_id: None,
            mime_type: Some("multipart/report".to_string()),
            filename: None,
            headers: vec![getrich_integrations::gmail::types::MessageHeader {
                name: "Content-Type".to_string(),
                value: "multipart/report; report-type=delivery-status; boundary=b1".to_string(),
            }],
            body: None,
            parts: vec![getrich_integrations::gmail::types::MessagePart {
                part_id: Some("1".to_string()),
                mime_type: Some("message/delivery-status".to_string()),
                filename: None,
                headers: vec![],
                body: Some(getrich_integrations::gmail::types::MessagePartBody {
                    attachment_id: None,
                    size: Some(dsn_text.len() as i64),
                    data: Some(URL_SAFE_NO_PAD.encode(dsn_text.as_bytes())),
                }),
                parts: vec![],
            }],
        }),
    };
    let engine = GmailSyncEngine::new(
        gmail_store.clone(),
        GmailClient::new(),
        GmailTokenManager::new(),
    );
    let acct_row = gmail_store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.grant_id == "gmail:actions@example.test")
        .unwrap();
    let gmail_settings = saved.settings(Some(base_url.clone()));
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &dsn_msg)
        .await
        .unwrap();

    let bounce_row: Option<(Uuid, i16)> = sqlx::query_as(
        "SELECT job_id, smtp_code FROM facai.recent_mail_outbox_bounces($1, $2, $3, $4)",
    )
    .bind("actions-client-id")
    .bind("google")
    .bind("gmail:actions@example.test")
    .bind("super_admin:admin@example.test")
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(bounce_row, Some((sent_job_id, 550)));

    let detail_code: Option<i16> =
        sqlx::query_scalar("SELECT smtp_code FROM facai.get_mail_delivery_failure($1, $2, $3, $4)")
            .bind("actions-client-id")
            .bind("google")
            .bind("gmail:actions@example.test")
            .bind(sent_job_id)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(detail_code, Some(550));

    // Inspect private DSN evidence and inject storage faults only through the
    // owner connection of the same ephemeral runner fixture. Never broaden
    // application-role database privileges or fall back to a deployment URL.
    let owner_url = std::env::var("GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL")
        .expect("isolated integrations_e2e fixture owner URL");
    let owner_location = url::Url::parse(&owner_url).expect("valid owner fixture URL");
    let app_location = url::Url::parse(&db_url).expect("valid app fixture URL");
    assert_eq!(owner_location.host_str(), Some("127.0.0.1"));
    assert_eq!(owner_location.path(), "/integrations_e2e_fixture");
    assert_eq!(owner_location.username(), "facai_owner");
    assert_eq!(app_location.host_str(), owner_location.host_str());
    assert_eq!(app_location.path(), owner_location.path());
    assert_eq!(app_location.port(), owner_location.port());
    assert!(
        owner_location
            .port()
            .is_some_and(|port| port > 1023 && port != 5432)
    );
    let owner_pool = PgPool::connect(&owner_url).await.unwrap();

    // Replay preserves the same exact delivery-failure record.
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &dsn_msg)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.mail_delivery_failures WHERE sent_job_id = $1",
    )
    .bind(sent_job_id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(count, 1);

    // A DSN may arrive before any job is visible. Two eventual matching jobs
    // must quarantine it rather than attribute it to both (or arbitrarily one).
    let pending_dsn = |id: &str, original: &str, recipient: &str| {
        let mut msg = dsn_msg.clone();
        msg.id = id.to_owned();
        let data = dsn_text
            .replace("dsn-e2e-msg-1@example.test", original)
            .replace("bad@example.test", recipient);
        let body = msg.payload.as_mut().unwrap().parts[0]
            .body
            .as_mut()
            .unwrap();
        body.size = Some(data.len() as i64);
        body.data = Some(URL_SAFE_NO_PAD.encode(data.as_bytes()));
        msg
    };
    let early = pending_dsn(
        "dsn-race-early",
        "dsn-early@example.test",
        "bad@example.test",
    );
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &early)
        .await
        .unwrap();
    let insert_sent = |id: Uuid, rfc_id: String, provider_id: String| {
        let pool = pool.clone();
        async move {
            sqlx::query(
                "INSERT INTO facai.background_jobs
                 (id,workspace_id,queue,job_type,subject_ref,dedupe_key,status,payload)
                 VALUES ($1,$2,'mail_send','mail.send',$3,$3,'succeeded',$4::jsonb)",
            )
            .bind(id)
            .bind(getrich_db::jobs::SYSTEM_WORKSPACE_ID)
            .bind(format!("test/dsn/{id}"))
            .bind(json!({
                "provider": "gmail", "owner_scope": "super_admin:admin@example.test",
                "app_id": "actions-client-id", "region": "google",
                "account_id": "gmail:actions@example.test", "rfcMessageId": rfc_id,
                "provider_message_id": provider_id, "recipientEmails": ["bad@example.test"]
            }))
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    insert_sent(a, "dsn-early@example.test".into(), "dsn-race-sent-a".into()).await;
    insert_sent(b, "dsn-early@example.test".into(), "dsn-race-sent-b".into()).await;
    let correlate = || async {
        sqlx::query_scalar::<_, i32>("SELECT facai.correlate_pending_gmail_dsns($1,$2,$3)")
            .bind("actions-client-id")
            .bind("google")
            .bind("gmail:actions@example.test")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    assert_eq!(correlate().await, 0);
    let kind: String = sqlx::query_scalar(
        "SELECT failure_kind FROM facai.mail_pending_dsn_events WHERE dsn_gmail_message_id='dsn-race-early'",
    ).fetch_one(&owner_pool).await.unwrap();
    assert_eq!(kind, "ambiguous");
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.mail_delivery_failures WHERE sent_job_id IN ($1,$2)",
        )
        .bind(a)
        .bind(b)
        .fetch_one(&owner_pool)
        .await
        .unwrap(),
        0
    );

    // Simulate worker death immediately after durable success, before its
    // post-success hook: independent pending sweep converges on restart.
    let lost = pending_dsn(
        "dsn-crash-early",
        "dsn-crash@example.test",
        "bad@example.test",
    );
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &lost)
        .await
        .unwrap();
    let c = Uuid::new_v4();
    insert_sent(c, "dsn-crash@example.test".into(), "dsn-crash-sent".into()).await;
    assert_eq!(correlate().await, 1);
    assert_eq!(correlate().await, 0);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.mail_delivery_failures WHERE sent_job_id = $1",
        )
        .bind(c)
        .fetch_one(&owner_pool)
        .await
        .unwrap(),
        1
    );

    // A matching original ID alone cannot assign a failure to a different
    // recipient (including forged/forwarded delivery reports).
    let bad = pending_dsn(
        "dsn-wrong-recipient",
        "dsn-crash@example.test",
        "other@example.test",
    );
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &bad)
        .await
        .unwrap();
    let kind: String = sqlx::query_scalar(
        "SELECT failure_kind FROM facai.mail_pending_dsn_events WHERE dsn_gmail_message_id='dsn-wrong-recipient'",
    ).fetch_one(&owner_pool).await.unwrap();
    assert_eq!(kind, "ambiguous");

    // A transient persistence error propagates rather than silently advancing
    // the caller's sync checkpoint; replay after repair can durably correlate.
    sqlx::query("CREATE FUNCTION facai.test_fail_gmail_dsn_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.dsn_gmail_message_id = 'dsn-injected-db-failure' THEN RAISE EXCEPTION 'injected DSN DB error'; END IF; RETURN NEW; END $$")
        .execute(&owner_pool).await.unwrap();
    sqlx::query("CREATE TRIGGER test_fail_gmail_dsn_write BEFORE INSERT ON facai.mail_pending_dsn_events FOR EACH ROW EXECUTE FUNCTION facai.test_fail_gmail_dsn_write()")
        .execute(&owner_pool).await.unwrap();
    let fail = pending_dsn(
        "dsn-injected-db-failure",
        "dsn-db-retry@example.test",
        "bad@example.test",
    );
    let failure = engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &fail)
        .await;
    sqlx::query("DROP TRIGGER test_fail_gmail_dsn_write ON facai.mail_pending_dsn_events")
        .execute(&owner_pool)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION facai.test_fail_gmail_dsn_write()")
        .execute(&owner_pool)
        .await
        .unwrap();
    assert!(failure.is_err());
    engine
        .process_dsn_if_present(&acct_row, &gmail_settings, &fail)
        .await
        .unwrap();
    let d = Uuid::new_v4();
    insert_sent(
        d,
        "dsn-db-retry@example.test".into(),
        "dsn-db-retry-sent".into(),
    )
    .await;
    assert_eq!(correlate().await, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.mail_delivery_failures WHERE sent_job_id = $1",
        )
        .bind(d)
        .fetch_one(&owner_pool)
        .await
        .unwrap(),
        1
    );
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_second_round_closure_e2e() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPool::connect(&db_url).await.expect("connect test pg");
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("crypto");
    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client_id = "closure-client-id";
    let grant = "gmail:shared-rebind@example.test";
    let email = "shared-rebind@example.test";
    let future_exp = chrono::Utc::now().timestamp_millis() + 3_600_000;

    // 1. A1: subA binds -> enqueues mail.send -> disconnects -> subB binds same email.
    let (ws_a, acct_a) = store
        .upsert_account_with_tokens(
            client_id,
            grant,
            email,
            Some("google-sub-A"),
            Some("User A"),
            &GmailOAuthTokens {
                access_token: "tok-a".to_string(),
                refresh_token: "ref-a".to_string(),
                expires_at_ms: future_exp,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .expect("bind subA");

    // Enqueue a pending send job for subA.
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let job_a = queue
        .enqueue_with_payload(
            "mail.send",
            &format!("mail/{acct_a}/closure-a"),
            "closure-req-a",
            chrono::Utc::now(),
            6,
            Some(&json!({
                "provider": "gmail",
                "app_id": client_id,
                "region": "google",
                "account_id": grant,
                "account_grant": grant,
                "accountUuid": acct_a,
                "authGeneration": 1,
                "requestKey": "closure-req-a",
                "rfcMessageId": "closure-a@getrich.mail",
                "rawMimeB64": "dGVzdA==",
                "submissionPhase": "pending"
            })),
        )
        .await
        .unwrap()
        .job
        .id;

    // An unclaimed send is cancelled, unlike an interrupted submission.
    // Rebinding the same address must not revive the old delivery.
    assert!(store.disconnect_account(grant).await.unwrap());
    let job_a_after = queue
        .find_mail_send(Some(job_a), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job_a_after.status, "cancelled");
    assert_eq!(job_a_after.attempts, 0);
    assert_ne!(job_a_after.mail_submission_started, Some(true));
    assert!(job_a_after.payload.unwrap().get("rawMimeB64").is_none());

    // subB binds the same email address -> must get a brand-new account_id UUID.
    let (ws_b, acct_b) = store
        .upsert_account_with_tokens(
            client_id,
            grant,
            email,
            Some("google-sub-B"),
            Some("User B"),
            &GmailOAuthTokens {
                access_token: "tok-b".to_string(),
                refresh_token: "ref-b".to_string(),
                expires_at_ms: future_exp,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .expect("bind subB");
    assert_eq!(ws_a, ws_b);
    assert_ne!(acct_a, acct_b, "subB must never reuse subA account_id");
    let grant_b = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct_b)
        .expect("find subB account")
        .grant_id;
    assert_ne!(grant_b, grant, "subB must receive isolated grant_id");
    let original = queue
        .find_mail_send(None, Some("closure-req-a"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original.id, job_a);
    assert_eq!(original.status, "cancelled");
    assert_eq!(original.payload.unwrap()["accountUuid"], json!(acct_a));

    // A second OAuth callback still supplies the bare email-derived selector.
    // Concurrent reconsents of B must return the same canonical UUID/grant;
    // neither may copy a stale token or create another mailbox partition.
    let reconsent_b = GmailOAuthTokens {
        access_token: "tok-b-renewed".to_string(),
        refresh_token: String::new(), // Google may omit refresh token on re-consent.
        expires_at_ms: future_exp,
        scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
        token_type: "Bearer".to_string(),
    };
    let before = store.read_credentials(ws_b, acct_b).await.unwrap().unwrap();
    let old_lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws_b, acct_b, old_lease, 180)
            .await
            .unwrap()
    );
    let (reconsent_one, reconsent_two) = tokio::join!(
        store.upsert_account_with_tokens(
            client_id,
            grant,
            email,
            Some("google-sub-B"),
            None,
            &reconsent_b,
        ),
        store.upsert_account_with_tokens(
            client_id,
            grant,
            email,
            Some("google-sub-B"),
            None,
            &reconsent_b,
        )
    );
    assert_eq!(reconsent_one.expect("first reconsent"), (ws_b, acct_b));
    assert_eq!(reconsent_two.expect("second reconsent"), (ws_b, acct_b));
    let same_email_accounts: Vec<_> = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .filter(|account| account.email == email)
        .collect();
    assert_eq!(same_email_accounts.len(), 1);
    assert_eq!(same_email_accounts[0].grant_id, grant_b);
    let after = store.read_credentials(ws_b, acct_b).await.unwrap().unwrap();
    assert_eq!(after.tokens.refresh_token, "ref-b");
    assert_eq!(after.token_version, before.token_version + 2);
    assert_eq!(after.google_sub.as_deref(), Some("google-sub-B"));
    assert!(
        store
            .get_sync_state(ws_b, acct_b)
            .await
            .unwrap()
            .unwrap()
            .sync_lease_token
            .is_none(),
        "successful OAuth must revoke an earlier sync lease"
    );
    assert_eq!(
        store
            .resolve_account_by_email(email)
            .await
            .unwrap()
            .unwrap()
            .1,
        acct_b
    );
    // No refresh token from a different OAuth client may be inherited.
    let failed_client_reconsent = store
        .upsert_account_with_tokens(
            "different-client",
            grant,
            email,
            Some("google-sub-B"),
            None,
            &reconsent_b,
        )
        .await;
    assert!(matches!(
        failed_client_reconsent,
        Err(getrich_db::pool::DbError::InvalidInput(code)) if code == "missing_refresh_token"
    ));
    assert_eq!(
        store
            .read_credentials(ws_b, acct_b)
            .await
            .unwrap()
            .unwrap()
            .oauth_client_id
            .as_deref(),
        Some(client_id),
        "a failed reconsent must roll back identity/credential changes"
    );
    let rejected_other_subject = store
        .upsert_account_with_tokens(
            client_id,
            grant,
            email,
            Some("google-sub-C"),
            None,
            &reconsent_b,
        )
        .await;
    assert!(matches!(
        rejected_other_subject,
        Err(getrich_db::pool::DbError::InvalidInput(code)) if code == "identity_mismatch"
    ));

    // 2. H6: Version & lease guards in gmail_upsert_message.
    let lease_b = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws_b, acct_b, lease_b, 180)
            .await
            .unwrap()
    );
    let now = chrono::Utc::now();
    store
        .upsert_archived_message(
            ws_b,
            acct_b,
            &json!({
                "id": "gm-h6-1",
                "thread_id": "th-h6-1",
                "subject": "Newest",
                "snippet": "Newest",
                "date": now.timestamp(),
                "direction": "inbound",
                "unread": false,
                "starred": false,
                "gmail_history_id": "200",
                "expected_lease_token": lease_b.to_string(),
                "label_ids": ["INBOX"],
                "from": [{"email": "sender@example.test"}],
                "to": [{"email": email}],
            }),
            now,
        )
        .await
        .expect("write historyId 200");

    // Now attempt stale write with historyId=150, unread=true -> must be ignored!
    store
        .upsert_archived_message(
            ws_b,
            acct_b,
            &json!({
                "id": "gm-h6-1",
                "thread_id": "th-h6-1",
                "subject": "Stale",
                "snippet": "Stale",
                "date": now.timestamp(),
                "direction": "inbound",
                "unread": true,
                "starred": true,
                "gmail_history_id": "150",
                "expected_lease_token": lease_b.to_string(),
                "label_ids": ["INBOX", "UNREAD", "STARRED"],
                "from": [{"email": "sender@example.test"}],
                "to": [{"email": email}],
            }),
            now,
        )
        .await
        .expect("stale historyId 150 should no-op cleanly");

    let h6_batch: Value = sqlx::query_scalar(
        "SELECT facai.list_desktop_mail_sync_batch($1, $2, $3, NULL, NULL, NULL, NULL, 25)",
    )
    .bind(client_id)
    .bind("google")
    .bind(&grant_b)
    .fetch_one(&pool)
    .await
    .unwrap();
    let h6_items = h6_batch["items"].as_array().expect("h6 items array");
    let h6_item = h6_items
        .iter()
        .find(|it| it["providerMessageId"].as_str() == Some("gm-h6-1"))
        .expect("gm-h6-1 present in desktop sync batch");
    assert_eq!(
        h6_item["unread"].as_bool(),
        Some(false),
        "stale historyId=150 must not overwrite unread=false"
    );
    assert_eq!(h6_item["subject"].as_str(), Some("Newest"));

    // Stale lease token must be rejected.
    let stale_res = store
        .upsert_archived_message(
            ws_b,
            acct_b,
            &json!({
                "id": "gm-h6-2",
                "thread_id": "th-h6-1",
                "date": now.timestamp(),
                "direction": "inbound",
                "unread": true,
                "starred": false,
                "gmail_history_id": "205",
                "expected_lease_token": Uuid::new_v4().to_string(),
                "label_ids": ["INBOX"],
            }),
            now,
        )
        .await;
    assert!(stale_res.is_err(), "stale lease token must be rejected");

    // 3. U3: resolve_sent_mail_local_refs maps provider_message_id -> local UUIDs.
    let local_refs = store
        .resolve_sent_mail_local_refs(client_id, "google", &grant_b, "gm-h6-1")
        .await
        .unwrap();
    assert!(
        local_refs.is_some(),
        "U3 local refs must resolve archived message"
    );

    // 4. U7: persistent draft mapping CRUD.
    let local_draft_id = Uuid::new_v4();
    store
        .upsert_draft_mapping(ws_b, acct_b, local_draft_id, "gd-1", "digest-1", "rev-1")
        .await
        .unwrap();
    assert_eq!(
        store
            .get_draft_mapping(ws_b, acct_b, local_draft_id)
            .await
            .unwrap(),
        Some((
            "gd-1".to_string(),
            "digest-1".to_string(),
            "rev-1".to_string()
        ))
    );
    store
        .delete_draft_mapping(ws_b, acct_b, local_draft_id)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_draft_mapping(ws_b, acct_b, local_draft_id)
            .await
            .unwrap(),
        None
    );

    // 5. U8: Empty Gmail mailbox after completed full sync reports archiveReady=true.
    let empty_grant = "gmail:empty-u8@example.test";
    let (ws_u8, acct_u8) = store
        .upsert_account_with_tokens(
            client_id,
            empty_grant,
            "empty-u8@example.test",
            Some("google-sub-u8"),
            None,
            &GmailOAuthTokens {
                access_token: "tok-u8".to_string(),
                refresh_token: "ref-u8".to_string(),
                expires_at_ms: future_exp,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
                token_type: "Bearer".to_string(),
            },
        )
        .await
        .unwrap();
    let lease_u8 = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws_u8, acct_u8, lease_u8, 180)
            .await
            .unwrap()
    );
    assert!(
        store
            .advance_processed_history_cas(ws_u8, acct_u8, lease_u8, 500, true)
            .await
            .unwrap()
    );
    let batch: Value = sqlx::query_scalar(
        "SELECT facai.list_desktop_mail_sync_batch($1, $2, $3, NULL, NULL, NULL, NULL, 25)",
    )
    .bind(client_id)
    .bind("google")
    .bind(empty_grant)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        batch.get("archiveReady").and_then(|v| v.as_bool()),
        Some(true),
        "U8 empty Gmail mailbox after full sync must report archiveReady=true"
    );
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_definite_401_refreshes_once_and_never_blindly_resends() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated test database");
    let pool = PgPool::connect(&db_url).await.unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let saved = SavedGmailSettings {
        enabled: true,
        client_id: "test-401-client".into(),
        client_secret: "test-401-secret".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: false,
    };
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    for reject_count in [0, 1, 2] {
        let mock = Arc::new(MockGmailState {
            reject_send_401_count: AtomicUsize::new(reject_count),
            reject_sent_read_401_count: AtomicUsize::new(usize::from(reject_count == 0)),
            ..Default::default()
        });
        let base_url = start_mock_gmail_server(mock.clone()).await;
        let email = format!("send-401-{reject_count}@example.com");
        let grant = format!("gmail:{email}");
        let (ws, acct) = store
            .upsert_account_with_tokens(
                &saved.client_id,
                &grant,
                &email,
                Some(&format!("sub-401-{reject_count}")),
                None,
                &GmailOAuthTokens {
                    access_token: "old-access".into(),
                    refresh_token: "old-refresh".into(),
                    expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                    scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                    token_type: "Bearer".into(),
                },
            )
            .await
            .unwrap();
        let processor = GmailSendProcessor::new(
            pool.clone(),
            store.clone(),
            GmailClient::new(),
            GmailTokenManager::new(),
        );
        let message_id = format!("send-401-{reject_count}@getrich.mail");
        let raw = URL_SAFE_NO_PAD.encode(format!(
            "From: {email}\r\nTo: recipient@example.com\r\nMessage-ID: <{message_id}>\r\n\r\nTest"
        ));
        let payload = GmailSendJobPayload {
            provider: "gmail".into(),
            account_grant: grant.clone(),
            request_key: format!("req-401-{reject_count}"),
            rfc_message_id: message_id,
            raw_mime_b64: raw.clone(),
            submission_phase: "pending".into(),
            account_uuid: Some(acct),
            auth_generation: Some(
                store
                    .read_credentials(ws, acct)
                    .await
                    .unwrap()
                    .unwrap()
                    .auth_generation,
            ),
            ..Default::default()
        };
        let job_id = JobQueueStore::enqueue(
            &queue,
            &JobSubmission {
                kind: "mail.send".into(),
                subject_ref: format!("gmail:{acct}"),
                dedupe_key: format!("gmail-401:{reject_count}"),
                run_at: chrono::Utc::now(),
                max_attempts: 6,
                correlation: Default::default(),
            },
        )
        .await
        .unwrap()
        .job
        .id;
        let lease = Uuid::new_v4();
        let val = serde_json::to_value(payload).unwrap();
        sqlx::query("UPDATE facai.background_jobs SET status = 'running', mail_submission_started = false, lease_token = $2, lease_until = clock_timestamp() + interval '2 minutes', payload = $3 WHERE id = $1")
            .bind(job_id).bind(lease).bind(&val).execute(&pool).await.unwrap();
        processor
            .process_job(&queue, job_id, lease, Some(val), &saved, Some(&base_url))
            .await;
        let (phase, fence, next): (String, bool, Value) = sqlx::query_as(
            "SELECT status,mail_submission_started,payload FROM facai.background_jobs WHERE id=$1",
        )
        .bind(job_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if reject_count == 0 {
            assert_eq!(phase, "succeeded");
            assert!(fence);
            assert!(next.get("sent_copy_confirmed_at").is_some());
            // This fixture intentionally starts with no contentDigest, as an older
            // queued job might. The accepted receipt must be frozen before POST.
            let digest = next["contentDigest"].as_str().unwrap();
            assert_eq!(digest.len(), 64);
            assert!(
                queue
                    .read_gmail_send_receipt(job_id)
                    .await
                    .unwrap()
                    .is_some()
            );
            assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 1);
            assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
            assert_eq!(mock.sent_messages.lock().await.len(), 1);
            continue;
        }
        assert_eq!(phase, "pending");
        assert!(!fence);
        assert_eq!(next["authRetryUsed"], true);
        assert_eq!(next["rawMimeB64"], raw);
        assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(mock.send_calls.load(Ordering::SeqCst), 1);
        assert!(mock.sent_messages.lock().await.is_empty());
        assert_eq!(
            store
                .read_credentials(ws, acct)
                .await
                .unwrap()
                .unwrap()
                .tokens
                .access_token,
            "access-tok-0"
        );
        let lease = Uuid::new_v4();
        sqlx::query("UPDATE facai.background_jobs SET status='running', lease_token=$2, lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1")
            .bind(job_id).bind(lease).execute(&pool).await.unwrap();
        // New processor represents restart; durable one-time marker still governs.
        let processor = GmailSendProcessor::new(
            pool.clone(),
            store.clone(),
            GmailClient::new(),
            GmailTokenManager::new(),
        );
        processor
            .process_job(&queue, job_id, lease, Some(next), &saved, Some(&base_url))
            .await;
        let (state, final_payload): (String, Value) =
            sqlx::query_as("SELECT status,payload FROM facai.background_jobs WHERE id=$1")
                .bind(job_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            state,
            if reject_count == 1 {
                "succeeded"
            } else {
                "failed"
            }
        );
        assert!(final_payload.get("rawMimeB64").is_none());
        assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(mock.send_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            mock.sent_messages.lock().await.len(),
            if reject_count == 1 { 1 } else { 0 }
        );
    }
}
