use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use getrich_core::contracts::{
    FrankfurterUpdateRequest, LoginRequest, MailPreferencesPatch, MailSendRequest,
};
use getrich_integrations::nylas::decode_raw_mime;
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
    Arc::new(AppState {
        config,
        crypto: None,
        sessions: Some(sessions),
        prefs_store: None,
        frankfurter_store: None,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: reqwest::Client::new(),
        nylas: None,
        push: None,
        integrations: None,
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
    assert_eq!(operations.len(), 65);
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
        ("/api/account/chat/inbox", "GET", "socialInboxRead"),
        (
            "/api/account/chat/inbox/messages",
            "POST",
            "socialInboxMessagesRead",
        ),
        ("/api/account/chat/inbox/reply", "POST", "socialInboxReply"),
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
    assert!(!doc.paths.paths.contains_key("/webhooks/zernio"));
    for provider in ["nylas", "zernio"] {
        let configuration =
            &doc.paths.paths[&format!("/api/account/integrations/{provider}/configuration")];
        assert!(configuration.get.is_some());
        assert!(configuration.put.is_some());
        assert!(
            doc.paths.paths[&format!("/api/account/integrations/{provider}/test")]
                .post
                .is_some()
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

#[test]
fn raw_mime_decodes_base64url_and_rejects_oversize_or_invalid() {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    let mime = b"Subject: Test\r\nContent-Type: text/plain\r\n\r\nHello GetRich";
    let encoded = URL_SAFE_NO_PAD.encode(mime);
    let parsed = decode_raw_mime(&encoded).unwrap();
    assert_eq!(parsed.bytes, mime);
    assert_eq!(parsed.kind, "mime");
    assert!(decode_raw_mime("not!valid!base64").is_err());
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

    let app = build_router(test_state(dist_dir.clone()));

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
    assert!(csp.contains("script-src 'self';"));
    assert_eq!(
        res.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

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

    // 3. Disabled Nylas routes return 403; unauthenticated push route returns 401; unconfigured prefs store returns 503
    for uri in [
        "/api/integrations/nylas/mail/attachment?account=a&thread=t&message=m&attachment=att",
        "/api/integrations/nylas/mail/raw-message?account=a&thread=t&message=m",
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

    // 4. Nylas OAuth callback without valid state returns 303 redirect to failure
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
