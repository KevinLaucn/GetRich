use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    routing::post,
};
use chrono::Utc;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{
    gmail::PostgresGmailStore,
    integration_settings::{IntegrationSettingsStore, Provider},
    mail_archive::MailArchiveStore,
    mail_translation::MailTranslationStore,
    pool::open_url_pool,
};
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    integration_settings::{
        IntegrationAdministration, SavedGmailSettings, SavedGoogleTranslateSettings,
    },
    routes::build_router,
    state::{
        AppState, HandleEntry, HandleStore, MailRuntime, PictureCache, build_agent_subsystems,
    },
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Mutex, Notify, watch};
use tower::ServiceExt;

const HOST: &str = "desk.example.test";
const ORIGIN: &str = "https://desk.example.test";
const EMAIL: &str = "admin@example.test";
const PREFS: &str = "/api/account/mail-translation/preferences";
const MESSAGE: &str = "/api/account/mail-translation/message";

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 256 * 1024).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

async fn wait_for(app: &Router, url: &str, cookie: &str, state: &str, code: Option<&str>) -> Value {
    let mut last = Value::Null;
    let res = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let (status, result) = request(app, "GET", url, cookie, None).await;
            assert_eq!(status, StatusCode::OK, "{result}");
            last = result.clone();
            if result["status"] == state && code.is_none_or(|wanted| result["errorCode"] == wanted)
            {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await;
    res.unwrap_or_else(|_| {
        panic!("worker state did not transition to {state:?} ({code:?}); last={last}")
    })
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture and a loopback fake Google translation API"]
async fn automatic_mail_translation_warms_results_and_recovers_from_rate_limit() {
    let db_url = std::env::var("GETRICH_MAIL_TRANSLATION_TEST_DB_URL")
        .expect("GETRICH_MAIL_TRANSLATION_TEST_DB_URL");
    let pool = open_url_pool(&db_url, 5).await.unwrap();
    // Simulate exactly the provider boundary without live credentials or mailbox requests.
    let hits = Arc::new(AtomicUsize::new(0));
    let limited = Arc::new(AtomicBool::new(false));
    // Hold the first provider response until the test has locked the running
    // job row. Result publication can then complete before queue acknowledgment.
    let first_started = Arc::new(Notify::new());
    let first_release = Arc::new(Notify::new());
    let mock_started = Arc::clone(&first_started);
    let mock_release = Arc::clone(&first_release);
    let batch_started = Arc::new(Notify::new());
    let batch_release = Arc::new(Notify::new());
    let mock_batch_started = Arc::clone(&batch_started);
    let mock_batch_release = Arc::clone(&batch_release);
    let mock_hits = Arc::clone(&hits);
    let mock_limited = Arc::clone(&limited);
    let mock = Router::new().route("/language/translate/v2", post(move |Json(body): Json<Value>| {
        let hits = Arc::clone(&mock_hits);
        let limited = Arc::clone(&mock_limited);
        let started = Arc::clone(&mock_started);
        let release = Arc::clone(&mock_release);
        let batch_started = Arc::clone(&mock_batch_started);
        let batch_release = Arc::clone(&mock_batch_release);
        async move {
            let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                started.notify_one();
                release.notified().await;
            }
            assert_eq!(body["format"], "text");
            if n <= 3 {
                assert_eq!(body["target"], "zh-CN");
                assert_eq!(body["q"][0], "Fresh inbound");
            } else if n == 4 {
                assert_eq!(body["target"], "fr");
                assert_eq!(body["q"][0], "Chat caption");
            } else {
                assert_eq!(body["target"], "zh-CN");
                assert_eq!(body["q"][0], "Batch 0");
                assert_eq!(body["q"].as_array().unwrap().len(), 16);
                batch_started.notify_one();
                batch_release.notified().await;
                return (StatusCode::OK, Json(json!({"data":{"translations":(0..16).map(|_| json!({"translatedText":"partial"})).collect::<Vec<_>>()}})));
            }
            if limited.load(Ordering::SeqCst) {
                (StatusCode::TOO_MANY_REQUESTS, Json(json!({})))
            } else {
                (StatusCode::OK, Json(json!({"data":{"translations":[{"translatedText":format!("译文 {n}")}]}})))
            }
        }
    }));
    let listen = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_origin = format!("http://{}", listen.local_addr().unwrap());
    let mock_server = tokio::spawn(async move { axum::serve(listen, mock).await.unwrap() });

    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    let config = AppConfig {
        runtime: RuntimeMode::Docker,
        mail_provider: MailProviderMode::None,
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
    let sessions = Arc::new(AccountSessionStore::new(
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
    let cookie = cookie.split(';').next().unwrap();

    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let gmail_settings = SavedGmailSettings {
        enabled: true,
        client_id: "fixture-translate".into(),
        client_secret: "fixture-not-a-secret".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: false,
        tracking_enabled: true,
    };
    store
        .write(Provider::Gmail, None, &gmail_settings)
        .await
        .unwrap()
        .unwrap();
    store
        .write(
            Provider::GoogleTranslate,
            None,
            &SavedGoogleTranslateSettings {
                enabled: true,
                api_key: "fixture-not-a-key".into(),
                default_target_language: "zh-CN".into(),
                last_error: None,
                last_health: Some("healthy".into()),
                last_checked_at: None,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let mut admin = IntegrationAdministration::new(store, false, false, false)
        .await
        .unwrap();
    admin.google_translate_origin_override = Some(mock_origin.clone());
    let archive = MailArchiveStore::new(pool.clone());
    let (ws_id, acct_id): (uuid::Uuid, uuid::Uuid) = sqlx::query_as(
        "SELECT workspace_id, account_id FROM facai.gmail_upsert_account_with_sub('fixture-translate', 'grant', 'desk@example.test', 'fixture-translation-sub', NULL)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let gmail_store = PostgresGmailStore::new(pool.clone(), crypto.clone());
    let mail = Arc::new(MailRuntime {
        archive: Some(archive.clone()),
        handles: HandleStore::default(),
        handle_secret: [17; 32],
        picture_cache: PictureCache::default(),
    });
    let (codex, codex_enabled, agent_runtime) = build_agent_subsystems(
        &std::env::temp_dir().join("getrich-translation-fixture"),
        false,
    );
    let state = Arc::new(AppState {
        config,
        crypto: Some(crypto.clone()),
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: Some(MailTranslationStore::new(pool.clone())),
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: Mutex::default(),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: getrich_integrations::gmail::GmailClient::new(),
        gmail_store: Some(gmail_store),
        gmail_token_manager: getrich_server::gmail_auth::GmailTokenManager::new(),
        mail: Some(Arc::clone(&mail)),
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
    let app = build_router(Arc::clone(&state));
    assert_eq!(
        request(&app, "GET", PREFS, "", None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, initial) = request(&app, "GET", PREFS, cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["enabled"], false);
    let (status, updated) = request(
        &app,
        "PUT",
        PREFS,
        cookie,
        Some(json!({
            "enabled":true,"mode":"automatic","provider":"google","targetLanguage":"zh-CN",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");

    let now = Utc::now();
    sqlx::query("SELECT facai.gmail_upsert_message($1, $2, $3, $4)")
        .bind(ws_id)
        .bind(acct_id)
        .bind(json!({
            "id": "new",
            "thread_id": "thread",
            "body_html": "<p>Fresh inbound</p><img src='https://private.example.test/hidden'>",
            "direction": "inbound",
            "date": now.timestamp() + 1,
            "from": [{"email": "sender@example.test"}],
            "label_ids": ["INBOX"],
        }))
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();
    let account = crypto.stable_id("mail-account", &["gmail", "grant"]);
    let scope = mail.opaque_handle(&["scope", "fixture-translate", "grant"]);
    mail.keep_handle(
        "thread-ref".to_owned(),
        HandleEntry::Thread {
            scope: scope.clone(),
            provider_id: "thread".into(),
            expires_ms: Utc::now().timestamp_millis() + 60_000,
        },
    )
    .await;
    mail.keep_handle(
        "msg-ref".to_owned(),
        HandleEntry::Message {
            scope,
            provider_id: "new".into(),
            provider_thread: "thread".into(),
            expires_ms: Utc::now().timestamp_millis() + 60_000,
        },
    )
    .await;
    let message_url =
        format!("{MESSAGE}?accountId={account}&threadId=thread-ref&messageId=msg-ref");
    assert!(
        wait_for(&app, &message_url, cookie, "pending", None).await["translatedText"].is_null()
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "read must not invoke providers"
    );

    let (stop, stopping) = watch::channel(false);
    let worker = getrich_server::mail_translation::start(&state, stopping).unwrap();
    tokio::time::timeout(Duration::from_secs(6), first_started.notified())
        .await
        .expect("first provider request");
    let mut ack_gate = pool.begin().await.unwrap();
    let first_job: uuid::Uuid = sqlx::query_scalar(
        "SELECT id FROM facai.background_jobs WHERE queue='mail_translation' AND status='running' FOR UPDATE",
    )
    .fetch_one(&mut *ack_gate)
    .await
    .unwrap();
    first_release.notify_one();
    assert_eq!(
        wait_for(&app, &message_url, cookie, "ready", None).await["translatedText"],
        r#"{"nodes":[{"id":"n0","text":"译文 1"}],"v":2}"#
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    limited.store(true, Ordering::SeqCst);
    let (status, queued) = request(
        &app,
        "POST",
        MESSAGE,
        cookie,
        Some(json!({
            "accountId":account, "threadId":"thread-ref", "messageId":"msg-ref", "retry":true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        queued["status"], "pending",
        "explicit retry must queue despite old result acknowledgment still running"
    );
    let retry_job: uuid::Uuid = sqlx::query_scalar(
        "SELECT id FROM facai.background_jobs WHERE queue='mail_translation' AND status='pending'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_ne!(first_job, retry_job);
    // Repeated retry while the replacement is genuinely pending must deduplicate.
    let (status, again) = request(
        &app,
        "POST",
        MESSAGE,
        cookie,
        Some(json!({
            "accountId":account, "threadId":"thread-ref", "messageId":"msg-ref", "retry":true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["status"], "pending");
    let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs WHERE queue='mail_translation' AND status='pending'")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(pending, 1);
    ack_gate.commit().await.unwrap();
    let retry = wait_for(&app, &message_url, cookie, "pending", Some("rate_limited")).await;
    assert_eq!(
        retry["translatedText"],
        r#"{"nodes":[{"id":"n0","text":"译文 1"}],"v":2}"#
    );
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    stop.send(true).unwrap();
    worker.await.unwrap();

    // Simulate elapsed backoff and worker restart without sleeping or changing production data.
    sqlx::query("UPDATE facai.background_jobs SET next_run_at=now() WHERE queue='mail_translation' AND status='pending'")
        .execute(&pool).await.unwrap();
    limited.store(false, Ordering::SeqCst);
    let (stop, stopping) = watch::channel(false);
    let worker = getrich_server::mail_translation::start(&state, stopping).unwrap();
    assert_eq!(
        wait_for(&app, &message_url, cookie, "ready", None).await["translatedText"],
        r#"{"nodes":[{"id":"n0","text":"译文 3"}],"v":2}"#
    );
    stop.send(true).unwrap();
    worker.await.unwrap();

    // Manual chat text uses the same selected provider/target, independently
    // of the mail-only auto/enable preference; it does not enqueue mail work.
    const TEXT: &str = "/api/account/translation/text";
    let before = hits.load(Ordering::SeqCst);
    assert_eq!(
        request(&app, "POST", TEXT, "", Some(json!({"text":"Chat caption"})))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(hits.load(Ordering::SeqCst), before);
    assert_eq!(
        request(
            &app,
            "PUT",
            PREFS,
            cookie,
            Some(json!({
                "enabled":false,"mode":"manual","provider":"google","targetLanguage":"fr"
            }))
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, translated) = request(
        &app,
        "POST",
        TEXT,
        cookie,
        Some(json!({"text":"Chat caption"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(translated["translatedText"], "译文 4");
    assert_eq!(translated["targetLanguage"], "fr");
    assert_eq!(translated["provider"], "google");
    assert_eq!(hits.load(Ordering::SeqCst), before + 1);
    assert_eq!(
        request(&app, "POST", TEXT, cookie, Some(json!({"text":"  "})))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(hits.load(Ordering::SeqCst), before + 1);

    // The authoritative provider's service gate blocks both callers, even
    // with an existing translation preference and a valid authenticated session.
    let store = &state.integrations.as_ref().unwrap().store;
    let (revision, mut cfg) = store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
        .unwrap()
        .unwrap();
    cfg.enabled = false;
    store
        .write(Provider::GoogleTranslate, Some(revision), &cfg)
        .await
        .unwrap()
        .unwrap();
    let (status, rejected) = request(
        &app,
        "POST",
        TEXT,
        cookie,
        Some(json!({"text":"Chat caption"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(rejected["error"], "integration_disabled");
    assert_eq!(hits.load(Ordering::SeqCst), before + 1);
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs WHERE queue='mail_translation' AND status='pending'")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(jobs, 0, "manual text cannot enqueue a mail job");
    assert_eq!(
        request(
            &app,
            "PUT",
            PREFS,
            cookie,
            Some(json!({
                "enabled":true,"mode":"manual","provider":"google","targetLanguage":"zh-CN",
            }))
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, queued) = request(
        &app,
        "POST",
        MESSAGE,
        cookie,
        Some(json!({
            "accountId":account,"threadId":"thread-ref","messageId":"msg-ref","retry":true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{queued}");
    assert_eq!(queued["status"], "pending");
    let (stop, stopping) = watch::channel(false);
    let worker = getrich_server::mail_translation::start(&state, stopping).unwrap();
    wait_for(
        &app,
        &message_url,
        cookie,
        "failed",
        Some("integration_disabled"),
    )
    .await;
    stop.send(true).unwrap();
    worker.await.unwrap();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        before + 1,
        "disabled provider must not receive a queued mail request"
    );

    // A multi-batch mail result is all-or-nothing. Disabling the
    // provider while the first batch is on the wire prohibits the second.
    let (revision, mut cfg) = store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
        .unwrap()
        .unwrap();
    cfg.enabled = true;
    store
        .write(Provider::GoogleTranslate, Some(revision), &cfg)
        .await
        .unwrap()
        .unwrap();
    let body = (0..17)
        .map(|index| format!("<p>Batch {index}</p>"))
        .collect::<String>();
    let now = Utc::now();
    sqlx::query("SELECT facai.gmail_upsert_message($1, $2, $3, $4)")
        .bind(ws_id)
        .bind(acct_id)
        .bind(json!({
            "id":"batch-message","thread_id":"thread","body_html":body,"direction":"inbound",
            "date":now.timestamp()+2,"from":[{"email":"sender@example.test"}],"label_ids":["INBOX"],
        }))
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();
    mail.keep_handle(
        "msg-batch-ref".to_owned(),
        HandleEntry::Message {
            scope: mail.opaque_handle(&["scope", "fixture-translate", "grant"]),
            provider_id: "batch-message".into(),
            provider_thread: "thread".into(),
            expires_ms: Utc::now().timestamp_millis() + 60_000,
        },
    )
    .await;
    let batch_url =
        format!("{MESSAGE}?accountId={account}&threadId=thread-ref&messageId=msg-batch-ref");
    let (status, queued) = request(
        &app,
        "POST",
        MESSAGE,
        cookie,
        Some(json!({
            "accountId":account,"threadId":"thread-ref","messageId":"msg-batch-ref","retry":false,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{queued}");
    assert_eq!(queued["status"], "pending");
    let (stop, stopping) = watch::channel(false);
    let worker = getrich_server::mail_translation::start(&state, stopping).unwrap();
    tokio::time::timeout(Duration::from_secs(6), batch_started.notified())
        .await
        .expect("first batch began");
    let (revision, mut cfg) = store
        .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
        .await
        .unwrap()
        .unwrap();
    cfg.enabled = false;
    store
        .write(Provider::GoogleTranslate, Some(revision), &cfg)
        .await
        .unwrap()
        .unwrap();
    batch_release.notify_one();
    let failed = wait_for(
        &app,
        &batch_url,
        cookie,
        "failed",
        Some("integration_disabled"),
    )
    .await;
    assert!(
        failed["translatedText"].is_null(),
        "partial result must not be published"
    );
    stop.send(true).unwrap();
    worker.await.unwrap();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        before + 2,
        "second batch must not start after disable"
    );
    mock_server.abort();
}
