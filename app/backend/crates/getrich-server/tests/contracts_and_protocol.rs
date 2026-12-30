use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use getrich_core::contracts::{
    FrankfurterUpdateRequest, LoginRequest, MailPreferencesPatch, MailSendRequest,
};
use getrich_server::auth::AccountSessionStore;
use getrich_server::config::{AppConfig, MailProviderMode, RuntimeMode};
use getrich_server::openapi::build_openapi;
use getrich_server::routes::build_router;
use getrich_server::state::AppState;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use tower::ServiceExt;

#[path = "support/notification_delivery.rs"]
mod notification_delivery;

fn test_state(dist_dir: PathBuf) -> Arc<AppState> {
    let config = AppConfig {
        runtime: RuntimeMode::Host,
        mail_provider: MailProviderMode::None,
        dev_mode: false,
        port: 4180,
        public_port: 4180,
        public_origin: "http://127.0.0.1:4180".to_string(),
        allowed_hosts: vec!["127.0.0.1:4180".to_string(), "localhost:4180".to_string()],
        admin_email: Some("admin@getrich.example".to_string()),
        // scrypt verifier for ("admin@getrich.example", "correct-horse-battery")
        admin_verifier: Some("000102030405060708090a0b0c0d0e0f:".to_string() + &"0".repeat(64)),
        production_admin: false,
        local_mail_sync: false,
        frankfurter_defaults: None,
        web_push_enabled: false,
        web_push_vapid_file: String::new(),
        mail_pixel_origin: None,
        app_data_dir: std::env::temp_dir().join("getrich-test-data"),
        dist_dir,
    };
    let sessions = Arc::new(AccountSessionStore::new(
        config.admin_verifier.clone(),
        config.admin_email.clone(),
        false,
        config.public_port,
    ));
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, true);
    Arc::new(AppState {
        config,
        crypto: None,
        sessions: Some(sessions),
        prefs_store: None,
        mail_translation: None,
        crm_store: None,
        frankfurter_store: None,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: getrich_integrations::http_client_builder().build().unwrap(),
        gmail_client: getrich_integrations::gmail::GmailClient::new(),
        gmail_store: None,
        gmail_token_manager: getrich_server::gmail_auth::GmailTokenManager::new(),
        mail: None,
        push: None,
        notifications: None,
        tasks: None,
        integrations: None,
        codex,
        codex_enabled,
        agent_runtime,
        agent_store: None,
        infra: Arc::new(getrich_infra::InfraRuntime::disabled()),
        webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
    })
}

#[test]
fn openapi_covers_registered_contract_routes_and_social_inbox_operations() {
    let doc = build_openapi();
    let mut operations = HashSet::new();
    for path_item in doc.paths.paths.values() {
        for op in [
            path_item.get.as_ref(),
            path_item.post.as_ref(),
            path_item.patch.as_ref(),
            path_item.put.as_ref(),
            path_item.delete.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            let id = op.operation_id.as_deref().expect("operation ID");
            assert!(operations.insert(id), "duplicate operation ID {id}");
        }
    }
    assert!(operations.contains("tasksList"));
    assert!(operations.contains("tasksSummary"));
    assert!(operations.contains("tasksCreate"));
    assert!(operations.contains("tasksUpsertReminder"));
    assert!(operations.contains("codexStatus"));
    assert!(operations.contains("agentRunsStream"));
    assert!(operations.contains("agentRunsCancel"));
    assert!(operations.contains("desktopSessionRefresh"));
    assert!(operations.contains("systemCapabilities"));
    assert!(operations.contains("mailDesktopSync"));
    for (path, method, name) in [
        (
            "/api/account/integrations/lifecycle",
            "GET",
            "integrationLifecycleList",
        ),
        (
            "/api/account/integrations/{provider}/enabled",
            "PATCH",
            "integrationSetEnabled",
        ),
        (
            "/api/account/integrations/credentials/reveal",
            "POST",
            "integrationCredentialReveal",
        ),
        (
            "/api/account/chat/inbox/configuration",
            "GET",
            "socialInboxConfigurationRead",
        ),
        (
            "/api/account/chat/inbox/configuration",
            "PUT",
            "socialInboxConfigurationUpdate",
        ),
        (
            "/api/account/chat/inbox/configuration/channel",
            "PATCH",
            "socialInboxChannelUpdate",
        ),
        ("/api/account/chat/inbox", "GET", "socialInboxRead"),
        (
            "/api/account/chat/inbox/messages",
            "POST",
            "socialInboxMessagesRead",
        ),
        ("/api/account/chat/inbox/reply", "POST", "socialInboxReply"),
        (
            "/api/account/chat/connections/send-intent",
            "POST",
            "postConnectionSendIntent",
        ),
        (
            "/api/account/chat/connections/send-intent/resolve",
            "POST",
            "postConnectionResolveSendIntent",
        ),
        (
            "/api/account/chat/inbox/webhook-status",
            "GET",
            "socialInboxWebhookStatusRead",
        ),
    ] {
        let item = &doc.paths.paths[path];
        let operation = match method {
            "GET" => item.get.as_ref(),
            "POST" => item.post.as_ref(),
            "PUT" => item.put.as_ref(),
            "PATCH" => item.patch.as_ref(),
            _ => unreachable!(),
        };
        assert_eq!(
            operation.and_then(|op| op.operation_id.as_deref()),
            Some(name)
        );
    }
    let messages = &doc.paths.paths["/api/public/website-chat/messages"];
    let heartbeat = &doc.paths.paths["/api/public/website-chat/heartbeat"];
    for op in [&messages.get, &messages.post, &heartbeat.post] {
        let op = serde_json::to_value(op.as_ref().expect("guest route operation")).unwrap();
        assert!(
            op["parameters"]
                .as_array()
                .unwrap()
                .iter()
                .any(|parameter| {
                    parameter["name"] == "X-Visitor-Token"
                        && parameter["in"] == "header"
                        && parameter["required"] == true
                }),
            "guest session header must be required: {op}"
        );
    }
    assert!(!doc.paths.paths.contains_key("/webhooks/zernio"));
    assert!(
        !doc.paths
            .paths
            .contains_key("/api/account/integrations/nylas/configuration")
    );
    let gmail_cfg = &doc.paths.paths["/api/integrations/gmail"];
    assert!(gmail_cfg.get.is_some());
    assert!(gmail_cfg.put.is_some());
    assert!(
        doc.paths.paths["/api/integrations/gmail/test"]
            .post
            .is_some()
    );
    let zernio_cfg = &doc.paths.paths["/api/account/integrations/zernio/configuration"];
    assert!(zernio_cfg.get.is_some());
    assert!(zernio_cfg.put.is_some());
    assert!(
        doc.paths.paths["/api/account/integrations/zernio/test"]
            .post
            .is_some()
    );
}

#[test]
fn contact_panel_filters_are_query_parameters_in_the_generated_sdk() {
    let doc = serde_json::to_value(build_openapi()).unwrap();
    for (path, required) in [
        ("/api/account/crm/mail/threads", ["email", "threadId"]),
        ("/api/account/crm/identities/lookup", ["channel", "value"]),
    ] {
        let fields = doc["paths"][path]["get"]["parameters"].as_array().unwrap();
        assert_eq!(fields.len(), 4);
        for param in fields {
            assert_eq!(param["in"], "query", "{path} {param}");
            let name = param["name"].as_str().unwrap();
            assert_eq!(param["required"], required.contains(&name), "{path} {name}");
        }
    }
}

#[test]
fn crm_download_and_website_messages_match_the_registered_transport() {
    let doc = serde_json::to_value(build_openapi()).unwrap();
    let download = &doc["paths"]["/api/account/crm/files/{id}/content"]["get"];
    assert_eq!(download["operationId"], "crmDownloadFile");
    assert_eq!(download["parameters"][0]["name"], "id");
    assert_eq!(download["parameters"][0]["in"], "path");
    assert_eq!(download["parameters"][0]["required"], true);
    assert!(download["responses"]["200"]["content"]["application/octet-stream"].is_object());
    assert!(download["responses"]["200"]["headers"]["Content-Disposition"].is_object());
    for status in ["400", "401", "403", "404", "409", "500", "503"] {
        assert!(
            download["responses"][status]["content"]["application/json"].is_object(),
            "CRM download must document its JSON error body for {status}"
        );
    }
    let messages = &doc["paths"]["/api/public/website-chat/messages"]["get"];
    for name in ["cursor", "limit"] {
        let parameter = messages["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|parameter| parameter["name"] == name)
            .expect("website messages pagination parameter");
        assert_eq!(parameter["in"], "query", "{name} is not a path placeholder");
        assert_ne!(parameter["required"], true, "{name} is optional");
    }
    let upload = &doc["paths"]["/api/mail/drafts/attachments"]["post"]["requestBody"]["content"]["application/octet-stream"]
        ["schema"];
    assert_eq!(upload["type"], "string");
    assert_eq!(upload["format"], "binary");
    for path in [
        "/api/account/logout",
        "/api/mail/sync-retry",
        "/api/mail/resync",
    ] {
        assert_ne!(
            doc["paths"][path]["post"]["requestBody"]["required"], true,
            "{path} accepts an omitted body"
        );
    }
    let sse = &doc["paths"]["/api/account/mail-push/foreground"]["get"]["responses"]["200"]["content"]
        ["text/event-stream"]["schema"];
    assert_eq!(
        sse["$ref"],
        "#/components/schemas/ForegroundNotificationItem"
    );
    let events = &doc["components"]["schemas"]["ForegroundNotificationItem"]["oneOf"];
    let events = events
        .as_array()
        .expect("untagged foreground payload union");
    for name in ["ForegroundMailEvent", "WorkspaceNotificationEvent"] {
        assert!(
            events
                .iter()
                .any(|event| event["$ref"] == format!("#/components/schemas/{name}")),
            "foreground stream must declare {name}"
        );
    }
}

#[test]
fn dto_deserialization_rejects_unknown_fields_and_invalid_values() {
    // Unknown field must be rejected
    let bad_login = serde_json::from_str::<LoginRequest>(
        r#"{"email":"a@b.com","password":"secret","extra":true}"#,
    );
    assert!(bad_login.is_err());

    // Invalid undo send seconds must fail validation
    let bad_patch = serde_json::from_str::<MailPreferencesPatch>(r#"{"mailUndoSendSeconds":7}"#);
    assert!(bad_patch.is_ok());
    assert!(!bad_patch.unwrap().is_valid());

    // Invalid Frankfurter base currency must fail validation
    let bad_fx = serde_json::from_str::<FrankfurterUpdateRequest>(r#"{"baseCurrency":"usd"}"#);
    assert!(bad_fx.is_ok());
    assert!(!bad_fx.unwrap().is_valid());

    // Empty send request must fail deserialization or validation
    let empty_send = serde_json::from_str::<MailSendRequest>(r#"{"to":[]}"#);
    assert!(empty_send.is_err());
    let empty_recipients = serde_json::from_str::<MailSendRequest>(
        r#"{"kind":"new","subject":"Hi","body":"<p>x</p>","requestKey":"rk-1","to":[]}"#,
    );
    assert!(empty_recipients.is_ok());
    assert!(!empty_recipients.unwrap().is_valid());

    for (kind, include_target, valid) in [
        ("new", true, false),
        ("forward", true, false),
        ("reply", false, false),
        ("reply", true, true),
    ] {
        let mut input = serde_json::json!({
            "kind": kind, "subject": "Hi", "body": "Test", "requestKey": "fixture",
            "to": [{"email": "fixture@example.test"}], "archiveAfterSend": true,
        });
        if include_target {
            input["thread"] = serde_json::json!("00000000-0000-4000-8000-000000000040");
            input["message"] = serde_json::json!("a".repeat(64));
        }
        let send: MailSendRequest = serde_json::from_value(input).unwrap();
        assert_eq!(send.is_valid(), valid);
    }

    // Field omission vs explicit null, boolean false vs string "false", empty PATCH
    let empty_patch = serde_json::from_str::<MailPreferencesPatch>(r#"{}"#).unwrap();
    assert!(
        !empty_patch.is_valid(),
        "PATCH with no fields must be rejected"
    );

    let null_bool_patch =
        serde_json::from_str::<MailPreferencesPatch>(r#"{"mailRemoteImagesEnabled":null}"#);
    assert!(
        null_bool_patch.is_err(),
        "explicit null for non-nullable boolean must fail"
    );

    let string_false_patch =
        serde_json::from_str::<MailPreferencesPatch>(r#"{"mailRemoteImagesEnabled":"false"}"#);
    assert!(
        string_false_patch.is_err(),
        "string \"false\" must not coerce to boolean false"
    );

    let valid_false_patch =
        serde_json::from_str::<MailPreferencesPatch>(r#"{"mailRemoteImagesEnabled":false}"#)
            .unwrap();
    assert!(valid_false_patch.is_valid());
    assert_eq!(valid_false_patch.mail_remote_images_enabled, Some(false));
    assert_eq!(valid_false_patch.mail_open_tracking_enabled, None);
}

#[tokio::test]
async fn router_enforces_auth_spa_csp_and_protocol_boundaries() {
    let dist_dir = std::env::temp_dir().join(format!("getrich-dist-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dist_dir).unwrap();
    std::fs::write(
        dist_dir.join("index.html"),
        "<!doctype html><html><body>OK</body></html>",
    )
    .unwrap();

    std::fs::create_dir_all(dist_dir.join("assets")).unwrap();
    for name in [
        "bitwarden_wasm_internal_bg-ABCDEFGH.wasm",
        "unknown-ABCDEFGH.wasm",
    ] {
        std::fs::write(dist_dir.join("assets").join(name), b"\0asm").unwrap();
    }
    for name in ["native-worker-ABCDEFGH.js", "other-worker-ABCDEFGH.js"] {
        std::fs::write(dist_dir.join("assets").join(name), "self.onmessage=()=>{};").unwrap();
    }

    let app = build_router(test_state(dist_dir.clone()));

    // Crawlers and signed-out users must get the actual document without a session or SPA.
    for (path, filename) in [
        ("/privacy", "privacy.html"),
        ("/terms", "terms.html"),
        ("/data-deletion", "data-deletion.html"),
    ] {
        std::fs::write(dist_dir.join(filename), filename).unwrap();
        for method in ["GET", "HEAD"] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header(header::HOST, "127.0.0.1:4180")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()[header::CONTENT_TYPE],
                "text/html; charset=utf-8"
            );
            assert_eq!(
                res.headers()[header::CACHE_CONTROL],
                "no-cache, must-revalidate"
            );
            assert!(res.headers().contains_key("content-security-policy"));
            assert!(!res.headers().contains_key(header::SET_COOKIE));
            let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
            let expected = if method == "GET" { filename } else { "" };
            assert_eq!(bytes.as_ref(), expected.as_bytes());
        }
    }

    // 1. SPA deep link serves index.html with CSP & X-Frame-Options
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/app/mail")
                .header(header::HOST, "127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let csp = res.headers()["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("img-src 'self' data: blob: https:;"));
    assert!(csp.contains("media-src 'self' blob:;"));
    assert!(csp.contains("script-src 'self';"));
    assert_eq!(
        res.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    for (path, expected) in [
        ("/app/tools/shipping-rates", StatusCode::OK),
        ("/app/tools/webdav", StatusCode::OK),
        ("/app/webdav", StatusCode::NOT_FOUND),
        ("/app/tools/unknown", StatusCode::NOT_FOUND),
    ] {
        let page = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:4180")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(page.status(), expected, "{path}");
    }

    for (path, expected, wasm_eval) in [
        (
            "/assets/bitwarden_wasm_internal_bg-ABCDEFGH.wasm",
            StatusCode::OK,
            false,
        ),
        (
            "/assets/unknown-ABCDEFGH.wasm",
            StatusCode::NOT_FOUND,
            false,
        ),
        ("/assets/native-worker-ABCDEFGH.js", StatusCode::OK, true),
        ("/assets/other-worker-ABCDEFGH.js", StatusCode::OK, false),
    ] {
        let asset = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:4180")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asset.status(), expected, "{path}");
        if expected == StatusCode::OK {
            assert_eq!(
                asset.headers()["content-security-policy"]
                    .to_str()
                    .unwrap()
                    .contains("'wasm-unsafe-eval'"),
                wasm_eval,
                "{path}"
            );
            if path.ends_with(".wasm") {
                assert_eq!(asset.headers()["content-type"], "application/wasm");
                assert!(
                    asset.headers()["cache-control"]
                        .to_str()
                        .unwrap()
                        .contains("immutable")
                );
            }
        }
    }

    // 2. Unknown /api path returns 404 JSON, never SPA HTML
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/does-not-exist")
                .header(header::HOST, "127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // 3. Disabled mail routes & removed Nylas routes return 404; unauthenticated push route returns 401
    for uri in [
        "/api/mail/attachment?account=a&thread=t&message=m&attachment=att",
        "/api/mail/raw-message?account=a&thread=t&message=m",
        "/api/integrations/nylas/mail/accounts",
        "/api/integrations/nylas/callback?code=abc&state=bad-state",
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header(header::HOST, "127.0.0.1:4180")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::NOT_FOUND,
            "expected 404 for disabled mail route {uri}"
        );
    }
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/account/integrations/frankfurter")
                .header(header::HOST, "127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/account/mail-push/test")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/account/mail-preferences")
                .header(header::HOST, "127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Removed provider OAuth routes stay unavailable (404), even with callback parameters.
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/integrations/nylas/callback?code=abc&state=bad-state")
                .header(header::HOST, "127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // 5. Login rejects unknown JSON field with 400
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/account/login")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"email":"a@b.com","password":"p","extra":1}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let body = to_bytes(res.into_body(), 4096).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("invalid_request"));

    let _ = std::fs::remove_dir_all(&dist_dir);
}

#[tokio::test]
async fn frankfurter_checks_all_requested_pairs_using_current_adapter() {
    use axum::{Json, Router, extract::Query, routing::get};
    use getrich_core::contracts::FrankfurterTestState;
    use getrich_integrations::frankfurter::{build_no_redirect_client, verify_frankfurter_rates};
    use serde_json::json;
    use std::collections::HashMap;

    let fake = Router::new().route(
        "/rates",
        get(|Query(q): Query<HashMap<String, String>>| async move {
            assert_eq!(q["base"], "CNY");
            match q["quotes"].as_str() {
                "USD,EUR" => Json(json!([
                    {"base":"CNY", "quote":"USD", "rate":0.138, "date":"2026-12-14"},
                    {"base":"USD", "quote":"EUR", "rate":0.92, "date":"2026-12-14"}
                ])),
                "USD" => Json(json!([
                    {"base":"CNY", "quote":"USD", "rate":0.13, "date":"2026-12-13"},
                    {"base":"CNY", "quote":"USD", "rate":0.138, "date":"2026-12-14"}
                ])),
                "JPY" => Json(json!([])),
                _ => panic!("unexpected quote list"),
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, fake).await.unwrap() });
    let client = build_no_redirect_client();
    let partial = verify_frankfurter_rates(
        &client,
        Some(&url),
        "CNY",
        &["CNY".into(), "USD".into(), "USD".into(), "EUR".into()],
    )
    .await;
    assert!(matches!(partial.state, FrankfurterTestState::Error));
    assert_eq!(partial.sample_rates.len(), 1);
    assert!(partial.message.contains("EUR"));

    let complete = verify_frankfurter_rates(&client, Some(&url), "CNY", &["USD".into()]).await;
    assert!(matches!(complete.state, FrankfurterTestState::Healthy));
    assert_eq!(complete.sample_date, "2026-12-14");

    let empty = verify_frankfurter_rates(&client, Some(&url), "CNY", &["JPY".into()]).await;
    assert!(matches!(empty.state, FrankfurterTestState::Error));
    assert!(empty.sample_rates.is_empty());
    task.abort();
}

#[tokio::test]
async fn gmail_disabled_blocks_mail_mutations_and_makes_zero_upstream_calls() {
    use axum::{Router, routing::any};
    use getrich_db::integration_settings::IntegrationSettingsStore;
    use getrich_server::integration_settings::{IntegrationAdministration, SavedGmailSettings};
    use getrich_server::state::MailRuntime;
    use sqlx::postgres::PgPoolOptions;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::{Mutex, watch};

    let upstream_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&upstream_hits);
    let mock_gmail = Router::new().fallback(any(move || {
        let hits = Arc::clone(&hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            StatusCode::OK
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _mock_origin = format!("http://{}", listener.local_addr().unwrap());
    let mock_task = tokio::spawn(async move { axum::serve(listener, mock_gmail).await.unwrap() });

    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://unused@127.0.0.1/unused")
        .unwrap();
    let crypto = getrich_core::crypto::CredentialCrypto::from_encoded(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    )
    .unwrap();
    let disabled_settings = SavedGmailSettings {
        enabled: false,
        client_id: "fixture-app".into(),
        client_secret: "fixture-secret".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: false,
        tracking_enabled: true,
    };
    let (tx, _rx) = watch::channel(Some(disabled_settings));
    let mail_runtime = Arc::new(MailRuntime {
        archive: None,
        handles: Default::default(),
        handle_secret: [7; 32],
        picture_cache: Default::default(),
    });
    let admin = IntegrationAdministration {
        chat_media: None,
        store: IntegrationSettingsStore::new(pool, crypto.clone()),
        vaultwarden_origin: watch::channel(None).0,
        vaultwarden_write: Mutex::default(),
        vaultwarden_unlock: Mutex::default(),
        gmail: tx,
        gmail_write: Default::default(),
        zernio_write: Mutex::default(),
        meta_write: Mutex::default(),
        codex_write: Mutex::default(),
        google_translate_write: Mutex::default(),
        amazon_sp_write: Mutex::default(),
        amazon_ads_write: Mutex::default(),
        amazon_ads_refresh_flight: Default::default(),
        etsy_write: Mutex::default(),
        etsy_refresh_flight: Default::default(),
        medusa_write: Mutex::default(),
        fedex_write: Mutex::default(),
        ups_write: Mutex::default(),
        yuntu_write: Mutex::default(),
        shipping_token_cache: Default::default(),
        shipping_quote_snapshots: Default::default(),
        shipping_quote_slots: tokio::sync::Semaphore::new(2),
        gmail_origin_override: None,
        zernio_origin_override: None,
        google_translate_origin_override: None,
        amazon_lwa_origin_override: None,
        amazon_sp_origin_override: None,
        amazon_ads_origin_override: None,
        etsy_connect_origin_override: None,
        etsy_api_origin_override: None,
        medusa_origin_override: None,
        fedex_origin_override: None,
        ups_origin_override: None,
        yuntu_origin_override: None,
        tracking_available: false,
        webhook_available: false,
        sync_available: false,
    };

    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    let email = "admin@example.test";
    let sessions = Arc::new(getrich_server::auth::AccountSessionStore::new(
        Some(VERIFIER.into()),
        Some(email.into()),
        false,
        4178,
    ));
    let (token, _) = sessions
        .authenticate(email, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = format!("getrich_session_4178={token}");

    let mut config = AppConfig::from_env().unwrap();
    config.production_admin = false;
    config.allowed_hosts = vec!["127.0.0.1:4178".into()];
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, true);
    let account_id = crypto.stable_id("mail-account", &["gmail", "acc-1"]);
    let app = build_router(Arc::new(AppState {
        config,
        crypto: Some(crypto),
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
        mail: Some(Arc::clone(&mail_runtime)),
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
    }));

    let thread_handle =
        mail_runtime.opaque_handle(&["thread", "fixture-app:google:acc-1", "provider-thread-1"]);
    mail_runtime
        .keep_handle(
            thread_handle.clone(),
            getrich_server::state::HandleEntry::Thread {
                scope: mail_runtime.opaque_handle(&["scope", "fixture-app", "acc-1"]),
                provider_id: "provider-thread-1".into(),
                expires_ms: chrono::Utc::now().timestamp_millis() + 60_000,
            },
        )
        .await;
    let thread_body = serde_json::json!({ "thread": thread_handle }).to_string();
    let unread_body = serde_json::json!({ "thread": thread_handle, "unread": true }).to_string();

    for (method, path, body) in [
        (
            "POST",
            "/api/mail/archive?account=acc-1",
            thread_body.clone(),
        ),
        ("POST", "/api/mail/trash?account=acc-1", thread_body),
        ("POST", "/api/mail/unread?account=acc-1", unread_body),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("host", "127.0.0.1:4178")
                    .header("origin", "http://127.0.0.1:4178")
                    .header("sec-fetch-site", "same-origin")
                    .header("cookie", &cookie)
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CONFLICT, "{method} {path}");
    }

    let detail_path = format!("/api/mail/thread?account={account_id}&thread={thread_handle}");
    let thumbnail = format!(
        "/api/mail/attachment?account={account_id}&thread={thread_handle}&message={thread_handle}&attachment={thread_handle}&preview=thumb&maxBytes=8388608"
    );
    for (path, session, expected, code) in [
        (
            thumbnail.clone(),
            "",
            StatusCode::UNAUTHORIZED,
            "login_required",
        ),
        (
            thumbnail,
            cookie.as_str(),
            StatusCode::CONFLICT,
            "integration_disabled",
        ),
        (
            format!("{detail_path}&cache=archive"),
            cookie.as_str(),
            StatusCode::CONFLICT,
            "mail_not_connected",
        ),
        (
            detail_path.clone(),
            cookie.as_str(),
            StatusCode::CONFLICT,
            "mail_not_connected",
        ),
        (
            format!("{detail_path}&cache=archive"),
            "",
            StatusCode::UNAUTHORIZED,
            "login_required",
        ),
        (
            format!("{detail_path}&cache=archive&cursor={thread_handle}"),
            cookie.as_str(),
            StatusCode::BAD_REQUEST,
            "invalid_input",
        ),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header("host", "127.0.0.1:4178")
                    .header("origin", "http://127.0.0.1:4178")
                    .header("sec-fetch-site", "same-origin")
                    .header("cookie", session)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), expected);
        let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains(code));
    }

    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);
    mock_task.abort();
}

#[test]
fn saved_zernio_settings_legacy_compat_and_channel_enablement_isolation() {
    use getrich_core::contracts::{SocialInboxAccount, SocialInboxChannel};
    use getrich_server::integration_settings::{SavedSocialChannelSettings, SavedZernioSettings};

    // 旧版无 channel_settings 字段的 JSON 必须能正常反序列化，并按已有绑定账号推导出默认启用状态
    let legacy_json = serde_json::json!({
        "enabled": true,
        "api_key": "zernio_test_key_1234567890",
        "inbox_accounts": [
            { "id": "ig_1", "channel": "instagram", "label": "IG Main" }
        ]
    });
    let mut settings: SavedZernioSettings = serde_json::from_value(legacy_json).unwrap();
    assert!(settings.configured_channel_enabled(SocialInboxChannel::Instagram));
    assert!(!settings.configured_channel_enabled(SocialInboxChannel::Whatsapp));
    assert!(!settings.configured_channel_enabled(SocialInboxChannel::Facebook));
    assert_eq!(settings.active_inbox_accounts().len(), 1);

    // 新增 WhatsApp 账号并显式暂停 Instagram：应保留 ig_1 绑定，只激活 wa_1
    settings.inbox_accounts.push(SocialInboxAccount {
        id: "wa_1".to_owned(),
        channel: SocialInboxChannel::Whatsapp,
        label: "WA Main".to_owned(),
    });
    settings.channel_settings.insert(
        SocialInboxChannel::Instagram,
        SavedSocialChannelSettings { enabled: false },
    );
    settings.channel_settings.insert(
        SocialInboxChannel::Whatsapp,
        SavedSocialChannelSettings { enabled: true },
    );
    assert!(!settings.effective_channel_enabled(SocialInboxChannel::Instagram));
    assert!(settings.effective_channel_enabled(SocialInboxChannel::Whatsapp));
    let active = settings.active_inbox_accounts();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, "wa_1");
    assert_eq!(settings.inbox_accounts.len(), 2);

    // 关闭 Zernio 总开关后，effective 全部为 false，但保留原始 configured 偏好和账号绑定
    settings.enabled = false;
    assert!(!settings.effective_channel_enabled(SocialInboxChannel::Whatsapp));
    assert!(settings.configured_channel_enabled(SocialInboxChannel::Whatsapp));
    assert!(!settings.configured_channel_enabled(SocialInboxChannel::Instagram));
    assert!(settings.active_inbox_accounts().is_empty());

    // 重新开启 Zernio 总开关后，WhatsApp 恢复、Instagram 保持暂停
    settings.enabled = true;
    assert!(settings.effective_channel_enabled(SocialInboxChannel::Whatsapp));
    assert!(!settings.effective_channel_enabled(SocialInboxChannel::Instagram));
    assert_eq!(settings.active_inbox_accounts().len(), 1);
}

#[tokio::test]
async fn notification_delivery_requires_own_session_and_valid_receipt() {
    use getrich_db::notifications::UnifiedNotificationStore;
    use getrich_server::state::{MailForegroundHub, NotificationRuntime};
    use serde_json::json;

    let mut state = test_state(std::env::temp_dir());
    let runtime = Arc::get_mut(&mut state).unwrap();
    let sessions = AccountSessionStore::new(
        Some("0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036".into()),
        Some("admin@example.test".into()),
        false,
        4180,
    );
    let (token, _) = sessions
        .authenticate("admin@example.test", "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = sessions.cookie_header(&token, 600);
    runtime.sessions = Some(Arc::new(sessions));
    runtime.notifications = Some(Arc::new(NotificationRuntime {
        store: UnifiedNotificationStore::new(
            sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://localhost/unused")
                .unwrap(),
        ),
        foreground: Arc::new(MailForegroundHub::new()),
    }));
    let router = build_router(state);
    let origin = "http://127.0.0.1:4180";
    let post = |route: &str, auth: bool, from: &str, body: serde_json::Value| {
        let mut req = Request::post(format!("/api/account/notifications/{route}"))
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::ORIGIN, from)
            .header(header::CONTENT_TYPE, "application/json");
        if auth {
            req = req.header(header::COOKIE, cookie.split(';').next().unwrap());
        }
        router
            .clone()
            .oneshot(req.body(Body::from(body.to_string())).unwrap())
    };
    let unknown = json!({"receipt":uuid::Uuid::new_v4(), "accept":true});
    for route in ["wait", "claim"] {
        assert_eq!(
            post(route, false, origin, json!({}))
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            post(route, true, "https://other.example", json!({}))
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    for invalid in [
        json!({"surface":"foreground","timeZone":"UTC","recipient":"other@example.test"}),
        json!({"surface":"foreground","timeZone":"bad zone"}),
        json!({"surface":"unknown","timeZone":"UTC"}),
    ] {
        assert_eq!(
            post("wait", true, origin, invalid).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }
    let invalid = json!({"receipt":"invalid","accept":true});
    assert_eq!(
        post("claim", true, origin, invalid).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let response = post("claim", true, origin, unknown).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        json!({"accepted":false})
    );
}

#[test]
fn unified_notification_preview_redaction_safe_routing_and_scope() {
    use getrich_core::contracts::{NotificationKind, NotificationTarget};
    use getrich_db::notifications::StoredNotificationEvent;
    use getrich_server::config::AppConfig;
    use getrich_server::notifications::build_event_for_target;
    use getrich_server::state::{notification_subject, push_encryption_workspace};
    use uuid::Uuid;

    let stored_chat = StoredNotificationEvent {
        id: Uuid::new_v4(),
        event_key: "0123456789abcdef0123456789abcdef".to_owned(),
        kind: "chat_message".to_owned(),
        workspace_scope: "production-admin".to_owned(),
        recipient_subject: "production-admin:admin@example.com".to_owned(),
        source_account_id: "acc_ig_1".to_owned(),
        channel: Some("instagram".to_owned()),
        target_type: "chat_conversation".to_owned(),
        target_payload: serde_json::json!({
            "accountId": "acc_ig_1",
            "conversationId": "conv_99",
            "channel": "instagram",
            "externalUrl": "https://evil.example.test/phish"
        }),
        sender_label: Some("Alice".to_owned()),
        title_label: Some("@brand".to_owned()),
        preview_snippet: Some("Secret pricing details".to_owned()),
        created_at: "2026-12-16T12:00:00.000Z".to_owned(),
    };

    // 关闭内容预览时，载荷必须彻底裁剪发件人、标题与正文摘要
    let redacted = build_event_for_target(&stored_chat, false);
    assert_eq!(redacted.kind, NotificationKind::ChatMessage);
    assert!(redacted.preview_redacted);
    assert_eq!(redacted.title, "收到新私信");
    assert_eq!(redacted.subtitle, None);
    assert_eq!(redacted.description, "您有一条新私信。");
    assert_eq!(redacted.path, "/app/chat?conversation=acc_ig_1:conv_99");
    assert!(
        !serde_json::to_string(&redacted)
            .unwrap()
            .contains("Secret pricing")
    );
    assert!(
        !serde_json::to_string(&redacted)
            .unwrap()
            .contains("evil.example.test")
    );

    // 开启内容预览时保留安全截断展示，且缺少会话 ID 时退回渠道入口不猜线程
    let mut missing_conv = stored_chat.clone();
    missing_conv.target_payload =
        serde_json::json!({ "accountId": "acc_ig_1", "channel": "instagram" });
    let open = build_event_for_target(&missing_conv, true);
    assert!(!open.preview_redacted);
    assert_eq!(open.title, "Alice");
    assert_eq!(open.subtitle.as_deref(), Some("@brand"));
    assert_eq!(open.description, "Secret pricing details");
    assert_eq!(open.path, "/app/chat");
    assert!(matches!(open.target, NotificationTarget::ChatInbox { .. }));

    let mail = StoredNotificationEvent {
        kind: "mail_new".into(),
        target_type: "mail_thread".into(),
        target_payload: serde_json::json!({"threadId":Uuid::new_v4(), "senderEmail":"sender@example.test"}),
        channel: None,
        ..stored_chat
    };
    let shown = build_event_for_target(&mail, true);
    assert_eq!(shown.sender_email.as_deref(), Some("sender@example.test"));
    let hidden = serde_json::to_string(&build_event_for_target(&mail, false)).unwrap();
    for sensitive in ["sender@example.test", "Alice", "@brand", "Secret pricing"] {
        assert!(!hidden.contains(sensitive));
    }

    // 生产与本地预览作用域必须隔离
    let mut cfg = AppConfig::from_env().unwrap();
    cfg.dev_mode = true;
    assert_eq!(
        notification_subject(&cfg, "u@example.com"),
        "local-preview:u@example.com"
    );
    assert_eq!(push_encryption_workspace(&cfg), "local-preview");
    cfg.dev_mode = false;
    assert_eq!(
        notification_subject(&cfg, "u@example.com"),
        "production-admin:u@example.com"
    );
    assert_eq!(push_encryption_workspace(&cfg), "production-admin");
}

#[tokio::test]
async fn scoped_routes_raise_body_limit_above_2mib_without_changing_global_default() {
    let app = build_router(test_state(std::env::temp_dir()));

    // 2.2 MiB exceeds Axum's global 2 MiB Bytes default.
    let big_len = 2_300_000usize;
    let big_body = vec![b'{'; big_len];

    // Standard route still enforces default 2 MiB limit -> 413 PAYLOAD_TOO_LARGE.
    let login_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/account/login")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(big_body.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login_res.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // CRM upload route allows > 2 MiB (passes body limit extractor, fails at auth -> 401, not 413).
    let crm_res = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/account/crm/files")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(big_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(crm_res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn meta_admin_routes_reject_anonymous_requests_before_external_io() {
    let app = build_router(test_state(std::env::temp_dir()));
    for (method, path) in [
        ("GET", "facebook/webhook"),
        ("POST", "facebook/webhook"),
        ("GET", "facebook/configuration"),
        ("GET", "instagram/configuration"),
        ("GET", "threads/configuration"),
        ("PUT", "threads/configuration"),
        ("GET", "threads/oauth/start"),
        ("POST", "threads/refresh"),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(format!("/api/account/integrations/meta/{path}"))
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::ORIGIN, "http://127.0.0.1:4180")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::UNAUTHORIZED,
            "{method} {path}"
        );
    }
}

#[tokio::test]
async fn crm_search_keeps_authenticated_query_boundary() {
    let app = build_router(test_state(std::env::temp_dir()));
    let response = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/account/crm/search?q=fixture")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn contact_panel_routes_require_login_and_reject_invalid_query_as_json() {
    let app = build_router(test_state(std::env::temp_dir()));
    for (path, expected) in [
        (
            "/api/account/crm/mail/participants?q=peer",
            StatusCode::UNAUTHORIZED,
        ),
        (
            "/api/account/crm/mail/participants?q=a&q=b",
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/account/crm/mail/threads?email=qa%40example.test&threadId=00000000-0000-4000-8000-000000000001",
            StatusCode::UNAUTHORIZED,
        ),
        (
            "/api/account/crm/identities/lookup?channel=instagram&value=peer&identityScope=meta&integrationAccountId=test",
            StatusCode::UNAUTHORIZED,
        ),
        (
            "/api/account/crm/mail/threads?email=qa%40example.test&threadId=invalid",
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/account/crm/identities/lookup?channel=instagram&value=a&value=b",
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::ORIGIN, "http://127.0.0.1:4180")
                    .header("sec-fetch-site", "same-origin")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{path}");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    }
}

#[tokio::test]
async fn crm_search_returns_json_for_invalid_query_over_http() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let mut shared = test_state(std::env::temp_dir());
    let state = Arc::get_mut(&mut shared).unwrap();
    state.config.port = address.port();
    state.config.public_port = address.port();
    state.config.public_origin = origin.clone();
    state.config.allowed_hosts = vec![address.to_string()];
    let email = "admin@example.test";
    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    let sessions = Arc::new(AccountSessionStore::new(
        Some(VERIFIER.into()),
        Some(email.into()),
        false,
        address.port(),
    ));
    let (token, _) = sessions
        .authenticate(email, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    state.sessions = Some(sessions);
    let cookie = format!("getrich_session_{}={token}", address.port());
    let server = tokio::spawn(axum::serve(listener, build_router(shared)).into_future());
    let client = getrich_integrations::http_client_builder()
        .no_proxy()
        .build()
        .unwrap();
    let link = serde_json::json!({
        "anchor": {"channel":"email","externalValue":"first@example.test"},
        "name":"Fixture",
        "add":[{"channel":"instagram","externalValue":"@handle"}],
        "removeIds":[]
    });
    for (auth, expected) in [
        ("", StatusCode::UNAUTHORIZED),
        (cookie.as_str(), StatusCode::BAD_REQUEST),
    ] {
        let response = client
            .post(format!("{origin}/api/account/crm/identities/link"))
            .header(header::ORIGIN, &origin)
            .header(header::COOKIE, auth)
            .json(&link)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    }
    let member_store = Arc::new(AccountSessionStore::new(
        Some(VERIFIER.into()),
        Some("another-admin@example.test".into()),
        false,
        4180,
    ));
    let (member_token, _) = member_store
        .authenticate(email, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let mut member_state = test_state(std::env::temp_dir());
    Arc::get_mut(&mut member_state).unwrap().sessions = Some(member_store);
    let rejected = build_router(member_state)
        .oneshot(
            Request::post("/api/account/crm/identities/link")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::ORIGIN, "http://127.0.0.1:4180")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::COOKIE,
                    format!("getrich_session_4180={member_token}"),
                )
                .body(Body::from(link.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    for (query, origin_header, expected, error) in [
        (
            "",
            origin.as_str(),
            StatusCode::BAD_REQUEST,
            "invalid_request",
        ),
        (
            "?q=fixture&extra=1",
            origin.as_str(),
            StatusCode::BAD_REQUEST,
            "invalid_request",
        ),
        (
            "?q=fixture&q=again",
            origin.as_str(),
            StatusCode::BAD_REQUEST,
            "invalid_request",
        ),
        (
            "?q=typed",
            "https://unrelated.example",
            StatusCode::FORBIDDEN,
            "request_not_allowed",
        ),
        (
            "?q=typed",
            origin.as_str(),
            StatusCode::SERVICE_UNAVAILABLE,
            "crm_database_unavailable",
        ),
    ] {
        let response = client
            .get(format!("{origin}/api/account/crm/search{query}"))
            .header(header::ORIGIN, origin_header)
            .header(header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{query}");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap(),
            serde_json::json!({ "error": error })
        );
    }
    server.abort();
}

#[tokio::test]
async fn crm_file_download_preserves_auth_and_unavailable_account_transport() {
    let path = "/api/account/crm/files/9f8001be-6eaf-44a9-9993-84889fc8486a/content";
    for account_configured in [true, false] {
        let mut state = test_state(std::env::temp_dir());
        if !account_configured {
            Arc::get_mut(&mut state).unwrap().sessions = None;
        }
        let response = build_router(state)
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:4180")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, error) = if account_configured {
            (StatusCode::UNAUTHORIZED, "login_required")
        } else {
            (StatusCode::SERVICE_UNAVAILABLE, "account_api_unavailable")
        };
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &to_bytes(response.into_body(), 4096).await.unwrap()
            )
            .unwrap(),
            serde_json::json!({"error": error})
        );
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn crm_file_download_returns_exact_bytes_and_rejects_cross_account_files_over_http() {
    use getrich_core::contracts::{CrmFileUploadRequest, CrmRecordCreateRequest};
    use getrich_db::{crm::CrmStore, pool::open_url_pool};

    let pool = open_url_pool(
        &std::env::var("GETRICH_CRM_TEST_DB_URL").expect("isolated CRM fixture URL"),
        5,
    )
    .await
    .unwrap();
    let store = CrmStore::new(pool);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let origin = format!("http://{address}");
    let email = "admin@example.test";
    const VERIFIER: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    let sessions = Arc::new(AccountSessionStore::new(
        Some(VERIFIER.into()),
        Some(email.into()),
        false,
        address.port(),
    ));
    let (token, _) = sessions
        .authenticate(email, "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = format!("getrich_session_{}={token}", address.port());
    let mut ids = Vec::new();
    for subject in [email, "crm-download-other@example.test"] {
        let company = store
            .create_record(
                subject,
                &CrmRecordCreateRequest {
                    record_type: "company".to_owned(),
                    name: format!("Download fixture {}", uuid::Uuid::new_v4()),
                    contact: None,
                    company_id: None,
                    source_id: None,
                    level_id: None,
                    status: None,
                    owner: None,
                    note: None,
                    region_label: None,
                    starred: None,
                    identities: None,
                },
            )
            .await
            .unwrap();
        let file = store
            .upload_file(
                subject,
                &CrmFileUploadRequest {
                    contact_id: None,
                    company_id: Some(company.id),
                    filename: "fixture.bin".to_owned(),
                    mime_type: "application/octet-stream".to_owned(),
                    content_base64: "AAEC/w==".to_owned(),
                },
            )
            .await
            .unwrap();
        ids.push(file.id);
    }

    // Opt-in check of the account-enabled web build against this disposable database.
    let dist = std::env::var_os("GETRICH_CRM_DIST").map(PathBuf::from);
    let mut shared = test_state(dist.clone().unwrap_or_else(std::env::temp_dir));
    let state = Arc::get_mut(&mut shared).unwrap();
    state.config.port = address.port();
    state.config.public_port = address.port();
    state.config.public_origin = origin.clone();
    state.config.allowed_hosts = vec![address.to_string()];
    state.sessions = Some(sessions);
    if dist.is_some() {
        state.config.mail_provider = MailProviderMode::Gmail;
        state.config.admin_email = Some(email.into());
        state.config.admin_verifier = Some(VERIFIER.into());
    }
    state.crm_store = Some(store.clone());
    let crypto = getrich_core::crypto::CredentialCrypto::from_encoded(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    )
    .unwrap();
    let integrations = getrich_db::integration_settings::IntegrationSettingsStore::new(
        store.pool().clone(),
        crypto.clone(),
    );
    state.crypto = Some(crypto);
    state.integrations = Some(
        getrich_server::integration_settings::IntegrationAdministration::new(
            integrations.clone(),
            false,
            false,
            false,
        )
        .await
        .unwrap(),
    );
    let server = tokio::spawn(axum::serve(listener, build_router(shared.clone())).into_future());
    let client = getrich_integrations::http_client_builder()
        .no_proxy()
        .build()
        .unwrap();
    let response = client
        .get(format!("{origin}/api/account/crm/files/{}/content", ids[0]))
        .header(header::ORIGIN, &origin)
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "inline; filename=\"fixture.bin\""
    );
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        response.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    assert_eq!(response.bytes().await.unwrap().as_ref(), &[0, 1, 2, 255]);

    for (id, expected_status, expected_error) in [
        (ids[1].as_str(), StatusCode::NOT_FOUND, "not_found"),
        ("not-a-uuid", StatusCode::BAD_REQUEST, "invalid_file_id"),
    ] {
        let response = client
            .get(format!("{origin}/api/account/crm/files/{id}/content"))
            .header(header::ORIGIN, &origin)
            .header(header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected_status);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap(),
            serde_json::json!({"error": expected_error})
        );
    }
    use getrich_db::integration_settings::Provider;
    use getrich_server::integration_settings::SavedEtsySettings;
    let snapshot = || async {
        let response = client
            .get(format!("{origin}/api/account/crm/snapshot"))
            .header(header::ORIGIN, &origin)
            .header(header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        response
            .json::<getrich_core::contracts::CrmSnapshotResponse>()
            .await
            .unwrap()
    };
    let before = snapshot().await;
    assert!(!before.sources.iter().any(|s| s.code == "etsy"));
    let admin = shared.integrations.as_ref().unwrap();
    use getrich_server::chat::zernio_lifecycle::persist_zernio_configuration;
    let mut social: getrich_server::integration_settings::SavedZernioSettings =
        serde_json::from_value(serde_json::json!({
            "enabled":true, "api_key":"fixture-only",
            "inbox_accounts":[
                {"id":"studio","channel":"instagram","label":"@studio"},
                {"id":"store","channel":"instagram","label":"@store"}
            ]
        }))
        .unwrap();
    let revision = persist_zernio_configuration(admin, None, &social)
        .await
        .unwrap()
        .unwrap();
    let social_sources = snapshot().await.sources;
    let mut ig = social_sources.iter().filter(|s| s.code == "instagram");
    let platform = ig.next().unwrap();
    assert!(ig.next().is_none());
    assert_eq!(platform.accounts.as_deref().unwrap(), ["@store", "@studio"]);
    social.inbox_accounts.remove(0);
    let revision = persist_zernio_configuration(admin, Some(revision), &social)
        .await
        .unwrap()
        .unwrap();
    assert!(
        snapshot()
            .await
            .sources
            .iter()
            .any(|s| s.id == platform.id && s.accounts.as_ref().is_some_and(|a| a.len() == 1))
    );
    social.enabled = false;
    persist_zernio_configuration(admin, Some(revision), &social)
        .await
        .unwrap()
        .unwrap();
    assert!(snapshot().await.sources.iter().any(|s| s.id == platform.id
        && s.inactive == Some(true)
        && s.accounts.as_ref().is_some_and(Vec::is_empty)));
    let mut config: SavedEtsySettings = serde_json::from_value(serde_json::json!({
        "keystring": "fixture", "shared_secret": "fixture", "access_token": "fictional",
        "refresh_token": "fixture", "token_expires_at":"2099-01-01T00:00:00Z",
        "last_health":"healthy", "selected_shop_id":"42", "shops":[{"shopId":"42","shopName":"Prints Studio"}]
    })).unwrap();
    let revision = integrations
        .write(Provider::Etsy, None, &config)
        .await
        .unwrap()
        .unwrap();
    let connected = snapshot().await;
    let etsy = connected.sources.iter().find(|s| s.code == "etsy").unwrap();
    assert_eq!(etsy.accounts.as_deref().unwrap(), ["Prints Studio"]);
    assert_eq!(etsy.read_only, Some(true));
    let record = |name: &str| {
        client
            .post(format!("{origin}/api/account/crm/records"))
            .header(header::ORIGIN, &origin)
            .header(header::COOKIE, &cookie)
            .json(&serde_json::json!({"type":"company","name":name,"sourceId":etsy.id}))
    };
    assert_eq!(
        record("来源联调公司").send().await.unwrap().status(),
        StatusCode::CREATED
    );
    config.enabled = false;
    let revision = integrations
        .write(Provider::Etsy, Some(revision), &config)
        .await
        .unwrap()
        .unwrap();
    let disconnected = snapshot().await;
    assert!(
        disconnected
            .sources
            .iter()
            .any(|s| s.id == etsy.id && s.inactive == Some(true))
    );
    assert!(
        disconnected
            .companies
            .iter()
            .any(|c| c.source_name.as_deref() == Some("Etsy"))
    );
    assert_eq!(
        record("停用后拒绝新增").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    config.enabled = true;
    integrations
        .write(Provider::Etsy, Some(revision), &config)
        .await
        .unwrap()
        .unwrap();
    assert!(
        snapshot()
            .await
            .sources
            .iter()
            .any(|s| s.id == etsy.id && s.inactive == Some(false))
    );
    if dist.is_some() {
        getrich_server::chat::service::ChatCoreService::new(&shared)
            .set_native_website_enabled(true)
            .await
            .unwrap();
        verify_crm_directory_in_browser(&store, email, origin.clone()).await;
        assert!(
            snapshot()
                .await
                .sources
                .iter()
                .any(|s| s.name == "展会扫码" && s.integration.is_none())
        );
    }
    server.abort();
}

async fn verify_crm_directory_in_browser(
    store: &getrich_db::crm::CrmStore,
    email: &str,
    origin: String,
) {
    use getrich_core::contracts::{
        CrmClassificationCreateRequest, CrmFileUploadRequest, CrmRecordCreateRequest,
        CrmTaskCreateRequest,
    };
    let source = store
        .create_classification(
            email,
            &CrmClassificationCreateRequest {
                kind: "source".into(),
                name: "目录联调来源".into(),
            },
        )
        .await
        .unwrap();
    let contact = store
        .create_record(
            email,
            &CrmRecordCreateRequest {
                record_type: "contact".into(),
                name: "目录联调客户".into(),
                contact: Some("directory@example.test".into()),
                company_id: None,
                source_id: Some(source.id),
                level_id: None,
                status: None,
                owner: Some(email.into()),
                note: None,
                region_label: Some("上海".into()),
                starred: Some(false),
                identities: None,
            },
        )
        .await
        .unwrap();
    store
        .create_task(
            email,
            &CrmTaskCreateRequest {
                contact_id: Some(contact.id.clone()),
                company_id: None,
                title: "核对联调样品".into(),
                description: None,
                assignee: Some(email.into()),
                due_at: None,
                target_type: None,
                target_id: None,
            },
        )
        .await
        .unwrap();
    store
        .upload_file(
            email,
            &CrmFileUploadRequest {
                contact_id: Some(contact.id.clone()),
                company_id: None,
                filename: "directory-fixture.txt".into(),
                mime_type: "text/plain".into(),
                content_base64: "Zml4dHVyZQ==".into(),
            },
        )
        .await
        .unwrap();
    let result = tokio::process::Command::new("node")
        .arg("../../../../scripts/browser/crm-settings.mjs")
        .arg("--native-http")
        .arg(origin)
        .arg(&contact.id)
        .kill_on_drop(true)
        .status()
        .await
        .unwrap();
    assert!(result.success(), "built CRM browser check failed");
    let snapshot = store.read_snapshot(email).await.unwrap();
    let saved = snapshot
        .contacts
        .iter()
        .find(|r| r.id == contact.id)
        .unwrap();
    assert_eq!(saved.name, "目录联调客户（修订）");
    assert!(saved.starred);
    assert_eq!(saved.note.as_deref(), Some("联调保存备注"));
    assert_eq!(saved.has_pending_task, Some(false));
}

#[tokio::test]
async fn desktop_refresh_requires_same_origin_and_a_device_cookie() {
    let app = build_router(test_state(
        std::env::temp_dir().join("getrich-desktop-protocol"),
    ));
    for (origin, expected) in [
        ("https://unrelated.example", StatusCode::FORBIDDEN),
        ("http://127.0.0.1:4180", StatusCode::UNAUTHORIZED),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/account/desktop/refresh")
                    .header(header::HOST, "127.0.0.1:4180")
                    .header(header::ORIGIN, origin)
                    .header(
                        header::COOKIE,
                        "getrich_session_4180=not-a-device-credential",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), expected);
        assert_eq!(res.headers().get(header::SET_COOKIE), None);
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn web_and_desktop_sessions_recover_independently_after_restart() {
    let pool =
        sqlx::PgPool::connect(&std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL").unwrap())
            .await
            .unwrap();
    let email = "admin@getrich.example";
    let password = "correct-horse-battery";
    let verifier = "000102030405060708090a0b0c0d0e0f:7b598e2e83ccccf734917795a87939b837fff7fc5f29f617c772388a5882e2e6";
    let fresh_app = || {
        let mut state = test_state(std::env::temp_dir().join("getrich-device-postgres"));
        Arc::get_mut(&mut state).unwrap().sessions = Some(Arc::new(
            AccountSessionStore::new(Some(verifier.into()), Some(email.into()), true, 4180)
                .with_account_database(Some(pool.clone()), "http://127.0.0.1:4180"),
        ));
        build_router(state)
    };
    let request = |method: &str, path: &str| {
        Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::ORIGIN, "http://127.0.0.1:4180")
    };
    let credentials = serde_json::json!({ "email": email, "password": password }).to_string();
    let initial = fresh_app();
    let browser = initial
        .clone()
        .oneshot(
            request("POST", "/api/account/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(credentials.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(browser.status(), StatusCode::OK);
    assert_eq!(
        browser.headers().get_all(header::SET_COOKIE).iter().count(),
        1
    );
    let browser_cookie = browser.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(browser_cookie.contains("Max-Age=28800"));
    let browser_cookie = browser_cookie.split(';').next().unwrap();

    let desktop = initial
        .oneshot(
            request("POST", "/api/account/login")
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-getrich-desktop-session", "1")
                .body(Body::from(credentials))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(desktop.status(), StatusCode::OK);
    let cookies = desktop.headers().get_all(header::SET_COOKIE);
    let pair = |prefix: &str| {
        cookies
            .iter()
            .map(|value| value.to_str().unwrap())
            .find(|value| value.starts_with(prefix))
            .unwrap()
            .split(';')
            .next()
            .unwrap()
    };
    let (expired_access, device) = (pair("getrich_session_"), pair("getrich_desktop_device_"));
    let restarted = fresh_app();
    let surviving_browser = restarted
        .clone()
        .oneshot(
            request("GET", "/api/account/session")
                .header(header::COOKIE, browser_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(surviving_browser.status(), StatusCode::OK);
    let expired = restarted
        .clone()
        .oneshot(
            request("GET", "/api/account/session")
                .header(header::COOKIE, expired_access)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(expired.status(), StatusCode::UNAUTHORIZED);
    let refresh = restarted
        .clone()
        .oneshot(
            request("POST", "/api/account/desktop/refresh")
                .header(header::COOKIE, device)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(refresh.status(), StatusCode::OK);
    let access = refresh.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let resumed = restarted
        .clone()
        .oneshot(
            request("GET", "/api/account/session")
                .header(header::COOKIE, access)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resumed.status(), StatusCode::OK);
    // Logout must revoke the grant even without presenting a current access cookie.
    let logout = restarted
        .clone()
        .oneshot(
            request("POST", "/api/account/logout")
                .header(header::COOKIE, device)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(logout.status(), StatusCode::OK);
    for (method, path, cookie) in [
        ("GET", "/api/account/session", access),
        ("POST", "/api/account/desktop/refresh", device),
    ] {
        let response = restarted
            .clone()
            .oneshot(
                request(method, path)
                    .header(header::COOKIE, cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let independent = restarted
        .oneshot(
            request("GET", "/api/account/session")
                .header(header::COOKIE, browser_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(independent.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn authenticated_routes_share_crm_tasks_for_the_session_account() {
    use getrich_db::{agent::AgentStore, crm::CrmStore, pool::open_url_pool, tasks::TaskStore};
    use serde_json::{Value, json};

    let db_url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL")
        .expect("run against the disposable PostgreSQL fixture");
    let pool = open_url_pool(&db_url, 5).await.expect("open fixture pool");
    let make_app = |email: &str, verifier: &str| {
        let mut shared = test_state(std::env::temp_dir());
        let state = Arc::get_mut(&mut shared).expect("test state is uniquely owned");
        state.config.admin_email = Some(email.into());
        state.config.admin_verifier = Some(verifier.into());
        state.sessions = Some(Arc::new(AccountSessionStore::new(
            Some(verifier.into()),
            Some(email.into()),
            true,
            state.config.public_port,
        )));
        state.crm_store = Some(CrmStore::new(pool.clone()));
        state.tasks = Some(TaskStore::new(pool.clone()));
        state.agent_store = Some(AgentStore::new(pool.clone()));
        build_router(shared)
    };

    fn req(method: &str, path: &str, cookie: Option<&str>, body: Option<Value>) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::ORIGIN, "http://127.0.0.1:4180");
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        if body.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        builder
            .body(body.map_or_else(Body::empty, |json| Body::from(json.to_string())))
            .unwrap()
    }

    async fn parsed(app: &axum::Router, request: Request<Body>, expected: StatusCode) -> Value {
        let path = request.uri().to_string();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        assert_eq!(
            status,
            expected,
            "{path}: {}",
            String::from_utf8_lossy(&body)
        );
        serde_json::from_slice(&body).unwrap()
    }

    async fn sign_in(app: &axum::Router, email: &str, password: &str) -> String {
        let response = app
            .clone()
            .oneshot(req(
                "POST",
                "/api/account/login",
                None,
                Some(json!({"email": email, "password": password})),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string()
    }

    // Fixed synthetic test credentials. The routers share their data stores and HTTP origin.
    const ACCOUNT_A: &str = "admin@example.test";
    const PASSWORD_A: &str = "correct-horse-battery-staple";
    const VERIFIER_A: &str = "0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036";
    const ACCOUNT_B: &str = "other-crm-http@example.test";
    const PASSWORD_B: &str = "only-used-by-the-test-fixture";
    const VERIFIER_B: &str = "0123456789abcdef0123456789abcdef:688e65dcbb36a46c17194c26b738160ab7ed652517454ba9b48f6763f5959f89";
    let app = make_app(ACCOUNT_A, VERIFIER_A);
    let cookie = sign_in(&app, ACCOUNT_A, PASSWORD_A).await;
    let tasks_list = "/api/account/tasks?tzOffsetMinutes=480&limit=40";

    for path in [
        tasks_list,
        "/api/account/tasks/summary?tzOffsetMinutes=480",
        "/api/account/agent/sessions?limit=30",
        "/api/account/crm/tasks?status=pending",
    ] {
        parsed(&app, req("GET", path, Some(&cookie), None), StatusCode::OK).await;
    }
    parsed(
        &app,
        req("GET", tasks_list, None, None),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut mismatched_origin = req("GET", tasks_list, Some(&cookie), None);
    mismatched_origin.headers_mut().insert(
        header::ORIGIN,
        header::HeaderValue::from_static("https://other-origin.example.test"),
    );
    parsed(&app, mismatched_origin, StatusCode::FORBIDDEN).await;
    parsed(
        &app,
        req(
            "GET",
            "/api/account/session?unexpected=1",
            Some(&cookie),
            None,
        ),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let unknown_query = app
        .clone()
        .oneshot(req(
            "GET",
            "/api/account/tasks?unexpected=1",
            Some(&cookie),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(unknown_query.status(), StatusCode::BAD_REQUEST);

    let contact = parsed(
        &app,
        req(
            "POST",
            "/api/account/crm/records",
            Some(&cookie),
            Some(json!({"type":"contact", "name":"HTTP regression customer"})),
        ),
        StatusCode::CREATED,
    )
    .await;
    let contact_id = contact["id"].as_str().unwrap();
    let title = format!("CRM linked task {}", uuid::Uuid::new_v4());
    let task = parsed(
        &app,
        req(
            "POST",
            "/api/account/crm/tasks",
            Some(&cookie),
            Some(json!({"contactId":contact_id, "title":title})),
        ),
        StatusCode::CREATED,
    )
    .await;
    let task_id = task["id"].as_str().unwrap();
    let crm_path = format!("/api/account/crm/tasks?contactId={contact_id}&status=pending");
    let crm_tasks = parsed(
        &app,
        req("GET", &crm_path, Some(&cookie), None),
        StatusCode::OK,
    )
    .await;
    assert_eq!(crm_tasks["tasks"][0]["id"], task_id);

    // Reopen the app and sign in again: both entries read a shared, persisted task.
    drop(app);
    let reopened = make_app(ACCOUNT_A, VERIFIER_A);
    let cookie = sign_in(&reopened, ACCOUNT_A, PASSWORD_A).await;
    let tasks = parsed(
        &reopened,
        req("GET", tasks_list, Some(&cookie), None),
        StatusCode::OK,
    )
    .await;
    let persisted = tasks["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == task_id)
        .expect("CRM-created task in task center");
    assert_eq!(persisted["title"], title);
    assert_eq!(persisted["createdBy"], ACCOUNT_A);
    assert!(
        persisted["links"]
            .as_array()
            .unwrap()
            .iter()
            .any(|link| link["entityRef"] == contact_id)
    );

    let other = make_app(ACCOUNT_B, VERIFIER_B);
    let cookie = sign_in(&other, ACCOUNT_B, PASSWORD_B).await;
    let tasks = parsed(
        &other,
        req("GET", tasks_list, Some(&cookie), None),
        StatusCode::OK,
    )
    .await;
    assert!(
        !tasks["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == task_id)
    );
    let crm = parsed(
        &other,
        req("GET", "/api/account/crm/snapshot", Some(&cookie), None),
        StatusCode::OK,
    )
    .await;
    assert!(
        !crm["contacts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == contact_id)
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn authenticated_workspace_labels_lifecycle_uses_app_role() {
    use getrich_db::{crm::CrmStore, pool::open_url_pool};
    use serde_json::{Value, json};
    use uuid::Uuid;

    const LABELS: &str = "/api/account/labels";
    const ASSIGNMENTS: &str = "/api/account/labels/assignments";
    let url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL")
        .expect("run against the disposable PostgreSQL fixture");
    let parsed = url::Url::parse(&url).unwrap();
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert!(
        parsed
            .port()
            .is_some_and(|port| port > 1023 && port != 5432)
    );
    assert_eq!(parsed.username(), "getrich_mail_app");
    assert_eq!(parsed.path(), "/provider_settings_fixture");
    let pool = open_url_pool(&url, 5).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT current_user::text")
            .fetch_one(&pool)
            .await
            .unwrap(),
        "getrich_mail_app"
    );
    assert!(
        !sqlx::query_scalar::<_, bool>(
            "SELECT has_table_privilege(current_user, 'facai.workspace_labels', 'DELETE')",
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    );
    for (table, column) in [
        ("customer_labels", "customer_id"),
        ("contact_labels", "contact_id"),
        ("mail_thread_labels", "thread_id"),
        ("chat_conversation_labels", "conversation_id"),
    ] {
        assert!(
            !sqlx::query_scalar::<_, bool>(
                "SELECT has_column_privilege(current_user, $1, $2, 'SELECT')",
            )
            .bind(format!("facai.{table}"))
            .bind(column)
            .fetch_one(&pool)
            .await
            .unwrap(),
            "legacy entity identifiers must remain private: {table}.{column}"
        );
    }

    let mut shared = test_state(std::env::temp_dir());
    let state = Arc::get_mut(&mut shared).unwrap();
    state.sessions = Some(Arc::new(AccountSessionStore::new(
        Some("000102030405060708090a0b0c0d0e0f:7b598e2e83ccccf734917795a87939b837fff7fc5f29f617c772388a5882e2e6".into()),
        Some("admin@getrich.example".into()),
        false,
        4180,
    )));
    let sessions = state.sessions.as_ref().unwrap();
    let (token, _) = sessions
        .authenticate("admin@getrich.example", "correct-horse-battery", None)
        .await
        .unwrap();
    let cookie_header = sessions.cookie_header(&token, 600);
    let cookie = cookie_header.split(';').next().unwrap();
    state.crm_store = Some(CrmStore::new(pool.clone()));
    let app = build_router(shared);

    async fn call(
        app: &axum::Router,
        method: &str,
        path: &str,
        cookie: Option<&str>,
        data: Option<Value>,
        expected: StatusCode,
    ) -> Value {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1:4180")
            .header(header::ORIGIN, "http://127.0.0.1:4180");
        if let Some(cookie) = cookie {
            request = request.header(header::COOKIE, cookie);
        }
        if data.is_some() {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        let response = app
            .clone()
            .oneshot(
                request
                    .body(data.map_or_else(Body::empty, |v| Body::from(v.to_string())))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        assert_eq!(
            status,
            expected,
            "{method} {path}: {}",
            String::from_utf8_lossy(&body)
        );
        serde_json::from_slice(&body).unwrap()
    }

    call(&app, "GET", LABELS, None, None, StatusCode::UNAUTHORIZED).await;
    let initial = call(&app, "GET", LABELS, Some(cookie), None, StatusCode::OK).await;
    assert!(
        initial["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|label| label["isPreset"] == true)
    );
    let name = format!("label-{}", Uuid::new_v4().simple());
    let created = call(
        &app,
        "POST",
        LABELS,
        Some(cookie),
        Some(json!({"name": name, "colorToken": "blue"})),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(created["name"], name);
    let id = created["id"].as_str().unwrap();
    let label_path = format!("{LABELS}/{id}");
    let updated = call(
        &app,
        "PATCH",
        &label_path,
        Some(cookie),
        Some(json!({"colorToken": "amber"})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(updated["colorToken"], "amber");
    call(
        &app,
        "POST",
        &format!("{LABELS}/reorder"),
        Some(cookie),
        Some(json!({"ids": [id]})),
        StatusCode::OK,
    )
    .await;
    let entity_ref = Uuid::new_v4().to_string();
    let assignment = call(
        &app,
        "PUT",
        ASSIGNMENTS,
        Some(cookie),
        Some(json!({"entityType": "task", "entityRef": entity_ref, "labelIds": [id]})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(assignment["labelIds"], json!([id]));
    let query = format!("{ASSIGNMENTS}?entityType=task&entityRefs={entity_ref}");
    let assignments = call(&app, "GET", &query, Some(cookie), None, StatusCode::OK).await;
    assert_eq!(
        assignments["items"],
        json!([{"entityRef": entity_ref, "labelIds": [id]}])
    );
    let conflict = call(
        &app,
        "DELETE",
        &label_path,
        Some(cookie),
        None,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(conflict["error"], "label_in_use");
    call(
        &app,
        "PUT",
        ASSIGNMENTS,
        Some(cookie),
        Some(json!({"entityType": "task", "entityRef": entity_ref, "labelIds": []})),
        StatusCode::OK,
    )
    .await;
    let cleared = call(&app, "GET", &query, Some(cookie), None, StatusCode::OK).await;
    assert_eq!(
        cleared["items"],
        json!([{"entityRef": entity_ref, "labelIds": []}])
    );

    // The old association tables must still protect labels from archival.
    // Seed only the disposable fixture with its owner; the API remains backed
    // by the restricted application pool for all label operations.
    let owner_url = std::env::var("GETRICH_PROVIDER_SETTINGS_OWNER_DB_URL")
        .expect("run against the disposable PostgreSQL fixture");
    let owner_parsed = url::Url::parse(&owner_url).unwrap();
    assert_eq!(owner_parsed.scheme(), parsed.scheme());
    assert_eq!(owner_parsed.host_str(), parsed.host_str());
    assert_eq!(owner_parsed.port(), parsed.port());
    assert_eq!(owner_parsed.path(), parsed.path());
    assert_eq!(owner_parsed.username(), "facai_owner");
    let owner = open_url_pool(&owner_url, 1).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT current_user::text")
            .fetch_one(&owner)
            .await
            .unwrap(),
        "facai_owner"
    );
    let label_id = Uuid::parse_str(id).unwrap();
    let workspace_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT workspace_id FROM facai.workspace_labels WHERE id = $1",
    )
    .bind(label_id)
    .fetch_one(&pool)
    .await
    .unwrap();

    // Queue a replacement and then an archive on different application
    // connections. Both must wait on the database lock, and the archive must
    // see the assignment committed by the first waiter.
    let mut gate = owner.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('getrich:label-usage:' || $1::uuid::text, 0))")
        .bind(workspace_id)
        .execute(&mut *gate)
        .await
        .unwrap();
    let holder = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    let wait_for_label_writers = |count| {
        let pool = &pool;
        async move {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let waiting = sqlx::query_scalar::<_, i64>(
                        "SELECT count(*) FROM pg_locks waiter JOIN pg_locks owner \
                     USING (locktype, database, classid, objid, objsubid) \
                     WHERE owner.pid = $1 AND owner.granted AND NOT waiter.granted \
                       AND owner.locktype = 'advisory'",
                    )
                    .bind(holder)
                    .fetch_one(pool)
                    .await
                    .unwrap();
                    if waiting == count {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("both label routes must use the same database lock");
        }
    };
    let assignment = call(
        &app,
        "PUT",
        ASSIGNMENTS,
        Some(cookie),
        Some(json!({"entityType": "task", "entityRef": entity_ref, "labelIds": [id]})),
        StatusCode::OK,
    );
    tokio::pin!(assignment);
    tokio::select! {
        _ = &mut assignment => panic!("assignment completed while the lock was held"),
        _ = wait_for_label_writers(1) => {},
    }
    let archive = call(
        &app,
        "DELETE",
        &label_path,
        Some(cookie),
        None,
        StatusCode::CONFLICT,
    );
    tokio::pin!(archive);
    tokio::select! {
        _ = &mut assignment => panic!("assignment completed while the lock was held"),
        _ = &mut archive => panic!("archive completed while the lock was held"),
        _ = wait_for_label_writers(2) => {},
    }
    gate.commit().await.unwrap();
    let (assignment, archive) = tokio::join!(assignment, archive);
    assert_eq!(assignment["labelIds"], json!([id]));
    assert_eq!(archive["error"], "label_in_use");
    call(
        &app,
        "PUT",
        ASSIGNMENTS,
        Some(cookie),
        Some(json!({"entityType": "task", "entityRef": entity_ref, "labelIds": []})),
        StatusCode::OK,
    )
    .await;

    let mut seed = owner.begin().await.unwrap();
    let customer_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO facai.customers (workspace_id, name, account_subject) \
         VALUES ($1, 'Legacy label fixture', 'legacy-label-fixture@example.test') RETURNING id",
    )
    .bind(workspace_id)
    .fetch_one(&mut *seed)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO facai.customer_labels (workspace_id, customer_id, label_id) VALUES ($1, $2, $3)",
    )
    .bind(workspace_id)
    .bind(customer_id)
    .bind(label_id)
    .execute(&mut *seed)
    .await
    .unwrap();
    seed.commit().await.unwrap();
    let legacy_conflict = call(
        &app,
        "DELETE",
        &label_path,
        Some(cookie),
        None,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(legacy_conflict["error"], "label_in_use");
    // Removing the synthetic customer cascades only its legacy association.
    assert_eq!(
        sqlx::query("DELETE FROM facai.customers WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(customer_id)
            .execute(&owner)
            .await
            .unwrap()
            .rows_affected(),
        1
    );

    call(
        &app,
        "DELETE",
        &label_path,
        Some(cookie),
        None,
        StatusCode::OK,
    )
    .await;
    let remaining = call(&app, "GET", LABELS, Some(cookie), None, StatusCode::OK).await;
    assert!(
        !remaining["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|label| label["id"] == id)
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT archived_at IS NOT NULL FROM facai.workspace_labels WHERE id = $1",
        )
        .bind(label_id)
        .fetch_one(&pool)
        .await
        .unwrap()
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn website_chat_guest_http_lifecycle_is_scoped_idempotent_and_revocable() {
    use axum::Router;
    use getrich_core::crypto::CredentialCrypto;
    use getrich_db::{chat::ChatMessageStore, integration_settings::IntegrationSettingsStore};
    use getrich_server::{
        integration_settings::IntegrationAdministration,
        state::{MailForegroundHub, NotificationRuntime},
    };
    use serde_json::{Value, json};
    use uuid::Uuid;

    const HOST: &str = "127.0.0.1:4180";
    const ORIGIN: &str = "http://127.0.0.1:4180";
    const NATIVE: &str = "/api/account/chat/connections/native-website";
    const SESSION: &str = "/api/public/website-chat/session";
    const MESSAGES: &str = "/api/public/website-chat/messages";
    const HEARTBEAT: &str = "/api/public/website-chat/heartbeat";

    async fn call(
        app: &Router,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        data: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::CONTENT_TYPE, "application/json");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let response = app
            .clone()
            .oneshot(
                builder
                    .body(data.map_or_else(Body::empty, |json| Body::from(json.to_string())))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    let url = std::env::var("GETRICH_WEBSITE_CHAT_HTTP_TEST_DB_URL")
        .expect("disposable website chat fixture URL");
    let parsed = url::Url::parse(&url).unwrap();
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert!(
        parsed
            .port()
            .is_some_and(|port| port > 1023 && port != 5432)
    );
    assert_eq!(parsed.username(), "getrich_mail_app");
    assert_eq!(parsed.path(), "/website_chat_http_fixture");
    let pool = getrich_db::pool::open_url_pool(&url, 5).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.chat_connections")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );

    let mut state = test_state(
        std::env::temp_dir()
            .join("getrich-website-chat-http")
            .join(Uuid::new_v4().to_string()),
    );
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let fixture_verifier = Some("000102030405060708090a0b0c0d0e0f:7b598e2e83ccccf734917795a87939b837fff7fc5f29f617c772388a5882e2e6".to_owned());
    let sessions = Arc::new(AccountSessionStore::new(
        fixture_verifier.clone(),
        Some("admin@getrich.example".to_owned()),
        false,
        4180,
    ));
    let (admin_token, _) = sessions
        .authenticate("admin@getrich.example", "correct-horse-battery", None)
        .await
        .unwrap();
    let cookie_header = sessions.cookie_header(&admin_token, 600);
    let cookie = cookie_header.split(';').next().unwrap();
    let state_mut = Arc::get_mut(&mut state).unwrap();
    state_mut.sessions = Some(sessions);
    state_mut.crypto = Some(crypto.clone());
    state_mut.integrations = Some(
        IntegrationAdministration::new(
            IntegrationSettingsStore::new(pool.clone(), crypto),
            false,
            false,
            false,
        )
        .await
        .unwrap(),
    );
    state_mut.notifications = Some(Arc::new(NotificationRuntime {
        store: getrich_db::notifications::UnifiedNotificationStore::new(pool.clone()),
        foreground: Arc::new(MailForegroundHub::new()),
    }));
    let app = build_router(state);
    let origin = [("origin", ORIGIN), ("sec-fetch-site", "same-origin")];
    let admin = [origin[0], origin[1], ("cookie", cookie)];

    assert_eq!(
        call(&app, "POST", SESSION, &origin, Some(json!({})))
            .await
            .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        call(&app, "PUT", NATIVE, &origin, Some(json!({"enabled":true})))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, connection) =
        call(&app, "PUT", NATIVE, &admin, Some(json!({"enabled":true}))).await;
    assert_eq!(status, StatusCode::OK, "{connection}");
    let connection_id = connection["connectionId"].as_str().unwrap();
    let generation = connection["authGeneration"].as_str().unwrap();
    let revision = connection["configurationRevision"].as_str().unwrap();
    let ws = Uuid::parse_str(connection["workspaceId"].as_str().unwrap()).unwrap();
    let cid = Uuid::parse_str(connection_id).unwrap();
    let auth_generation = Uuid::parse_str(generation).unwrap();

    assert_eq!(
        call(
            &app,
            "POST",
            SESSION,
            &[("origin", "https://other.example.test")],
            Some(json!({}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &app,
            "POST",
            SESSION,
            &origin,
            Some(json!({"visitorName":"x".repeat(4096)}))
        )
        .await
        .0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        call(&app, "GET", MESSAGES, &origin, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, first) = call(
        &app,
        "POST",
        SESSION,
        &origin,
        Some(json!({"visitorName":"客人A"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert!(first["conversationId"].is_null());
    let a_token = first["visitorToken"].as_str().unwrap();
    let a = [origin[0], origin[1], ("x-visitor-token", a_token)];
    assert_eq!(
        call(&app, "GET", MESSAGES, &[a[0], a[1], a[2], a[2]], None)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(&app, "GET", &format!("{MESSAGES}?limit=bad"), &a, None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "POST",
            HEARTBEAT,
            &a,
            Some(json!({"presence":"online"}))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.chat_conversations")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );

    let key = Uuid::new_v4().to_string();
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"nul\0byte","idempotencyKey":key}))
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"x".repeat(32*1024),"idempotencyKey":key}))
        )
        .await
        .0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    let duplicate = || {
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"hello from A","idempotencyKey":key})),
        )
    };
    let (left, right) = tokio::join!(duplicate(), duplicate());
    assert_eq!(left.0, StatusCode::OK, "{}", left.1);
    assert_eq!(right.0, StatusCode::OK, "{}", right.1);
    assert_eq!(left.1["id"], right.1["id"]);
    let (status, normalized_replay) = call(
        &app,
        "POST",
        MESSAGES,
        &a,
        Some(json!({"text":"  hello from A\n","idempotencyKey":key})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{normalized_replay}");
    assert_eq!(normalized_replay["id"], left.1["id"]);
    assert_eq!(normalized_replay["text"], "hello from A");
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"hello  from A","idempotencyKey":key}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"changed","idempotencyKey":key}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events WHERE kind='chat_message'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        1
    );
    let (status, history) = call(&app, "GET", MESSAGES, &a, None).await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert_eq!(history["messages"].as_array().unwrap().len(), 1);
    let conversation = history["conversationId"].as_str().unwrap();
    let conv = Uuid::parse_str(conversation).unwrap();

    let (status, renewed) = call(
        &app,
        "POST",
        SESSION,
        &origin,
        Some(json!({"existingToken":a_token})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    assert_eq!(renewed["conversationId"], conversation);

    // Staff path uses the public user-facing authenticated endpoint. A private
    // message is seeded only to prove the guest projection never exposes it.
    let (status, staff) = call(&app, "POST", "/api/account/chat/connections/send", &admin, Some(json!({
        "connectionId":connection_id,"authGeneration":generation,"configurationRevision":revision,
        "externalThreadKey":conversation,"text":"staff reply","idempotencyKey":Uuid::new_v4()
    }))).await;
    assert_eq!(status, StatusCode::OK, "{staff}");
    ChatMessageStore::new(pool.clone())
        .append_idempotent(
            ws,
            conv,
            cid,
            "staff",
            "internal",
            "private note",
            &Uuid::new_v4().to_string(),
            auth_generation,
        )
        .await
        .unwrap();
    let (status, first_page) = call(&app, "GET", &format!("{MESSAGES}?limit=1"), &a, None).await;
    assert_eq!(status, StatusCode::OK, "{first_page}");
    assert_eq!(first_page["messages"][0]["text"], "staff reply");
    assert_eq!(first_page["hasMore"], true);
    let cursor = first_page["nextCursor"].as_str().unwrap();
    let (status, older) = call(
        &app,
        "GET",
        &format!("{MESSAGES}?cursor={cursor}&limit=1"),
        &a,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{older}");
    assert_eq!(older["messages"][0]["text"], "hello from A");
    assert_eq!(older["hasMore"], false);

    let (status, second) = call(
        &app,
        "POST",
        SESSION,
        &origin,
        Some(json!({"visitorName":"B"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let b_token = second["visitorToken"].as_str().unwrap();
    let b = [origin[0], origin[1], ("x-visitor-token", b_token)];
    let (_, empty) = call(
        &app,
        "GET",
        &format!("{MESSAGES}?cursor={cursor}"),
        &b,
        None,
    )
    .await;
    assert!(empty["conversationId"].is_null());
    assert_eq!(empty["messages"].as_array().unwrap().len(), 0);
    let (status, b_message) = call(
        &app,
        "POST",
        MESSAGES,
        &b,
        Some(json!({"text":"from B","idempotencyKey":key})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{b_message}");
    assert_ne!(left.1["id"], b_message["id"]);
    let (_, b_history) = call(&app, "GET", MESSAGES, &b, None).await;
    assert_ne!(b_history["conversationId"], conversation);
    assert_eq!(b_history["messages"].as_array().unwrap().len(), 1);
    assert_eq!(b_history["messages"][0]["text"], "from B");

    let (status, marked) = call(&app, "POST", &format!("{NATIVE}/mark-read"), &admin, Some(json!({
        "connectionId":connection_id,"authGeneration":generation,"configurationRevision":revision,
        "externalThreadKey":conversation,"seenMessageId":left.1["id"]
    }))).await;
    assert_eq!(status, StatusCode::OK, "{marked}");
    assert_eq!(marked["unreadCount"], 0);

    // Optional full browser path against the disposable website fixture only.
    if let Some(dist) = std::env::var_os("GETRICH_CHAT_DIST") {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let mut shared = test_state(dist.into());
        let browser = Arc::get_mut(&mut shared).unwrap();
        // Match the account-enabled host build. No mailbox or provider credentials are configured.
        browser.config.mail_provider = MailProviderMode::Gmail;
        browser.config.port = addr.port();
        browser.config.public_port = addr.port();
        browser.config.public_origin = origin.clone();
        browser.config.allowed_hosts = vec![addr.to_string()];
        browser.config.admin_verifier = fixture_verifier.clone();
        browser.sessions = Some(Arc::new(AccountSessionStore::new(
            fixture_verifier,
            browser.config.admin_email.clone(),
            false,
            addr.port(),
        )));
        let crypto =
            CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
        browser.crypto = Some(crypto.clone());
        browser.integrations = Some(
            IntegrationAdministration::new(
                IntegrationSettingsStore::new(pool.clone(), crypto),
                false,
                false,
                false,
            )
            .await
            .unwrap(),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, build_router(shared)).await.unwrap();
        });
        let result = tokio::process::Command::new("node")
            .arg("../../../../scripts/browser/chat-workspace-unified.mjs")
            .arg("--native-http")
            .arg(origin)
            .arg(format!(
                "{connection_id}:{}",
                b_history["conversationId"].as_str().unwrap()
            ))
            .kill_on_drop(true)
            .status()
            .await
            .unwrap();
        server.abort();
        assert!(result.success(), "built Chat browser check failed");
        for (guest, sent, reply) in [
            (&b, "from B", "Browser reply to B"),
            (&a, "hello from A", "staff reply"),
        ] {
            let (status, received) = call(&app, "GET", MESSAGES, guest, None).await;
            assert_eq!(status, StatusCode::OK, "{received}");
            assert_eq!(received["messages"].as_array().unwrap().len(), 2);
            assert_eq!(received["messages"][0]["text"], sent);
            assert_eq!(received["messages"][1]["text"], reply);
        }
    }

    assert_eq!(
        call(&app, "PUT", NATIVE, &admin, Some(json!({"enabled":false})))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        call(&app, "GET", MESSAGES, &a, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, enabled_again) =
        call(&app, "PUT", NATIVE, &admin, Some(json!({"enabled":true}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(enabled_again["authGeneration"], generation);
    assert_eq!(
        call(&app, "GET", MESSAGES, &a, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &app,
            "POST",
            SESSION,
            &origin,
            Some(json!({"existingToken":a_token}))
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &a,
            Some(json!({"text":"stale","idempotencyKey":Uuid::new_v4()}))
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &app,
            "POST",
            HEARTBEAT,
            &b,
            Some(json!({"presence":"online"}))
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );

    // Deterministically interleave a committed revocation with an already started
    // guest GET and renewal. A separate fixture transaction holds the connection
    // UPDATE; both HTTP readers must queue on FOR SHARE, and neither may disclose
    // history or renew the old token once the update commits.
    let (status, fresh_session) = call(&app, "POST", SESSION, &origin, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    let fresh_token = fresh_session["visitorToken"].as_str().unwrap().to_owned();
    let fresh_headers = [
        origin[0],
        origin[1],
        ("x-visitor-token", fresh_token.as_str()),
    ];
    assert_eq!(
        call(
            &app,
            "POST",
            MESSAGES,
            &fresh_headers,
            Some(json!({
                "text":"must not disclose during revocation","idempotencyKey":Uuid::new_v4()
            }))
        )
        .await
        .0,
        StatusCode::OK
    );

    // Saturate fresh guest issuance using varying untrusted forwarding headers.
    // A verified established guest must retain an independent resume budget.
    let mut limited = false;
    for i in 0..=120 {
        let fake_address = format!("192.0.2.{}", i % 250 + 1);
        let (status, response) = call(
            &app,
            "POST",
            SESSION,
            &[
                origin[0],
                origin[1],
                ("x-forwarded-for", fake_address.as_str()),
            ],
            Some(json!({})),
        )
        .await;
        if status == StatusCode::TOO_MANY_REQUESTS {
            limited = true;
            break;
        }
        assert_eq!(status, StatusCode::OK, "{response}");
    }
    assert!(
        limited,
        "fresh issuance must be bounded independently of spoofed client addresses"
    );
    assert_eq!(
        call(
            &app,
            "POST",
            SESSION,
            &[origin[0], origin[1], ("x-forwarded-for", "203.0.113.99")],
            Some(json!({}))
        )
        .await
        .0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        call(
            &app,
            "POST",
            SESSION,
            &origin,
            Some(json!({"existingToken":"forged"}))
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, resumed) = call(
        &app,
        "POST",
        SESSION,
        &origin,
        Some(json!({"existingToken":fresh_token})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resumed}");
    assert!(!resumed["conversationId"].is_null());
    assert_eq!(
        call(&app, "GET", MESSAGES, &fresh_headers, None).await.0,
        StatusCode::OK
    );

    let mut disable = pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE facai.chat_connections SET enabled=false, connection_state='disabled', auth_generation=gen_random_uuid()
         WHERE workspace_id=$1 AND connection_id=$2"
    ).bind(ws).bind(cid).execute(&mut *disable).await.unwrap();
    let read_app = app.clone();
    let read_token = fresh_token.clone();
    let reading = tokio::spawn(async move {
        call(
            &read_app,
            "GET",
            MESSAGES,
            &[
                ("origin", ORIGIN),
                ("sec-fetch-site", "same-origin"),
                ("x-visitor-token", read_token.as_str()),
            ],
            None,
        )
        .await
    });
    let renewal = tokio::spawn(async move {
        call(
            &app,
            "POST",
            SESSION,
            &origin,
            Some(json!({"existingToken":fresh_token})),
        )
        .await
    });
    let both_waiting = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
                   AND query LIKE '%FROM facai.chat_connections%' AND query LIKE '%FOR SHARE%'"
            ).fetch_one(&pool).await.unwrap();
            if count >= 2 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    }).await;
    disable.commit().await.unwrap();
    assert!(
        both_waiting.is_ok(),
        "guest reads did not wait on the connection generation lock"
    );
    assert_eq!(reading.await.unwrap().0, StatusCode::UNAUTHORIZED);
    assert_eq!(renewal.await.unwrap().0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL push fixture"]
async fn push_status_head_binds_the_current_signed_in_subscription() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use getrich_core::crypto::{CredentialCrypto, EncryptionContext};
    use getrich_db::{
        account::AccountMailPreferencesStore, pool::open_url_pool, push::MailPushStore,
    };
    use getrich_integrations::web_push::{VapidConfig, push_endpoint_digest};
    use getrich_server::state::{MailForegroundHub, PushRuntime};
    use uuid::Uuid;

    let dsn = std::env::var("GETRICH_PUSH_TEST_APP_URL").expect("isolated push fixture");
    let url = url::Url::parse(&dsn).unwrap();
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    assert!(url.port().is_some_and(|port| port > 1023 && port != 5432));
    assert_eq!(url.path(), "/getrich_push_test");
    assert_eq!(url.username(), "getrich_mail_app");
    let pool = open_url_pool(&dsn, 2).await.unwrap();
    let prefs = AccountMailPreferencesStore::new(pool.clone());
    let store = MailPushStore::new(pool.clone());
    // The concurrent delivery test uses the separate local-preview namespace.
    let account = "production-admin:admin@example.test";
    let other = "production-admin:other@example.test";
    for subject in [account, other] {
        prefs
            .update(
                subject,
                &MailPreferencesPatch {
                    browser_notifications_enabled: Some(true),
                    mail_notifications_enabled: Some(true),
                    mail_notification_scope: Some("all".into()),
                    mail_notification_preview: Some(false),
                    mail_notification_sound: Some(true),
                    quiet_hours_enabled: Some(false),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
    }
    let crypto = CredentialCrypto::from_encoded(&URL_SAFE_NO_PAD.encode([42u8; 32])).unwrap();
    let device = Uuid::new_v4();
    let id = device.to_string();
    let ctx = EncryptionContext {
        purpose: "mail-web-push",
        workspace_id: "production-admin",
        record_id: &id,
    };
    let endpoint = format!("https://example.test/isolated-push/{device}");
    let subscription = serde_json::json!({
        "endpoint":endpoint, "keys":{"p256dh":"fixture","auth":"fixture"}
    })
    .to_string();
    let sealed = crypto.encrypt(&subscription, &ctx).unwrap();
    let digest = push_endpoint_digest(&endpoint);
    assert!(
        store
            .put_device(account, device, &digest, &sealed, "UTC")
            .await
            .unwrap()
    );
    let expected = crypto.stable_id("mail-push-binding-v1", &[&id, &sealed]);
    let mut state = test_state(std::env::temp_dir());
    let runtime = Arc::get_mut(&mut state).unwrap();
    let sessions = AccountSessionStore::new(
        Some("0123456789abcdef0123456789abcdef:770e00ae1f540f94632e16a6c17f302c90a9ea9e8f09c783d9469d6b306ef036".into()),
        Some("admin@example.test".into()), false, 4180,
    );
    let (token, _) = sessions
        .authenticate("admin@example.test", "correct-horse-battery-staple", None)
        .await
        .unwrap();
    let cookie = format!(
        "{}; {}",
        sessions
            .cookie_header(&token, 600)
            .split(';')
            .next()
            .unwrap(),
        sessions
            .push_cookie_header(&id, 600)
            .split(';')
            .next()
            .unwrap()
    );
    runtime.sessions = Some(Arc::new(sessions));
    runtime.crypto = Some(crypto.clone());
    runtime.notifications = Some(Arc::new(getrich_server::state::NotificationRuntime {
        store: getrich_db::notifications::UnifiedNotificationStore::new(pool),
        foreground: Arc::new(MailForegroundHub::new()),
    }));
    runtime.push = Some(Arc::new(PushRuntime {
        store: store.clone(),
        vapid: VapidConfig {
            subject: String::new(),
            public_key: String::new(),
            private_key: String::new(),
        },
        foreground: Arc::new(MailForegroundHub::new()),
        http_client: runtime.http_client.clone(),
    }));
    let app = build_router(state);
    let status = |method: &str, site: &str| {
        app.clone().oneshot(
            Request::builder()
                .method(method)
                .uri("/api/account/mail-push")
                .header(header::HOST, "127.0.0.1:4180")
                .header(header::COOKIE, &cookie)
                .header("sec-fetch-site", site)
                .body(Body::empty())
                .unwrap(),
        )
    };
    let binding = "x-getrich-push-binding";
    for method in ["GET", "HEAD"] {
        let response = status(method, "same-origin").await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(binding)
                .and_then(|h| h.to_str().ok()),
            Some(expected.as_str())
        );
        if method == "HEAD" {
            let policy = response.headers()["x-getrich-push-policy"]
                .to_str()
                .unwrap();
            let flags: Vec<_> = policy.split_whitespace().collect();
            assert!(flags.contains(&"sound") && flags.contains(&"mail"));
            assert!(!flags.contains(&"preview"));
            assert!(!flags.iter().any(|flag| flag.starts_with("mail-scope:")));
            assert!(
                to_bytes(response.into_body(), 1024)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
    }
    let mailbox = "fixture-mailbox";
    prefs
        .update(
            account,
            &MailPreferencesPatch {
                mail_notification_scope: Some(mailbox.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let filtered = status("HEAD", "same-origin").await.unwrap();
    let policy = filtered.headers()["x-getrich-push-policy"]
        .to_str()
        .unwrap();
    let scope = crypto.stable_id("mail-push-scope-v1", &[&expected, mailbox]);
    let filters: Vec<_> = policy
        .split_whitespace()
        .filter_map(|f| f.strip_prefix("mail-scope:"))
        .collect();
    assert_eq!(filters, [scope.as_str()]);
    assert!(!policy.contains(mailbox));
    prefs
        .update(
            account,
            &MailPreferencesPatch {
                browser_notifications_enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let muted = status("HEAD", "same-origin").await.unwrap();
    assert_eq!(muted.headers()["x-getrich-push-policy"], "muted");
    let denied = status("HEAD", "cross-site").await.unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(!denied.headers().contains_key(binding));
    store.remove_device(account, device).await.unwrap();
    let rotated = crypto.encrypt(&subscription, &ctx).unwrap();
    assert!(
        store
            .put_device(other, device, &digest, &rotated, "UTC")
            .await
            .unwrap()
    );
    let stale = status("HEAD", "same-origin").await.unwrap();
    assert_eq!(stale.status(), StatusCode::OK);
    assert!(!stale.headers().contains_key(binding));
    assert!(!stale.headers().contains_key("x-getrich-push-policy"));
    store.remove_device(other, device).await.unwrap();
}
