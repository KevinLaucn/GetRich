use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::crypto::CredentialCrypto;
use getrich_core::webdav_contracts::{
    WebDavActivityOutcome, WebDavCredentialStatus, WebDavPermission, generate_webdav_app_password,
    hash_webdav_app_password, verify_webdav_app_password,
};
use getrich_db::integration_settings::IntegrationSettingsStore;
use getrich_db::pool::open_url_pool;
use getrich_db::webdav::{NewWebDavActivity, WebDavAuthOutcome, WebDavStore};
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    integration_settings::IntegrationAdministration,
    r2_storage::SharedR2Config,
    routes::build_router,
    state::{AppState, build_agent_subsystems},
    webdav_dav::WebDavRuntime,
    webdav_storage::R2WebDavBackend,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;
use tower::ServiceExt;
use uuid::Uuid;

const HOST: &str = "desk.example.test";
const ORIGIN: &str = "https://desk.example.test";
const ADMIN: &str = "admin@example.test";
const ADMIN_PASSWORD: &str = "correct-horse-battery-staple";
const CREDENTIALS: &str = "/api/account/webdav/credentials";

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn webdav_postgres_migration_settings_credentials_and_activity_logs() {
    let db_url = std::env::var("GETRICH_WEBDAV_TEST_DB_URL")
        .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL"))
        .expect("GETRICH_WEBDAV_TEST_DB_URL or GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&db_url, 5).await.expect("open fixture pool");
    let store = WebDavStore::new(pool.clone());
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();

    // 1. Default settings start disabled with empty revision and 1 GiB default quota.
    let initial = store.read_settings().await.expect("read initial settings");
    assert!(!initial.enabled);
    assert!(initial.revision.is_none());
    assert_eq!(initial.active_credential_count, 0);

    // 2. CAS write enables WebDAV and detects stale revision conflicts.
    let rev1 = store
        .write_settings(initial.revision, true, "admin@example.test")
        .await
        .expect("insert initial settings")
        .expect("revision returned on insert");
    let stale_attempt = store
        .write_settings(None, false, "admin@example.test")
        .await
        .expect("stale CAS write completes");
    assert!(stale_attempt.is_none(), "stale revision must conflict");

    // 3. Create app credential and verify password_verifier is hashed (never plaintext).
    let (cred, app_password) = store
        .create_credential(
            "admin@example.test",
            "Tampermonkey",
            None,
            "/Tampermonkey",
            WebDavPermission::Readwrite,
            &crypto,
        )
        .await
        .expect("create webdav credential");
    assert_eq!(cred.root_path, "/Tampermonkey");
    assert_eq!(cred.permission, WebDavPermission::Readwrite);
    assert_eq!(cred.status, WebDavCredentialStatus::Active);
    assert_eq!(cred.generation, 1);

    let stored_verifier: String =
        sqlx::query_scalar("SELECT password_verifier FROM facai.webdav_credentials WHERE id = $1")
            .bind(cred.id)
            .fetch_one(&pool)
            .await
            .expect("query stored verifier");
    assert!(stored_verifier.starts_with("v1:"));
    assert!(!stored_verifier.contains(&app_password));

    // 4. Authenticate succeeds when enabled and rejects wrong password.
    match store
        .authenticate_basic(&cred.username, &app_password)
        .await
        .expect("authenticate valid")
    {
        WebDavAuthOutcome::Authenticated(auth) => {
            assert_eq!(auth.id, cred.id);
            assert_eq!(auth.root_path, "/Tampermonkey");
            assert_eq!(auth.generation, 1);
        }
        other => panic!("expected Authenticated, got {other:?}"),
    }
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, "wrong-password-123")
            .await
            .expect("authenticate invalid"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));

    // 5. Disabling WebDAV blocks DAV auth while preserving credentials; re-enabling restores auth.
    let rev2 = store
        .write_settings(Some(rev1), false, "admin@example.test")
        .await
        .expect("disable webdav")
        .expect("revision updated");
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("authenticate while disabled"),
        WebDavAuthOutcome::ServiceDisabled { .. }
    ));

    let _rev3 = store
        .write_settings(Some(rev2), true, "admin@example.test")
        .await
        .expect("re-enable webdav")
        .expect("revision updated");
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("authenticate after re-enable"),
        WebDavAuthOutcome::Authenticated(_)
    ));

    // 6. Reset password bumps generation and invalidates old password immediately.
    let (reset_cred, new_password) = store
        .reset_credential_password(cred.id, &crypto)
        .await
        .expect("reset password");
    assert_eq!(reset_cred.generation, 2);
    assert!(new_password != app_password);
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("old password rejected"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &new_password)
            .await
            .expect("new password accepted"),
        WebDavAuthOutcome::Authenticated(_)
    ));

    // 7. Record activity, verify cursor pagination, and run retention prune function.
    for i in 0..3 {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: initial.workspace_id,
                credential_id: Some(cred.id),
                app_name: &cred.app_name,
                method: "PUT",
                request_path: &format!("/Tampermonkey/script-{i}.json"),
                status_code: 201,
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: Some(256),
            })
            .await;
    }
    let page1 = store
        .list_activities(Some(2), None)
        .await
        .expect("list activity page 1");
    assert_eq!(page1.items.len(), 2);
    assert!(page1.has_more);
    let cursor = page1
        .next_cursor
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .expect("numeric next_cursor");
    let page2 = store
        .list_activities(Some(2), Some(cursor))
        .await
        .expect("list activity page 2");
    assert_eq!(page2.items.len(), 1);
    assert!(!page2.has_more);

    sqlx::query("SELECT facai.prune_webdav_activity_logs($1)")
        .bind(initial.workspace_id)
        .execute(&pool)
        .await
        .expect("invoke prune_webdav_activity_logs");
    let after_prune = store
        .list_activities(Some(10), None)
        .await
        .expect("list activities after prune");
    assert_eq!(after_prune.items.len(), 3);

    // 8. Revoking credential takes effect immediately.
    let revoked = store
        .revoke_credential(cred.id)
        .await
        .expect("revoke credential");
    assert_eq!(revoked.status, WebDavCredentialStatus::Revoked);
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &new_password)
            .await
            .expect("revoked password rejected"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));

    // Run after the activity pagination assertions because real DAV requests also log activity.
    // An empty local bucket has no marker for the virtual root (Depth: 0).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let bucket = tokio::spawn(async move {
        let empty = Router::new().fallback(|| async { StatusCode::NOT_FOUND });
        axum::serve(listener, empty).await.unwrap();
    });
    let client = DavClient::new(&pool, &crypto, &endpoint).await;
    check_password_lifecycle(&client, &pool).await;
    let client = DavClient::new(&pool, &crypto, &endpoint).await;
    check_verifier_only_credential(&client, &pool, initial.workspace_id).await;
    bucket.abort();
}

struct DavClient {
    app: Router,
    cookie: Option<String>,
}

impl DavClient {
    async fn new(pool: &PgPool, crypto: &CredentialCrypto, endpoint: &str) -> Self {
        const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
        let config = AppConfig {
            runtime: RuntimeMode::Docker,
            mail_provider: MailProviderMode::None,
            dev_mode: false,
            port: 4180,
            public_port: 443,
            public_origin: ORIGIN.into(),
            allowed_hosts: vec![HOST.into()],
            admin_email: Some(ADMIN.into()),
            admin_verifier: Some(VERIFIER.into()),
            production_admin: true,
            local_mail_sync: false,
            frankfurter_defaults: None,
            web_push_enabled: false,
            web_push_vapid_file: String::new(),
            mail_pixel_origin: None,
            app_data_dir: std::env::temp_dir().join(Uuid::new_v4().to_string()),
            dist_dir: Default::default(),
        };
        let sessions = Arc::new(AccountSessionStore::new(
            config.admin_verifier.clone(),
            config.admin_email.clone(),
            true,
            config.public_port,
        ));
        let (token, _) = sessions
            .authenticate(ADMIN, ADMIN_PASSWORD, None)
            .await
            .unwrap();
        let session = sessions.cookie_header(&token, 600);
        let admin = IntegrationAdministration::new(
            IntegrationSettingsStore::new(pool.clone(), crypto.clone()),
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let backend = R2WebDavBackend::new(SharedR2Config {
            bucket: "test".into(),
            endpoint: endpoint.into(),
            region: "auto".into(),
            access_key_id: "test".into(),
            secret_access_key: "test".into(),
            request_timeout: Duration::from_secs(3),
        });
        let (codex, codex_enabled, agent_runtime) =
            build_agent_subsystems(&config.app_data_dir, false);
        let state = AppState {
            config,
            crypto: Some(crypto.clone()),
            sessions: Some(sessions),
            prefs_store: None,
            mail_translation: None,
            crm_store: None,
            frankfurter_store: None,
            frankfurter_mem: Mutex::default(),
            http_client: getrich_integrations::http_client_builder().build().unwrap(),
            gmail_client: getrich_integrations::gmail::GmailClient::new(),
            gmail_store: None,
            gmail_token_manager: getrich_server::gmail_auth::GmailTokenManager::new(),
            mail: None,
            push: None,
            notifications: None,
            tasks: None,
            integrations: Some(admin),
            codex,
            codex_enabled,
            agent_runtime,
            agent_store: None,
            infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
            webdav: Arc::new(WebDavRuntime::new(
                Some(WebDavStore::new(pool.clone())),
                Arc::new(backend),
            )),
        };
        Self {
            app: build_router(Arc::new(state)),
            cookie: Some(session.split(';').next().unwrap().to_owned()),
        }
    }

    async fn api(&self, method: &str, path: &str, body: Value, expected: StatusCode) -> Value {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header("sec-fetch-site", "same-origin");
        if let Some(cookie) = &self.cookie {
            request = request.header(header::COOKIE, cookie);
        }
        let request = if body.is_null() {
            request.body(Body::empty())
        } else {
            request
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
        };
        let res = self.app.clone().oneshot(request.unwrap()).await.unwrap();
        assert_eq!(res.status(), expected, "{method} {path}");
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        if !expected.is_success() {
            assert!(payload.get("value").is_none() && payload.get("appPassword").is_none());
        }
        payload
    }

    async fn reveal(&self, id: Uuid, generation: i32, expected: StatusCode) -> Value {
        self.api(
            "POST",
            &format!("{CREDENTIALS}/{id}/reveal-password"),
            json!({"generation": generation, "accountPassword": ADMIN_PASSWORD}),
            expected,
        )
        .await
    }

    async fn propfind(&self, username: &str, password: &str, expected: StatusCode) {
        let basic = STANDARD.encode(format!("{username}:{password}"));
        let request = Request::builder()
            .method("PROPFIND")
            .uri("/dav/")
            .header(header::HOST, HOST)
            .header("depth", "0")
            .header(header::AUTHORIZATION, format!("Basic {basic}"))
            .body(Body::empty())
            .unwrap();
        let res = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(res.status(), expected, "PROPFIND /dav/");
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        if expected == StatusCode::MULTI_STATUS {
            let xml = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
            assert!(String::from_utf8_lossy(&xml).contains("200 OK"));
        }
    }

    async fn reset(&self, id: Uuid) -> String {
        let result = self
            .api(
                "POST",
                &format!("{CREDENTIALS}/{id}/reset-password"),
                Value::Null,
                StatusCode::OK,
            )
            .await;
        assert!(result["credential"]["generation"] == 2);
        assert!(result["credential"]["passwordAvailable"] == true);
        result["appPassword"].as_str().unwrap().to_owned()
    }

    async fn check_listing(&self, id: Uuid, available: bool, secrets: &[&str]) {
        let list = self
            .api("GET", CREDENTIALS, Value::Null, StatusCode::OK)
            .await;
        let text = list.to_string();
        for secret in secrets {
            assert!(!text.contains(secret));
        }
        let item = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.to_string())
            .unwrap();
        assert!(item["generation"] == 1);
        assert!(item["passwordAvailable"] == available);
        assert!(item.get("appPassword").is_none());
        assert!(item.get("passwordVerifier").is_none());
        assert!(item.get("encryptedAppPassword").is_none());
    }
}

async fn password_fields(pool: &PgPool, id: Uuid) -> (String, Option<String>, i32) {
    sqlx::query_as(
        "SELECT password_verifier, encrypted_app_password, generation
         FROM facai.webdav_credentials WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn check_password_lifecycle(client: &DavClient, pool: &PgPool) {
    let created = client
        .api(
            "POST",
            CREDENTIALS,
            json!({
                "appName": "ScriptCat", "username": "scriptcat", "rootPath": "/",
                "permission": "readwrite", "createDirectory": false
            }),
            StatusCode::CREATED,
        )
        .await;
    let credential = &created["credential"];
    let id = Uuid::parse_str(credential["id"].as_str().unwrap()).unwrap();
    let username = credential["username"].as_str().unwrap();
    let password = created["appPassword"].as_str().unwrap();
    assert!(credential["generation"] == 1 && credential["passwordAvailable"] == true);
    client
        .propfind(username, password, StatusCode::MULTI_STATUS)
        .await;

    let original = password_fields(pool, id).await;
    let sealed = original.1.as_deref().unwrap();
    assert!(verify_webdav_app_password(
        &id.to_string(),
        password,
        &original.0
    ));
    assert!(sealed.starts_with("v1.") && !sealed.contains(password));
    assert!(!original.0.contains(password));
    assert_eq!(original.2, 1);
    client
        .check_listing(id, true, &[password, &original.0, sealed])
        .await;

    let anonymous = DavClient {
        app: client.app.clone(),
        cookie: None,
    };
    anonymous.reveal(id, 1, StatusCode::UNAUTHORIZED).await;
    for body in [
        json!({"generation": 1}),
        json!({"generation": 1, "accountPassword": "incorrect"}),
    ] {
        client
            .api(
                "POST",
                &format!("{CREDENTIALS}/{id}/reveal-password"),
                body,
                StatusCode::FORBIDDEN,
            )
            .await;
    }
    for _ in 0..2 {
        let released = client.reveal(id, 1, StatusCode::OK).await;
        assert!(released["value"] == password);
        assert!(password_fields(pool, id).await == original);
        client
            .propfind(username, password, StatusCode::MULTI_STATUS)
            .await;
    }

    let new_password = reset_during_reveal(client, pool, id).await;
    assert!(new_password != password);
    let (verifier, ciphertext, generation) = password_fields(pool, id).await;
    assert_eq!(generation, 2);
    assert!(verifier != original.0 && ciphertext != original.1);
    assert!(verify_webdav_app_password(
        &id.to_string(),
        &new_password,
        &verifier
    ));
    assert!(ciphertext.unwrap().starts_with("v1."));
    client
        .propfind(username, password, StatusCode::UNAUTHORIZED)
        .await;
    client
        .propfind(username, &new_password, StatusCode::MULTI_STATUS)
        .await;
    assert!(client.reveal(id, 2, StatusCode::OK).await["value"] == new_password);

    let revoked = client
        .api(
            "POST",
            &format!("{CREDENTIALS}/{id}/revoke"),
            Value::Null,
            StatusCode::OK,
        )
        .await;
    assert!(revoked["generation"] == 3 && revoked["passwordAvailable"] == false);
    assert!(password_fields(pool, id).await.1.is_none());
    let denied = client.reveal(id, 3, StatusCode::CONFLICT).await;
    assert!(denied["error"] == "credential_revoked");
    client
        .propfind(username, &new_password, StatusCode::UNAUTHORIZED)
        .await;

    let audit: Vec<(String, String)> = sqlx::query_as(
        "SELECT credential, outcome FROM facai.credential_access_audit
         WHERE provider = 'webdav' AND revision = $1 ORDER BY id",
    )
    .bind(id)
    .fetch_all(pool)
    .await
    .unwrap();
    let outcomes = audit
        .iter()
        .map(|(field, outcome)| (field.as_str(), outcome.as_str()));
    assert!(outcomes.eq([
        ("app_password:1", "missing_password"),
        ("app_password:1", "verification_failed"),
        ("app_password:1", "released"),
        ("app_password:1", "released"),
        ("app_password:1", "configuration_changed"),
        ("app_password:2", "released"),
        ("app_password:3", "not_revealable"),
    ]));
}

async fn reset_during_reveal(client: &DavClient, pool: &PgPool, id: Uuid) -> String {
    // Pause the request after step-up and wait until PostgreSQL actually sees it
    // queued for this transaction's audit lock. Reset must win before release.
    let mut gate = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('getrich:credential-access-audit', 0))",
    )
    .execute(&mut *gate)
    .await
    .unwrap();
    let reveal = client.reveal(id, 1, StatusCode::CONFLICT);
    let reset = async {
        loop {
            let blocked: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                    SELECT 1 FROM pg_locks
                    WHERE locktype = 'advisory' AND NOT granted
                      AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                )",
            )
            .fetch_one(&mut *gate)
            .await
            .unwrap();
            if blocked {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let password = client.reset(id).await;
        gate.rollback().await.unwrap();
        password
    };
    let (stale, password) = tokio::time::timeout(Duration::from_secs(25), async {
        tokio::join!(reveal, reset)
    })
    .await
    .expect("stale reveal and concurrent reset must finish");
    assert!(stale["error"] == "credential_changed");
    password
}

async fn check_verifier_only_credential(client: &DavClient, pool: &PgPool, workspace_id: Uuid) {
    // Insert using the pre-upgrade columns only, without invoking the new creation path.
    let id = Uuid::new_v4();
    let password = generate_webdav_app_password();
    let verifier = hash_webdav_app_password(&id.to_string(), &password);
    sqlx::query(
        "INSERT INTO facai.webdav_credentials
             (id, workspace_id, owner_email, app_name, username, password_verifier, root_path, permission)
         VALUES ($1, $2, $3, 'Legacy', 'legacy', $4, '/', 'readwrite')",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(ADMIN)
    .bind(&verifier)
    .execute(pool)
    .await
    .unwrap();
    client
        .check_listing(id, false, &[&password, &verifier])
        .await;
    client
        .propfind("legacy", &password, StatusCode::MULTI_STATUS)
        .await;
    let missing = client.reveal(id, 1, StatusCode::CONFLICT).await;
    assert!(missing["error"] == "password_not_saved");
    assert!(password_fields(pool, id).await == (verifier, None, 1));
    client
        .propfind("legacy", &password, StatusCode::MULTI_STATUS)
        .await;

    let reset = client.reset(id).await;
    client
        .propfind("legacy", &password, StatusCode::UNAUTHORIZED)
        .await;
    client
        .propfind("legacy", &reset, StatusCode::MULTI_STATUS)
        .await;
    assert!(client.reveal(id, 2, StatusCode::OK).await["value"] == reset);
}
