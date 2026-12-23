use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    routing::post,
};
use chrono::Utc;
use getrich_core::contracts::{IntegrationCallbackState, NylasRegion};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{
    integration_settings::{IntegrationSettingsStore, Provider},
    mail_archive::MailArchiveStore,
    mail_translation::MailTranslationStore,
    pool::open_url_pool,
};
use getrich_integrations::nylas::NylasClient;
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    integration_settings::{
        IntegrationAdministration, SavedGoogleTranslateSettings, SavedNylasSettings,
    },
    routes::build_router,
    state::{
        AppState, HandleEntry, HandleStore, NylasRuntime, PersistedNylasRuntime, PictureCache,
        build_agent_subsystems,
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
use tokio::sync::{Mutex, watch};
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
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let (status, result) = request(app, "GET", url, cookie, None).await;
            assert_eq!(status, StatusCode::OK, "{result}");
            if result["status"] == state && code.is_none_or(|wanted| result["errorCode"] == wanted)
            {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("worker state did not transition")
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
    let mock_hits = Arc::clone(&hits);
    let mock_limited = Arc::clone(&limited);
    let mock = Router::new().route("/language/translate/v2", post(move |Json(body): Json<Value>| {
        let hits = Arc::clone(&mock_hits);
        let limited = Arc::clone(&mock_limited);
        async move {
            let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
            assert_eq!(body["format"], "text");
            assert_eq!(body["target"], "zh-CN");
            assert_eq!(body["q"][0], "Fresh inbound");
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
    let nylas_settings = SavedNylasSettings {
        enabled: true,
        application_id: "fixture-translate".into(),
        region: NylasRegion::Us,
        api_key: "fixture-not-a-key".into(),
        webhook_secret: None,
        webhook_destination_id: None,
        webhook_enabled: false,
        sync_enabled: false,
        tracking_enabled: true,
        callback_state: IntegrationCallbackState::Unknown,
        callback_checked_url: None,
    };
    store
        .write(Provider::Nylas, None, &nylas_settings)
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
    sqlx::query("SELECT facai.upsert_local_nylas_binding('fixture-translate','us','grant','desk@example.test','google')")
        .execute(&pool).await.unwrap();
    let nylas = Arc::new(NylasRuntime {
        client: NylasClient::new(),
        managed: true,
        sync_available: false,
        tracking_available: false,
        persisted: Some(PersistedNylasRuntime {
            pool: pool.clone(),
            settings: admin.nylas.subscribe(),
            api_origin_override: Some(mock_origin),
        }),
        archive: Some(archive.clone()),
        local_json_path: Default::default(),
        draft: Mutex::default(),
        authorization: Mutex::default(),
        op_lock: Mutex::default(),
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
        http_client: reqwest::Client::new(),
        nylas: Some(Arc::clone(&nylas)),
        push: None,
        notifications: None,
        tasks: None,
        integrations: Some(admin),
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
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
    archive.write_message(
        "fixture-translate","us","grant",Some("desk@example.test"),
        &json!({"id":"new","thread_id":"thread","body":"<p>Fresh inbound</p><img src='https://private.example.test/hidden'>",
          "date":now.timestamp()+1,"from":[{"email":"sender@example.test"}],"folders":["INBOX"]}),
        now,None,
    ).await.unwrap();
    let account = crypto.stable_id("mail-account", &["fixture-translate", "grant"]);
    let scope = nylas.opaque_handle(&["scope", "fixture-translate", "grant"]);
    nylas
        .keep_handle(
            "thread-ref".to_owned(),
            HandleEntry::Thread {
                scope: scope.clone(),
                provider_id: "thread".into(),
                expires_ms: Utc::now().timestamp_millis() + 60_000,
            },
        )
        .await;
    nylas
        .keep_handle(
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
    assert_eq!(
        wait_for(&app, &message_url, cookie, "ready", None).await["translatedText"],
        r#"{"nodes":[{"id":"n0","text":"译文 1"}],"v":2}"#
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    limited.store(true, Ordering::SeqCst);
    let (status, _) = request(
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
    mock_server.abort();
}
