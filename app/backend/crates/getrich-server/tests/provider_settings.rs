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
    let body = to_bytes(result.into_body(), 24 * 1024).await.unwrap();
    let value = serde_json::from_slice(&body).unwrap();
    (status, value)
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

    let sent_replies = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let fixture_sends = sent_replies.clone();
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
            "/v3/grants/fixture-grant/attachments/{id}/download",
            get(|Path(id): Path<String>, Query(query): Query<HashMap<String, String>>| async move {
                if query.get("message_id").map(String::as_str) != Some("msg-local-1") {
                    return (StatusCode::BAD_REQUEST, "");
                }
                match id.as_str() {
                    "proof" => (StatusCode::OK, "%PDF-1.7\n%%EOF"),
                    "fake-pdf" => (StatusCode::OK, "<html>Not a PDF</html>"),
                    _ => (StatusCode::NOT_FOUND, ""),
                }
            }),
        )
        .route(
            "/v3/grants/fixture-grant/messages/send",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert!(bearer(&headers, NYLAS_KEY));
                assert_eq!(body["to"][0]["email"], "recipient@example.test");
                assert_eq!(body["subject"], "Production-mode fixture");
                assert_eq!(body["body"], "<p>Fixture only</p>");
                assert_eq!(body["attachments"][0]["content_id"], "fixture-image@example.test");
                assert!(headers.contains_key("idempotency-key"));
                Json(json!({"data":{"id":"fixture-sent","thread_id":"fixture-thread"}}))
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
    let current = admin.nylas.subscribe();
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
        handle_secret: [0; 32],
        picture_cache: Default::default(),
    });
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, true);
    let app = build_router(Arc::new(AppState {
        config,
        crypto: Some(
            CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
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
        integrations: Some(admin),
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
    }));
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
    let send_path = format!("/api/integrations/nylas/mail/send?account={account_id}");
    let send_body = json!({
        "kind": "new",
        "requestKey": format!("{}.00000000-0000-4000-8000-000000000001", chrono::Utc::now().timestamp_millis()),
        "subject": "Production-mode fixture",
        "body": "<p>Fixture only</p>",
        "to": [{"email":"recipient@example.test"}],
        "files": [{"filename":"fixture.png","content_type":"image/png","content":"eA==","content_id":"fixture-image@example.test"}]
    });
    for (session, origin, expected) in [
        (None, ORIGIN, StatusCode::UNAUTHORIZED),
        (cookie, "https://other.example.test", StatusCode::FORBIDDEN),
        (cookie, ORIGIN, StatusCode::OK),
    ] {
        let (status, response) =
            request(&app, "POST", &send_path, session, origin, send_body.clone()).await;
        assert_eq!(status, expected, "fixture send response: {response}");
    }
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
    let total_path = format!("/api/integrations/nylas/mail/total-count?account={account_id}");
    let (status, empty_total) =
        request(&app, "GET", &total_path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        empty_total,
        json!({"totalCount":null}),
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
                    {"id":"proof","filename":"proof.pdf","content_type":"application/pdf","size":14},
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
        json!({"totalCount":1}),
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
        json!({"totalCount":1}),
        "the sidebar total counts only native inbox messages, not the Sent-only message"
    );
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

    let original_message = &local_msg["message"];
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
