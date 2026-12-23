use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, Query},
    http::{HeaderMap, Request, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{
    integration_settings::IntegrationSettingsStore, mail_archive::MailArchiveStore,
    nylas_bindings::PostgresNylasStore, pool::open_url_pool,
};
use getrich_integrations::nylas::NylasClient;
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    integration_settings::IntegrationAdministration,
    routes::build_router,
    state::{AppState, NylasRuntime, PersistedNylasRuntime},
};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Mutex;
use tower::ServiceExt;
use url::Url;

const HOST: &str = "desk.example.test";
const ORIGIN: &str = "https://desk.example.test";
const NYLAS_CONFIG: &str = "/api/account/integrations/nylas/configuration";
const ZERNIO_CONFIG: &str = "/api/account/integrations/zernio/configuration";
const NYLAS_TEST: &str = "/api/account/integrations/nylas/test";
const ZERNIO_TEST: &str = "/api/account/integrations/zernio/test";
const REVEAL_CREDENTIAL: &str = "/api/account/integrations/credentials/reveal";
const SOCIAL_INBOX: &str = "/api/account/chat/inbox";
const SOCIAL_CONFIG: &str = "/api/account/chat/inbox/configuration";
const SOCIAL_MESSAGES: &str = "/api/account/chat/inbox/messages";
const NYLAS_KEY: &str = "fixture-nylas-only-1c";
const ZERNIO_KEY: &str = "fixture-zernio-only-2c";
const WEBHOOK_KEY: &str = "fixture-webhook-only-3c";
const SOCIAL_REPLY: &str = "/api/account/chat/inbox/reply";
const SOCIAL_HOOK_STATUS: &str = "/api/account/chat/inbox/webhook-status";
const SOCIAL_HOOK_SECRET: &str = "whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

async fn deliver_social(
    app: &Router,
    id: &str,
    event: Value,
    skew: i64,
    tamper: bool,
) -> StatusCode {
    let mut body = event.to_string();
    let timestamp = chrono::Utc::now().timestamp() + skew;
    let mut mac = Hmac::<Sha256>::new_from_slice(&[1; 32]).unwrap();
    mac.update(format!("{id}.{timestamp}.{body}").as_bytes());
    let signature = STANDARD.encode(mac.finalize().into_bytes());
    if tamper {
        body.push(' ');
    }
    app.clone()
        .oneshot(
            Request::post("/webhooks/zernio")
                .header("host", HOST)
                .header("content-type", "application/json")
                .header("webhook-id", id)
                .header("webhook-timestamp", timestamp)
                .header("webhook-signature", format!("v1,{signature}"))
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

fn bearer(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(format!("Bearer {expected}").as_str())
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    origin: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin");
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        Body::from(body.to_string())
    };
    let result = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
    let status = result.status();
    let body = to_bytes(result.into_body(), 24 * 1024)
        .await
        .unwrap_or_else(|error| panic!("{method} {path} ({status}): {error}"));
    let value = serde_json::from_slice(&body).unwrap();
    (status, value)
}

fn original_inline_gif() -> Vec<u8> {
    // A normal 1px GIF with a large comment extension, over the old preview cap.
    let mut gif = STANDARD
        .decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
        .unwrap();
    assert_eq!(gif.pop(), Some(0x3b));
    gif.extend_from_slice(&[0x21, 0xfe]);
    let block = [b'a'; 255];
    for _ in 0..3600 {
        gif.push(255);
        gif.extend_from_slice(&block);
    }
    gif.extend_from_slice(&[0, 0x3b]);
    gif
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn provider_settings_are_verified_encrypted_and_admin_only() {
    let url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL").expect("fixture database URL");
    let parsed = Url::parse(&url).unwrap();
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert!(parsed.port().is_some_and(|p| p > 1023 && p != 5432));
    assert_eq!(parsed.username(), "getrich_mail_app");
    assert_eq!(parsed.path(), "/provider_settings_fixture");
    let pool = open_url_pool(&url, 3).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.integration_settings")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );

    let nylas_down = Arc::new(AtomicBool::new(false));
    let nylas_down_app = Arc::clone(&nylas_down);
    let nylas_down_redir = Arc::clone(&nylas_down);
    let aliases_redacted = Arc::new(AtomicBool::new(false));
    let aliases_down = Arc::new(AtomicBool::new(false));
    let aliases_queries = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let fixture_aliases_redacted = aliases_redacted.clone();
    let fixture_aliases_down = aliases_down.clone();
    let fixture_aliases_queries = aliases_queries.clone();

    let sent_replies = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let fixture_sends = sent_replies.clone();
    let provider_drafts = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let draft_creates = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let lost_draft_ack = Arc::new(AtomicBool::new(false));
    let list_drafts = provider_drafts.clone();
    let create_draft = provider_drafts.clone();
    let fixture_draft_creates = draft_creates.clone();
    let fixture_lost_draft_ack = lost_draft_ack.clone();
    let read_draft = provider_drafts.clone();
    let edit_draft = provider_drafts.clone();
    let delete_draft = provider_drafts.clone();
    let concurrent_reader = MailArchiveStore::new(pool.clone());
    let fixture = Router::new()
        .route(
            "/v3/applications",
            get(move |headers: HeaderMap| {
                let down = Arc::clone(&nylas_down_app);
                async move {
                    if down.load(Ordering::SeqCst) {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                    }
                    if bearer(&headers, NYLAS_KEY) {
                        (
                            StatusCode::OK,
                            Json(json!({"data":{"application_id":"fixture-app","region":"us"}})),
                        )
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({})))
                    }
                }
            }),
        )
        .route(
            "/v3/applications/redirect-uris",
            get(move || {
                let down = Arc::clone(&nylas_down_redir);
                async move {
                    if down.load(Ordering::SeqCst) {
                        (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})))
                    } else {
                        (StatusCode::OK, Json(json!({"data": []})))
                    }
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant",
            get(move |headers: HeaderMap, Query(query): Query<HashMap<String, String>>| {
                let redacted = fixture_aliases_redacted.clone();
                let down = fixture_aliases_down.clone();
                let queries = fixture_aliases_queries.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    assert_eq!(query.get("expose_aliases").map(String::as_str), Some("true"));
                    queries.fetch_add(1, Ordering::SeqCst);
                    if down.load(Ordering::SeqCst) {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                    }
                    let aliases = if redacted.load(Ordering::SeqCst) {
                        Vec::<&str>::new()
                    } else {
                        vec!["alias@example.test"]
                    };
                    (StatusCode::OK, Json(json!({"data":{
                        "id":"fixture-grant","email":"ops@example.test","email_aliases":aliases
                    }})))
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/drafts",
            get(move |headers: HeaderMap, Query(query): Query<HashMap<String, String>>| {
                let drafts = list_drafts.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    let key = query.get("metadata_pair").and_then(|v| v.strip_prefix("key1:"));
                    let rows: Vec<_> = drafts.lock().await.values().filter(|v|
                        key.is_none_or(|key| v["metadata"]["key1"] == key)).cloned().collect();
                    Json(json!({"data":rows,"next_cursor":null}))
                }
            }).post(move |headers: HeaderMap, Json(mut draft): Json<Value>| {
                let drafts = create_draft.clone();
                let creates = fixture_draft_creates.clone();
                let lost = fixture_lost_draft_ack.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    let id = format!("fixture/draft#{}", creates.fetch_add(1, Ordering::SeqCst));
                    draft["id"] = json!(id);
                    draft["date"] = json!(1_700_000_000);
                    draft["thread_id"] = json!("thread-local-1");
                    let _ = drafts.lock().await.insert(id, draft.clone());
                    if lost.swap(false, Ordering::SeqCst) {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                    }
                    (StatusCode::OK, Json(json!({"data":draft})))
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/drafts/{id}",
            get(move |headers: HeaderMap, Path(id): Path<String>| {
                let drafts = read_draft.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    match drafts.lock().await.get(&id) {
                        Some(v) => (StatusCode::OK, Json(json!({"data":v}))),
                        None => (StatusCode::NOT_FOUND, Json(json!({}))),
                    }
                }
            }).put(move |headers: HeaderMap, Path(id): Path<String>, Json(mut draft): Json<Value>| {
                let drafts = edit_draft.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    let mut drafts = drafts.lock().await;
                    let Some(current) = drafts.get_mut(&id) else {
                        return (StatusCode::NOT_FOUND, Json(json!({})));
                    };
                    draft["id"] = json!(id);
                    draft["date"] = json!(1_700_000_001);
                    draft["thread_id"] = json!("thread-local-1");
                    *current = draft.clone();
                    (StatusCode::OK, Json(json!({"data":draft})))
                }
            }).delete(move |headers: HeaderMap, Path(id): Path<String>| {
                let drafts = delete_draft.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    if drafts.lock().await.remove(&id).is_some() { StatusCode::NO_CONTENT } else { StatusCode::NOT_FOUND }
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/attachments/{id}/download",
            get(|Path(id): Path<String>, Query(query): Query<HashMap<String, String>>| async move {
                if query.get("message_id").map(String::as_str) != Some("msg-local-1") {
                    return (StatusCode::BAD_REQUEST, Vec::new());
                }
                match id.as_str() {
                    "proof" => (StatusCode::OK, b"%PDF-1.7\n%%EOF".to_vec()),
                    "fake-pdf" => (StatusCode::OK, b"<html>Not a PDF</html>".to_vec()),
                    "inline-proof" => (StatusCode::OK, original_inline_gif()),
                    _ => (StatusCode::NOT_FOUND, Vec::new()),
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/threads/thread-local-1",
            axum::routing::put(move |headers: HeaderMap, Json(body): Json<Value>| {
                let archive = concurrent_reader.clone();
                async move {
                    assert!(bearer(&headers, NYLAS_KEY));
                    if let Some(starred) = body["starred"].as_bool() {
                        assert_eq!(body, json!({"starred":starred}), "only update the star");
                        return Json(json!({"data":{"id":"thread-local-1","starred":starred}}));
                    }
                    let unread = body["unread"].as_bool().unwrap();
                    if !unread {
                        // Record a newer observation before the older upstream request returns.
                        archive.patch_message_unread(
                            "fixture-app", "us", "fixture-grant", "thread-local-1", "msg-local-1",
                            chrono::Utc::now(), true,
                        ).await.unwrap();
                    }
                    Json(json!({"data":{"id":"thread-local-1","unread":unread}}))
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/messages/msg-local-1",
            get(|headers: HeaderMap| async move {
                assert!(bearer(&headers, NYLAS_KEY));
                Json(json!({"data":{"id":"msg-local-1","thread_id":"thread-local-1"}}))
            })
            .put(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert!(bearer(&headers, NYLAS_KEY));
                assert_eq!(body, json!({"unread":false}));
                Json(json!({"data":{"id":"msg-local-1","thread_id":"thread-local-1","unread":false}}))
            }),
        )
        .route(
            "/v3/grants/fixture-grant/messages/send",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert!(bearer(&headers, NYLAS_KEY));
                assert_eq!(body["to"][0]["email"], "recipient@example.test");
                if body["subject"] == "Fwd: Original attachment fixture" {
                    assert!(body.get("reply_to_message_id").is_none());
                    assert!(body["body"].as_str().unwrap().contains("src=\"cid:fixture-forward@example.test\""));
                    assert_eq!(body["attachments"][0]["filename"], "proof.pdf");
                    assert_eq!(STANDARD.decode(body["attachments"][0]["content"].as_str().unwrap()).unwrap(), b"%PDF-1.7\n%%EOF");
                    assert_eq!(body["attachments"][1]["content_id"], "fixture-forward@example.test");
                    assert_eq!(body["attachments"][1]["content"], "eA==");
                    let key = headers["idempotency-key"].to_str().unwrap();
                    // Nylas caches 429 for the original provider key. The
                    // mock only accepts a distinct recorded retry attempt.
                    if !key.ends_with(".2") {
                        return (
                            StatusCode::TOO_MANY_REQUESTS,
                            Json(json!({"error":{"type":"api.rate_limit_error"}})),
                        );
                    }
                    return (
                        StatusCode::OK,
                        Json(json!({"data":{"id":"fixture-forward-sent","thread_id":"fixture-forward-thread"}})),
                    );
                }
                if body["subject"] == "Production-mode fixture" {
                    assert_eq!(body["from"], json!([{"email":"ops@example.test","name":"Fixture sender"}]));
                    assert_eq!(body["reply_to"], json!([{"email":"replies@example.test"}]));
                } else if body["subject"] == "Verified alias fixture" {
                    assert_eq!(body["from"], json!([{"email":"alias@example.test","name":"Fixture sender"}]));
                    assert!(body.get("reply_to").is_none());
                } else {
                    assert_eq!(body["subject"], "Default Reply-To fixture");
                    assert_eq!(body["from"], json!([{"email":"ops@example.test","name":"Fixture sender"}]));
                    assert!(body.get("reply_to").is_none());
                }
                assert_eq!(body["body"], "<p>Fixture only</p>");
                assert_eq!(body["attachments"][0]["content_id"], "fixture-image@example.test");
                assert!(headers.contains_key("idempotency-key"));
                (StatusCode::OK, Json(json!({"data":{"id":"fixture-sent","thread_id":"fixture-thread"}})))
            }),
        )
        .route(
            "/v3/grants/fixture-grant/folders",
            get(|Query(query): Query<HashMap<String, String>>| async move {
                if query.get("page_token").is_some_and(|value| value == "page-2") {
                    Json(json!({"data":[{"id":"real-inbox","attributes":["\\Inbox"],"unread_count":0}]}))
                } else {
                    Json(json!({"data":[{"id":"sent","attributes":["\\Sent"],"unread_count":99}],"next_cursor":"page-2"}))
                }
            }),
        )
        .route(
            "/v3/webhooks/dest-fixture",
            get(|headers: HeaderMap| async move {
                if !bearer(&headers, NYLAS_KEY) {
                    return (StatusCode::UNAUTHORIZED, Json(json!({})));
                }
                (
                    StatusCode::OK,
                    Json(json!({"data": {
                        "id": "dest-fixture", "type": "webhook", "status": "active",
                        "trigger_types": ["message.created", "message.updated", "message.deleted"]
                    }})),
                )
            }),
        )
        .route(
            "/v2/accounts",
            get(|headers: HeaderMap| async move {
                if bearer(&headers, ZERNIO_KEY) {
                    (
                        StatusCode::OK,
                        Json(json!({"data": [
                            {"id":"wa-1","platform":"whatsapp","status":"connected"},
                            {"id":"ig-1","platform":"instagram","status":"connected","needsReconnection":true},
                            {"id":"other-1","platform":"linkedin","status":"connected"}
                        ], "pagination":{"hasMore":false}})),
                    )
                } else {
                    (StatusCode::UNAUTHORIZED, Json(json!({})))
                }
            }),
        )
        .route(
            "/v2/conversations",
            get(|headers: HeaderMap, Query(query): Query<HashMap<String, String>>| async move {
                assert!(bearer(&headers, ZERNIO_KEY));
                assert_eq!(query["accountId"], "wa-1");
                assert_eq!(query["platform"], "whatsapp");
                let data = if query["status"] == "active" {
                    json!([{"id":"wa-thread","accountId":"wa-1","platform":"whatsapp","status":"active",
                      "participantName":"Fixture customer","updatedTime":"2026-12-15T20:00:00Z","lastMessage":"Real fixture preview","unreadCount":1}])
                } else {
                    assert_eq!(query["status"], "archived");
                    json!([])
                };
                Json(json!({"data":data,"pagination":{"hasMore":false},"meta":{"accountsFailed":0}}))
            }),
        )
        .route(
            "/v2/conversations/{id}",
            get(|headers: HeaderMap, Path(id): Path<String>, Query(query): Query<HashMap<String, String>>| async move {
                assert!(bearer(&headers, ZERNIO_KEY));
                assert_eq!(query["accountId"], "wa-1");
                Json(json!({"id":id,"accountId":if id=="wrong-scope-thread" {"unbound"} else {"wa-1"},
                    "platform":"whatsapp","status":"active"}))
            }),
        )
        .route(
            "/v2/messages",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let recorded = fixture_sends.clone();
                async move {
                    assert!(bearer(&headers, ZERNIO_KEY));
                    assert_eq!(body["accountId"], "wa-1");
                    assert_eq!(body["conversationId"], "wa-thread");
                    let idempotency = headers["idempotency-key"].to_str().unwrap().to_owned();
                    assert_eq!(idempotency.len(), 64);
                    if body["message"] == "window closed" {
                        return (StatusCode::BAD_REQUEST, Json(json!({"error":{"code":"template_required"}})));
                    }
                    assert_eq!(body["message"], "private fixture reply");
                    let id = recorded.lock().await.entry(idempotency).or_insert("wa-reply-fixture".to_owned()).clone();
                    (StatusCode::OK, Json(json!({"conversationId":"wa-thread","messageId":id})))
                }
            }),
        )
        .route(
            "/v2/conversations/{id}/messages",
            get(|headers: HeaderMap, Path(id): Path<String>, Query(query): Query<HashMap<String, String>>| async move {
                assert!(bearer(&headers, ZERNIO_KEY));
                assert_eq!(query["accountId"], "wa-1");
                assert_eq!(query["sort"], "sent-desc");
                let deliberately_wrong = id == "wrong-scope-thread";
                let older = query.contains_key("cursor");
                let data = json!([{
                    "id": if older { "wa-old" } else { "wa-new" },
                    "accountId": if deliberately_wrong { "unbound" } else { "wa-1" },
                    "conversationId":id,"platform":"whatsapp","direction":"incoming",
                    "message": if older { "Older fixture message" } else { "Actual fixture text" },
                    "createdAt":"2026-12-15T19:59:00Z"
                }]);
                Json(json!({"data":data,"pagination":{"hasMore":!older,"nextCursor":if older { None } else { Some("older-cursor") }}}))
            }),
        );
    let provider_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count_provider_calls = Arc::clone(&provider_calls);
    let fixture = fixture.layer(axum::middleware::from_fn(
        move |req: Request<Body>, next: axum::middleware::Next| {
            count_provider_calls.fetch_add(1, Ordering::SeqCst);
            async move { next.run(req).await }
        },
    ));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });

    let email = "admin@example.test";
    let password = "correct-horse-battery-staple";
    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    let config = AppConfig {
        runtime: RuntimeMode::Docker,
        mail_provider: MailProviderMode::None,
        dev_mode: false,
        port: 4180,
        public_port: 4180,
        public_origin: ORIGIN.to_owned(),
        allowed_hosts: vec![HOST.to_owned()],
        admin_email: Some(email.to_owned()),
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
    let sessions = Arc::new(AccountSessionStore::new(
        config.admin_verifier.clone(),
        config.admin_email.clone(),
        true,
        443,
    ));
    let (token, _) = sessions.authenticate(email, password, None).await.unwrap();
    let cookie = sessions.cookie_header(&token, 600);
    let session_cookie = cookie.split(';').next().unwrap();
    let cookie = Some(session_cookie);
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = IntegrationSettingsStore::new(pool.clone(), crypto);
    let mut admin = IntegrationAdministration::new(store, false, true, true)
        .await
        .unwrap();
    admin.nylas_origin_override = Some(mock.clone());
    admin.zernio_origin_override = Some(format!("{mock}/v2"));
    let nylas_settings = admin.nylas.clone();
    let current = admin.nylas.subscribe();
    let fixture_router = |config: AppConfig, sessions, integrations, handle_secret| {
        let nylas_runtime = Arc::new(NylasRuntime {
            client: NylasClient::new(),
            managed: true,
            tracking_available: false,
            sync_available: true,
            persisted: Some(PersistedNylasRuntime {
                pool: pool.clone(),
                settings: current.clone(),
                api_origin_override: Some(mock.clone()),
            }),
            archive: Some(MailArchiveStore::new(pool.clone())),
            local_json_path: Default::default(),
            draft: Mutex::default(),
            authorization: Mutex::default(),
            op_lock: Mutex::default(),
            handles: Default::default(),
            handle_secret,
            picture_cache: Default::default(),
        });
        let (codex, codex_enabled, agent_runtime) =
            getrich_server::state::build_agent_subsystems(&config.app_data_dir, true);
        build_router(Arc::new(AppState {
            config,
            crypto: Some(
                CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                    .unwrap(),
            ),
            sessions: Some(sessions),
            prefs_store: None,
            mail_translation: None,
            crm_store: None,
            frankfurter_store: None,
            frankfurter_mem: Mutex::default(),
            http_client: reqwest::Client::new(),
            nylas: Some(nylas_runtime),
            push: None,
            notifications: None,
            tasks: None,
            integrations,
            codex,
            codex_enabled,
            agent_runtime,
            agent_store: None,
            infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        }))
    };
    let app = fixture_router(config.clone(), sessions, Some(admin), [0; 32]);

    let failed_origin = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        "https://other.example.test",
        json!({}),
    )
    .await;
    assert_eq!(failed_origin.0, StatusCode::FORBIDDEN);
    assert_eq!(
        request(&app, "GET", NYLAS_CONFIG, None, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );

    let pending_secret_draft = json!({
        "revision": null,
        "applicationId": "fixture-app",
        "region": "us",
        "apiKey": NYLAS_KEY,
        "webhookDestinationId": "dest-initial",
        "webhookEnabled": true,
        "syncEnabled": true
    });
    let (status, preflight) = request(
        &app,
        "POST",
        NYLAS_TEST,
        cookie,
        ORIGIN,
        json!({"applicationId":"fixture-app","region":"us","apiKey":NYLAS_KEY}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preflight["state"], "verified");
    assert_eq!(preflight["callbackState"], "not_registered");
    assert_eq!(
        preflight["callbackUrl"],
        ORIGIN.to_owned() + "/api/integrations/nylas/callback"
    );
    assert!(
        current.borrow().is_none(),
        "candidate test must not save or activate configuration"
    );
    let (status, saved_pending) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        pending_secret_draft,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved_pending["hasApiKey"], true);
    assert_eq!(saved_pending["hasWebhookSecret"], false);
    assert_eq!(saved_pending["webhookState"], "pending_secret");
    assert_eq!(saved_pending["webhookDestinationId"], "dest-initial");
    assert_eq!(saved_pending["callbackState"], "not_registered");
    let rev1 = saved_pending["revision"].as_str().unwrap().to_string();

    // Stale revision must be rejected with 409 without overwriting.
    let (status, conflict) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": "00000000-0000-0000-0000-000000000000",
            "applicationId": "fixture-app",
            "region": "us",
            "webhookEnabled": false
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], "integration_changed");

    // Add webhook secret (omit webhookDestinationId => preserved).
    let (status, saved_with_secret) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": rev1,
            "applicationId": "fixture-app",
            "region": "us",
            "webhookSecret": WEBHOOK_KEY,
            "webhookEnabled": true,
            "syncEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved_with_secret["hasWebhookSecret"], true);
    assert_eq!(saved_with_secret["webhookState"], "enabled");
    assert_eq!(saved_with_secret["webhookDestinationId"], "dest-initial");
    let rev2 = saved_with_secret["revision"].as_str().unwrap().to_string();
    assert_ne!(rev1, rev2);

    // Explicitly clearing webhookDestinationId with null removes it without clearing webhookSecret.
    let (status, cleared_dest) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": rev2,
            "applicationId": "fixture-app",
            "region": "us",
            "webhookDestinationId": null
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared_dest["webhookDestinationId"], Value::Null);
    assert_eq!(cleared_dest["hasWebhookSecret"], true);
    let (_, reread) = request(&app, "GET", NYLAS_CONFIG, cookie, ORIGIN, Value::Null).await;
    assert_eq!(reread["webhookDestinationId"], Value::Null);
    assert_eq!(reread["hasWebhookSecret"], true);
    let rev3 = reread["revision"].as_str().unwrap().to_string();

    // When Nylas is unavailable, disabling switches via PUT or /disable still succeeds locally.
    nylas_down.store(true, Ordering::SeqCst);
    let (status, disabled_via_put) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": rev3,
            "applicationId": "fixture-app",
            "region": "us",
            "syncEnabled": false
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled_via_put["syncEnabled"], false);
    assert_eq!(disabled_via_put["webhookEnabled"], true);
    assert_eq!(disabled_via_put["callbackState"], "not_registered");
    let rev4 = disabled_via_put["revision"].as_str().unwrap().to_string();

    let (status, disabled_via_endpoint) = request(
        &app,
        "POST",
        "/api/account/integrations/nylas/disable",
        cookie,
        ORIGIN,
        json!({
            "revision": rev4,
            "disableWebhook": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled_via_endpoint["webhookEnabled"], false);
    assert_eq!(disabled_via_endpoint["webhookState"], "disabled");
    assert!(!disabled_via_endpoint.to_string().contains(NYLAS_KEY));
    assert!(!disabled_via_endpoint.to_string().contains(WEBHOOK_KEY));
    assert!(!current.borrow().as_ref().unwrap().sync_enabled);
    assert!(!current.borrow().as_ref().unwrap().webhook_enabled);

    let rev5 = disabled_via_endpoint["revision"]
        .as_str()
        .unwrap()
        .to_string();

    nylas_down.store(false, Ordering::SeqCst);

    // Bind a mailbox and verify sync_enabled gates sync-status, resync, and sync-retry while preserving bindings/checkpoints.
    let bindings = PostgresNylasStore::new(pool.clone(), "fixture-app", "us", NYLAS_KEY, true);
    let binding_rev = bindings.revision().to_string();
    bindings
        .bind_account(
            "fixture-grant",
            Some("ops@example.test"),
            Some("google"),
            &binding_rev,
        )
        .await
        .unwrap();
    let (_, accounts_list) = request(
        &app,
        "GET",
        "/api/integrations/nylas/mail/accounts",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    let account_id = accounts_list["accounts"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(accounts_list["accounts"][0]["canWrite"], true);
    assert_eq!(accounts_list["accounts"][0]["canSetSenderDefaults"], true);
    let defaults_path =
        format!("/api/integrations/nylas/mail/sender-defaults?account={account_id}");
    let (status, saved) = request(
        &app,
        "POST",
        &defaults_path,
        cookie,
        ORIGIN,
        json!({"aliases":["alias@example.test"],"defaultReplySignature":false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(
        saved,
        json!({
            "replyTo": "", "aliases":["alias@example.test"],
            "defaultNewSignature":true,"defaultReplySignature":false
        })
    );
    let (status, saved) = request(
        &app,
        "POST",
        &defaults_path,
        cookie,
        ORIGIN,
        json!({"senderName":"Fixture sender","replyTo":"replies@example.test"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(
        saved,
        json!({
            "senderName":"Fixture sender","replyTo":"replies@example.test",
            "aliases":["alias@example.test"],"defaultNewSignature":true,"defaultReplySignature":false
        })
    );
    let (status, invalid) = request(
        &app,
        "POST",
        &defaults_path,
        cookie,
        ORIGIN,
        json!({"senderName":"Must not partially save","replyTo":"invalid-address"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{invalid}");
    assert_eq!(invalid["error"], "invalid_mail_reply_to");
    let signature_path = format!("/api/integrations/nylas/mail/signature?account={account_id}");
    let (status, invalid) = request(
        &app,
        "POST",
        &signature_path,
        cookie,
        ORIGIN,
        json!({"signatureHtml":"é".repeat(2049)}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{invalid}");
    assert_eq!(invalid["error"], "invalid_mail_signature");
    let (status, signature) = request(
        &app,
        "POST",
        &signature_path,
        cookie,
        ORIGIN,
        json!({"signatureHtml":"<p>Fixture signature</p>"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{signature}");
    let (status, reloaded_accounts) = request(
        &app,
        "GET",
        "/api/integrations/nylas/mail/accounts",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let saved_account = &reloaded_accounts["accounts"][0];
    assert_eq!(saved_account["senderName"], "Fixture sender");
    assert_eq!(saved_account["signatureHtml"], "<p>Fixture signature</p>");
    assert_eq!(saved_account["replyTo"], "replies@example.test");
    assert_eq!(saved_account["aliases"], json!(["alias@example.test"]));
    assert_eq!(saved_account["defaultNewSignature"], true);
    assert_eq!(saved_account["defaultReplySignature"], false);
    let send_path = format!("/api/integrations/nylas/mail/send?account={account_id}");
    let send_body = json!({
        "kind": "new",
        "requestKey": format!("{}.00000000-0000-4000-8000-000000000001", chrono::Utc::now().timestamp_millis()),
        "subject": "Production-mode fixture",
        "body": "<p>Fixture only</p>",
        "to": [{"email":"recipient@example.test"}],
        "files": [{"filename":"fixture.png","content_type":"image/png","content":"eA==","content_id":"fixture-image@example.test"}]
    });
    let mut admitted_job = Value::Null;
    for (session, origin, expected) in [
        (None, ORIGIN, StatusCode::UNAUTHORIZED),
        (cookie, "https://other.example.test", StatusCode::FORBIDDEN),
        (cookie, ORIGIN, StatusCode::OK),
    ] {
        let (status, response) =
            request(&app, "POST", &send_path, session, origin, send_body.clone()).await;
        assert_eq!(status, expected, "fixture send response: {response}");
        if status == StatusCode::OK {
            admitted_job = response["jobId"].clone();
        }
    }
    assert!(admitted_job.is_string());
    // Toggle the same settings channel that the persisted router reads.
    // No worker is running: this isolates admission, not delivery.
    let mut disabled = current.borrow().clone().unwrap();
    disabled.enabled = false;
    let previous = nylas_settings.send_replace(Some(disabled));
    let calls_before = provider_calls.load(Ordering::SeqCst);
    let send_count = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.background_jobs WHERE job_type = 'mail.send'",
        )
        .fetch_one(&pool)
    };
    let count_before = send_count().await.unwrap();
    let mut new_intent = send_body.clone();
    new_intent["requestKey"] = json!(format!(
        "{}.{}",
        chrono::Utc::now().timestamp_millis(),
        uuid::Uuid::new_v4()
    ));
    let (status, denied) = request(&app, "POST", &send_path, cookie, ORIGIN, new_intent).await;
    assert_eq!(status, StatusCode::CONFLICT, "{denied}");
    assert_eq!(denied["error"], "integration_disabled");
    let (status, replay) =
        request(&app, "POST", &send_path, cookie, ORIGIN, send_body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{replay}");
    assert_eq!(replay["jobId"], admitted_job);
    assert_eq!(send_count().await.unwrap(), count_before);
    assert_eq!(provider_calls.load(Ordering::SeqCst), calls_before);
    nylas_settings.send_replace(previous);
    let (status, cleared) = request(
        &app,
        "POST",
        &defaults_path,
        cookie,
        ORIGIN,
        json!({"replyTo":""}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{cleared}");
    assert_eq!(cleared["replyTo"], "");
    assert_eq!(cleared["aliases"], json!(["alias@example.test"]));
    assert_eq!(cleared["defaultReplySignature"], false);
    let mut send_without_reply_to = send_body.clone();
    send_without_reply_to["subject"] = json!("Default Reply-To fixture");
    send_without_reply_to["requestKey"] = json!(format!(
        "{}.00000000-0000-4000-8000-000000000009",
        chrono::Utc::now().timestamp_millis()
    ));
    send_without_reply_to["fromEmail"] = json!("OPS@example.test");
    let (status, response) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        send_without_reply_to,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{response}");
    // Neither the default sender nor an explicit primary From requires an external lookup.
    assert_eq!(aliases_queries.load(Ordering::SeqCst), 0);
    let alias_request = |address: &str| {
        let mut body = send_body.clone();
        body["fromEmail"] = json!(address);
        body["subject"] = json!("Verified alias fixture");
        body["requestKey"] = json!(format!(
            "{}.{}",
            chrono::Utc::now().timestamp_millis(),
            uuid::Uuid::new_v4()
        ));
        body
    };
    let (status, response) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        alias_request("unknown@example.test"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(response["error"], "mail_send_alias_unverified");
    assert_eq!(aliases_queries.load(Ordering::SeqCst), 0);
    let (status, response) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        alias_request("ALIAS@example.test"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{response}");
    aliases_redacted.store(true, Ordering::SeqCst);
    let (status, response) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        alias_request("alias@example.test"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(response["error"], "mail_send_alias_unverified");
    aliases_down.store(true, Ordering::SeqCst);
    let (status, response) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        alias_request("alias@example.test"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(response["error"], "mail_send_alias_lookup_failed");
    assert_eq!(aliases_queries.load(Ordering::SeqCst), 3);
    let (status, unread) = request(
        &app,
        "GET",
        &format!("/api/integrations/nylas/mail/unread-count?account={account_id}"),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unread, json!({"unreadCount":0}));

    let (status, sync_disabled) = request(
        &app,
        "GET",
        &format!("/api/integrations/nylas/mail/sync-status?account={account_id}"),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sync_disabled["enabled"], false);
    assert_eq!(sync_disabled["state"], "disabled");

    for path in [
        format!("/api/integrations/nylas/mail/resync?account={account_id}"),
        format!("/api/integrations/nylas/mail/sync-retry?account={account_id}"),
    ] {
        let (status, err) = request(&app, "POST", &path, cookie, ORIGIN, json!({})).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(err["error"], "mail_sync_unavailable");
    }

    // Re-enable sync and verify mailbox binding survived key/switch updates and resync works again.
    let (status, reenabled) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": rev5,
            "applicationId": "fixture-app",
            "region": "us",
            "syncEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reenabled["syncEnabled"], true);
    let (status, sync_reenabled) = request(
        &app,
        "POST",
        &format!("/api/integrations/nylas/mail/resync?account={account_id}"),
        cookie,
        ORIGIN,
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sync_reenabled["enabled"], true);
    assert_eq!(sync_reenabled["state"], "running");

    let webhook_path = format!("/api/integrations/nylas/mail/webhook-status?account={account_id}");
    let (status, webhook) = request(&app, "GET", &webhook_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(webhook["state"], "not_configured");
    let (status, local_webhook) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": reenabled["revision"], "applicationId": "fixture-app", "region": "us",
            "webhookEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, webhook) = request(&app, "GET", &webhook_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        webhook,
        json!({"state":"receiver_enabled","messageEvents":[]})
    );
    assert_eq!(
        request(&app, "GET", &webhook_path, None, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, _) = request(
        &app,
        "PUT",
        NYLAS_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": local_webhook["revision"], "applicationId": "fixture-app", "region": "us",
            "webhookDestinationId": "dest-fixture"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, webhook) = request(&app, "GET", &webhook_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        webhook,
        json!({"state":"active","messageEvents":["message.created","message.updated","message.deleted"]})
    );

    // Seed archived messages + opened receipt and verify local-first inbox/thread/message work while Nylas is offline.
    let archive = MailArchiveStore::new(pool.clone());
    archive
        .save_folder_roles(
            "fixture-app",
            "us",
            "fixture-grant",
            &json!([{"id": "INBOX", "attributes": ["\\Inbox"]}]),
        )
        .await
        .unwrap();
    let total_path = format!("/api/integrations/nylas/mail/sidebar-counts?account={account_id}");
    let (status, empty_total) =
        request(&app, "GET", &total_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        empty_total,
        json!({"allCount":null,"importantCount":0,"junkUnreadCount":null,"trashUnreadCount":null}),
        "an empty archive without sync checkpoint has no mailbox total"
    );
    archive
        .write_message(
            "fixture-app",
            "us",
            "fixture-grant",
            Some("ops@example.test"),
            &json!({
                "id": "msg-local-1",
                "thread_id": "thread-local-1",
                "subject": "Local Archive Subject",
                "snippet": "Local Archive Snippet",
                "body": "Local archive full body",
                "date": 1734264000,
                "unread": true,
                "starred": false,
                "folders": ["INBOX"],
                "attachments": [
                    {"id":"proof","filename":"proof.pdf","content_type":"application/octet-stream","size":14},
                    {"id":"inline-proof","filename":"proof.gif","content_type":"image/gif","content_id":"large-proof@fixture.test","is_inline":true,"size":original_inline_gif().len()},
                    {"id":"fake-pdf","filename":"fake.pdf","content_type":"application/pdf","size":22},
                    {"id":"notes","filename":"notes.txt","content_type":"text/plain","size":4}
                ],
                "from": [{"name": "Ops", "email": "ops@example.test"}],
                "to": [{"name": "Customer", "email": "buyer@example.test"}]
            }),
            chrono::Utc::now(),
            None,
        )
        .await
        .unwrap();
    let token_bytes = "local-tracking-token-fixture-00000000000001";
    let (status, partial_total) =
        request(&app, "GET", &total_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        partial_total,
        json!({"allCount":1,"importantCount":0,"junkUnreadCount":0,"trashUnreadCount":0}),
        "committed visible inbox messages report totalCount even before initial checkpoint"
    );
    archive.write_message(
        "fixture-app", "us", "fixture-grant", Some("ops@example.test"),
        &json!({"id":"msg-metadata-only","thread_id":"thread-metadata-only","subject":"Metadata only","date":1734263999,"folders":["SENT"]}),
        chrono::Utc::now(), None,
    ).await.unwrap();
    assert!(
        archive
            .claim("fixture-app", "us", "fixture-grant", "fixture-lease")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        archive
            .commit(
                "fixture-app",
                "us",
                "fixture-grant",
                "fixture-lease",
                &json!({"state":"complete","lastCompletedAt":chrono::Utc::now()})
            )
            .await
            .unwrap()
    );
    let (status, complete_total) =
        request(&app, "GET", &total_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        complete_total,
        json!({"allCount":2,"importantCount":0,"junkUnreadCount":0,"trashUnreadCount":0}),
        "the sidebar total includes the Sent-only message without changing Important"
    );
    let legacy_total = format!("/api/integrations/nylas/mail/total-count?account={account_id}");
    assert_eq!(
        request(&app, "GET", &legacy_total, cookie, ORIGIN, Value::Null).await,
        (StatusCode::OK, json!({"totalCount":1}))
    );
    assert_eq!(
        request(&app, "GET", &total_path, None, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let all_mail_path = format!("/api/integrations/nylas/mail/inbox?account={account_id}&view=all");
    let (status, all_mail) =
        request(&app, "GET", &all_mail_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{all_mail}");
    assert_eq!(all_mail["source"], "archive");
    assert_eq!(all_mail["threads"].as_array().unwrap().len(), 2);
    let digest = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(token_bytes.as_bytes()))
    };
    assert!(
        archive
            .prepare_receipt("fixture-app", "us", "fixture-grant", &digest)
            .await
            .unwrap()
    );
    archive
        .confirm_receipt(
            "fixture-app",
            "us",
            "fixture-grant",
            &digest,
            "msg-local-1",
            Some("thread-local-1"),
        )
        .await
        .unwrap();
    let receipts = archive
        .list_receipts(
            "fixture-app",
            "us",
            "fixture-grant",
            &["msg-local-1".to_string()],
            false,
        )
        .await
        .unwrap();
    assert_eq!(receipts.get("msg-local-1"), Some(&false));

    // Also test pagination/cursor parameter types of list_threads & thread_page (must NOT return 42883).
    assert!(
        archive
            .list_threads(
                "fixture-app",
                "us",
                "fixture-grant",
                "inbox",
                Some(1734264000000),
                Some("00000000-0000-0000-0000-000000000000"),
            )
            .await
            .is_ok()
    );
    assert!(
        archive
            .thread_page(
                "fixture-app",
                "us",
                "fixture-grant",
                "thread-local-1",
                Some(1734264000000),
                Some("00000000-0000-0000-0000-000000000000"),
            )
            .await
            .unwrap()
            .is_some()
    );
    let local_thread_id = bindings
        .index_threads("fixture-grant", &["thread-local-1".to_string()])
        .await
        .unwrap()
        .remove("thread-local-1")
        .unwrap();
    bindings
        .bind_account(
            "fixture-second-grant",
            Some("second@example.test"),
            Some("google"),
            &binding_rev,
        )
        .await
        .unwrap();
    let other_thread = bindings
        .index_threads("fixture-second-grant", &["thread-local-1".to_string()])
        .await
        .unwrap()
        .remove("thread-local-1")
        .unwrap();
    let crossed =
        format!("/api/integrations/nylas/mail/thread?account={account_id}&thread={other_thread}");
    assert_ne!(other_thread, local_thread_id);
    let (status, response) = request(&app, "GET", &crossed, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(response["error"], "provider_not_found");
    let unread_path = format!("/api/integrations/nylas/mail/unread?account={account_id}");
    let (status, response) = request(
        &app,
        "POST",
        &unread_path,
        cookie,
        ORIGIN,
        json!({"thread":other_thread,"unread":true}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(response["error"], "provider_not_found");

    let star_path = format!("/api/integrations/nylas/mail/star?account={account_id}");
    let favorites_path =
        format!("/api/integrations/nylas/mail/inbox?account={account_id}&view=starred");
    assert_eq!(
        request(
            &app,
            "POST",
            &star_path,
            cookie,
            ORIGIN,
            json!({
                "thread":other_thread,"starred":true
            })
        )
        .await
        .0,
        StatusCode::NOT_FOUND,
        "a thread from a different grant cannot be starred"
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &star_path,
            cookie,
            ORIGIN,
            json!({
                "thread":local_thread_id,"starred":true
            })
        )
        .await,
        (StatusCode::OK, json!({"starred":true}))
    );
    let (status, favorites) =
        request(&app, "GET", &favorites_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let favorites = favorites["threads"].as_array().unwrap();
    assert_eq!(favorites.len(), 1);
    assert_eq!(favorites[0]["id"], local_thread_id);
    assert_eq!(
        favorites[0]["unread"], true,
        "star update does not touch other attributes"
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &star_path,
            cookie,
            ORIGIN,
            json!({
                "thread":local_thread_id,"starred":false
            })
        )
        .await,
        (StatusCode::OK, json!({"starred":false}))
    );
    let (status, favorites) =
        request(&app, "GET", &favorites_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(favorites["threads"].as_array().unwrap().is_empty());

    nylas_down.store(true, Ordering::SeqCst);
    let (status, local_thread) = request(
        &app,
        "GET",
        &format!(
            "/api/integrations/nylas/mail/thread?account={account_id}&thread={local_thread_id}"
        ),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(local_thread["source"], "archive");
    assert_eq!(local_thread["messages"][0]["tracking"], "pending");

    let (status, local_msg) = request(
        &app,
        "GET",
        &format!(
            "/api/integrations/nylas/mail/message?account={account_id}&thread={local_thread_id}&message={}",
            local_thread["messages"][0]["id"].as_str().unwrap()
        ),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(local_msg["message"]["body"], "Local archive full body");
    assert_eq!(local_msg["message"]["tracking"], "pending");
    nylas_down.store(false, Ordering::SeqCst);

    // Drafts use the exact archived reply reference, not the most recent
    // message/subject or a local guess. Simulate provider success with a lost
    // response to prove the persistent create claim prevents a duplicate.
    let draft_id = "71000000-0000-4000-8000-000000000001";
    let list_draft_path = format!("/api/integrations/nylas/mail/drafts?account={account_id}");
    let save_draft_path = format!("/api/integrations/nylas/mail/drafts/save?account={account_id}");
    let discard_draft_path =
        format!("/api/integrations/nylas/mail/drafts/discard?account={account_id}");
    let draft = json!({
        "localId":draft_id,"thread":local_thread_id,"replyMessage":local_msg["message"]["id"],
        "content":{"subject":"Draft fixture","text":"First draft <safe>","to":[{"name":"Fixture","email":"reader@example.test"}],"cc":[],"bcc":[]}
    });
    let (status, _) = request(&app, "POST", &save_draft_path, None, ORIGIN, draft.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    lost_draft_ack.store(true, Ordering::SeqCst);
    let (status, _) = request(
        &app,
        "POST",
        &save_draft_path,
        cookie,
        ORIGIN,
        draft.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let (status, recovered_draft) = request(
        &app,
        "POST",
        &save_draft_path,
        cookie,
        ORIGIN,
        draft.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{recovered_draft}");
    assert_eq!(draft_creates.load(Ordering::SeqCst), 1);
    assert_eq!(recovered_draft["localId"], draft_id);
    assert_eq!(recovered_draft["content"]["text"], "First draft <safe>");
    let provider_draft_id = recovered_draft["id"].as_str().unwrap();
    assert_eq!(
        provider_drafts.lock().await[provider_draft_id]["reply_to_message_id"],
        "msg-local-1"
    );
    assert_eq!(
        provider_drafts.lock().await[provider_draft_id]["body"],
        "First draft &lt;safe&gt;"
    );
    let (status, list) = request(&app, "GET", &list_draft_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["drafts"][0]["thread"], local_thread_id);
    let mut edited_draft = draft.clone();
    edited_draft["id"] = recovered_draft["id"].clone();
    edited_draft["revision"] = recovered_draft["revision"].clone();
    edited_draft["content"]["text"] = json!("Second draft");
    let (status, saved) = request(
        &app,
        "POST",
        &save_draft_path,
        cookie,
        ORIGIN,
        edited_draft.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let (status, conflict) =
        request(&app, "POST", &save_draft_path, cookie, ORIGIN, edited_draft).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], "mail_draft_conflict");
    let id_query: String =
        url::form_urlencoded::byte_serialize(provider_draft_id.as_bytes()).collect();
    let version_path =
        format!("/api/integrations/nylas/mail/drafts/version?account={account_id}&id={id_query}");
    let (status, version) = request(&app, "GET", &version_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(version["revision"], saved["revision"]);
    assert_ne!(version["revision"], recovered_draft["revision"]);
    assert_eq!(version["readOnly"], false);
    let native_id = "external-draft";
    provider_drafts.lock().await.insert(
        native_id.into(),
        json!({
            "id":native_id,"thread_id":"thread-local-1","reply_to_message_id":"msg-local-1",
            "body":"<p><b>External</b></p>", "attachments":[{"id":"attachment-1"}]
        }),
    );
    let (_, list) = request(&app, "GET", &list_draft_path, cookie, ORIGIN, Value::Null).await;
    let native = list["drafts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == native_id)
        .unwrap();
    assert_eq!(native["readOnly"], true);
    assert_eq!(native["hasAttachments"], true);
    let (status, _) = request(
        &app,
        "POST",
        &discard_draft_path,
        cookie,
        ORIGIN,
        json!({"id":native_id,"revision":native["revision"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = request(
        &app,
        "POST",
        &discard_draft_path,
        cookie,
        ORIGIN,
        json!({"id":provider_draft_id,"revision":recovered_draft["revision"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = request(
        &app,
        "POST",
        &discard_draft_path,
        cookie,
        ORIGIN,
        json!({"id":provider_draft_id,"revision":saved["revision"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(provider_drafts.lock().await.contains_key(native_id));
    assert!(!provider_drafts.lock().await.contains_key(provider_draft_id));
    let (status, _) = request(&app, "GET", &version_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Draft identity is admitted with the send, not inferred from the editor.
    // An unchanged copy becomes non-actionable after positive evidence, even
    // while no browser is running its status watcher.
    let owned_local = "71000000-0000-4000-8000-000000000201";
    let owned_save = json!({
        "localId": owned_local,
        "content": { "subject": "Draft ledger fixture", "text": "Accepted snapshot",
            "to": [{"name":"", "email":"recipient@example.test"}], "cc": [], "bcc": [] }
    });
    let (status, owned) = request(
        &app,
        "POST",
        &save_draft_path,
        cookie,
        ORIGIN,
        owned_save.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{owned}");
    let owned_provider = owned["id"].as_str().unwrap();
    let mut staged = json!({
        "kind":"new", "subject":"Draft ledger fixture", "body":"<p>Accepted snapshot</p>",
        "to":[{"email":"recipient@example.test"}], "delaySeconds":30,
        "draft":{"mailbox":account_id,"localId":owned_local,"id":owned["id"],"revision":owned["revision"]}
    });
    let now = chrono::Utc::now().timestamp_millis();
    let never_admitted = format!("{now}.71000000-0000-4000-8000-000000000202");
    let release_path = |key: &str| format!("/api/integrations/nylas/mail/send/{key}/release");
    let (status, released) = request(
        &app,
        "POST",
        &release_path(&never_admitted),
        cookie,
        ORIGIN,
        json!({"account":account_id}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{released}");
    assert_eq!(released["released"], true);
    staged["requestKey"] = json!(never_admitted);
    let (status, old) = request(&app, "POST", &send_path, cookie, ORIGIN, staged.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{old}");
    assert_eq!(old["error"], "mail_send_intent_released");

    let admitted = format!("{now}.71000000-0000-4000-8000-000000000203");
    staged["requestKey"] = json!(admitted);
    let (status, accepted) =
        request(&app, "POST", &send_path, cookie, ORIGIN, staged.clone()).await;
    assert_eq!(status, StatusCode::OK, "{accepted}");
    assert_eq!(accepted["state"], "pending");
    let (status, repeated) =
        request(&app, "POST", &send_path, cookie, ORIGIN, staged.clone()).await;
    assert_eq!(status, StatusCode::OK, "{repeated}");
    assert_eq!(repeated["jobId"], accepted["jobId"]);
    let (status, release_admitted) = request(
        &app,
        "POST",
        &release_path(&admitted),
        cookie,
        ORIGIN,
        json!({"account":account_id}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(release_admitted["released"], false);
    staged["requestKey"] = json!(format!("{now}.71000000-0000-4000-8000-000000000204"));
    staged["draft"]["localId"] = json!("71000000-0000-4000-8000-000000000205");
    let (status, duplicated) = request(&app, "POST", &send_path, cookie, ORIGIN, staged).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(duplicated["error"], "mail_draft_send_active");
    let (status, write) = request(&app, "POST", &save_draft_path, cookie, ORIGIN, owned_save).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(write["error"], "mail_draft_send_active");
    let find_owned = |list: Value| {
        list["drafts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|draft| draft["id"] == owned_provider)
            .cloned()
    };
    let (_, pending_drafts) =
        request(&app, "GET", &list_draft_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(find_owned(pending_drafts).unwrap()["sendState"], "pending");
    // Isolated fixture simulates late positive evidence; no external send.
    sqlx::query(
        "UPDATE facai.background_jobs SET status='succeeded', payload=payload-'payload'
                 WHERE id::text=$1",
    )
    .bind(accepted["jobId"].as_str().unwrap())
    .execute(&pool)
    .await
    .unwrap();
    let (_, cleaned) = request(&app, "GET", &list_draft_path, cookie, ORIGIN, Value::Null).await;
    assert!(find_owned(cleaned).is_none());
    {
        let mut provider_only = provider_drafts.lock().await;
        provider_only.get_mut(owned_provider).unwrap()["body"] =
            json!("Edited separately in native mailbox");
    }
    let (_, changed) = request(&app, "GET", &list_draft_path, cookie, ORIGIN, Value::Null).await;
    let changed = find_owned(changed).unwrap();
    assert_eq!(changed["sendState"], "sent");
    assert_eq!(changed["readOnly"], true);
    assert!(provider_drafts.lock().await.contains_key(owned_provider));

    let original_message = &local_msg["message"];
    assert_eq!(original_message["unread"], true);
    let (status, _) = request(
        &app,
        "POST",
        &unread_path,
        cookie,
        ORIGIN,
        json!({"thread":other_thread,"message":original_message["id"],"unread":false}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, exact_read) = request(
        &app,
        "POST",
        &unread_path,
        cookie,
        ORIGIN,
        json!({"thread":local_thread_id,"message":original_message["id"],"unread":false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(exact_read, json!({"unread":false}));
    let (status, after_exact_read) = request(
        &app,
        "GET",
        &format!(
            "/api/integrations/nylas/mail/thread?account={account_id}&thread={local_thread_id}"
        ),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_exact_read["messages"][0]["unread"], false);
    for unread in [true, false] {
        let (status, result) = request(
            &app,
            "POST",
            &unread_path,
            cookie,
            ORIGIN,
            json!({"thread":local_thread_id,"unread":unread}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        assert_eq!(result["unread"], unread);
        let stored = archive
            .thread_page(
                "fixture-app",
                "us",
                "fixture-grant",
                "thread-local-1",
                None,
                None,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored["messages"][0]["unread"], true);
    }
    let attachment_url = |filename: &str, preview: bool| {
        let attachment = original_message["attachments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["filename"] == filename)
            .unwrap();
        format!(
            "/api/integrations/nylas/mail/attachment?account={account_id}&thread={local_thread_id}&message={}&attachment={}{}",
            original_message["id"].as_str().unwrap(),
            attachment["id"].as_str().unwrap(),
            if preview { "&preview=pdf" } else { "" },
        )
    };
    for (preview, content_type, disposition) in [
        (true, "application/pdf", "inline;"),
        (false, "application/octet-stream", "attachment;"),
    ] {
        let result = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(attachment_url("proof.pdf", preview))
                    .header(header::HOST, HOST)
                    .header(header::COOKIE, session_cookie)
                    .header("sec-fetch-site", "same-origin")
                    .header("sec-fetch-mode", "navigate")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::OK);
        assert_eq!(result.headers()[header::CONTENT_TYPE], content_type);
        assert!(
            result.headers()[header::CONTENT_DISPOSITION]
                .to_str()
                .unwrap()
                .starts_with(disposition)
        );
        assert_eq!(result.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            &to_bytes(result.into_body(), 100).await.unwrap()[..],
            b"%PDF-1.7\n%%EOF"
        );
    }
    let inline_path = format!(
        "/api/integrations/nylas/mail/inline-image?account={account_id}&thread={local_thread_id}&message={}&cid=large-proof@fixture.test",
        original_message["id"].as_str().unwrap()
    );
    let mut images = Vec::new();
    for path in [
        inline_path.clone(),
        format!("{inline_path}&purpose=forward"),
    ] {
        let result = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, HOST)
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::COOKIE, session_cookie)
                    .header("sec-fetch-site", "same-origin")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::OK);
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        let encoded = to_bytes(result.into_body(), 3 * 1024 * 1024).await.unwrap();
        let inline: Value = serde_json::from_slice(&encoded).unwrap();
        let data = inline["url"]
            .as_str()
            .unwrap()
            .strip_prefix("data:image/gif;base64,")
            .unwrap();
        images.push(STANDARD.decode(data).unwrap());
    }
    assert_eq!(
        images[0], images[1],
        "preview must preserve the original image"
    );
    assert_eq!(images[0], original_inline_gif());

    for name in ["fake.pdf", "notes.txt"] {
        let result = request(
            &app,
            "GET",
            &attachment_url(name, true),
            cookie,
            ORIGIN,
            Value::Null,
        )
        .await;
        assert_eq!(result.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    assert_eq!(
        request(
            &app,
            "GET",
            &attachment_url("proof.pdf", true),
            None,
            ORIGIN,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );

    // Mirror what the composer does with the original attachment bytes. Both
    // ordinary and inline files must survive the HTTP route and durable worker.
    let attachment = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(attachment_url("proof.pdf", false))
                .header(header::HOST, HOST)
                .header(header::COOKIE, session_cookie)
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(attachment.status(), StatusCode::OK);
    let original_bytes = to_bytes(attachment.into_body(), 100).await.unwrap();
    let forward_body = json!({
        "kind": "forward",
        "requestKey": format!("{}.00000000-0000-4000-8000-000000000013", chrono::Utc::now().timestamp_millis()),
        "subject": "Fwd: Original attachment fixture",
        "body": "<blockquote>Forwarded message<img src=\"cid:fixture-forward@example.test\"></blockquote>",
        "to": [{"email":"recipient@example.test"}],
        "thread": local_thread_id,
        "message": original_message["id"],
        "files": [
            {"filename":"proof.pdf","content_type":"application/pdf","content":STANDARD.encode(original_bytes),"content_id":null},
            {"filename":"inline.png","content_type":"image/png","content":"eA==","content_id":"fixture-forward@example.test"}
        ],
    });
    let (status, forward) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        forward_body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{forward}");
    assert_eq!(forward["state"], "pending");
    let history_path = format!("/api/integrations/nylas/mail/send-history?account={account_id}");
    assert_eq!(
        request(&app, "GET", &history_path, None, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let (state_status, history) =
        request(&app, "GET", &history_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(state_status, StatusCode::OK, "{history}");
    assert!(
        history["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["jobId"] == forward["jobId"] && row["state"] == "pending")
    );
    let safe_fields = [
        "jobId",
        "state",
        "submittedAt",
        "updatedAt",
        "errorCode",
        "undoUntil",
        "sentCopyConfirmedAt",
        "deliveryFailure",
    ];
    for row in history["items"].as_array().unwrap() {
        assert!(
            row.as_object()
                .unwrap()
                .keys()
                .all(|key| safe_fields.contains(&key.as_str()))
        );
    }
    let payload_json = history.to_string();
    assert!(!payload_json.contains("fixture-forward@example.test"));
    assert!(!payload_json.contains("Original attachment fixture"));
    assert!(!payload_json.contains("recipient@example.test"));
    let restart_sessions = Arc::new(AccountSessionStore::new(
        config.admin_verifier.clone(),
        config.admin_email.clone(),
        true,
        443,
    ));
    let (new_token, _) = restart_sessions
        .authenticate(email, password, None)
        .await
        .unwrap();
    let new_cookie = restart_sessions.cookie_header(&new_token, 600);
    // A new router/session with completely new per-process handles must see
    // the same durable outbox via the persisted application key.
    let restarted = fixture_router(config.clone(), restart_sessions, None, [11; 32]);
    let (status, recovered_history) = request(
        &restarted,
        "GET",
        &history_path,
        new_cookie.split(';').next(),
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{recovered_history}");
    assert!(
        recovered_history["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["jobId"] == forward["jobId"])
    );

    let mut different_identity = config.clone();
    different_identity.admin_email = Some("second-admin@example.test".into());
    // The verifier is bound to the synthetic admin address, not just the password.
    different_identity.admin_verifier = Some(
        "3be67666241f2bdee1c74201f6165bad:7bbf573f127e419e7aeb83ff679941bc01173ac14517821457eeac987ae446e9".into(),
    );
    let different_sessions = Arc::new(AccountSessionStore::new(
        different_identity.admin_verifier.clone(),
        different_identity.admin_email.clone(),
        true,
        443,
    ));
    let (other_token, _) = different_sessions
        .authenticate("second-admin@example.test", password, None)
        .await
        .unwrap();
    let other_cookie = different_sessions.cookie_header(&other_token, 600);
    let other_cookie = other_cookie.split(';').next();
    let other = fixture_router(different_identity, different_sessions, None, [12; 32]);
    let (status, hidden) = request(
        &other,
        "GET",
        &history_path,
        other_cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{hidden}");
    assert_eq!(hidden["items"], json!([]));
    let bare_job = format!(
        "/api/integrations/nylas/mail/send/{}",
        forward["jobId"].as_str().unwrap()
    );
    assert_eq!(
        request(&other, "GET", &bare_job, other_cookie, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &other,
            "POST",
            &format!("{bare_job}/cancel"),
            other_cookie,
            ORIGIN,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let recovery_by_intent = format!(
        "/api/integrations/nylas/mail/send/{}",
        forward_body["requestKey"].as_str().unwrap()
    );
    let (status, recovered) = request(
        &app,
        "GET",
        &recovery_by_intent,
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{recovered}");
    assert_eq!(recovered["jobId"], forward["jobId"]);
    let (status, retry) = request(
        &app,
        "POST",
        &send_path,
        cookie,
        ORIGIN,
        forward_body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{retry}");
    assert_eq!(retry["jobId"], forward["jobId"]);
    let mut different = forward_body;
    different["files"][0]["content"] = json!("eA==");
    let (status, retained) = request(&app, "POST", &send_path, cookie, ORIGIN, different).await;
    assert_eq!(status, StatusCode::OK, "{retained}");
    assert_eq!(retained["jobId"], forward["jobId"]);

    let (stop_worker, worker_rx) = tokio::sync::watch::channel(false);
    let sync_url = std::env::var("GETRICH_PROVIDER_SETTINGS_SYNC_DB_URL")
        .expect("fixture sync worker database URL");
    let sync_scope = url::Url::parse(&sync_url).unwrap();
    assert_eq!(sync_scope.host_str(), Some("127.0.0.1"));
    assert_eq!(sync_scope.username(), "getrich_mail_sync");
    assert_eq!(sync_scope.path(), "/provider_settings_fixture");
    assert_eq!(sync_scope.port(), parsed.port());
    let worker_pool = open_url_pool(&sync_url, 3).await.unwrap();
    let worker = tokio::spawn(getrich_server::mail_worker::supervise_mail_send(
        worker_pool,
        current.clone(),
        Some(mock.clone()),
        worker_rx,
        None,
    ));
    let forward_status_path = format!(
        "/api/integrations/nylas/mail/send/{}",
        forward["jobId"].as_str().unwrap()
    );
    let delivered = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let (status, result) = request(
                &app,
                "GET",
                &forward_status_path,
                cookie,
                ORIGIN,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{result}");
            if result["state"] == "sent" {
                break;
            }
            assert_ne!(result["state"], "failed", "{result}");
            assert_ne!(result["state"], "unconfirmed", "{result}");
            // Advance the synthetic database's clock for a documented 429
            // backoff without sleeping the real minimum retry interval.
            sqlx::query(
                "UPDATE facai.background_jobs SET next_run_at = now()
                WHERE id::text = $1 AND status = 'pending' AND attempts = 1",
            )
            .bind(forward["jobId"].as_str().unwrap())
            .execute(&pool)
            .await
            .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await;
    stop_worker.send(true).unwrap();
    worker.await.unwrap();
    assert!(
        delivered.is_ok(),
        "forward job never reached the simulated Nylas send"
    );

    // An unchanged archive keyset can keep already loaded pages during a head refresh.
    // Adding a newer row changes that boundary, so the UI must follow the new cursor.
    for n in 0..51 {
        archive
            .write_message(
                "fixture-app",
                "us",
                "fixture-grant",
                Some("ops@example.test"),
                &json!({
                    "id": format!("cursor-fixture-message-{n}"),
                    "thread_id": format!("cursor-fixture-thread-{n}"),
                    "subject": format!("CursorFixture {n}"),
                    "date": 1734270000 + n,
                    "folders": ["INBOX"],
                }),
                chrono::Utc::now(),
                None,
            )
            .await
            .unwrap();
    }
    let filtered_path = format!("{all_mail_path}&search=CursorFixture");
    let (code, first) = request(&app, "GET", &filtered_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(code, StatusCode::OK, "{first}");
    assert_eq!(first["threads"].as_array().unwrap().len(), 50);
    let cursor = first["nextCursor"].as_str().expect("archive cursor");
    let (code, repeated) = request(&app, "GET", &filtered_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(repeated["nextCursor"], cursor);
    let (code, tail) = request(
        &app,
        "GET",
        &format!("{filtered_path}&cursor={cursor}"),
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{tail}");
    assert_eq!(tail["threads"].as_array().unwrap().len(), 1);
    assert_eq!(tail["threads"][0]["subject"], "CursorFixture 0");
    archive
        .write_message(
            "fixture-app",
            "us",
            "fixture-grant",
            Some("ops@example.test"),
            &json!({"id":"cursor-fixture-newest","thread_id":"cursor-fixture-newest-thread",
                "subject":"CursorFixture newest","date":1734271000,"folders":["INBOX"]}),
            chrono::Utc::now(),
            None,
        )
        .await
        .unwrap();
    let (code, shifted) = request(&app, "GET", &filtered_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(code, StatusCode::OK, "{shifted}");
    assert_eq!(shifted["threads"][0]["subject"], "CursorFixture newest");
    assert_ne!(shifted["nextCursor"].as_str().unwrap(), cursor);

    let (status, result) = request(
        &app,
        "POST",
        ZERNIO_TEST,
        cookie,
        ORIGIN,
        json!({"apiKey": ZERNIO_KEY}),
    )
    .await;
    assert_eq!(
        (status, &result["state"]),
        (StatusCode::OK, &json!("verified"))
    );
    let (_, initial_zernio) =
        request(&app, "GET", ZERNIO_CONFIG, cookie, ORIGIN, Value::Null).await;
    assert_eq!(initial_zernio["configured"], false);
    assert_eq!(initial_zernio["revision"], Value::Null);
    let (status, saved) = request(
        &app,
        "PUT",
        ZERNIO_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision": null, "apiKey": ZERNIO_KEY}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["hasApiKey"], true);
    assert!(!saved.to_string().contains(ZERNIO_KEY));
    let zernio_rev = saved["revision"].as_str().unwrap().to_string();
    assert_eq!(
        request(
            &app,
            "PUT",
            ZERNIO_CONFIG,
            cookie,
            ORIGIN,
            json!({"revision": "00000000-0000-0000-0000-000000000000", "apiKey": ZERNIO_KEY})
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );
    assert_eq!(
        request(
            &app,
            "PUT",
            ZERNIO_CONFIG,
            cookie,
            ORIGIN,
            json!({"revision": zernio_rev, "apiKey": "fixture-invalid"})
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY,
    );
    let (status, connected) = request(
        &app,
        "GET",
        "/api/account/integrations/zernio/status",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(
        (status, &connected["state"]),
        (StatusCode::OK, &json!("verified"))
    );
    assert_eq!(connected["connectedCount"], json!(2));
    assert_eq!(
        connected["channels"]["whatsapp"]["connectedCount"],
        json!(1)
    );
    assert_eq!(
        connected["channels"]["instagram"]["reconnectCount"],
        json!(1)
    );
    assert!(connected["channels"].get("facebook").is_none());
    assert!(!connected.to_string().contains("wa-1"));

    let (_, initial) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(initial["accounts"], json!([]));
    let (_, config) = request(&app, "GET", SOCIAL_CONFIG, cookie, ORIGIN, Value::Null).await;
    assert_eq!(config["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(config["accounts"][0]["channel"], "whatsapp");
    assert_eq!(config["selectedAccountIds"], json!([]));
    assert!(!config.to_string().contains(ZERNIO_KEY));
    let (code, _) = request(
        &app,
        "PUT",
        SOCIAL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision":config["revision"],"accountIds":["ig-1"]}),
    )
    .await;
    assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY);
    let (code, bound) = request(
        &app,
        "PUT",
        SOCIAL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision":config["revision"],"accountIds":["wa-1"]}),
    )
    .await;
    assert_eq!(
        (code, &bound["selectedAccountIds"]),
        (StatusCode::OK, &json!(["wa-1"]))
    );
    let (code, inbox) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(inbox["conversations"][0]["preview"], "Real fixture preview");
    assert_eq!(inbox["conversations"][0]["unread"], true);
    assert_eq!(inbox["failedAccountIds"], json!([]));
    let (status, saved_hook) = request(
        &app,
        "PUT",
        ZERNIO_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision":bound["revision"],"webhookSecret":SOCIAL_HOOK_SECRET}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        saved_hook["webhookUrl"],
        "https://desk.example.test/webhooks/zernio"
    );
    assert_eq!(saved_hook["hasWebhookSecret"], true);
    assert!(!saved_hook.to_string().contains(SOCIAL_HOOK_SECRET));
    let (_, before_event) =
        request(&app, "GET", SOCIAL_HOOK_STATUS, cookie, ORIGIN, Value::Null).await;
    let event = |id: &str, account: &str| {
        json!({"id":id,"apiVersion":2,"type":"message.received",
        "data":{"object":{"accountId":account,"platform":"whatsapp","message":"never persist fixture private text"}}})
    };
    for (id, account, skew, tamper, expected) in [
        ("evt-bad", "wa-1", 0, true, StatusCode::UNAUTHORIZED),
        ("evt-stale", "wa-1", -900, false, StatusCode::UNAUTHORIZED),
        ("evt-unbound", "other", 0, false, StatusCode::NO_CONTENT),
    ] {
        assert_eq!(
            deliver_social(&app, id, event(id, account), skew, tamper).await,
            expected
        );
    }
    let (_, rejected) = request(&app, "GET", SOCIAL_HOOK_STATUS, cookie, ORIGIN, Value::Null).await;
    assert_eq!(rejected["changeToken"], before_event["changeToken"]);
    assert!(rejected["lastEventAt"].is_null());
    assert_eq!(
        deliver_social(
            &app,
            "evt-test",
            json!({"id":"evt-test","type":"webhook.test","apiVersion":2}),
            0,
            false
        )
        .await,
        StatusCode::NO_CONTENT
    );
    let (_, test_hook) =
        request(&app, "GET", SOCIAL_HOOK_STATUS, cookie, ORIGIN, Value::Null).await;
    assert!(test_hook["lastTestAt"].is_string());
    assert_eq!(test_hook["changeToken"], rejected["changeToken"]);
    for _ in 0..2 {
        assert_eq!(
            deliver_social(&app, "evt-bound", event("evt-bound", "wa-1"), 0, false).await,
            StatusCode::NO_CONTENT
        );
    }
    let (_, event_hook) =
        request(&app, "GET", SOCIAL_HOOK_STATUS, cookie, ORIGIN, Value::Null).await;
    assert!(event_hook["lastEventAt"].is_string());
    assert_eq!(
        event_hook["changeToken"],
        format!("{}:1", saved_hook["revision"].as_str().unwrap())
    );
    let send_key = uuid::Uuid::new_v4().to_string();
    for (target, text, expected) in [
        (
            "wrong-scope-thread",
            "private fixture reply",
            StatusCode::NOT_FOUND,
        ),
        ("wa-thread", "private fixture reply", StatusCode::OK),
        ("wa-thread", "private fixture reply", StatusCode::OK),
        (
            "wa-thread",
            "window closed",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        let key = if text == "window closed" {
            uuid::Uuid::new_v4().to_string()
        } else {
            send_key.clone()
        };
        let (status, reply) = request(
            &app,
            "POST",
            SOCIAL_REPLY,
            cookie,
            ORIGIN,
            json!({"accountId":"wa-1","conversationId":target,"idempotencyKey":key,"text":text}),
        )
        .await;
        assert_eq!(status, expected);
        if status == StatusCode::OK {
            assert_eq!(reply["messageId"], "wa-reply-fixture");
        }
        if status == StatusCode::UNPROCESSABLE_ENTITY {
            assert_eq!(reply["error"], "inbox_reply_window_closed");
        }
    }
    assert_eq!(sent_replies.lock().await.len(), 1);
    for (account_id, id, cursor, expected, code) in [
        (
            "wa-1",
            "wa-thread",
            None,
            Some("Actual fixture text"),
            StatusCode::OK,
        ),
        (
            "wa-1",
            "wa-thread",
            Some("older-cursor"),
            Some("Older fixture message"),
            StatusCode::OK,
        ),
        ("unbound", "wa-thread", None, None, StatusCode::NOT_FOUND),
        (
            "wa-1",
            "wrong-scope-thread",
            None,
            None,
            StatusCode::BAD_GATEWAY,
        ),
    ] {
        let (status, data) = request(
            &app,
            "POST",
            SOCIAL_MESSAGES,
            cookie,
            ORIGIN,
            json!({"accountId":account_id,"conversationId":id,"cursor":cursor}),
        )
        .await;
        assert_eq!(status, code);
        assert_eq!(data["messages"][0]["text"].as_str(), expected);
    }
    let (code, _) = request(
        &app,
        "PUT",
        SOCIAL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision":saved_hook["revision"],"accountIds":[]}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let (_, empty_again) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(empty_again["accounts"], json!([]));

    let (_, current_nylas) = request(&app, "GET", NYLAS_CONFIG, cookie, ORIGIN, Value::Null).await;
    let (_, current_zernio) =
        request(&app, "GET", ZERNIO_CONFIG, cookie, ORIGIN, Value::Null).await;
    for (credential, config, expected) in [
        ("nylas_api_key", &current_nylas, NYLAS_KEY),
        ("nylas_webhook_secret", &current_nylas, WEBHOOK_KEY),
        ("zernio_api_key", &current_zernio, ZERNIO_KEY),
        ("zernio_webhook_secret", &current_zernio, SOCIAL_HOOK_SECRET),
    ] {
        assert!(!config.to_string().contains(expected));
        let (status, revealed) = request(
            &app,
            "POST",
            REVEAL_CREDENTIAL,
            cookie,
            ORIGIN,
            json!({"credential": credential, "revision": config["revision"]}),
        )
        .await;
        assert_eq!(
            (status, revealed),
            (StatusCode::OK, json!({"value": expected}))
        );
    }
    for (caller, origin, revision, expected) in [
        (
            None,
            ORIGIN,
            current_zernio["revision"].clone(),
            StatusCode::UNAUTHORIZED,
        ),
        (
            cookie,
            "https://other.example.test",
            current_zernio["revision"].clone(),
            StatusCode::FORBIDDEN,
        ),
        (
            cookie,
            ORIGIN,
            json!(uuid::Uuid::new_v4().to_string()),
            StatusCode::CONFLICT,
        ),
    ] {
        let (status, value) = request(
            &app,
            "POST",
            REVEAL_CREDENTIAL,
            caller,
            origin,
            json!({"credential": "zernio_api_key", "revision": revision}),
        )
        .await;
        assert_eq!(status, expected);
        assert!(value.get("value").is_none());
    }

    let encrypted: Vec<String> =
        sqlx::query_scalar("SELECT encrypted_config FROM facai.integration_settings")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(encrypted.len(), 2);
    assert!(encrypted.iter().all(|value| {
        value.starts_with("v1.")
            && ![NYLAS_KEY, ZERNIO_KEY, WEBHOOK_KEY]
                .iter()
                .any(|key| value.contains(key))
    }));
    task.abort();
}
