use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, Query},
    http::{HeaderMap, Request, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{integration_settings::IntegrationSettingsStore, pool::open_url_pool};
use getrich_integrations::gmail::GmailClient;
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    gmail_auth::GmailTokenManager,
    integration_settings::IntegrationAdministration,
    routes::build_router,
    state::AppState,
};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::Mutex;
use tower::ServiceExt;
use url::Url;

const HOST: &str = "desk.example.test";
const ORIGIN: &str = "https://desk.example.test";
const GMAIL_CONFIG: &str = "/api/integrations/gmail";
const ZERNIO_CONFIG: &str = "/api/account/integrations/zernio/configuration";
const ZERNIO_TEST: &str = "/api/account/integrations/zernio/test";
const REVEAL_CREDENTIAL: &str = "/api/account/integrations/credentials/reveal";
const SOCIAL_INBOX: &str = "/api/account/chat/inbox";
const SOCIAL_CONFIG: &str = "/api/account/chat/inbox/configuration";
const SOCIAL_MESSAGES: &str = "/api/account/chat/inbox/messages";
const SOCIAL_REPLY: &str = "/api/account/chat/inbox/reply";
const SOCIAL_HOOK_STATUS: &str = "/api/account/chat/inbox/webhook-status";

const GMAIL_CLIENT_ID: &str = "fixture-gmail-client-id";
const GMAIL_CLIENT_SECRET: &str = "fixture-gmail-secret-only-1c";
const ZERNIO_KEY: &str = "fixture-zernio-only-2c";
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
    let value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn zernio_and_provider_credentials_are_verified_encrypted_and_admin_only() {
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

    let sent_replies = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let fixture_sends = sent_replies.clone();

    let fixture = Router::new()
        .route(
            "/gmail/v1/users/me/profile",
            get(|headers: HeaderMap| async move {
                assert!(bearer(&headers, "fixture-gmail-access-token"));
                Json(json!({"emailAddress":"gmail-fixture@example.test","historyId":"123","messagesTotal":1,"threadsTotal":1}))
            }),
        )
        .route("/gmail/v1/users/me/messages", get(|headers: HeaderMap, Query(query): Query<HashMap<String,String>>| async move {
            assert!(bearer(&headers, "fixture-gmail-access-token"));
            assert_eq!(query.get("maxResults").map(String::as_str), Some("1"));
            Json(json!({"messages":[],"resultSizeEstimate":0}))
        }))
        .route("/gmail/v1/users/me/settings/sendAs",get(|headers: HeaderMap| async move {
            assert!(bearer(&headers, "fixture-gmail-access-token"));
            Json(json!({"sendAs":[
                {"sendAsEmail":"gmail-fixture@example.test","isPrimary":true,"displayName":"Gmail Default"},
                {"sendAsEmail":"confirmed@example.test","verificationStatus":"accepted"},
                {"sendAsEmail":"pending@example.test","verificationStatus":"pending"}
            ]}))
        }))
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
                assert_eq!(query["limit"], "50");
                assert_eq!(query["sort"], "last-message-desc");
                let status = query["status"].as_str();
                assert!(matches!(status, "active" | "archived"));
                let start = query.get("cursor").map(|cursor| cursor.parse::<usize>().unwrap()).unwrap_or(0);
                let end = (start + 50).min(55);
                let data: Vec<_> = (start..end).map(|index| {
                    let active = status == "active";
                    let timestamp = chrono::DateTime::parse_from_rfc3339("2026-12-15T20:00:00Z").unwrap()
                        - chrono::Duration::seconds((index * 2 + usize::from(!active)) as i64);
                    json!({"id":if active && index == 0 { "wa-thread".to_owned() } else { format!("wa-{status}-{index}") },
                      "accountId":"wa-1","platform":"whatsapp","status":status,
                      "participantName":"Fixture customer","updatedTime":timestamp.to_rfc3339(),
                      "lastMessage":"Real fixture preview","unreadCount":1})
                }).collect();
                Json(json!({"data":data,"pagination":{"hasMore":end < 55,"nextCursor":(end < 55).then(|| end.to_string())},"meta":{"accountsFailed":0}}))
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
    let provider_calls = Arc::new(AtomicUsize::new(0));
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
        mail_provider: MailProviderMode::Gmail,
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
    let store = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let mut admin = IntegrationAdministration::new(store, false, true, true)
        .await
        .unwrap();
    admin.zernio_origin_override = Some(format!("{mock}/v2"));
    admin.gmail_origin_override = Some(mock.clone());
    // Keep the same live settings receiver as the production mail workers.
    let _gmail_settings_receiver = admin.gmail.subscribe();
    let gmail_store = getrich_db::gmail::PostgresGmailStore::new(pool.clone(), crypto.clone());
    let verification_settings = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let webhook_pool = open_url_pool(
        &std::env::var("GETRICH_PROVIDER_SETTINGS_WEBHOOK_DB_URL")
            .expect("isolated webhook fixture URL"),
        1,
    )
    .await
    .unwrap();
    let webhook_store = getrich_db::gmail::PostgresGmailStore::new(webhook_pool, crypto.clone());
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, false);
    let opaque_gmail = getrich_server::gmail_mail_ops::gmail_account_opaque_id(
        Some(&crypto),
        "gmail:gmail-fixture@example.test",
    );
    let state = Arc::new(AppState {
        config,
        crypto: Some(crypto),
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: None,
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: Mutex::default(),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: GmailClient::new(),
        gmail_store: Some(gmail_store.clone()),
        gmail_token_manager: GmailTokenManager::new(),
        mail: Some(Arc::new(getrich_server::state::MailRuntime {
            archive: None,
            handles: Default::default(),
            handle_secret: [23; 32],
            picture_cache: Default::default(),
        })),
        push: None,
        notifications: Some(Arc::new(getrich_server::state::NotificationRuntime {
            store: getrich_db::notifications::UnifiedNotificationStore::new(pool.clone()),
            foreground: Arc::new(getrich_server::state::MailForegroundHub::new()),
        })),
        tasks: None,
        integrations: Some(admin),
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
    });
    let app = build_router(Arc::clone(&state));

    // Admin auth & Origin checks
    assert_eq!(
        request(
            &app,
            "PUT",
            ZERNIO_CONFIG,
            cookie,
            "https://other.example.test",
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&app, "GET", ZERNIO_CONFIG, None, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );

    // Allow staged OAuth / Pub/Sub setup without enabling incomplete push.
    let (_, initial_gmail) = request(&app, "GET", GMAIL_CONFIG, cookie, ORIGIN, Value::Null).await;
    assert_eq!(
        initial_gmail["pubsubAudience"],
        format!("{ORIGIN}/webhooks/gmail/pubsub")
    );
    let (status, saved_gmail) = request(
        &app,
        "PUT",
        GMAIL_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": null,
            "clientId": GMAIL_CLIENT_ID,
            "clientSecret": GMAIL_CLIENT_SECRET,
            "pubsubEnabled": true,
            "pubsubProjectId": "fixture-project",
            "syncEnabled": true,
            "trackingEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved_gmail}");
    assert_eq!(saved_gmail["hasClientSecret"], true);
    assert!(!saved_gmail.to_string().contains(GMAIL_CLIENT_SECRET));
    assert_eq!(saved_gmail["pubsubEnabled"], false);
    assert_eq!(saved_gmail["pubsubProjectId"], "fixture-project");
    assert_eq!(saved_gmail["syncEnabled"], true);
    assert_eq!(
        saved_gmail["pubsubAudience"],
        format!("{ORIGIN}/webhooks/gmail/pubsub")
    );

    let (status, completed_gmail) = request(
        &app,
        "PUT",
        GMAIL_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": saved_gmail["revision"],
            "clientId": GMAIL_CLIENT_ID,
            "pubsubEnabled": true,
            "pubsubTopic": "gmail-push-topic",
            "pubsubSubscription": "gmail-push-sub",
            "pubsubServiceAccountEmail": "gmail-push@fixture-project.iam.gserviceaccount.com"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{completed_gmail}");
    assert_eq!(completed_gmail["pubsubEnabled"], true);
    assert_eq!(completed_gmail["hasClientSecret"], true);
    assert_eq!(
        completed_gmail["pubsubAudience"],
        format!("{ORIGIN}/webhooks/gmail/pubsub")
    );
    let (status, incomplete_test) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        json!({
            "revision": completed_gmail["revision"],
            "clientId": GMAIL_CLIENT_ID,
            "pubsubEnabled": true,
            "pubsubSubscription": ""
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(incomplete_test["state"], "invalid_pubsub_config");
    let (status, valid_test) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        json!({
            "revision": completed_gmail["revision"],
            "clientId": GMAIL_CLIENT_ID,
            "pubsubEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(valid_test["state"], "unavailable");
    assert!(valid_test["message"].as_str().unwrap().contains("无法实测"));
    // Exercise the real profile request and prevent a Watch or unrelated
    // receipt from being mistaken for successful current Push delivery.
    let (ws, acct) = gmail_store
        .upsert_account_with_tokens(
            GMAIL_CLIENT_ID,
            "gmail:gmail-fixture@example.test",
            "gmail-fixture@example.test",
            Some("fixture-gmail-subject"),
            None,
            &getrich_db::gmail::GmailOAuthTokens {
                access_token: "fixture-gmail-access-token".into(),
                refresh_token: "fixture-gmail-refresh-token".into(),
                expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                token_type: "Bearer".into(),
            },
        )
        .await
        .unwrap();
    let detail_url = format!("/api/mail/connection-details?account={opaque_gmail}");
    let (status, details) = request(&app, "GET", &detail_url, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{details}");
    assert_eq!(details["state"], "connected");
    assert!(details["createdAt"].is_string());
    assert_eq!(
        details["scopes"],
        json!(["https://www.googleapis.com/auth/gmail.modify"])
    );
    assert!(!details.to_string().contains("fixture-gmail-access-token"));
    let test_url = format!("/api/mail/connection-test?account={opaque_gmail}");
    let (status, result) = request(&app, "GET", &test_url, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["readable"], true);
    let alias_url = format!("/api/mail/aliases?account={opaque_gmail}");
    let (status, aliases) = request(&app, "GET", &alias_url, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{aliases}");
    assert_eq!(aliases["providerSenderName"], "Gmail Default");
    assert_eq!(aliases["aliases"], json!(["confirmed@example.test"]));
    let test_body = json!({"revision":completed_gmail["revision"],"clientId":GMAIL_CLIENT_ID,"pubsubEnabled":true});
    let (_, profile_only) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        test_body.clone(),
    )
    .await;
    assert_eq!(profile_only["state"], "unavailable");
    assert!(
        profile_only["message"]
            .as_str()
            .unwrap()
            .contains("Gmail API 实际联通 1/1")
    );
    let lease = uuid::Uuid::new_v4();
    assert!(
        gmail_store
            .try_acquire_sync_lease(ws, acct, lease, 60)
            .await
            .unwrap()
    );
    assert!(
        gmail_store
            .update_watch_state_with_client_cas(
                ws,
                acct,
                lease,
                chrono::Utc::now() + chrono::Duration::days(7),
                "projects/fixture-project/topics/gmail-push-topic",
                GMAIL_CLIENT_ID,
                123
            )
            .await
            .unwrap()
    );
    let push_url = format!("/api/mail/webhook-status?account={opaque_gmail}");
    let (status, push) = request(&app, "GET", &push_url, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{push}");
    assert_eq!(push["state"], "active");
    let (_, watch_only) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        test_body.clone(),
    )
    .await;
    assert_eq!(watch_only["state"], "unavailable");
    assert!(
        watch_only["message"]
            .as_str()
            .unwrap()
            .contains("Watch 有效 1/1")
    );
    let (_, config) = verification_settings
        .read::<getrich_server::integration_settings::SavedGmailSettings>(
            getrich_db::integration_settings::Provider::Gmail,
        )
        .await
        .unwrap()
        .unwrap();
    let fingerprint = gmail_store.pubsub_verification_key(&serde_json::to_string(&config).unwrap());
    assert_eq!(
        webhook_store
            .enqueue_pubsub_notification_verified(
                "gmail-fixture@example.test",
                124,
                "old-config-receipt",
                chrono::Utc::now(),
                GMAIL_CLIENT_ID,
                &"0".repeat(64)
            )
            .await
            .unwrap(),
        "inserted"
    );
    let (_, old_receipt) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        test_body.clone(),
    )
    .await;
    assert_eq!(old_receipt["state"], "unavailable");
    assert_eq!(
        webhook_store
            .enqueue_pubsub_notification_verified(
                "gmail-fixture@example.test",
                125,
                "current-config-receipt",
                chrono::Utc::now(),
                GMAIL_CLIENT_ID,
                &fingerprint
            )
            .await
            .unwrap(),
        "inserted"
    );
    assert!(
        gmail_store
            .has_verified_pubsub_delivery(
                ws,
                acct,
                &fingerprint,
                chrono::Utc::now() - chrono::Duration::days(7)
            )
            .await
            .unwrap()
    );
    let (status, push) = request(&app, "GET", &push_url, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{push}");
    assert_eq!(push["state"], "verified");
    let (_, verified) = request(
        &app,
        "POST",
        "/api/integrations/gmail/test",
        cookie,
        ORIGIN,
        test_body,
    )
    .await;
    assert_eq!(verified["state"], "verified", "{verified}");
    assert!(
        verified["message"]
            .as_str()
            .unwrap()
            .contains("真实推送已验证 1/1")
    );

    let (status, incomplete_gmail) = request(
        &app,
        "PUT",
        GMAIL_CONFIG,
        cookie,
        ORIGIN,
        json!({
            "revision": completed_gmail["revision"],
            "clientId": GMAIL_CLIENT_ID,
            "pubsubSubscription": null,
            "pubsubEnabled": true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{incomplete_gmail}");
    assert_eq!(incomplete_gmail["pubsubEnabled"], false);
    assert_eq!(incomplete_gmail["pubsubSubscription"], Value::Null);
    assert_eq!(incomplete_gmail["pubsubTopic"], "gmail-push-topic");
    assert_eq!(incomplete_gmail["hasClientSecret"], true);

    // Integration health must follow persisted Gmail authorization, not the
    // presence of a stored client secret or a previously bound account.
    let check_gmail_health = |expected: &'static str, count: i64| {
        let app = app.clone();
        async move {
            let (status, body) = request(
                &app,
                "GET",
                "/api/account/integrations/lifecycle",
                cookie,
                ORIGIN,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let gmail = body["integrations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["providerId"] == "gmail")
                .unwrap();
            assert_eq!(gmail["health"], expected);
            assert_eq!(gmail["connectedAccounts"], count);
        }
    };
    check_gmail_health("healthy", 1).await;
    let before_revoke = gmail_store
        .read_credentials(ws, acct)
        .await
        .unwrap()
        .unwrap();
    assert!(
        gmail_store
            .mark_auth_revoked_guarded(
                ws,
                acct,
                before_revoke.token_version,
                before_revoke.auth_generation,
                before_revoke.oauth_client_id.as_deref(),
                "revoked",
                "fixture authorization revoked",
            )
            .await
            .unwrap()
    );
    check_gmail_health("auth_expired", 0).await;
    let (new_ws, new_acct) = gmail_store
        .upsert_account_with_tokens(
            GMAIL_CLIENT_ID,
            "gmail:gmail-fixture@example.test",
            "gmail-fixture@example.test",
            Some("fixture-gmail-subject"),
            None,
            &before_revoke.tokens,
        )
        .await
        .unwrap();
    assert_eq!((new_ws, new_acct), (ws, acct));
    check_gmail_health("healthy", 1).await;

    // Zernio preflight test & configuration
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

    // Social inbox bind, read, webhook verification, reply idempotency, message pagination
    let (_, initial) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(initial["accounts"], json!([]));
    let (_, config_res) = request(&app, "GET", SOCIAL_CONFIG, cookie, ORIGIN, Value::Null).await;
    assert_eq!(config_res["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(config_res["accounts"][0]["channel"], "whatsapp");
    assert_eq!(config_res["selectedAccountIds"], json!([]));
    assert!(!config_res.to_string().contains(ZERNIO_KEY));
    let (code, _) = request(
        &app,
        "PUT",
        SOCIAL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision": config_res["revision"], "accountIds": ["ig-1"]}),
    )
    .await;
    assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY);
    let (code, bound) = request(
        &app,
        "PUT",
        SOCIAL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision": config_res["revision"], "accountIds": ["wa-1"]}),
    )
    .await;
    assert_eq!(
        (code, &bound["selectedAccountIds"]),
        (StatusCode::OK, &json!(["wa-1"]))
    );
    // Simulate a pre-projection upgrade: saved binding exists, projection does not.
    // GET must expose incomplete authority, not silently register or discard it.
    assert_eq!(sqlx::query("DELETE FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'").execute(&pool).await.unwrap().rows_affected(), 1);
    let (status, incomplete) = request(
        &app,
        "GET",
        "/api/account/chat/connections",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(incomplete["unavailableProviders"], json!(["zernio"]));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.chat_connections WHERE provider='zernio'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    let admin_ref = state.integrations.as_ref().unwrap();
    getrich_server::chat::zernio_lifecycle::reconcile_saved_zernio(admin_ref)
        .await
        .unwrap();
    let repaired: (uuid::Uuid,uuid::Uuid,uuid::Uuid) = sqlx::query_as("SELECT connection_id,auth_generation,configuration_revision FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'").fetch_one(&pool).await.unwrap();
    getrich_server::chat::zernio_lifecycle::reconcile_saved_zernio(admin_ref)
        .await
        .unwrap();
    let repeated: (uuid::Uuid,uuid::Uuid,uuid::Uuid) = sqlx::query_as("SELECT connection_id,auth_generation,configuration_revision FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'").fetch_one(&pool).await.unwrap();
    assert_eq!(
        repaired, repeated,
        "startup reconciliation must preserve the same identity and generation"
    );

    // Directory reads must never wait for a slow Zernio credential/send writer.
    let native_path = "/api/account/chat/connections/native-website";
    assert_eq!(
        request(
            &app,
            "PUT",
            native_path,
            cookie,
            ORIGIN,
            json!({"enabled": true})
        )
        .await
        .0,
        StatusCode::OK
    );
    let before: (uuid::Uuid, uuid::Uuid, uuid::Uuid, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT connection_id, auth_generation, configuration_revision, updated_at FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'"
    ).fetch_one(&pool).await.unwrap();
    let writer = state
        .integrations
        .as_ref()
        .unwrap()
        .zernio_write
        .lock()
        .await;
    let (status, directory) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        request(
            &app,
            "GET",
            "/api/account/chat/connections",
            cookie,
            ORIGIN,
            Value::Null,
        ),
    )
    .await
    .expect("directory blocked on unrelated Zernio writer");
    drop(writer);
    assert_eq!(status, StatusCode::OK);
    let connections = directory["connections"].as_array().unwrap();
    assert!(
        connections
            .iter()
            .any(|row| row["provider"] == "native_website" && row["enabled"] == true)
    );
    assert!(
        connections
            .iter()
            .any(|row| row["connectionId"] == before.0.to_string())
    );
    assert_eq!(directory["unavailableProviders"], json!([]));
    let after: (uuid::Uuid, uuid::Uuid, uuid::Uuid, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT connection_id, auth_generation, configuration_revision, updated_at FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'"
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(before, after, "directory GET must not write projection");

    // Corrupt only the encrypted Zernio config in this isolated fixture.
    // Other providers remain usable; unavailable must not appear as no accounts.
    let ciphertext: String = sqlx::query_scalar(
        "SELECT encrypted_config FROM facai.integration_settings WHERE provider='zernio'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE facai.integration_settings SET encrypted_config='corrupt-fixture-only' WHERE provider='zernio'").execute(&pool).await.unwrap();
    let (status, degraded) = request(
        &app,
        "GET",
        "/api/account/chat/connections",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    sqlx::query(
        "UPDATE facai.integration_settings SET encrypted_config=$1 WHERE provider='zernio'",
    )
    .bind(ciphertext)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(degraded["unavailableProviders"], json!(["zernio"]));
    let connections = degraded["connections"].as_array().unwrap();
    assert!(connections.iter().any(
        |row| row["provider"] == "native_website" && row["authorizationState"] == "authorized"
    ));
    assert!(
        connections
            .iter()
            .any(|row| row["provider"] == "zernio" && row["authorizationState"] == "unavailable")
    );
    let unchanged: (uuid::Uuid, uuid::Uuid, uuid::Uuid, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT connection_id, auth_generation, configuration_revision, updated_at FROM facai.chat_connections WHERE provider='zernio' AND provider_account_id='wa-1'"
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(
        before, unchanged,
        "failed provider read must not retire its binding"
    );
    let (code, inbox) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(inbox["conversations"][0]["preview"], "Real fixture preview");
    assert_eq!(inbox["conversations"][0]["unread"], true);
    assert_eq!(inbox["failedAccountIds"], json!([]));
    // Real authenticated endpoint pagination across both status streams. The query
    // filter and integration revision are bound to the opaque continuation.
    let mut listed = inbox["conversations"].as_array().unwrap().clone();
    let mut cursor = inbox["nextCursor"].as_str().map(str::to_owned);
    let first_cursor = cursor.clone().expect("first page not exhaustive");
    let (mismatch, _) = request(
        &app,
        "POST",
        "/api/account/chat/inbox/page",
        cookie,
        ORIGIN,
        json!({"cursor": first_cursor, "archived": true}),
    )
    .await;
    assert_eq!(mismatch, StatusCode::CONFLICT);
    for _ in 0..10 {
        let Some(next) = cursor.as_ref() else { break };
        let (code, page) = request(
            &app,
            "POST",
            "/api/account/chat/inbox/page",
            cookie,
            ORIGIN,
            json!({"cursor": next}),
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(page["failedAccountIds"], json!([]));
        assert!(page["conversations"].as_array().unwrap().len() <= 50);
        listed.extend(page["conversations"].as_array().unwrap().iter().cloned());
        cursor = page["nextCursor"].as_str().map(str::to_owned);
    }
    assert!(cursor.is_none(), "pagination must end");
    assert_eq!(listed.len(), 110);
    assert_eq!(
        listed.iter().filter(|row| row["archived"] == true).count(),
        55
    );
    assert_eq!(
        listed
            .iter()
            .filter_map(|row| row["id"].as_str())
            .collect::<std::collections::HashSet<_>>()
            .len(),
        110
    );
    assert!(
        listed
            .windows(2)
            .all(|pair| pair[0]["updatedAt"].as_str() >= pair[1]["updatedAt"].as_str())
    );

    let (status, saved_hook) = request(
        &app,
        "PUT",
        ZERNIO_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision": bound["revision"], "webhookSecret": SOCIAL_HOOK_SECRET}),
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
        "data":{"object":{"accountId":account,"platform":"whatsapp","conversationId":"wa-thread","message":"never persist fixture private text"}}})
    };
    // The app role must report a transient failure if durable enqueue fails,
    // not commit a receipt that can suppress notification on redelivery.
    let owner_pool = open_url_pool(
        &std::env::var("GETRICH_PROVIDER_SETTINGS_OWNER_DB_URL")
            .expect("isolated owner fixture URL"),
        1,
    )
    .await
    .unwrap();
    sqlx::query("CREATE FUNCTION facai.test_fail_chat_notification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='chat_message' THEN RAISE EXCEPTION 'fixture enqueue failure'; END IF; RETURN NEW; END $$").execute(&owner_pool).await.unwrap();
    sqlx::query("CREATE TRIGGER test_fail_chat_notification BEFORE INSERT ON facai.notification_events FOR EACH ROW EXECUTE FUNCTION facai.test_fail_chat_notification()").execute(&owner_pool).await.unwrap();
    assert_eq!(
        deliver_social(&app, "ev-retry", event("ev-retry", "wa-1"), 0, false).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.social_inbox_webhook_receipts WHERE event_id='ev-retry'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(receipts, 0);
    sqlx::query("DROP TRIGGER test_fail_chat_notification ON facai.notification_events")
        .execute(&owner_pool)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION facai.test_fail_chat_notification()")
        .execute(&owner_pool)
        .await
        .unwrap();
    for _ in 0..2 {
        assert_eq!(
            deliver_social(&app, "ev-retry", event("ev-retry", "wa-1"), 0, false).await,
            StatusCode::NO_CONTENT
        );
    }
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.social_inbox_webhook_receipts WHERE event_id='ev-retry'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(receipts, 1);
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM facai.notification_events WHERE kind='chat_message' AND source_account_id='wa-1'").fetch_one(&pool).await.unwrap();
    assert_eq!(events, 1);
    let notice_store = &state.notifications.as_ref().unwrap().store;
    let legacy_notice_id: uuid::Uuid = sqlx::query_scalar(
        "SELECT id FROM facai.notification_events WHERE kind='chat_message' AND source_account_id='wa-1'",
    ).fetch_one(&pool).await.unwrap();
    let legacy_notice = notice_store
        .read_event(legacy_notice_id)
        .await
        .unwrap()
        .unwrap();
    let fence = &legacy_notice.target_payload["zernioFence"];
    let zernio_revision = uuid::Uuid::parse_str(fence["revision"].as_str().unwrap()).unwrap();
    let zernio_projection = fence.get("connectionId").map(|value| {
        (
            uuid::Uuid::parse_str(value.as_str().unwrap()).unwrap(),
            uuid::Uuid::parse_str(fence["authGeneration"].as_str().unwrap()).unwrap(),
        )
    });
    assert!(
        notice_store
            .zernio_notification_current(zernio_revision, "wa-1", "whatsapp", zernio_projection)
            .await
            .unwrap()
    );
    // The revision-only compatibility fallback is valid for an unmigrated
    // binding only while its authoritative configuration remains identical.
    assert!(
        notice_store
            .zernio_notification_current(zernio_revision, "wa-1", "whatsapp", None)
            .await
            .unwrap()
    );
    assert!(
        !notice_store
            .zernio_notification_current(uuid::Uuid::new_v4(), "wa-1", "whatsapp", None)
            .await
            .unwrap()
    );
    assert!(
        !notice_store
            .zernio_notification_current(
                uuid::Uuid::new_v4(),
                "wa-1",
                "whatsapp",
                zernio_projection
            )
            .await
            .unwrap()
    );
    let legacy_wire = serde_json::to_value(getrich_server::notifications::build_event_for_target(
        &legacy_notice,
        true,
    ))
    .unwrap();
    assert_eq!(legacy_wire["target"]["type"], "chat_conversation");
    assert_eq!(legacy_wire["target"]["accountId"], "wa-1");
    assert_eq!(legacy_wire["target"]["conversationId"], "wa-thread");
    assert!(legacy_wire["target"].get("zernioFence").is_none());
    // Real retention pruning leaves the terminal queue's dedupe key behind.
    // The legacy receipt used to permit retries before the notification existed,
    // so durable job proof (not receipt alone) must suppress a later re-delivery.
    let old_key: String = sqlx::query_scalar("SELECT event_key FROM facai.notification_events WHERE kind='chat_message' AND source_account_id='wa-1'").fetch_one(&pool).await.unwrap();
    sqlx::query("UPDATE facai.background_jobs SET status='succeeded' WHERE queue='notifications' AND dedupe_key=$1")
        .bind(&old_key).execute(&pool).await.unwrap();
    sqlx::query("UPDATE facai.notification_events SET created_at=now()-interval '15 days' WHERE event_key=$1")
        .bind(&old_key).execute(&pool).await.unwrap();
    state
        .notifications
        .as_ref()
        .unwrap()
        .store
        .prune()
        .await
        .unwrap();
    assert_eq!(
        deliver_social(&app, "ev-retry", event("ev-retry", "wa-1"), 0, false).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events WHERE event_key=$1"
        )
        .bind(&old_key)
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.background_jobs WHERE queue='notifications' AND dedupe_key=$1").bind(&old_key).fetch_one(&pool).await.unwrap(), 1);
    for (id, account, skew, tamper, expected) in [
        ("ev-bad-sig", "wa-1", 0, true, StatusCode::UNAUTHORIZED),
        ("ev-stale", "wa-1", -600, false, StatusCode::UNAUTHORIZED),
        ("ev-unbound", "ig-1", 0, false, StatusCode::NO_CONTENT),
        ("ev-good", "wa-1", 0, false, StatusCode::NO_CONTENT),
        ("ev-good", "wa-1", 0, false, StatusCode::NO_CONTENT),
    ] {
        assert_eq!(
            deliver_social(&app, id, event(id, account), skew, tamper).await,
            expected
        );
    }
    let (_, after_event) =
        request(&app, "GET", SOCIAL_HOOK_STATUS, cookie, ORIGIN, Value::Null).await;
    assert!(
        after_event["lastEventAt"] != before_event["lastEventAt"]
            && !after_event["lastEventAt"].is_null()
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
        json!({"revision": saved_hook["revision"], "accountIds": []}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let (_, empty_again) = request(&app, "GET", SOCIAL_INBOX, cookie, ORIGIN, Value::Null).await;
    assert_eq!(empty_again["accounts"], json!([]));
    assert!(
        !notice_store
            .zernio_notification_current(zernio_revision, "wa-1", "whatsapp", zernio_projection)
            .await
            .unwrap()
    );
    assert!(
        !notice_store
            .zernio_notification_current(zernio_revision, "wa-1", "whatsapp", None)
            .await
            .unwrap()
    );

    // Credential reveal & encrypted storage check
    let (_, current_gmail) = request(&app, "GET", GMAIL_CONFIG, cookie, ORIGIN, Value::Null).await;
    let (_, current_zernio) =
        request(&app, "GET", ZERNIO_CONFIG, cookie, ORIGIN, Value::Null).await;
    for password in [None, Some("wrong-password")] {
        let (status, denied) = request(&app, "POST", REVEAL_CREDENTIAL, cookie, ORIGIN,
            json!({"credential":"zernio_api_key","revision":current_zernio["revision"],"account_password":password})).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(denied.get("value").is_none());
    }
    for (credential, config_val, expected) in [
        ("gmail_client_secret", &current_gmail, GMAIL_CLIENT_SECRET),
        ("zernio_api_key", &current_zernio, ZERNIO_KEY),
        ("zernio_webhook_secret", &current_zernio, SOCIAL_HOOK_SECRET),
    ] {
        assert!(!config_val.to_string().contains(expected));
        let (status, revealed) = request(
            &app,
            "POST",
            REVEAL_CREDENTIAL,
            cookie,
            ORIGIN,
            json!({"credential": credential, "revision": config_val["revision"], "account_password": password}),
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
            json!({"credential": "zernio_api_key", "revision": revision, "account_password": password}),
        )
        .await;
        assert_eq!(status, expected);
        assert!(value.get("value").is_none());
    }

    let (denied, value) = request(
        &app,
        "POST",
        REVEAL_CREDENTIAL,
        cookie,
        ORIGIN,
        json!({"credential":"amazon_ads_refresh_token","revision":current_zernio["revision"]}),
    )
    .await;
    assert_eq!(denied, StatusCode::FORBIDDEN);
    assert!(value.get("value").is_none());
    let audit: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT actor,provider,credential,outcome FROM facai.credential_access_audit ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "zernio" && row.3 == "missing_password")
    );
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "zernio" && row.3 == "verification_failed")
    );
    assert_eq!(audit.iter().filter(|row| row.3 == "released").count(), 3);
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "amazon-ads" && row.3 == "not_revealable")
    );
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "zernio" && row.3 == "configuration_changed")
    );
    assert!(!format!("{audit:?}").contains(ZERNIO_KEY));
    assert!(!format!("{audit:?}").contains(password));
    // The real application role can record and prune policy-expired events,
    // but may never directly DELETE recent rows, alter them, or forge their timestamp.
    let delete_error = sqlx::query("DELETE FROM facai.credential_access_audit")
        .execute(&pool)
        .await
        .unwrap_err();
    assert_eq!(
        delete_error
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("42501")
    );
    let can_forge_timestamp: bool = sqlx::query_scalar(
        "SELECT has_column_privilege(current_user, 'facai.credential_access_audit', 'occurred_at', 'INSERT')"
    ).fetch_one(&pool).await.unwrap();
    assert!(!can_forge_timestamp);
    let mut audit_test = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO facai.credential_access_audit(request_id,actor,provider,credential,revision,outcome)
         SELECT gen_random_uuid(), 'retention-fixture', 'gmail', 'synthetic', gen_random_uuid(), 'released'
         FROM generate_series(1,10002)"
    ).execute(&mut *audit_test).await.unwrap();
    sqlx::query("SELECT facai.prune_credential_access_audit()")
        .execute(&mut *audit_test)
        .await
        .unwrap();
    let retained: i64 = sqlx::query_scalar("SELECT count(*) FROM facai.credential_access_audit")
        .fetch_one(&mut *audit_test)
        .await
        .unwrap();
    assert_eq!(retained, 10000);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.credential_access_audit WHERE actor='retention-fixture'"
        )
        .fetch_one(&mut *audit_test)
        .await
        .unwrap(),
        10000
    );
    audit_test.rollback().await.unwrap();

    let encrypted: Vec<String> =
        sqlx::query_scalar("SELECT encrypted_config FROM facai.integration_settings")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(encrypted.len(), 2);
    assert!(encrypted.iter().all(|value| {
        value.starts_with("v1.")
            && ![GMAIL_CLIENT_SECRET, ZERNIO_KEY, SOCIAL_HOOK_SECRET]
                .iter()
                .any(|key| value.contains(key))
    }));
    // A real signed Meta event must finish while the same lock used by an
    // outbound Meta network request is held. No real provider network is used.
    use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
    use getrich_db::chat::{ChatConnectionStore, UpsertChatConnection};
    use getrich_db::integration_settings::Provider;
    use getrich_server::integration_settings::SavedMetaFacebookSettings;
    let secret = "fixture-meta-webhook";
    let meta = SavedMetaFacebookSettings {
        enabled: true,
        app_secret: Some(secret.into()),
        page_tokens: [("100".to_owned(), "fixture-token".to_owned())]
            .into_iter()
            .collect(),
        webhook_generation: Some(uuid::Uuid::new_v4()),
        ..Default::default()
    };
    verification_settings
        .write(Provider::MetaFacebook, None, &meta)
        .await
        .unwrap()
        .unwrap();
    let conn_store = ChatConnectionStore::new(pool.clone());
    let workspace = conn_store.studio_workspace_id().await.unwrap().unwrap();
    let conn = conn_store
        .upsert(&UpsertChatConnection {
            workspace_id: workspace,
            account_subject: None,
            channel: ChatChannel::Facebook,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-facebook",
            provider_account_id: "100",
            native_account_ref: Some("100"),
            display_name: "fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        })
        .await
        .unwrap();
    let payload = json!({"object":"page","entry":[{"id":"100","messaging":[{"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-meta-1","text":"hello"}}]}]}).to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(payload.as_bytes());
    let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    let deliver_meta = || {
        app.clone().oneshot(
            Request::post("/webhooks/meta/facebook")
                .header("host", HOST)
                .header("content-type", "application/json")
                .header("x-hub-signature-256", &sig)
                .body(Body::from(payload.clone()))
                .unwrap(),
        )
    };
    {
        let _simulated_slow_send = state.integrations.as_ref().unwrap().meta_write.lock().await;
        let status = tokio::time::timeout(std::time::Duration::from_secs(5), deliver_meta())
            .await
            .expect("Meta webhook must not wait for outbound provider lock")
            .unwrap()
            .status();
        assert_eq!(status, StatusCode::OK);
    }
    assert_eq!(
        conn_store
            .get_by_id(workspace, conn.connection_id)
            .await
            .unwrap()
            .unwrap()
            .connection_state,
        ConnectionState::Connected
    );
    let event_key: String = sqlx::query_scalar(
        "SELECT event_key FROM facai.notification_events WHERE source_account_id=$1",
    )
    .bind(conn.connection_id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE facai.background_jobs SET status='succeeded' WHERE queue='notifications' AND dedupe_key=$1")
        .bind(&event_key).execute(&pool).await.unwrap();
    sqlx::query("UPDATE facai.notification_events SET created_at=now()-interval '15 days' WHERE event_key=$1")
        .bind(&event_key).execute(&pool).await.unwrap();
    state
        .notifications
        .as_ref()
        .unwrap()
        .store
        .prune()
        .await
        .unwrap();

    // Same-generation replay is receipt-deduplicated. Reauthorization of the
    // same native account changes the authorization fence, not message identity.
    assert_eq!(deliver_meta().await.unwrap().status(), StatusCode::OK);
    sqlx::query("UPDATE facai.chat_connections SET auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid() WHERE connection_id=$1")
        .bind(conn.connection_id).execute(&pool).await.unwrap();
    assert_eq!(deliver_meta().await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events WHERE source_account_id=$1"
        )
        .bind(conn.connection_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.background_jobs WHERE queue='notifications' AND dedupe_key=$1")
        .bind(&event_key).fetch_one(&pool).await.unwrap(), 1);
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.chat_webhook_receipts WHERE event_id='message:100:fixture-meta-1'")
        .fetch_one(&pool).await.unwrap(), 2);
    // A provider batch with an opaque very long message ID, malformed item,
    // embedded NUL preview and valid trailing event must not poison delivery.
    let send_meta_batch = |messages: serde_json::Value| {
        let payload =
            json!({"object":"page","entry":[{"id":"100","messaging":messages}]}).to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        app.clone().oneshot(
            Request::post("/webhooks/meta/facebook")
                .header("host", HOST)
                .header("content-type", "application/json")
                .header("x-hub-signature-256", sig)
                .body(Body::from(payload))
                .unwrap(),
        )
    };
    let batch = json!([
        {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"x".repeat(1024),"text":"left\0right"}},
        {"sender":{"id":"200"},"recipient":{"id":"100"},"message":42},
        {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-meta-after","text":"after"}}
    ]);
    let mut listener = sqlx::postgres::PgListener::connect_with(&pool)
        .await
        .unwrap();
    let wake_channel = notice_store.job_queue().notify_channel_name();
    listener.listen(&wake_channel).await.unwrap();
    assert_eq!(
        send_meta_batch(batch.clone()).await.unwrap().status(),
        StatusCode::OK
    );
    tokio::time::timeout(std::time::Duration::from_secs(2), listener.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), listener.recv())
            .await
            .is_err(),
        "one batch/connection must enqueue one queue wake, not one per event"
    );
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM facai.chat_webhook_receipts WHERE event_id LIKE 'message-sha256:%'").fetch_one(&pool).await.unwrap(),1);
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM facai.chat_webhook_receipts WHERE event_id='message:100:fixture-meta-after'").fetch_one(&pool).await.unwrap(),1);
    let snippets = sqlx::query_scalar::<_,String>("SELECT preview_snippet FROM facai.notification_events WHERE source_account_id=$1 ORDER BY preview_snippet")
        .bind(conn.connection_id.to_string()).fetch_all(&pool).await.unwrap();
    assert_eq!(snippets, ["after", "leftright"]);
    assert_eq!(
        send_meta_batch(batch).await.unwrap().status(),
        StatusCode::OK
    );
    tokio::time::timeout(std::time::Duration::from_secs(2), listener.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events WHERE source_account_id=$1"
        )
        .bind(conn.connection_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap(),
        2
    );

    // A later transaction failure must not suppress the wakeup/commit of an
    // earlier event; the provider retries safely after the trigger is removed.
    sqlx::query("CREATE FUNCTION facai.test_fail_late_meta_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.preview_snippet='fixture late failure' THEN RAISE EXCEPTION 'fixture late failure'; END IF; RETURN NEW; END $$").execute(&owner_pool).await.unwrap();
    sqlx::query("CREATE TRIGGER test_fail_late_meta_notice BEFORE INSERT ON facai.notification_events FOR EACH ROW EXECUTE FUNCTION facai.test_fail_late_meta_notice()").execute(&owner_pool).await.unwrap();
    let late_batch = json!([
        {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-meta-first-commit","text":"fixture first commit"}},
        {"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-meta-late-fail","text":"fixture late failure"}}
    ]);
    assert_eq!(
        send_meta_batch(late_batch.clone()).await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    tokio::time::timeout(std::time::Duration::from_secs(2), listener.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM facai.chat_webhook_receipts WHERE event_id='message:100:fixture-meta-first-commit'").fetch_one(&pool).await.unwrap(),1);
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM facai.chat_webhook_receipts WHERE event_id='message:100:fixture-meta-late-fail'").fetch_one(&pool).await.unwrap(),0);
    sqlx::query("DROP TRIGGER test_fail_late_meta_notice ON facai.notification_events")
        .execute(&owner_pool)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION facai.test_fail_late_meta_notice()")
        .execute(&owner_pool)
        .await
        .unwrap();
    assert_eq!(
        send_meta_batch(late_batch).await.unwrap().status(),
        StatusCode::OK
    );
    drop(listener);
    // A fresh signed event from a still-bound expired Facebook identity may be
    // recorded without making the expired connection appear authorized again.
    sqlx::query("UPDATE facai.chat_connections SET authorization_state='expired',connection_state='disconnected',auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid() WHERE connection_id=$1")
        .bind(conn.connection_id).execute(&pool).await.unwrap();
    assert_eq!(send_meta_batch(json!([{"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-facebook-expired","text":"expired inbound"}}])).await.unwrap().status(),StatusCode::OK);
    let expired_facebook = conn_store
        .get_by_id(workspace, conn.connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        expired_facebook.authorization_state,
        AuthorizationState::Expired
    );
    assert_eq!(
        expired_facebook.connection_state,
        ConnectionState::Disconnected
    );
    assert!(
        notice_store
            .chat_generation_current(
                expired_facebook.connection_id,
                expired_facebook.auth_generation
            )
            .await
            .unwrap()
    );
    // A signed Instagram webhook remains trustworthy when its separate read/send
    // access token expires. It cannot promote PendingVerification or resurrect
    // a revoked connection, but still publishes a notice for its bound identity.
    let ig = getrich_server::integration_settings::SavedMetaInstagramSettings {
        enabled: true,
        app_secret: Some(secret.into()),
        access_token: Some("expired-fixture-token".into()),
        ig_user_id: Some("300".into()),
        access_token_expires_at_ms: Some(1),
        webhook_generation: Some(uuid::Uuid::new_v4()),
        ..Default::default()
    };
    verification_settings
        .write(Provider::MetaInstagram, None, &ig)
        .await
        .unwrap()
        .unwrap();
    let ig_conn = conn_store
        .upsert(&UpsertChatConnection {
            workspace_id: workspace,
            account_subject: None,
            channel: ChatChannel::Instagram,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-instagram",
            provider_account_id: "300",
            native_account_ref: Some("300"),
            display_name: "fixture IG",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        })
        .await
        .unwrap();
    let deliver_ig = |mid: &str| {
        let payload = json!({"object":"instagram","entry":[{"id":"300","messaging":[{"sender":{"id":"400"},"recipient":{"id":"300"},"message":{"mid":mid,"text":"hello"}}]}]}).to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        app.clone().oneshot(
            Request::post("/webhooks/meta/instagram")
                .header("host", HOST)
                .header("content-type", "application/json")
                .header("x-hub-signature-256", sig)
                .body(Body::from(payload))
                .unwrap(),
        )
    };
    assert_eq!(
        deliver_ig("expired-1").await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        conn_store
            .get_by_id(workspace, ig_conn.connection_id)
            .await
            .unwrap()
            .unwrap()
            .connection_state,
        ConnectionState::PendingVerification
    );
    // The lifecycle worker may already have persisted expiry and disconnected state.
    sqlx::query("UPDATE facai.chat_connections SET authorization_state='expired',connection_state='disconnected',auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid() WHERE connection_id=$1")
        .bind(ig_conn.connection_id).execute(&pool).await.unwrap();
    assert_eq!(
        deliver_ig("expired-2").await.unwrap().status(),
        StatusCode::OK
    );
    let expired = conn_store
        .get_by_id(workspace, ig_conn.connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expired.authorization_state, AuthorizationState::Expired);
    assert_eq!(expired.connection_state, ConnectionState::Disconnected);
    assert!(
        state
            .notifications
            .as_ref()
            .unwrap()
            .store
            .chat_generation_current(expired.connection_id, expired.auth_generation)
            .await
            .unwrap()
    );
    sqlx::query("UPDATE facai.chat_connections SET authorization_state='unavailable', connection_state='disconnected',auth_generation=gen_random_uuid(),configuration_revision=gen_random_uuid() WHERE connection_id=$1")
        .bind(ig_conn.connection_id).execute(&pool).await.unwrap();
    assert_eq!(
        deliver_ig("revoked-3").await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert!(
        !state
            .notifications
            .as_ref()
            .unwrap()
            .store
            .chat_generation_current(expired.connection_id, expired.auth_generation)
            .await
            .unwrap()
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events WHERE source_account_id=$1"
        )
        .bind(ig_conn.connection_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap(),
        2
    );
    task.abort();
}
